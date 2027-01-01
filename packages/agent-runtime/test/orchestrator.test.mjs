import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createToolRegistry } from '../../tool-system/src/registry.mjs';
import { createFileAgentStore } from '../src/agent-store.mjs';
import { AGENT_ROLE_NAMES, getAgentRole, resolveRoleCapabilities, assertRoleToolAllowed } from '../src/agent-roles.mjs';
import { createAgentOrchestrator } from '../src/orchestrator.mjs';

async function setup(t, runTurn) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'grokbot-orchestrator-'));
  const store = createFileAgentStore({ dataDir: root });
  const registry = createToolRegistry();
  const configs = new Map([
    ['quinn', { role: 'coordinator', allowDelegation: true }],
    ['developer-a', { role: 'developer' }],
    ['developer-b', { role: 'developer' }],
    ['researcher-a', { role: 'researcher' }],
    ['tester-a', { role: 'tester' }],
    ['planner-a', { role: 'planner' }]
  ]);
  const adapter = createAgentOrchestrator({
    registry, store, getAgentConfig: async (id) => configs.get(id) ?? null,
    runTurn: runTurn ?? (async (request) => {
      await store.createTask({
        agentId: request.agentId, taskId: request.taskId, input: request.input,
        parentTask: request.parentTask, dependencies: request.dependencies,
        assignedRole: request.assignedRole, attempt: request.attempt,
        maxAttempts: request.maxAttempts
      });
      await store.updateTask(request.agentId, request.taskId, {
        status: 'completed', output: 'Completed by ' + request.agentId, toolCalls: 0,
        finishedAt: new Date().toISOString()
      });
      return { ok: true, status: 'completed', output: 'Completed by ' + request.agentId, toolCalls: 0 };
    })
  });
  adapter.assignAgent('quinn', { role: 'coordinator', allowDelegation: true });
  for (const [id, config] of configs) {
    if (id !== 'quinn') adapter.assignAgent(id, config);
  }
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return { root, store, registry, configs, adapter };
}

async function createParent(store, id = 'root-task-1') {
  await store.createTask({
    agentId: 'quinn', taskId: id, input: 'coordinate work',
    status: 'running', assignedRole: 'coordinator'
  });
  return id;
}

test('role profiles expose distinct permissions and reject privilege overrides', () => {
  assert.deepEqual([...AGENT_ROLE_NAMES].sort(), [
    'browser-operator', 'coordinator', 'custom', 'debugger', 'developer',
    'planner', 'researcher', 'tester'
  ].sort());
  assert.equal(resolveRoleCapabilities('developer').allowTerminalExecution, true);
  assert.equal(resolveRoleCapabilities('developer').allowFilesystemWrite, true);
  assert.equal(resolveRoleCapabilities('researcher').allowBrowserNavigation, true);
  assert.equal(resolveRoleCapabilities('researcher').allowTerminalExecution, false);
  assert.equal(resolveRoleCapabilities('browser-operator').allowBrowserControl, true);
  assert.equal(resolveRoleCapabilities('tester').allowTerminalExecution, true);
  assert.equal(resolveRoleCapabilities('debugger').allowDesktopControl, true);
  assert.equal(resolveRoleCapabilities('coordinator').allowDelegation, true);
  assert.equal(resolveRoleCapabilities('coordinator', { allowDelegation: false }).allowDelegation, false);
  assert.equal(resolveRoleCapabilities('developer', { allowTerminalExecution: false }).allowTerminalExecution, false);
  assert.throws(() => resolveRoleCapabilities('researcher', { allowTerminalExecution: true }), /does not permit/);
  assert.throws(() => assertRoleToolAllowed('researcher', 'terminal.start'), /not permitted/);
  assert.throws(() => assertRoleToolAllowed('coordinator', 'filesystem.write'), /not permitted/);
  assert.ok(getAgentRole('developer').systemPrompt.includes('software developer'));
});

