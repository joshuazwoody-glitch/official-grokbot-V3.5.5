import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createToolRegistry } from '../../tool-system/src/registry.mjs';
import { createFileAgentStore } from '../src/agent-store.mjs';
import { createSqliteAgentStore } from '../src/sqlite-agent-store.mjs';
import { createAgentRuntime } from '../src/runtime.mjs';

const echoDescriptor = {
  id: 'core.echo',
  name: 'Echo',
  description: 'Echo a message',
  version: '1.0.0',
  category: 'custom',
  inputSchema: {
    type: 'object',
    properties: { message: { type: 'string' } },
    required: ['message'],
    additionalProperties: false
  },
  outputSchema: {
    type: 'object',
    properties: { message: { type: 'string' } },
    required: ['message'],
    additionalProperties: false
  },
  permissions: { level: 'read-only', scopes: ['echo:read'] },
  supportedAgents: ['*'],
  execution: {
    environment: 'control-plane', timeoutMs: 1000,
    maxInputBytes: 1024, maxOutputBytes: 1024, maxConcurrent: 1,
    retryPolicy: 'never', maxRetries: 0
  },
  security: { classification: 'internal', requiresApproval: false, redactFields: [] }
};

async function setup(t, options = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'grokbot-agent-runtime-'));
  const store = createFileAgentStore({ dataDir: dir });
  const registry = createToolRegistry(options.registryOptions ?? {});
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return { dir, store, registry };
}

function answer(text) {
  return { output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }] };
}

test('agent loop discovers assigned registry tools, executes calls, and feeds results back to the model', async (t) => {
  const { store, registry } = await setup(t);
  let toolRuns = 0;
  registry.register({ descriptor: echoDescriptor, execute: async ({ message }) => {
    const taskBeforeTool = await store.getTask('agent-a', 'task-1');
    assert.equal(taskBeforeTool.toolCalls, 1, 'the side-effect boundary must be durable before executor entry');
    assert.ok(taskBeforeTool.events.some((event) => event.type === 'tool.execution_committed'));
    toolRuns++;
    return { message: message.toUpperCase() };
  } });
  registry.setAgentPolicy('agent-a', {
    toolIds: ['core.echo'], scopes: ['echo:read'], maxPermissionLevel: 'read-only'
  });
  const requests = [];
  const model = {
    respond: async (request) => {
      requests.push(request);
      if (requests.length === 1) {
        assert.equal(request.tools.length, 1);
        assert.match(request.tools[0].name, /^grokbot_[A-Za-z0-9_-]+$/);
        return { output: [{ type: 'function_call', call_id: 'call-1', name: request.tools[0].name, arguments: '{"message":"hello"}' }] };
      }
      assert.ok(request.input.some((item) => item.type === 'function_call_output' &&
        item.call_id === 'call-1' && String(item.output).includes('HELLO')));
      return answer('The tool returned HELLO.');
    }
  };
  const runtime = createAgentRuntime({ registry, model, store });
  const result = await runtime.runTurn({ agentId: 'agent-a', taskId: 'task-1', input: 'Echo hello.' });
  assert.equal(result.ok, true);
  assert.equal(result.output, 'The tool returned HELLO.');
  assert.equal(result.toolCalls, 1);
  assert.equal(toolRuns, 1);
  const task = await store.getTask('agent-a', 'task-1');
  assert.equal(task.status, 'completed');
  assert.equal(task.toolCalls, 1);
  assert.ok((await store.loadHistory('agent-a')).some((item) => item.type === 'function_call_output'));
});

