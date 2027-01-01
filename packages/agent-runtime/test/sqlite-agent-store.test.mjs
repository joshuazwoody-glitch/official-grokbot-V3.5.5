import test from 'node:test';
import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createFileAgentStore } from '../src/agent-store.mjs';
import { createSqliteAgentStore } from '../src/sqlite-agent-store.mjs';
import { createSqliteDatabase } from '../src/sqlite-database.mjs';

const factories = [
  ['file', createFileAgentStore],
  ['sqlite', createSqliteAgentStore]
];

for (const [name, factory] of factories) {
  test(name + ' store preserves the asynchronous agent-store contract', async (t) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'grokbot-store-contract-'));
    const store = factory({ dataDir: dir });
    t.after(async () => { await store.close?.(); await fs.rm(dir, { recursive: true, force: true }); });

    const config = { name: 'Bob', model: 'local-model', toolAssignments: [{ toolId: 'notes.read', scopes: ['notes:read'] }] };
    assert.deepEqual(await store.saveAgentConfig('agent-a', config), config);
    assert.deepEqual(await store.getAgentConfig('agent-a'), config);
    assert.deepEqual(await store.listAgents(), [{ agentId: 'agent-a', config }]);

    const mcp = { id: 'records-server', name: 'Records', transport: 'stdio', auth: { mode: 'secret-ref', secretRef: 'vault:records' } };
    assert.deepEqual(await store.saveMcpServerConfig(mcp), mcp);
    assert.deepEqual(await store.getMcpServerConfig('records-server'), mcp);
    assert.deepEqual(await store.listMcpServerConfigs(), [mcp]);

    assert.equal(await store.appendHistory('agent-a', [{ role: 'user', content: 'hello' }]), 1);
    assert.deepEqual(await store.loadHistory('agent-a'), [{ role: 'user', content: 'hello' }]);

    const task = await store.createTask({
      agentId: 'agent-a', taskId: 'task-1', input: 'do work',
      parentTask: { agentId: 'parent', taskId: 'parent-task' },
      dependencies: [{ agentId: 'dep', taskId: 'dep-task' }],
      assignedRole: 'developer', attempt: 1, maxAttempts: 2
    });
    assert.equal(task.taskId, 'task-1');
    await assert.rejects(() => store.createTask({ agentId: 'agent-a', taskId: 'task-1' }), { code: 'TASK_EXISTS' });
    const updated = await store.updateTask('agent-a', 'task-1', {
      status: 'completed', output: 'done', toolCalls: 2, event: { type: 'done', token: 'must-not-persist' }
    });
    assert.equal(updated.status, 'completed');
    assert.equal(updated.events[0].token, '[REDACTED]');
    assert.equal((await store.getTask('agent-a', 'task-1')).output, 'done');
    assert.equal((await store.listTasks('agent-a')).length, 1);
    assert.equal((await store.listAllTasks()).length, 1);

    assert.equal(await store.deleteMcpServerConfig('records-server'), true);
    assert.equal(await store.deleteMcpServerConfig('records-server'), false);
    assert.equal(await store.getMcpServerConfig('records-server'), null);
    await assert.rejects(() => store.saveAgentConfig('agent-a', { provider: { apiKey: 'raw-secret' } }), { code: 'SECRET_IN_CONFIG' });
  });
}

test('SQLite store initializes an empty database and survives close/reopen', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'grokbot-sqlite-empty-'));
  let store = createSqliteAgentStore({ dataDir: dir });
  t.after(async () => { await store.close?.(); await fs.rm(dir, { recursive: true, force: true }); });
  const report = await store.initialize();
  assert.deepEqual(report, { databasePath: path.join(dir, 'agent-store.sqlite'), imported: 0, skipped: 0, conflicts: 0 });
  assert.deepEqual(await store.listAgents(), []);
  assert.deepEqual(await store.listMcpServerConfigs(), []);
  assert.deepEqual(await store.listAllTasks(), []);
  await store.saveAgentConfig('agent-a', { name: 'A' });
  await store.close();
  store = createSqliteAgentStore({ dataDir: dir });
  await store.initialize();
  assert.deepEqual(await store.getAgentConfig('agent-a'), { name: 'A' });
});

test('imports all legacy JSON record types without modifying source files', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'grokbot-sqlite-import-'));
  let store;
  t.after(async () => { await store?.close(); await fs.rm(dir, { recursive: true, force: true }); });
  const legacy = createFileAgentStore({ dataDir: dir });
  await legacy.saveAgentConfig('agent-a', { name: 'Legacy Agent' });
  await legacy.appendHistory('agent-a', [{ role: 'user', content: 'legacy conversation' }]);
  await legacy.saveMcpServerConfig({ id: 'records-server', name: 'Legacy MCP', transport: 'stdio' });
  await legacy.createTask({
    agentId: 'agent-a', taskId: 'legacy-task', input: 'legacy task',
    parentTask: { agentId: 'parent', taskId: 'parent-task' },
    dependencies: [{ agentId: 'dep', taskId: 'dep-task' }]
  });
  await legacy.updateTask('agent-a', 'legacy-task', { status: 'completed', output: 'legacy result', event: { type: 'legacy.event' } });
  const files = [
    'agents/agent-a.config.json', 'agents/agent-a.history.json',
    'mcp-servers/records-server.json', 'tasks/agent-a/legacy-task.json'
  ];
  const before = new Map();
  for (const file of files) before.set(file, await fs.readFile(path.join(dir, file)));
  store = createSqliteAgentStore({ dataDir: dir });
  const report = await store.initialize();
  assert.deepEqual(report, { databasePath: path.join(dir, 'agent-store.sqlite'), imported: 4, skipped: 0, conflicts: 0 });
  assert.equal((await store.getAgentConfig('agent-a')).name, 'Legacy Agent');
  assert.equal((await store.loadHistory('agent-a'))[0].content, 'legacy conversation');
  assert.equal((await store.getMcpServerConfig('records-server')).name, 'Legacy MCP');
  const task = await store.getTask('agent-a', 'legacy-task');
  assert.equal(task.output, 'legacy result');
  assert.deepEqual(task.parentTask, { agentId: 'parent', taskId: 'parent-task' });
  assert.deepEqual(task.dependencies, [{ agentId: 'dep', taskId: 'dep-task' }]);
  for (const file of files) assert.deepEqual(await fs.readFile(path.join(dir, file)), before.get(file));
});