test('only coordinator agents discover and execute delegation tools', async (t) => {
  const { registry, adapter, store } = await setup(t);
  await createParent(store);
  assert.deepEqual(registry.discover('quinn').map((tool) => tool.id), ['agent.delegate']);
  assert.deepEqual(registry.discover('developer-a'), []);
  const denied = await registry.invoke({
    toolId: 'agent.delegate', version: '1.0.0', agentId: 'developer-a',
    taskId: 'child-root', input: { role: 'developer', targetAgentId: 'developer-b', task: 'Build a module' }
  });
  assert.equal(denied.ok, false);
  assert.equal(denied.error.code, 'TOOL_UNAUTHORIZED');

  const delegated = await registry.invoke({
    toolId: 'agent.delegate', version: '1.0.0', agentId: 'quinn', taskId: 'root-task-1',
    input: { role: 'developer', targetAgentId: 'developer-a', task: 'Build a module and run tests' }
  });
  assert.equal(delegated.ok, true);
  assert.equal(delegated.data.status, 'completed');
  assert.equal(delegated.data.workerAgentId, 'developer-a');
  assert.ok(delegated.data.workerTaskId);
  const child = await store.getTask('developer-a', delegated.data.workerTaskId);
  assert.equal(child.parentTask.agentId, 'quinn');
  assert.equal(child.parentTask.taskId, 'root-task-1');
  assert.equal(child.assignedRole, 'developer');
  const parent = await store.getTask('quinn', 'root-task-1');
  assert.ok(parent.events.some((event) => event.type === 'delegation.completed'));
  assert.ok(parent.events.some((event) =>
    event.type === 'delegation.worker.started' &&
    event.workerAgentId === 'developer-a' &&
    event.workerTaskId === delegated.data.workerTaskId
  ));
});

test('dependencies must refer to completed child tasks in the same parent graph', async (t) => {
  const { registry, store } = await setup(t);
  await createParent(store);
  const first = await registry.invoke({
    toolId: 'agent.delegate', version: '1.0.0', agentId: 'quinn', taskId: 'root-task-1',
    input: { role: 'researcher', targetAgentId: 'researcher-a', task: 'Gather design evidence' }
  });
  assert.equal(first.ok, true);
  const dependency = { agentId: first.data.workerAgentId, taskId: first.data.workerTaskId };
  const second = await registry.invoke({
    toolId: 'agent.delegate', version: '1.0.0', agentId: 'quinn', taskId: 'root-task-1',
    input: {
      role: 'developer', targetAgentId: 'developer-a', task: 'Implement the approved design',
      dependsOn: [dependency]
    }
  });
  assert.equal(second.ok, true);
  assert.deepEqual(second.data.dependencies, [dependency]);

  const external = await registry.invoke({
    toolId: 'agent.delegate', version: '1.0.0', agentId: 'quinn', taskId: 'root-task-1',
    input: {
      role: 'developer', targetAgentId: 'developer-a', task: 'Run dependent task',
      dependsOn: [{ agentId: 'developer-b', taskId: 'not-a-child' }]
    }
  });
  assert.equal(external.ok, false);
  assert.match(external.error.message, /completed child task/);
});

test('failed specialist may be reassigned only before it executes tools', async (t) => {
  let calls = 0;
  const { registry, store } = await setup(t, async (request) => {
    calls++;
    await store.createTask({
      agentId: request.agentId, taskId: request.taskId, input: request.input,
      parentTask: request.parentTask, dependencies: request.dependencies,
      assignedRole: request.assignedRole, attempt: request.attempt, maxAttempts: request.maxAttempts
    });
    if (request.agentId === 'developer-a') {
      await store.updateTask(request.agentId, request.taskId, {
        status: 'failed', error: 'provider unavailable', toolCalls: 0,
        finishedAt: new Date().toISOString()
      });
      throw new Error('provider unavailable');
    }
    await store.updateTask(request.agentId, request.taskId, {
      status: 'completed', output: 'fallback complete', toolCalls: 0,
      finishedAt: new Date().toISOString()
    });
    return { ok: true, status: 'completed', output: 'fallback complete', toolCalls: 0 };
  });
  await createParent(store);
  const result = await registry.invoke({
    toolId: 'agent.delegate', version: '1.0.0', agentId: 'quinn', taskId: 'root-task-1',
    input: {
      role: 'developer', targetAgentId: 'developer-a', fallbackAgentIds: ['developer-b'],
      maxAttempts: 2, task: 'Build a small utility'
    }
  });
  assert.equal(result.ok, true);
  assert.equal(result.data.workerAgentId, 'developer-b');
  assert.equal(result.data.attempt, 2);
  assert.equal(calls, 2);
});