test('agent loop passes a fresh desktop screenshot to the next model request', async (t) => {
  const { store, registry } = await setup(t);
  const screenshotDescriptor = {
    ...echoDescriptor,
    id: 'desktop.screenshot',
    name: 'Screenshot',
    description: 'Screenshot the desktop',
    inputSchema: { type: 'object', properties: {}, required: [], additionalProperties: false },
    outputSchema: {
      type: 'object',
      properties: {
        ok: { type: 'boolean' }, mimeType: { type: 'string' },
        base64: { type: 'string' }, width: { type: 'integer' }, height: { type: 'integer' }
      },
      required: ['ok', 'mimeType', 'base64', 'width', 'height'],
      additionalProperties: false
    }
  };
  registry.register({
    descriptor: screenshotDescriptor,
    execute: async () => ({ ok: true, mimeType: 'image/png', base64: 'cG5n', width: 1, height: 1 })
  });
  registry.setAgentPolicy('agent-a', { toolIds: ['desktop.screenshot'], scopes: ['echo:read'], maxPermissionLevel: 'read-only' });
  const requests = [];
  const model = {
    respond: async (request) => {
      requests.push(request);
      if (requests.length === 1) {
        return { output: [{ type: 'function_call', call_id: 'shot-1', name: request.tools[0].name, arguments: '{}' }] };
      }
      const toolOutput = request.input.find((item) => item.type === 'function_call_output');
      assert.ok(Array.isArray(toolOutput.output));
      assert.equal(toolOutput.output[1].type, 'input_image');
      assert.match(toolOutput.output[1].image_url, /^data:image\/png;base64,/);
      return answer('I inspected the desktop screenshot.');
    }
  };
  const runtime = createAgentRuntime({ registry, model, store });
  const result = await runtime.runTurn({ agentId: 'agent-a', input: 'Look at my desktop.' });
  assert.equal(result.status, 'completed');
  assert.equal(requests.length, 2);
});

test('tool authorization denial is returned to the model and the executor never runs', async (t) => {
  let executed = false;
  const { store, registry } = await setup(t);
  const sensitive = {
    ...echoDescriptor,
    id: 'admin.erase',
    permissions: { level: 'sensitive-operation', scopes: ['records:erase'] },
    security: { classification: 'sensitive', requiresApproval: true, redactFields: [] }
  };
  registry.register({ descriptor: sensitive, execute: async () => {
    executed = true;
    return { message: 'erased' };
  } });
  registry.setAgentPolicy('agent-a', {
    toolIds: ['admin.erase'], scopes: ['records:erase'], maxPermissionLevel: 'sensitive-operation'
  });
  const model = {
    respond: async (request) => request.input.some((item) => item.type === 'function_call_output')
      ? answer('The action was denied.')
      : { output: [{ type: 'function_call', call_id: 'erase-1', name: request.tools.find((tool) => tool.name.startsWith('grokbot_admin_erase_')).name, arguments: '{"message":"x"}' }] }
  };
  const runtime = createAgentRuntime({ registry, model, store });
  const result = await runtime.runTurn({ agentId: 'agent-a', taskId: 'task-denied', input: 'Erase record.' });
  assert.equal(result.status, 'completed');
  assert.equal(executed, false);
  const taskHistory = await store.loadHistory('agent-a');
  const denied = taskHistory.find((item) => item.type === 'function_call_output');
  assert.match(denied.output, /TOOL_APPROVAL_REQUIRED/);
});

test('unassigned function calls are never passed to registry execution', async (t) => {
  const { store, registry } = await setup(t);
  let callCount = 0;
  const model = {
    respond: async (request) => {
      callCount++;
      if (callCount === 1) return { output: [{ type: 'function_call', call_id: 'unknown-1', name: 'host.shell', arguments: '{"command":"whoami"}' }] };
      const toolOutput = request.input.find((item) => item.type === 'function_call_output');
      assert.match(toolOutput.output, /TOOL_NOT_ASSIGNED/);
      return answer('No assigned shell tool is available.');
    }
  };
  const runtime = createAgentRuntime({ registry, model, store });
  const result = await runtime.runTurn({ agentId: 'agent-a', input: 'Run a command.' });
  assert.equal(result.status, 'completed');
  assert.equal(callCount, 2);
});

test('same-agent turns are serialized and history survives a runtime restart', async (t) => {
  const { store, registry } = await setup(t);
  registry.register({ descriptor: echoDescriptor, execute: async (input) => ({ message: input.message }) });
  registry.setAgentPolicy('agent-a', { toolIds: ['core.echo'], scopes: ['echo:read'], maxPermissionLevel: 'read-only' });
  let active = 0;
  let maxActive = 0;
  const model = {
    respond: async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 20));
      active--;
      return answer('done');
    }
  };
  const runtime = createAgentRuntime({ registry, model, store });
  const [a, b] = await Promise.all([
    runtime.runTurn({ agentId: 'agent-a', input: 'first turn' }),
    runtime.runTurn({ agentId: 'agent-a', input: 'second turn' })
  ]);
  assert.equal(a.status, 'completed');
  assert.equal(b.status, 'completed');
  assert.equal(maxActive, 1);
  const restartedStore = createFileAgentStore({ dataDir: store.root });
  const history = await restartedStore.loadHistory('agent-a');
  assert.ok(history.some((item) => item.content === 'first turn'));
  assert.ok(history.some((item) => item.content === 'second turn'));
});