test('resumes a partially completed legacy import after an interrupted run', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'grokbot-sqlite-resume-'));
  let store;
  t.after(async () => { await store?.close(); await fs.rm(dir, { recursive: true, force: true }); });
  await fs.mkdir(path.join(dir, 'agents'), { recursive: true });
  await fs.mkdir(path.join(dir, 'tasks', 'agent-a'), { recursive: true });
  await fs.writeFile(path.join(dir, 'agents', 'agent-a.config.json'), JSON.stringify({
    agentId: 'agent-a', config: { name: 'A' }, updatedAt: '2026-01-01T00:00:00.000Z'
  }));
  await fs.writeFile(path.join(dir, 'agents', 'agent-a.history.json'), JSON.stringify({
    items: [{ role: 'user', content: 'first' }], updatedAt: '2026-01-01T00:00:00.000Z'
  }));
  const taskPath = path.join(dir, 'tasks', 'agent-a', 'task-a.json');
  await fs.writeFile(taskPath, '{broken');
  store = createSqliteAgentStore({ dataDir: dir });
  await assert.rejects(() => store.initialize(), { code: 'LEGACY_INVALID_JSON' });
  await fs.writeFile(taskPath, JSON.stringify({
    agentId: 'agent-a', taskId: 'task-a', input: 'resumed', status: 'completed',
    startedAt: '2026-01-01T00:00:00.000Z', heartbeatAt: '2026-01-01T00:00:00.000Z',
    toolCalls: 0, parentTask: null, dependencies: [], attempt: 1, maxAttempts: 1, events: []
  }));
  const resumed = await store.initialize();
  assert.deepEqual(resumed, { databasePath: path.join(dir, 'agent-store.sqlite'), imported: 1, skipped: 2, conflicts: 0 });
  assert.equal((await store.getAgentConfig('agent-a')).name, 'A');
  assert.equal((await store.getTask('agent-a', 'task-a')).input, 'resumed');
});

test('repeated initialization and restart do not duplicate legacy imports', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'grokbot-sqlite-repeat-'));
  let store;
  t.after(async () => { await store?.close(); await fs.rm(dir, { recursive: true, force: true }); });
  const legacy = createFileAgentStore({ dataDir: dir });
  await legacy.saveAgentConfig('agent-a', { name: 'A' });
  store = createSqliteAgentStore({ dataDir: dir });
  const first = await store.initialize();
  assert.equal(first.imported, 1);
  assert.deepEqual(await store.initialize(), first);
  await store.close();
  store = createSqliteAgentStore({ dataDir: dir });
  const restarted = await store.initialize();
  assert.equal(restarted.imported, 0);
  assert.equal(restarted.skipped, 1);
  assert.deepEqual(await store.listAgents(), [{ agentId: 'agent-a', config: { name: 'A' } }]);
});

test('changed legacy source is preserved as a conflict and never overwrites SQLite data', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'grokbot-sqlite-conflict-'));
  let store, db;
  t.after(async () => { await db?.close(); await store?.close(); await fs.rm(dir, { recursive: true, force: true }); });
  const legacy = createFileAgentStore({ dataDir: dir });
  await legacy.saveAgentConfig('agent-a', { name: 'Original' });
  store = createSqliteAgentStore({ dataDir: dir });
  await store.initialize();
  await store.close();
  await legacy.saveAgentConfig('agent-a', { name: 'Changed legacy file' });
  store = createSqliteAgentStore({ dataDir: dir });
  await assert.rejects(() => store.initialize(), { code: 'LEGACY_IMPORT_CONFLICT' });
  db = await createSqliteDatabase({ filename: path.join(dir, 'agent-store.sqlite') });
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM legacy_import_conflicts').get().count, 1);
  const stored = db.prepare('SELECT config_json FROM agent_configs WHERE agent_id = ?').get('agent-a');
  assert.deepEqual(JSON.parse(stored.config_json), { name: 'Original' });
  const row = db.prepare('SELECT raw_json FROM legacy_import_conflicts').get();
  assert.match(row.raw_json, /Changed legacy file/);
});

test('concurrent writes through independent SQLite store connections do not lose updates', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'grokbot-sqlite-concurrent-'));
  const first = createSqliteAgentStore({ dataDir: dir });
  const second = createSqliteAgentStore({ dataDir: dir });
  t.after(async () => { await first.close(); await second.close(); await fs.rm(dir, { recursive: true, force: true }); });
  await Promise.all([first.initialize(), second.initialize()]);
  await Promise.all(Array.from({ length: 50 }, (_, i) =>
    (i % 2 ? first : second).appendHistory('agent-a', [{ role: 'user', content: 'message-' + i }])
  ));
  const history = await first.loadHistory('agent-a');
  assert.equal(history.length, 50);
  assert.equal(new Set(history.map((item) => item.content)).size, 50);

  await first.createTask({ agentId: 'agent-a', taskId: 'shared-task', input: 'shared' });
  await Promise.all(Array.from({ length: 30 }, (_, i) =>
    (i % 2 ? first : second).updateTask('agent-a', 'shared-task', { event: { type: 'parallel', index: i } })
  ));
  assert.equal((await second.getTask('agent-a', 'shared-task')).events.length, 30);
});

test('createTaskWithHistory commits task and first history item atomically', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'grokbot-sqlite-atomic-start-'));
  const store = createSqliteAgentStore({ dataDir: dir });
  t.after(async () => { await store.close(); await fs.rm(dir, { recursive: true, force: true }); });
  await store.createTask({ agentId: 'agent-a', taskId: 'existing-task', input: 'exists' });
  await assert.rejects(() => store.createTaskWithHistory(
    { agentId: 'agent-a', taskId: 'existing-task', input: 'duplicate' },
    'agent-a',
    [{ role: 'user', content: 'must rollback' }]
  ), { code: 'TASK_EXISTS' });
  assert.deepEqual(await store.loadHistory('agent-a'), []);
});