test('delegation does not replay a failed task after it has executed a tool', async (t) => {
  let calls = 0;
  const { registry, store } = await setup(t, async (request) => {
    calls++;
    await store.createTask({
      agentId: request.agentId, taskId: request.taskId, input: request.input,
      parentTask: request.parentTask, dependencies: request.dependencies,
      assignedRole: request.assignedRole, attempt: request.attempt, maxAttempts: request.maxAttempts
    });
    await store.updateTask(request.agentId, request.taskId, {
      status: 'failed', error: 'build command failed', toolCalls: 1,
      finishedAt: new Date().toISOString()
    });
    throw new Error('build command failed');
  });
  await createParent(store);
  const result = await registry.invoke({
    toolId: 'agent.delegate', version: '1.0.0', agentId: 'quinn', taskId: 'root-task-1',
    input: {
      role: 'developer', targetAgentId: 'developer-a', fallbackAgentIds: ['developer-b'],
      maxAttempts: 2, task: 'Run migration'
    }
  });
  assert.equal(result.ok, true);
  assert.equal(result.data.ok, false);
  assert.equal(result.data.failedAgentId, 'developer-a');
  assert.equal(calls, 1);
});

test('delegation cancellation is scoped to the owning coordinator', async (t) => {
  let started;
  const startedPromise = new Promise((resolve) => { started = resolve; });
  const { store, adapter } = await setup(t, (request) => new Promise(async (resolve) => {
    await store.createTask({
      agentId: request.agentId, taskId: request.taskId, input: request.input,
      parentTask: request.parentTask, assignedRole: request.assignedRole,
      dependencies: request.dependencies, attempt: request.attempt, maxAttempts: request.maxAttempts
    });
    started(request.taskId);
    request.signal.addEventListener('abort', async () => {
      await store.updateTask(request.agentId, request.taskId, {
        status: 'cancelled', toolCalls: 0, finishedAt: new Date().toISOString()
      });
      resolve({ ok: false, status: 'cancelled', toolCalls: 0 });
    }, { once: true });
  }));
  const pending = adapter.delegateFromUser('quinn', {
    role: 'developer', targetAgentId: 'developer-a', task: 'Long task'
  });
  const childTaskId = await startedPromise;
  assert.equal(adapter.cancel('other-coordinator', childTaskId), false);
  assert.equal(adapter.cancel('quinn', childTaskId), true);
  const result = await pending;
  assert.equal(result.ok, false);
  assert.equal(result.status, 'cancelled');
});

