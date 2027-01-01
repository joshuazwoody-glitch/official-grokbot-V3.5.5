import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createToolRegistry } from '../../tool-system/src/registry.mjs';
import { createSqliteAgentStore } from '../src/sqlite-agent-store.mjs';
import { createAgentRuntime } from '../src/runtime.mjs';
import { createDagScheduler } from '../src/dag-scheduler.mjs';

function answer(text) {
  return { output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }] };
}

async function setup(t, respond) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'grokbot-dag-scheduler-'));
  const store = createSqliteAgentStore({ dataDir: dir });
  const configs = new Map(['agent-a', 'agent-b', 'agent-c', 'agent-d'].map((id) => [id, { role: 'developer' }]));
  const runtime = createAgentRuntime({
    registry: createToolRegistry(), store,
    model: { respond: async (request) => respond(request) }
  });
  const scheduler = createDagScheduler({
    store, getAgentConfig: async (id) => configs.get(id) ?? null,
    runTurn: (request) => runtime.runTurn(request)
  });
  t.after(async () => {
    await store.close();
    await fs.rm(dir, { recursive: true, force: true });
  });
  return { store, scheduler };
}

test('DAG scheduler executes dependencies before dependents and joins parallel branches', async (t) => {
  const calls = [];
  const { scheduler } = await setup(t, async (request) => {
    calls.push(request.agentId);
    return answer('completed ' + request.agentId);
  });
  const result = await scheduler.schedule([
    { agentId: 'agent-a', taskId: 'root', input: 'root' },
    { agentId: 'agent-b', taskId: 'left', input: 'left', dependencies: [{ agentId: 'agent-a', taskId: 'root' }] },
    { agentId: 'agent-c', taskId: 'right', input: 'right', dependencies: [{ agentId: 'agent-a', taskId: 'root' }] },
    { agentId: 'agent-d', taskId: 'join', input: 'join', dependencies: [
      { agentId: 'agent-b', taskId: 'left' }, { agentId: 'agent-c', taskId: 'right' }
    ] }
  ], { maxConcurrent: 2 });
  assert.equal(result.ok, true);
  assert.deepEqual(result.tasks.map((item) => item.status), ['completed', 'completed', 'completed', 'completed']);
  assert.equal(calls[0], 'agent-a');
  assert.ok(calls.indexOf('agent-d') > calls.indexOf('agent-b'));
  assert.ok(calls.indexOf('agent-d') > calls.indexOf('agent-c'));
});

test('DAG scheduler propagates failed dependencies without running descendants', async (t) => {
  const calls = [];
  const { scheduler, store } = await setup(t, async (request) => {
    calls.push(request.agentId);
    if (request.agentId === 'agent-a') throw new Error('root model unavailable');
    return answer('unexpected child execution');
  });
  const result = await scheduler.schedule([
    { agentId: 'agent-a', taskId: 'root-fail', input: 'root' },
    { agentId: 'agent-b', taskId: 'child-blocked', input: 'child', dependencies: [{ agentId: 'agent-a', taskId: 'root-fail' }] }
  ]);
  assert.equal(result.ok, false);
  assert.deepEqual(calls, ['agent-a']);
  assert.equal((await store.getTask('agent-b', 'child-blocked')).status, 'blocked');
  assert.match((await store.getTask('agent-b', 'child-blocked')).error, /Dependency did not complete/);
});

test('DAG scheduler rejects cycles before persisting any task', async (t) => {
  const { scheduler, store } = await setup(t, async () => answer('unused'));
  await assert.rejects(() => scheduler.schedule([
    { agentId: 'agent-a', taskId: 'cycle-a', input: 'A', dependencies: [{ agentId: 'agent-b', taskId: 'cycle-b' }] },
    { agentId: 'agent-b', taskId: 'cycle-b', input: 'B', dependencies: [{ agentId: 'agent-a', taskId: 'cycle-a' }] }
  ]), /dependency cycle/);
  assert.equal(await store.getTask('agent-a', 'cycle-a'), null);
  assert.equal(await store.getTask('agent-b', 'cycle-b'), null);
});