test('cross-process SQLite writers preserve every concurrent history append', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'grokbot-sqlite-processes-'));
  const verifier = createSqliteAgentStore({ dataDir: dir });
  t.after(async () => { await verifier.close(); await fs.rm(dir, { recursive: true, force: true }); });
  const moduleUrl = new URL('../src/sqlite-agent-store.mjs', import.meta.url).href;
  const childScript = `
    import { createSqliteAgentStore } from ${JSON.stringify(moduleUrl)};
    const [dataDir, prefix] = process.argv.slice(1);
    const store = createSqliteAgentStore({ dataDir, busyTimeoutMs: 10000 });
    try {
      await store.initialize();
      await Promise.all(Array.from({ length: 20 }, (_, index) =>
        store.appendHistory('agent-a', [{ role: 'user', content: prefix + '-' + index }])
      ));
    } finally {
      await store.close();
    }
  `;
  function runWriter(prefix) {
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', childScript, dir, prefix], {
        stdio: ['ignore', 'pipe', 'pipe']
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
      child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
      child.once('error', reject);
      child.once('close', (code, signal) => {
        if (code === 0) resolve({ prefix, stdout });
        else reject(new Error('SQLite writer ' + prefix + ' failed (code=' + code + ', signal=' + signal + '): ' + stderr + stdout));
      });
    });
  }
  await Promise.all(['process-a', 'process-b', 'process-c'].map(runWriter));
  await verifier.initialize();
  const history = await verifier.loadHistory('agent-a');
  assert.equal(history.length, 60);
  assert.equal(new Set(history.map((item) => item.content)).size, 60);
  for (const prefix of ['process-a', 'process-b', 'process-c']) {
    assert.equal(history.filter((item) => item.content.startsWith(prefix + '-')).length, 20);
  }
});

test('rejects a symlinked legacy directory without importing files outside the store root', async (t) => {
  const parentDir = await fs.mkdtemp(path.join(os.tmpdir(), 'grokbot-sqlite-symlink-'));
  const root = path.join(parentDir, 'store');
  const outside = path.join(parentDir, 'outside');
  await fs.mkdir(root, { recursive: true });
  await fs.mkdir(outside, { recursive: true });
  const sourcePath = path.join(outside, 'agent-a.config.json');
  const sourceBytes = Buffer.from(JSON.stringify({
    agentId: 'agent-a', config: { name: 'outside data' }, updatedAt: '2026-12-31T00:00:00.000Z'
  }));
  await fs.writeFile(sourcePath, sourceBytes);
  try {
    await fs.symlink(outside, path.join(root, 'agents'), process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    await fs.rm(parentDir, { recursive: true, force: true });
    if (['EPERM', 'EACCES', 'ENOTSUP'].includes(error?.code)) {
      t.skip('symlink creation is not available on this runner');
      return;
    }
    throw error;
  }
  const store = createSqliteAgentStore({ dataDir: root });
  t.after(async () => { await store.close(); await fs.rm(parentDir, { recursive: true, force: true }); });
  await assert.rejects(() => store.initialize(), { code: 'LEGACY_UNSAFE_PATH' });
  assert.deepEqual(await fs.readFile(sourcePath), sourceBytes);
});

test('does not silently skip a legacy record when its previously imported SQLite row is missing', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'grokbot-sqlite-missing-row-'));
  let store, db;
  t.after(async () => { await db?.close(); await store?.close(); await fs.rm(dir, { recursive: true, force: true }); });
  const legacy = createFileAgentStore({ dataDir: dir });
  await legacy.saveAgentConfig('agent-a', { name: 'Original source' });
  store = createSqliteAgentStore({ dataDir: dir });
  await store.initialize();
  await store.close();

  db = await createSqliteDatabase({ filename: path.join(dir, 'agent-store.sqlite') });
  db.prepare('DELETE FROM agent_configs WHERE agent_id = ?').run('agent-a');
  await db.close();
  db = null;

  store = createSqliteAgentStore({ dataDir: dir });
  await assert.rejects(() => store.initialize(), { code: 'LEGACY_IMPORT_CONFLICT' });
  db = await createSqliteDatabase({ filename: path.join(dir, 'agent-store.sqlite') });
  const conflict = db.prepare('SELECT reason, raw_json FROM legacy_import_conflicts').get();
  assert.equal(conflict.reason, 'imported-row-missing');
  assert.match(conflict.raw_json, /Original source/);
  assert.equal((await fs.readFile(path.join(dir, 'agents', 'agent-a.config.json'), 'utf8')).includes('Original source'), true);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM agent_configs WHERE agent_id = ?').get('agent-a').count, 0);
});


test('durable task leases fence stale owners and recover expired workers through a retry claim', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'grokbot-lease-fence-'));
  let now = 100_000;
  const store = createSqliteAgentStore({ dataDir: dir, clock: () => now });
  t.after(async () => { await store.close(); await fs.rm(dir, { recursive: true, force: true }); });
  await store.createTask({
    agentId: 'worker-a', taskId: 'task-lease', input: 'run', status: 'running', maxAttempts: 2
  });
  const first = await store.claimTaskLease({ agentId: 'worker-a', taskId: 'task-lease', ownerId: 'process-a', leaseMs: 1000 });
  assert.equal(first.acquired, true);
  assert.equal(first.fencingToken, 1);
  assert.equal((await store.claimTaskLease({ agentId: 'worker-a', taskId: 'task-lease', ownerId: 'process-b' })).acquired, false);
  assert.equal(await store.updateTaskWithFence('worker-a', 'task-lease', first, { heartbeatAt: new Date(now).toISOString() }).then(() => true), true);
  now = first.expiresAt;
  const recovered = await store.recoverExpiredTaskLeases();
  assert.deepEqual(recovered, [{ agentId: 'worker-a', taskId: 'task-lease', status: 'interrupted' }]);
  const scheduled = await store.scheduleRecoverableTasks({ now, baseDelayMs: 100, maxDelayMs: 1000 });
  assert.equal(scheduled[0].status, 'retry_wait');
  assert.equal((await store.getTask('worker-a', 'task-lease')).nextRetryAt, now + 100);
  await assert.rejects(
    () => store.claimTaskLease({ agentId: 'worker-a', taskId: 'task-lease', ownerId: 'manual-replay' }),
    { code: 'TASK_RECOVERY_REQUIRED' }
  );
  now += 100;
  const claimed = await store.claimDueTaskRetries({ ownerId: 'retry-process', now });
  assert.equal(claimed.length, 1);
  assert.equal(claimed[0].status, 'retry_claimed');
  assert.deepEqual(await store.claimDueTaskRetries({ ownerId: 'other-process', now }), []);
  const second = await store.claimTaskLease({
    agentId: 'worker-a', taskId: 'task-lease', ownerId: 'process-b',
    recoveryOwnerId: 'retry-process', leaseMs: 5000
  });
  assert.equal(second.acquired, true);
  assert.equal(second.fencingToken, 2);
  await assert.rejects(() => store.updateTaskWithFence('worker-a', 'task-lease', first, { status: 'completed' }), { code: 'STALE_FENCE' });
  assert.equal(await store.renewTaskLease({ ...second, leaseMs: 5000 }), true);
  assert.equal(await store.releaseTaskLease(second), true);
});