test('async manual delegation returns a durable parent ID immediately and can be cancelled before the child completes', async (t) => {
  let notifyStarted;
  const startedPromise = new Promise((resolve) => { notifyStarted = resolve; });
  const { adapter, store } = await setup(t, async (request) => {
    await store.createTask({
      agentId: request.agentId, taskId: request.taskId, input: request.input,
      parentTask: request.parentTask, assignedRole: request.assignedRole,
      dependencies: request.dependencies, attempt: request.attempt, maxAttempts: request.maxAttempts
    });
    let resolveTurn;
    const pendingTurn = new Promise((resolve) => { resolveTurn = resolve; });
    let cancelling = false;
    const onAbort = async () => {
      if (cancelling) return;
      cancelling = true;
      await store.updateTask(request.agentId, request.taskId, {
        status: 'cancelled', toolCalls: 0, finishedAt: new Date().toISOString()
      });
      resolveTurn({ ok: false, status: 'cancelled', toolCalls: 0 });
    };
    if (request.signal.aborted) void onAbort();
    else request.signal.addEventListener('abort', onAbort, { once: true });
    // Notify only after the child is ready to receive cancellation, so a
    // fast parent cancel cannot race signal-listener registration on Windows.
    notifyStarted(request.taskId);
    return pendingTurn;
  });
  const started = await adapter.startDelegationFromUser('quinn', {
    role: 'developer', targetAgentId: 'developer-a', task: 'Long-running specialist task'
  });
  assert.equal(started.ok, true);
  assert.equal(started.status, 'running');
  const parentTaskId = started.parentTaskId;
  assert.equal((await store.getTask('quinn', parentTaskId)).status, 'running');
  const childTaskId = await startedPromise;
  assert.ok(childTaskId);
  assert.equal(adapter.cancel('other-coordinator', parentTaskId), false);
  assert.equal(adapter.cancel('quinn', parentTaskId), true);

  let parent;
  // Windows filesystem-backed task updates can take longer under the full
  // CI matrix; poll for a bounded five seconds rather than failing at 500ms.
  for (let attempt = 0; attempt < 1000; attempt++) {
    parent = await store.getTask('quinn', parentTaskId);
    if (parent.status !== 'running') break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(parent.status, 'cancelled');
  const startedEvent = parent.events.find((event) =>
    event.type === 'delegation.worker.started' && event.workerTaskId === childTaskId
  );
  assert.ok(startedEvent);
});

test('stale running tasks are marked stalled and are visible in cross-agent task listings', async (t) => {
  const { store, adapter } = await setup(t);
  const old = new Date(Date.now() - 60_000).toISOString();
  await store.createTask({
    agentId: 'developer-a', taskId: 'stale-task', input: 'stale work',
    status: 'running', startedAt: old, heartbeatAt: old, assignedRole: 'developer'
  });
  const report = await adapter.reconcileStalledTasks({ staleAfterMs: 30_000 });
  assert.deepEqual(report.stalled, [{ agentId: 'developer-a', taskId: 'stale-task' }]);
  assert.equal((await store.getTask('developer-a', 'stale-task')).status, 'stalled');
  const all = await store.listAllTasks({ limit: 10 });
  assert.ok(all.some((task) => task.agentId === 'developer-a' && task.taskId === 'stale-task'));
});

test('manual delegation creates a durable parent task and returns the completed worker result', async (t) => {
  const { adapter, store } = await setup(t);
  const result = await adapter.delegateFromUser('quinn', {
    role: 'developer', targetAgentId: 'developer-a', task: 'Implement a parser'
  });
  assert.equal(result.ok, true);
  assert.equal((await store.getTask('quinn', result.parentTaskId)).status, 'completed');
  assert.equal((await store.getTask('developer-a', result.workerTaskId)).status, 'completed');
});


test('manual delegation is denied after the central registry grant is revoked', async (t) => {
  const { adapter, registry } = await setup(t);
  registry.revokeAgentTool('quinn', 'agent.delegate');
  await assert.rejects(() => adapter.delegateFromUser('quinn', {
    role: 'developer', targetAgentId: 'developer-a', task: 'Attempt a revoked delegation'
  }), /central authorization registry/);
});

test('simultaneous coordinator delegations reserve capacity before starting workers', async (t) => {
  let store;
  let startedCount = 0;
  let resolveTwoStarted;
  const twoStarted = new Promise((resolve) => { resolveTwoStarted = resolve; });
  let releaseWorkers;
  const workerGate = new Promise((resolve) => { releaseWorkers = resolve; });
  const setupResult = await setup(t, async (request) => {
    await store.createTask({
      agentId: request.agentId, taskId: request.taskId, input: request.input,
      parentTask: request.parentTask, dependencies: request.dependencies,
      assignedRole: request.assignedRole, attempt: request.attempt, maxAttempts: request.maxAttempts
    });
    startedCount++;
    if (startedCount === 2) resolveTwoStarted();
    await workerGate;
    await store.updateTask(request.agentId, request.taskId, {
      status: 'completed', output: 'finished', toolCalls: 0, finishedAt: new Date().toISOString()
    });
    return { ok: true, status: 'completed', output: 'finished', toolCalls: 0 };
  });
  ({ store } = setupResult);
  const { registry } = setupResult;
  await createParent(store);

  const inputs = [
    { role: 'developer', targetAgentId: 'developer-a', task: 'Implement component A' },
    { role: 'researcher', targetAgentId: 'researcher-a', task: 'Research component B' },
    { role: 'tester', targetAgentId: 'tester-a', task: 'Test component C' }
  ];
  const calls = inputs.map((input) => registry.invoke({
    toolId: 'agent.delegate', version: '1.0.0', agentId: 'quinn',
    taskId: 'root-task-1', input
  }));
  let timer;
  await Promise.race([
    twoStarted,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Two workers did not start')), 3000); })
  ]);
  clearTimeout(timer);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(startedCount, 2, 'the third simultaneous delegation must not exceed the coordinator limit');
  releaseWorkers();
  const results = await Promise.all(calls);
  assert.equal(results.filter((result) => result.ok && result.data?.ok).length, 2);
  assert.equal(results.filter((result) => result.ok && result.data?.status === 'busy').length, 1);
});