test('DAG scheduling is idempotent for the same run ID and persists terminal progress', async (t) => {
  let modelCalls = 0;
  const { scheduler, store } = await setup(t, async () => {
    modelCalls++;
    return answer('once');
  });
  const nodes = [{ agentId: 'agent-a', taskId: 'idempotent-root', input: 'root' }];
  const first = await scheduler.schedule(nodes, { dagRunId: 'dag-idempotent' });
  const second = await scheduler.schedule(nodes, { dagRunId: 'dag-idempotent' });
  assert.equal(first.status, 'completed');
  assert.equal(second.status, 'completed');
  assert.equal(modelCalls, 1);
  const runs = await store.listDagRuns();
  assert.equal(runs.length, 1);
  assert.equal(runs[0].status, 'completed');
  assert.deepEqual(runs[0].progress.completed, [{ agentId: 'agent-a', taskId: 'idempotent-root' }]);
});

test('a persisted DAG resumes after store restart using a new scheduler fencing token', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'grokbot-dag-restart-'));
  let now = 900_000;
  let store = createSqliteAgentStore({ dataDir: dir, clock: () => now });
  const graph = [{
    agentId: 'agent-a', taskId: 'restart-root', input: 'resume this node',
    dependencies: [], assignedRole: 'developer'
  }];
  const runOptions = { maxConcurrent: 1, leaseMs: 1000, pollIntervalMs: 50 };
  const graphHash = createHash('sha256')
    .update(JSON.stringify({ graph, options: runOptions }), 'utf8').digest('hex');
  await store.createDagRun({
    dagRunId: 'dag-restart-run', graphHash, graph, options: runOptions,
    tasks: graph.map((node) => ({ ...node, status: 'queued', attempt: 1, maxAttempts: 1, autoRecover: false }))
  });
  const abandonedLease = await store.claimDagRunLease({
    dagRunId: 'dag-restart-run', ownerId: 'dead-scheduler', leaseMs: 1000
  });
  assert.equal(abandonedLease.acquired, true);
  await store.close();

  now = abandonedLease.expiresAt;
  store = createSqliteAgentStore({ dataDir: dir, clock: () => now });
  const runtime = createAgentRuntime({
    registry: createToolRegistry(), store,
    model: { respond: async () => answer('resumed after restart') }
  });
  const restartedScheduler = createDagScheduler({
    store, getAgentConfig: async () => ({ role: 'developer' }),
    runTurn: (request) => runtime.runTurn(request)
  });
  t.after(async () => {
    await store.close();
    await fs.rm(dir, { recursive: true, force: true });
  });
  const resumed = await restartedScheduler.resumePending({ limit: 1, maxWaitMs: 3000 });
  assert.deepEqual(resumed.resumed, [{ dagRunId: 'dag-restart-run', status: 'completed', busy: false, ok: true }]);
  const run = await store.getDagRun('dag-restart-run');
  assert.equal(run.status, 'completed');
  assert.equal(run.fencingToken, abandonedLease.fencingToken + 1);
  assert.equal((await store.getTask('agent-a', 'restart-root')).status, 'completed');
  assert.equal((await store.loadHistory('agent-a')).filter((item) => item.role === 'user').length, 1);
});

test('multiple scheduler instances cannot drive the same persisted DAG run', async (t) => {
  const { store, scheduler } = await setup(t, async () => answer('done'));
  const nodes = [{ agentId: 'agent-a', taskId: 'claimed-dag-node', input: 'node' }];
  await store.createDagRun({
    dagRunId: 'dag-multi-scheduler',
    graphHash: createHash('sha256').update(JSON.stringify({
      graph: nodes.map((node) => ({ ...node, assignedRole: null })),
      options: { maxConcurrent: 1, leaseMs: 30_000, pollIntervalMs: 250 }
    })).digest('hex'),
    graph: nodes.map((node) => ({ ...node, assignedRole: null })),
    options: { maxConcurrent: 1, leaseMs: 30_000, pollIntervalMs: 250 },
    tasks: nodes.map((node) => ({ ...node, status: 'queued', maxAttempts: 1, autoRecover: false }))
  });
  const first = await store.claimDagRunLease({
    dagRunId: 'dag-multi-scheduler', ownerId: 'scheduler-one', leaseMs: 30_000
  });
  assert.equal(first.acquired, true);
  const secondScheduler = createDagScheduler({
    store, getAgentConfig: async () => ({ role: 'developer' }),
    runTurn: async () => ({ ok: true, status: 'completed', output: 'should not run' })
  });
  const second = await secondScheduler.resumeDag('dag-multi-scheduler', { maxWaitMs: 1000 });
  assert.equal(second.busy, true);
  assert.equal(second.status, 'running');
  assert.equal(await store.releaseDagRunLease(first), true);
  const completed = await scheduler.resumeDag('dag-multi-scheduler', { maxWaitMs: 3000 });
  assert.equal(completed.status, 'completed');
});