test('recovery sends tasks with uncertain tool effects to manual review and never retries them', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'grokbot-recovery-manual-review-'));
  let now = 150_000;
  const store = createSqliteAgentStore({ dataDir: dir, clock: () => now });
  t.after(async () => { await store.close(); await fs.rm(dir, { recursive: true, force: true }); });
  await store.createTask({
    agentId: 'worker-a', taskId: 'side-effect-task', input: 'possibly ran external action',
    status: 'interrupted', maxAttempts: 2
  });
  await store.updateTask('worker-a', 'side-effect-task', {
    toolCalls: 1,
    event: { type: 'tool.execution_committed', toolId: 'filesystem.write', inputDigest: 'digest' }
  });
  const result = await store.scheduleRecoverableTasks({ now, baseDelayMs: 100 });
  assert.deepEqual(result, [{ agentId: 'worker-a', taskId: 'side-effect-task', status: 'manual_review' }]);
  const task = await store.getTask('worker-a', 'side-effect-task');
  assert.equal(task.status, 'manual_review');
  assert.equal(task.recoveryState, 'manual_review');
  assert.match(task.error, /Automatic retry blocked/);
  assert.deepEqual(await store.claimDueTaskRetries({ ownerId: 'review-runner', now: now + 100_000 }), []);
});

test('recovery records exhausted attempts and applies bounded exponential backoff metadata', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'grokbot-recovery-backoff-'));
  let now = 175_000;
  const store = createSqliteAgentStore({ dataDir: dir, clock: () => now });
  t.after(async () => { await store.close(); await fs.rm(dir, { recursive: true, force: true }); });
  await store.createTask({
    agentId: 'worker-a', taskId: 'retry-first', input: 'safe model-only work',
    status: 'failed', attempt: 1, maxAttempts: 2
  });
  await store.updateTask('worker-a', 'retry-first', { error: 'temporary model timeout' });
  const first = await store.scheduleRecoverableTasks({ now, baseDelayMs: 250, maxDelayMs: 500 });
  assert.equal(first[0].nextRetryAt, now + 250);
  assert.equal((await store.getTask('worker-a', 'retry-first')).retryHistory[0].reason, 'temporary model timeout');
  await store.createTask({
    agentId: 'worker-a', taskId: 'retry-exhausted', input: 'already used all attempts',
    status: 'interrupted', attempt: 2, maxAttempts: 2
  });
  const exhausted = await store.scheduleRecoverableTasks({ now, baseDelayMs: 250, maxDelayMs: 500 });
  assert.ok(exhausted.some((item) => item.taskId === 'retry-exhausted' && item.status === 'failed'));
  const final = await store.getTask('worker-a', 'retry-exhausted');
  assert.equal(final.recoveryState, 'exhausted');
  assert.equal(final.retryHistory[0].decision, 'exhausted');
});

test('durable messages are idempotent and reject message ID content conflicts', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'grokbot-agent-messages-'));
  let now = 200_000;
  const store = createSqliteAgentStore({ dataDir: dir, clock: () => now });
  t.after(async () => { await store.close(); await fs.rm(dir, { recursive: true, force: true }); });
  await store.saveAgentConfig('agent-a', { name: 'Sender' });
  await store.saveAgentConfig('agent-b', { name: 'Recipient' });
  await store.createTask({ agentId: 'agent-a', taskId: 'task-1', input: 'message context' });
  const message = { messageId: 'msg-1', senderAgentId: 'agent-a', recipientAgentId: 'agent-b', taskId: 'task-1', payload: { text: 'hello', apiKey: 'redact-this' } };
  assert.deepEqual(await store.sendAgentMessage(message), { accepted: true, duplicate: false });
  assert.deepEqual(await store.sendAgentMessage(message), { accepted: true, duplicate: true });
  await assert.rejects(() => store.sendAgentMessage({ ...message, payload: { text: 'different' } }), { code: 'MESSAGE_ID_CONFLICT' });
  const inbox = await store.receiveAgentMessages('agent-b');
  assert.equal(inbox.length, 1);
  assert.deepEqual(inbox[0].payload, { text: 'hello', apiKey: '[REDACTED]' });
  const firstClaim = await store.claimAgentMessages('agent-b', 'process-a', { limit: 1, leaseMs: 1000 });
  assert.equal(firstClaim.length, 1);
  assert.equal(firstClaim[0].messageId, 'msg-1');
  assert.deepEqual(await store.claimAgentMessages('agent-b', 'process-b', { limit: 1, leaseMs: 1000 }), []);
  now = firstClaim[0].expiresAt;
  const recoveredClaim = await store.claimAgentMessages('agent-b', 'process-b', { limit: 1, leaseMs: 1000 });
  assert.equal(recoveredClaim.length, 1);
  assert.equal(await store.acknowledgeAgentMessage('agent-b', 'msg-1', 'process-a'), false);
  assert.equal(await store.acknowledgeAgentMessage('agent-b', 'msg-1', 'process-b'), true);
  assert.deepEqual(await store.receiveAgentMessages('agent-b'), []);
});

test('DAG runnable query requires completed dependencies and excludes failed prerequisites', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'grokbot-dag-ready-'));
  const store = createSqliteAgentStore({ dataDir: dir });
  t.after(async () => { await store.close(); await fs.rm(dir, { recursive: true, force: true }); });
  await store.createTask({ agentId: 'agent-a', taskId: 'completed-root', input: 'root', status: 'completed' });
  await store.createTask({ agentId: 'agent-b', taskId: 'child', input: 'child', status: 'queued', dependencies: [{ agentId: 'agent-a', taskId: 'completed-root' }] });
  await store.createTask({ agentId: 'agent-c', taskId: 'failed-root', input: 'failed', status: 'failed' });
  await store.createTask({ agentId: 'agent-d', taskId: 'blocked-child', input: 'blocked', status: 'queued', dependencies: [{ agentId: 'agent-c', taskId: 'failed-root' }] });
  await store.createTask({ agentId: 'agent-e', taskId: 'missing-child', input: 'missing', status: 'queued', dependencies: [{ agentId: 'agent-a', taskId: 'missing' }] });
  assert.deepEqual((await store.listRunnableTasks()).map((task) => task.taskId), ['child']);
  assert.equal((await store.getTask('agent-c', 'failed-root')).status, 'failed');
  assert.equal((await store.getTask('agent-d', 'blocked-child')).status, 'queued');
});