test('SQLite-backed runtime claims a durable lease before executing and rejects a competing runtime', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'grokbot-runtime-lease-'));
  const firstStore = createSqliteAgentStore({ dataDir: dir });
  const secondStore = createSqliteAgentStore({ dataDir: dir });
  t.after(async () => {
    await firstStore.close();
    await secondStore.close();
    await fs.rm(dir, { recursive: true, force: true });
  });
  let notifyModel;
  const modelStarted = new Promise((resolve) => { notifyModel = resolve; });
  let finishModel;
  const modelGate = new Promise((resolve) => { finishModel = resolve; });
  let executions = 0;
  const firstRuntime = createAgentRuntime({
    registry: createToolRegistry(), store: firstStore,
    model: { respond: async () => { executions++; notifyModel(); await modelGate; return answer('finished'); } }
  });
  const secondRuntime = createAgentRuntime({
    registry: createToolRegistry(), store: secondStore,
    model: { respond: async () => { executions++; return answer('duplicate'); } }
  });
  const first = firstRuntime.runTurn({ agentId: 'agent-shared', taskId: 'task-shared', input: 'Do the work.' });
  await modelStarted;
  await assert.rejects(
    () => secondRuntime.runTurn({ agentId: 'agent-shared', taskId: 'task-shared', input: 'Do the work again.' }),
    { code: 'TASK_LEASE_BUSY' }
  );
  assert.equal(executions, 1);
  finishModel();
  const result = await first;
  assert.equal(result.status, 'completed');
  const task = await firstStore.getTask('agent-shared', 'task-shared');
  assert.equal(task.status, 'completed');
});


test('a cancellation written by an independent SQLite store aborts the active runtime worker', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'grokbot-runtime-cross-process-cancel-'));
  const workerStore = createSqliteAgentStore({ dataDir: dir });
  const controlStore = createSqliteAgentStore({ dataDir: dir });
  t.after(async () => {
    await workerStore.close();
    await controlStore.close();
    await fs.rm(dir, { recursive: true, force: true });
  });
  let notifyStarted;
  const started = new Promise((resolve) => { notifyStarted = resolve; });
  let notifyAborted;
  const aborted = new Promise((resolve) => { notifyAborted = resolve; });
  const runtime = createAgentRuntime({
    registry: createToolRegistry(), store: workerStore,
    taskLeaseMs: 1000, taskHeartbeatIntervalMs: 10,
    model: {
      respond: async ({ signal }) => new Promise((resolve, reject) => {
        notifyStarted();
        signal.addEventListener('abort', () => {
          notifyAborted();
          reject(signal.reason ?? new Error('cancelled'));
        }, { once: true });
      })
    }
  });
  const pending = runtime.runTurn({ agentId: 'agent-cancel', taskId: 'task-cancel', input: 'Wait for cancellation.' });
  await started;
  assert.equal(await controlStore.requestTaskCancellation('agent-cancel', 'task-cancel', 'cancelled by controller process'), true);
  await aborted;
  await assert.rejects(pending);
  const task = await workerStore.getTask('agent-cancel', 'task-cancel');
  assert.equal(task.status, 'cancelled');
});


