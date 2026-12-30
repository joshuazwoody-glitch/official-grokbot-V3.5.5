import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createFileAgentStore, AgentStoreError } from '../src/agent-store.mjs';

test('persists agent configuration, task history, and conversation history across store instances', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'grokbot-agent-store-'));
  try {
    const first = createFileAgentStore({ dataDir: dir });
    await first.saveAgentConfig('agent-a', {
      name: 'Bob', model: 'xai-model', allowDesktopControl: true,
      toolIds: ['desktop.screenshot', 'desktop.click']
    });
    await first.createTask({ agentId: 'agent-a', taskId: 'task-1', input: 'Open a page.' });
    await first.appendHistory('agent-a', [{ role: 'user', content: 'Open a page.' }]);
    await first.updateTask('agent-a', 'task-1', { status: 'completed', output: 'Done', toolCalls: 2 });

    const restarted = createFileAgentStore({ dataDir: dir });
    assert.equal((await restarted.getAgentConfig('agent-a')).name, 'Bob');
    assert.equal((await restarted.getTask('agent-a', 'task-1')).output, 'Done');
    assert.equal((await restarted.loadHistory('agent-a'))[0].content, 'Open a page.');
    assert.equal((await restarted.listTasks('agent-a')).length, 1);
    assert.equal((await restarted.listAgents()).length, 1);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('serializes concurrent history appends and preserves all entries', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'grokbot-agent-history-'));
  try {
    const store = createFileAgentStore({ dataDir: dir });
    await Promise.all(Array.from({ length: 30 }, (_, i) =>
      store.appendHistory('agent-a', [{ role: 'user', content: 'message-' + i }])
    ));
    const history = await store.loadHistory('agent-a');
    assert.equal(history.length, 30);
    assert.equal(new Set(history.map((item) => item.content)).size, 30);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('rejects credentials in agent configuration and path traversal IDs', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'grokbot-agent-config-'));
  try {
    const store = createFileAgentStore({ dataDir: dir });
    await assert.rejects(
      () => store.saveAgentConfig('agent-a', { provider: { apiKey: 'secret-value' } }),
      { code: 'SECRET_IN_CONFIG' }
    );
    await assert.rejects(() => store.loadHistory('../outside'), { code: 'INVALID_ID' });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('rejects duplicate task IDs rather than overwriting task history', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'grokbot-agent-duplicate-task-'));
  try {
    const store = createFileAgentStore({ dataDir: dir });
    await store.createTask({ agentId: 'agent-a', taskId: 'task-1', input: 'First.' });
    await assert.rejects(() => store.createTask({ agentId: 'agent-a', taskId: 'task-1', input: 'Second.' }), { code: 'TASK_EXISTS' });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