test('separate processes cannot exceed a shared worker lease capacity', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'grokbot-lease-processes-'));
  const store = createSqliteAgentStore({ dataDir: dir });
  t.after(async () => { await store.close(); await fs.rm(dir, { recursive: true, force: true }); });
  await store.createTask({ agentId: 'worker-a', taskId: 'task-a', input: 'A', status: 'running' });
  await store.createTask({ agentId: 'worker-b', taskId: 'task-b', input: 'B', status: 'running' });
  const moduleUrl = new URL('../src/sqlite-agent-store.mjs', import.meta.url).href;
  const script = `
    import { createSqliteAgentStore } from ${JSON.stringify(moduleUrl)};
    const [dir, agentId, taskId, owner] = process.argv.slice(1);
    const store = createSqliteAgentStore({ dataDir: dir, busyTimeoutMs: 10000 });
    try { const lease = await store.claimTaskLease({ agentId, taskId, ownerId: owner, maxGlobal: 1, leaseMs: 10000 }); process.stdout.write(JSON.stringify(lease)); }
    finally { await store.close(); }
  `;
  const claim = (agentId, taskId, owner) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script, dir, agentId, taskId, owner], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    child.stdout.on('data', (chunk) => out += chunk);
    child.stderr.on('data', (chunk) => err += chunk);
    child.once('error', reject);
    child.once('close', (code) => code === 0 ? resolve(JSON.parse(out)) : reject(new Error(err)));
  });
  const results = await Promise.all([claim('worker-a', 'task-a', 'proc-a'), claim('worker-b', 'task-b', 'proc-b')]);
  assert.equal(results.filter((result) => result.acquired).length, 1);
  assert.equal(results.filter((result) => !result.acquired && result.reason === 'global-capacity').length, 1);
});


test('separate processes cannot claim and execute the same task simultaneously', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'grokbot-same-task-processes-'));
  const store = createSqliteAgentStore({ dataDir: dir });
  t.after(async () => { await store.close(); await fs.rm(dir, { recursive: true, force: true }); });
  await store.createTask({ agentId: 'shared-worker', taskId: 'shared-task', input: 'one execution', status: 'running' });
  const moduleUrl = new URL('../src/sqlite-agent-store.mjs', import.meta.url).href;
  const childScript = `
    import { createSqliteAgentStore } from ${JSON.stringify(moduleUrl)};
    const [dataDir, ownerId] = process.argv.slice(1);
    const childStore = createSqliteAgentStore({ dataDir, busyTimeoutMs: 10000 });
    try {
      const claim = await childStore.claimTaskLease({
        agentId: 'shared-worker', taskId: 'shared-task', ownerId,
        maxPerWorker: 1, maxGlobal: 4, leaseMs: 10000
      });
      process.stdout.write(JSON.stringify(claim));
    } finally { await childStore.close(); }
  `;
  const claim = (ownerId) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', childScript, dir, ownerId], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', (chunk) => stdout += chunk);
    child.stderr.on('data', (chunk) => stderr += chunk);
    child.once('error', reject);
    child.once('close', (code) => code === 0 ? resolve(JSON.parse(stdout)) : reject(new Error(stderr + stdout)));
  });
  const results = await Promise.all([claim('worker-process-a'), claim('worker-process-b')]);
  assert.equal(results.filter((item) => item.acquired).length, 1);
  assert.equal(results.filter((item) => item.reason === 'leased').length, 1);
});


test('worker process exit leaves a recoverable lease that a restarted process can reclaim', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'grokbot-worker-crash-recovery-'));
  let now = 300_000;
  const store = createSqliteAgentStore({ dataDir: dir, clock: () => now });
  t.after(async () => { await store.close(); await fs.rm(dir, { recursive: true, force: true }); });
  await store.createTask({ agentId: 'crash-worker', taskId: 'crash-task', input: 'recover me', status: 'running' });
  const moduleUrl = new URL('../src/sqlite-agent-store.mjs', import.meta.url).href;
  const childScript = `
    import { createSqliteAgentStore } from ${JSON.stringify(moduleUrl)};
    const [dataDir, ownerId, clockValue] = process.argv.slice(1);
    const childStore = createSqliteAgentStore({ dataDir, clock: () => Number(clockValue), busyTimeoutMs: 10000 });
    const lease = await childStore.claimTaskLease({
      agentId: 'crash-worker', taskId: 'crash-task', ownerId, leaseMs: 1000
    });
    await new Promise((resolve) => process.stdout.write(JSON.stringify(lease), resolve));
    process.exit(0); // simulate worker death without releasing its lease
  `;
  const crashedLease = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', childScript, dir, 'crashed-process', String(now)], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', (chunk) => stdout += chunk);
    child.stderr.on('data', (chunk) => stderr += chunk);
    child.once('error', reject);
    child.once('close', (code) => code === 0 ? resolve(JSON.parse(stdout)) : reject(new Error(stderr + stdout)));
  });
  assert.equal(crashedLease.acquired, true);
  now = crashedLease.expiresAt;
  assert.deepEqual(await store.recoverExpiredTaskLeases(), [
    { agentId: 'crash-worker', taskId: 'crash-task', status: 'interrupted' }
  ]);
  await store.scheduleRecoverableTasks({ now, baseDelayMs: 100, maxDelayMs: 1000 });
  now += 100;
  const [retry] = await store.claimDueTaskRetries({ ownerId: 'restarted-process', now });
  assert.equal(retry.taskId, 'crash-task');
  const restartedLease = await store.claimTaskLease({
    agentId: 'crash-worker', taskId: 'crash-task', ownerId: 'restarted-process',
    recoveryOwnerId: 'restarted-process', leaseMs: 5000
  });
  assert.equal(restartedLease.acquired, true);
  assert.equal(restartedLease.fencingToken, crashedLease.fencingToken + 1);
  assert.equal((await store.getTask('crash-worker', 'crash-task')).status, 'retry_claimed');
});