test('cross-process cancellation aborts an active tool executor and fences its result', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'grokbot-runtime-tool-cancel-'));
  const workerStore = createSqliteAgentStore({ dataDir: dir });
  const controlStore = createSqliteAgentStore({ dataDir: dir });
  const registry = createToolRegistry();
  let notifyToolStarted;
  const toolStarted = new Promise((resolve) => { notifyToolStarted = resolve; });
  let notifyToolAborted;
  const toolAborted = new Promise((resolve) => { notifyToolAborted = resolve; });
  registry.register({
    descriptor: echoDescriptor,
    execute: async (_input, { signal }) => new Promise((resolve, reject) => {
      notifyToolStarted();
      signal.addEventListener('abort', () => {
        notifyToolAborted();
        reject(signal.reason ?? new Error('tool cancelled'));
      }, { once: true });
    })
  });
  registry.setAgentPolicy('agent-tool-cancel', {
    toolIds: ['core.echo'], scopes: ['echo:read'], maxPermissionLevel: 'read-only'
  });
  const model = {
    respond: async (request) => ({
      output: [{
        type: 'function_call', call_id: 'tool-cancel-call',
        name: request.tools[0].name, arguments: JSON.stringify({ message: 'hold open' })
      }]
    })
  };
  const runtime = createAgentRuntime({
    registry, model, store: workerStore,
    taskLeaseMs: 1000, taskHeartbeatIntervalMs: 10
  });
  t.after(async () => {
    await workerStore.close();
    await controlStore.close();
    await fs.rm(dir, { recursive: true, force: true });
  });
  const pending = runtime.runTurn({
    agentId: 'agent-tool-cancel', taskId: 'task-tool-cancel', input: 'Run the tool.'
  });
  await toolStarted;
  const taskBeforeCancel = await controlStore.getTask('agent-tool-cancel', 'task-tool-cancel');
  assert.equal(taskBeforeCancel?.status, 'running', 'tool cancellation must target the durable running task');
  assert.equal(taskBeforeCancel?.toolCalls, 1, 'tool execution boundary must be persisted before executor entry');
  assert.equal(await controlStore.requestTaskCancellation(
    'agent-tool-cancel', 'task-tool-cancel', 'cancel tool while active'
  ), true);
  await toolAborted;
  await assert.rejects(pending);
  const task = await workerStore.getTask('agent-tool-cancel', 'task-tool-cancel');
  assert.equal(task.status, 'cancelled');
  assert.equal(task.toolCalls, 1);
  assert.equal(task.recoveryState, 'manual_review');
  assert.ok(task.events.some((event) => event.type === 'task.cancel_requested' && event.requiresReconciliation));
});

test('a worker whose lease expires and is reassigned cannot commit its late model response', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'grokbot-runtime-lease-reassign-'));
  let now = 1_000_000;
  const firstStore = createSqliteAgentStore({ dataDir: dir, clock: () => now });
  const secondStore = createSqliteAgentStore({ dataDir: dir, clock: () => now });
  let notifyFirstStarted;
  const firstStarted = new Promise((resolve) => { notifyFirstStarted = resolve; });
  let finishFirst;
  const firstGate = new Promise((resolve) => { finishFirst = resolve; });
  const firstRuntime = createAgentRuntime({
    registry: createToolRegistry(), store: firstStore,
    taskLeaseMs: 1000, taskHeartbeatIntervalMs: 900, taskMaxAttempts: 2,
    model: { respond: async () => { notifyFirstStarted(); await firstGate; return answer('stale result'); } }
  });
  const secondRuntime = createAgentRuntime({
    registry: createToolRegistry(), store: secondStore,
    taskLeaseMs: 1000, taskHeartbeatIntervalMs: 900, taskMaxAttempts: 2,
    model: { respond: async () => answer('reassigned result') }
  });
  t.after(async () => {
    await firstStore.close();
    await secondStore.close();
    await fs.rm(dir, { recursive: true, force: true });
  });
  const staleTurn = firstRuntime.runTurn({
    agentId: 'agent-expiry', taskId: 'task-expiry', input: 'Safe model-only task.'
  });
  await firstStarted;
  const firstLease = await firstStore.getTaskLease('agent-expiry', 'task-expiry');
  now = firstLease.expiresAt;
  assert.deepEqual(await secondStore.recoverExpiredTaskLeases({ now }), [
    { agentId: 'agent-expiry', taskId: 'task-expiry', status: 'interrupted' }
  ]);
  await secondStore.scheduleRecoverableTasks({ now, baseDelayMs: 100, maxDelayMs: 1000 });
  now += 100;
  const [retry] = await secondStore.claimDueTaskRetries({ ownerId: 'recovery-process', now });
  assert.equal(retry.taskId, 'task-expiry');
  const fresh = await secondRuntime.runTurn({
    agentId: 'agent-expiry', taskId: 'task-expiry', input: 'Safe model-only task.',
    attempt: 2, maxAttempts: 2, recoveryOwnerId: 'recovery-process'
  });
  assert.equal(fresh.status, 'completed');
  finishFirst();
  await assert.rejects(staleTurn);
  const finalTask = await firstStore.getTask('agent-expiry', 'task-expiry');
  assert.equal(finalTask.status, 'completed');
  assert.equal(finalTask.attempt, 2);
  assert.equal(finalTask.output, 'reassigned result');
  const history = await firstStore.loadHistory('agent-expiry');
  assert.ok(!history.some((item) => item.content?.[0]?.text === 'stale result'));
  assert.ok(history.some((item) => item.content?.[0]?.text === 'reassigned result'));
});
