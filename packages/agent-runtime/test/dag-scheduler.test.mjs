import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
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
  assert.equal((await store.getTask('agent-b', 'child-blocked')).status, 'failed');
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