test('unacknowledged message claims survive store restart and are reassigned after expiry', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'grokbot-message-restart-'));
  let now = 400_000;
  let store = createSqliteAgentStore({ dataDir: dir, clock: () => now });
  t.after(async () => { await store.close(); await fs.rm(dir, { recursive: true, force: true }); });
  await store.saveAgentConfig('sender', { name: 'Sender' });
  await store.saveAgentConfig('receiver', { name: 'Receiver' });
  await store.createTask({ agentId: 'sender', taskId: 'restart-message-task', input: 'restart' });
  await store.sendAgentMessage({
    messageId: 'restart-message', senderAgentId: 'sender', recipientAgentId: 'receiver',
    taskId: 'restart-message-task', payload: { kind: 'recoverable' }
  });
  const first = await store.claimAgentMessages('receiver', 'old-process', { leaseMs: 1000 });
  assert.equal(first.length, 1);
  await store.close();
  now = first[0].expiresAt;
  store = createSqliteAgentStore({ dataDir: dir, clock: () => now });
  const reassigned = await store.claimAgentMessages('receiver', 'new-process', { leaseMs: 5000 });
  assert.equal(reassigned.length, 1);
  assert.equal(reassigned[0].messageId, 'restart-message');
  assert.equal(await store.acknowledgeAgentMessage('receiver', 'restart-message', 'new-process'), true);
  assert.deepEqual(await store.receiveAgentMessages('receiver'), []);
});


test('independent recovery processes cannot claim the same due retry', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'grokbot-retry-claim-processes-'));
  let now = 500_000;
  const store = createSqliteAgentStore({ dataDir: dir, clock: () => now });
  t.after(async () => { await store.close(); await fs.rm(dir, { recursive: true, force: true }); });
  await store.createTask({
    agentId: 'worker-a', taskId: 'single-retry', input: 'safe task',
    status: 'failed', attempt: 1, maxAttempts: 2
  });
  await store.scheduleRecoverableTasks({ now, baseDelayMs: 100 });
  now += 100;
  const moduleUrl = new URL('../src/sqlite-agent-store.mjs', import.meta.url).href;
  const script = `
    import { createSqliteAgentStore } from ${JSON.stringify(moduleUrl)};
    const [dataDir, ownerId, clockValue] = process.argv.slice(1);
    const childStore = createSqliteAgentStore({
      dataDir, clock: () => Number(clockValue), busyTimeoutMs: 10000
    });
    try {
      const claimed = await childStore.claimDueTaskRetries({ ownerId, now: Number(clockValue), limit: 1 });
      process.stdout.write(JSON.stringify(claimed.map((task) => task.taskId)));
    } finally { await childStore.close(); }
  `;
  const run = (ownerId) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script, dir, ownerId, String(now)], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', (chunk) => stdout += chunk);
    child.stderr.on('data', (chunk) => stderr += chunk);
    child.once('error', reject);
    child.once('close', (code) => code === 0 ? resolve(JSON.parse(stdout)) : reject(new Error(stderr + stdout)));
  });
  const results = await Promise.all([run('recovery-a'), run('recovery-b')]);
  assert.equal(results.flat().filter((id) => id === 'single-retry').length, 1);
  assert.equal((await store.getTask('worker-a', 'single-retry')).status, 'retry_claimed');
});


test('DAG runs persist scheduler options and reject stale scheduler progress writers', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'grokbot-dag-run-fence-'));
  let now = 800_000;
  const store = createSqliteAgentStore({ dataDir: dir, clock: () => now });
  t.after(async () => { await store.close(); await fs.rm(dir, { recursive: true, force: true }); });
  const graph = [{ agentId: 'agent-a', taskId: 'fenced-node', input: 'node', dependencies: [] }];
  const options = { maxConcurrent: 2, leaseMs: 1000, pollIntervalMs: 200 };
  const created = await store.createDagRun({
    dagRunId: 'dag-fenced-run', graphHash: 'a'.repeat(64), graph, options,
    tasks: [{ ...graph[0], status: 'queued', maxAttempts: 1, autoRecover: false }]
  });
  assert.equal(created.created, true);
  assert.deepEqual(created.run.options, options);
  assert.equal((await store.getTask('agent-a', 'fenced-node')).dagRunId, 'dag-fenced-run');
  const duplicate = await store.createDagRun({
    dagRunId: 'dag-fenced-run', graphHash: 'a'.repeat(64), graph, options,
    tasks: [{ ...graph[0], status: 'queued', maxAttempts: 1, autoRecover: false }]
  });
  assert.equal(duplicate.created, false);
  await assert.rejects(() => store.createDagRun({
    dagRunId: 'dag-fenced-run', graphHash: 'b'.repeat(64), graph, options,
    tasks: [{ ...graph[0], status: 'queued', maxAttempts: 1, autoRecover: false }]
  }), { code: 'DAG_RUN_CONFLICT' });
  const first = await store.claimDagRunLease({ dagRunId: 'dag-fenced-run', ownerId: 'scheduler-a', leaseMs: 1000 });
  assert.equal(first.acquired, true);
  now = first.expiresAt;
  const second = await store.claimDagRunLease({ dagRunId: 'dag-fenced-run', ownerId: 'scheduler-b', leaseMs: 5000 });
  assert.equal(second.acquired, true);
  assert.equal(second.fencingToken, first.fencingToken + 1);
  await assert.rejects(() => store.updateDagRunWithFence('dag-fenced-run', first, {
    status: 'completed', result: { stale: true }
  }), { code: 'STALE_DAG_FENCE' });
  const updated = await store.updateDagRunWithFence('dag-fenced-run', second, {
    status: 'running', progress: { resumed: true }
  });
  assert.deepEqual(updated.progress, { resumed: true });
  await assert.rejects(() => store.updateTaskWithDagLease(
    'dag-fenced-run', first, 'agent-a', 'fenced-node', { status: 'blocked' }
  ), { code: 'STALE_DAG_FENCE' });
  assert.equal((await store.updateTaskWithDagLease(
    'dag-fenced-run', second, 'agent-a', 'fenced-node',
    { status: 'blocked', error: 'dependency failed' }
  )).status, 'blocked');
});

test('independent scheduler processes cannot acquire the same DAG run lease', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'grokbot-dag-process-lease-'));
  const store = createSqliteAgentStore({ dataDir: dir });
  t.after(async () => { await store.close(); await fs.rm(dir, { recursive: true, force: true }); });
  const graph = [{ agentId: 'agent-a', taskId: 'process-node', input: 'node', dependencies: [] }];
  await store.createDagRun({
    dagRunId: 'dag-process-lease', graphHash: 'c'.repeat(64), graph,
    options: { maxConcurrent: 1, leaseMs: 10000, pollIntervalMs: 250 },
    tasks: [{ ...graph[0], status: 'queued', maxAttempts: 1, autoRecover: false }]
  });
  const moduleUrl = new URL('../src/sqlite-agent-store.mjs', import.meta.url).href;
  const script = `
    import { createSqliteAgentStore } from ${JSON.stringify(moduleUrl)};
    const [dataDir, ownerId] = process.argv.slice(1);
    const childStore = createSqliteAgentStore({ dataDir, busyTimeoutMs: 10000 });
    try {
      const claim = await childStore.claimDagRunLease({
        dagRunId: 'dag-process-lease', ownerId, leaseMs: 10000
      });
      process.stdout.write(JSON.stringify(claim));
    } finally { await childStore.close(); }
  `;
  const run = (ownerId) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script, dir, ownerId], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', (chunk) => stdout += chunk);
    child.stderr.on('data', (chunk) => stderr += chunk);
    child.once('error', reject);
    child.once('close', (code) => code === 0 ? resolve(JSON.parse(stdout)) : reject(new Error(stderr + stdout)));
  });
  const claims = await Promise.all([run('scheduler-process-a'), run('scheduler-process-b')]);
  assert.equal(claims.filter((claim) => claim.acquired).length, 1);
  assert.equal(claims.filter((claim) => claim.reason === 'leased').length, 1);
});


test('scheduler lease claims remain exclusive across independent processes and SQLite integrity stays valid', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'grokbot-dag-process-fence-'));
  const store = createSqliteAgentStore({ dataDir: dir });
  t.after(async () => { await store.close(); await fs.rm(dir, { recursive: true, force: true }); });
  const graph = [{ agentId: 'agent-a', taskId: 'process-fence-node', input: 'persist', dependencies: [] }];
  await store.createDagRun({
    dagRunId: 'dag-process-fence',
    graphHash: 'd'.repeat(64),
    graph,
    options: { maxConcurrent: 1, leaseMs: 10_000, pollIntervalMs: 250 },
    tasks: [{ ...graph[0], status: 'queued', attempt: 1, maxAttempts: 1, autoRecover: false }]
  });
  const moduleUrl = new URL('../src/sqlite-agent-store.mjs', import.meta.url).href;
  const script = `
    import { createSqliteAgentStore } from ${JSON.stringify(moduleUrl)};
    const [dataDir, ownerId] = process.argv.slice(1);
    const childStore = createSqliteAgentStore({ dataDir, busyTimeoutMs: 10000 });
    try {
      const lease = await childStore.claimDagRunLease({
        dagRunId: 'dag-process-fence', ownerId, leaseMs: 10000
      });
      process.stdout.write(JSON.stringify(lease));
    } finally { await childStore.close(); }
  `;
  const claim = (ownerId) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script, dir, ownerId], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', (chunk) => stdout += chunk);
    child.stderr.on('data', (chunk) => stderr += chunk);
    child.once('error', reject);
    child.once('close', (code) => code === 0 ? resolve(JSON.parse(stdout)) : reject(new Error(stderr + stdout)));
  });
  const claims = await Promise.all([claim('scheduler-process-a'), claim('scheduler-process-b')]);
  assert.equal(claims.filter((item) => item.acquired).length, 1);
  assert.equal(claims.filter((item) => item.reason === 'leased').length, 1);
  const db = await createSqliteDatabase({ filename: path.join(dir, 'agent-store.sqlite') });
  try {
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM dag_runs').get().count, 1);
  } finally { await db.close(); }
});


test('cancellation and completion races resolve to one terminal task state', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'grokbot-cancel-complete-race-'));
  const store = createSqliteAgentStore({ dataDir: dir });
  t.after(async () => { await store.close(); await fs.rm(dir, { recursive: true, force: true }); });
  await store.createTask({ agentId: 'race-agent', taskId: 'race-task', input: 'race', status: 'running' });
  const lease = await store.claimTaskLease({
    agentId: 'race-agent', taskId: 'race-task', ownerId: 'race-worker', leaseMs: 5000
  });
  const results = await Promise.allSettled([
    store.updateTaskWithFence('race-agent', 'race-task', lease, {
      status: 'completed', output: 'finished', finishedAt: new Date().toISOString()
    }),
    store.requestTaskCancellation('race-agent', 'race-task', 'raced with completion')
  ]);
  const task = await store.getTask('race-agent', 'race-task');
  assert.ok(['completed', 'cancelled'].includes(task.status));
  if (task.status === 'completed') {
    assert.equal(results[0].status, 'fulfilled');
    assert.equal(results[1].status, 'fulfilled');
    assert.equal(results[1].value, false);
    assert.equal(task.output, 'finished');
  } else {
    assert.equal(results[1].status, 'fulfilled');
    assert.equal(results[1].value, true);
    assert.notEqual(results[0].status, 'fulfilled');
    await assert.rejects(
      () => store.appendHistoryWithFence('race-agent', [{ role: 'assistant', content: 'late write' }], lease),
      { code: 'STALE_FENCE' }
    );
  }
});


test('shared task artifacts are versioned, content-addressed, authorized and survive restart', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'grokbot-shared-task-artifacts-'));
  let store = createSqliteAgentStore({ dataDir: dir, maxTaskArtifactBytes: 4 * 1024 * 1024 });
  t.after(async () => { await store.close(); await fs.rm(dir, { recursive: true, force: true }); });
  await store.createTask({ agentId: 'agent-owner', taskId: 'shared-task', input: 'produce a report', status: 'completed' });
  await store.createTask({ agentId: 'agent-attacker', taskId: 'attacker-task', input: 'not the owner' });

  const first = await store.putTaskArtifact('agent-owner', 'shared-task', 'report.txt', 'version one', {
    kind: 'context', mediaType: 'text/plain',
    provenance: { source: 'agent.output', toolId: 'core.echo', apiKey: 'must be redacted' }
  });
  const largePayload = Buffer.alloc(1024 * 1024, 0x41);
  const second = await store.putTaskArtifact('agent-owner', 'shared-task', 'report.txt', largePayload, {
    kind: 'artifact', mediaType: 'application/octet-stream',
    provenance: { source: 'model.output', taskId: 'untrusted-task-id' }
  });
  assert.equal(first.version, 1);
  assert.equal(second.version, 2);
  assert.equal(first.provenance.apiKey, '[REDACTED]');
  assert.equal(first.provenance.createdBy, 'agent-owner');
  assert.equal(second.byteLength, largePayload.length);
  assert.ok(!Object.hasOwn(second, 'content'));

  await assert.rejects(
    () => store.putTaskArtifact('agent-attacker', 'shared-task', 'spoof.txt', 'no'),
    { code: 'TASK_NOT_FOUND' }
  );
  await assert.rejects(
    () => store.listTaskArtifacts('agent-reader', 'agent-owner', 'shared-task'),
    { code: 'ARTIFACT_FORBIDDEN' }
  );
  await assert.rejects(
    () => store.grantTaskContext('agent-attacker', 'shared-task', 'agent-reader'),
    { code: 'TASK_NOT_FOUND' }
  );

  assert.equal(await store.grantTaskContext('agent-owner', 'shared-task', 'agent-reader'), true);
  const context = await store.getTaskContext('agent-reader', 'agent-owner', 'shared-task');
  assert.equal(context.status, 'completed');
  assert.equal(context.input, 'produce a report');
  assert.equal(context.outputAvailableAsArtifact, true);
  assert.deepEqual(context.artifacts.map((artifact) => artifact.version), [2, 1]);
  assert.ok(context.artifacts.every((artifact) => !Object.hasOwn(artifact, 'content')));
  const read = await store.readTaskArtifact('agent-reader', second.artifactId);
  assert.equal(read.byteLength, largePayload.length);
  assert.ok(read.content.equals(largePayload));

  assert.equal(await store.revokeTaskContext('agent-owner', 'shared-task', 'agent-reader'), true);
  await assert.rejects(
    () => store.readTaskArtifact('agent-reader', second.artifactId),
    { code: 'ARTIFACT_FORBIDDEN' }
  );

  await store.close();
  store = createSqliteAgentStore({ dataDir: dir, maxTaskArtifactBytes: 4 * 1024 * 1024 });
  const afterRestart = await store.readTaskArtifact('agent-owner', first.artifactId);
  assert.equal(afterRestart.version, 1);
  assert.equal(afterRestart.content.toString('utf8'), 'version one');
  const blobPath = path.join(dir, 'task-artifacts', first.sha256 + '.blob');
  await fs.writeFile(blobPath, Buffer.from('VERSION TWO'));
  await assert.rejects(
    () => store.readTaskArtifact('agent-owner', first.artifactId),
    { code: 'ARTIFACT_INTEGRITY_ERROR' }
  );
});

test('task artifact bounds and metadata names are enforced before storage', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'grokbot-artifact-bounds-'));
  const store = createSqliteAgentStore({ dataDir: dir, maxTaskArtifactBytes: 1024 });
  t.after(async () => { await store.close(); await fs.rm(dir, { recursive: true, force: true }); });
  await store.createTask({ agentId: 'agent-a', taskId: 'artifact-bounds', input: 'bounds' });
  await assert.rejects(
    () => store.putTaskArtifact('agent-a', 'artifact-bounds', '../escape', 'bad'),
    { code: 'INVALID_ARTIFACT_NAME' }
  );
  await assert.rejects(
    () => store.putTaskArtifact('agent-a', 'artifact-bounds', 'too-large', Buffer.alloc(1025)),
    { code: 'ARTIFACT_TOO_LARGE' }
  );
  await assert.rejects(
    () => store.putTaskArtifact('agent-a', 'artifact-bounds', 'bad-provenance', 'x', {
      provenance: { circular: null, sequenceNumber: 1n }
    }),
    { code: 'INVALID_PROVENANCE' }
  );
});


test('durable messaging rejects spoofed senders, unregistered recipients and foreign task references', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'grokbot-message-authorization-'));
  const store = createSqliteAgentStore({ dataDir: dir });
  t.after(async () => { await store.close(); await fs.rm(dir, { recursive: true, force: true }); });
  await store.saveAgentConfig('registered-a', { name: 'A' });
  await store.saveAgentConfig('registered-b', { name: 'B' });
  await store.saveAgentConfig('registered-c', { name: 'C' });
  await store.createTask({ agentId: 'registered-a', taskId: 'owned-task', input: 'mine' });
  await store.createTask({ agentId: 'registered-c', taskId: 'foreign-task', input: 'not mine' });
  await assert.rejects(() => store.sendAgentMessage({
    messageId: 'unknown-sender', senderAgentId: 'unregistered', recipientAgentId: 'registered-b',
    payload: { text: 'spoof' }
  }), { code: 'MESSAGE_SENDER_UNREGISTERED' });
  await assert.rejects(() => store.sendAgentMessage({
    messageId: 'unknown-recipient', senderAgentId: 'registered-a', recipientAgentId: 'unregistered',
    payload: { text: 'bad destination' }
  }), { code: 'MESSAGE_RECIPIENT_UNREGISTERED' });
  await assert.rejects(() => store.sendAgentMessage({
    messageId: 'foreign-task-ref', senderAgentId: 'registered-a', recipientAgentId: 'registered-b',
    taskId: 'foreign-task', payload: { text: 'reference other task' }
  }), { code: 'MESSAGE_TASK_FORBIDDEN' });
  assert.deepEqual(await store.sendAgentMessage({
    messageId: 'owned-task-ref', senderAgentId: 'registered-a', recipientAgentId: 'registered-b',
    taskId: 'owned-task', payload: { text: 'authorized reference' }
  }), { accepted: true, duplicate: false });
});


test('artifact storage rejects a symlinked directory before changing the target directory permissions', async (t) => {
  const parent = await fs.mkdtemp(path.join(os.tmpdir(), 'grokbot-artifact-symlink-'));
  const root = path.join(parent, 'store');
  const outside = path.join(parent, 'outside');
  await fs.mkdir(root, { mode: 0o700 });
  await fs.mkdir(outside, { mode: 0o755 });
  const outsideModeBefore = (await fs.stat(outside)).mode & 0o777;
  const link = path.join(root, 'task-artifacts');
  try {
    await fs.symlink(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    await fs.rm(parent, { recursive: true, force: true });
    if (['EPERM', 'EACCES', 'ENOTSUP', 'ENOSYS'].includes(error?.code)) {
      t.skip('symlink creation is not available on this runner');
      return;
    }
    throw error;
  }
  const store = createSqliteAgentStore({ dataDir: root });
  t.after(async () => {
    await store.close();
    await fs.rm(parent, { recursive: true, force: true });
  });
  await store.createTask({ agentId: 'artifact-owner', taskId: 'symlink-task', input: 'write artifact' });
  await assert.rejects(
    () => store.putTaskArtifact('artifact-owner', 'symlink-task', 'proof.txt', 'must not write'),
    { code: 'ARTIFACT_STORE_UNSAFE' }
  );
  const outsideModeAfter = (await fs.stat(outside)).mode & 0o777;
  assert.equal(outsideModeAfter, outsideModeBefore);
  assert.equal((await fs.lstat(link)).isSymbolicLink(), true);
  assert.deepEqual(await fs.readdir(outside), []);
});
