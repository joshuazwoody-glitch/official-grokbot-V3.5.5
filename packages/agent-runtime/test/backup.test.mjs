import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSqliteAgentStore } from '../src/sqlite-agent-store.mjs';
import { createFileToolStore } from '../../tool-system/src/file-store.mjs';
import {
  backupDirectory, verifyBackup, restoreBackup, recoverIncompleteBackups
} from '../src/backup.mjs';

const TRACE = '20000000-0000-4000-8000-000000000002';

test('offline backup and clean restore preserve SQLite agents, history, tasks, messages, DAGs, and artifacts', async (t) => {
  const parent = await fs.mkdtemp(path.join(os.tmpdir(), 'grokbot-backup-restore-'));
  const source = path.join(parent, 'live-data');
  const backup = path.join(parent, 'backup-2027-01-01');
  const restored = path.join(parent, 'restored-data');
  await fs.mkdir(source);
  const store = createSqliteAgentStore({ dataDir: path.join(source, 'agents') });
  const toolStore = createFileToolStore({
    dataDir: path.join(source, 'tool-executions'),
    maxInlineBytes: 128, maxArtifactBytes: 4096
  });
  t.after(async () => {
    await store.close().catch(() => {});
    await fs.rm(parent, { recursive: true, force: true });
  });

  await store.saveAgentConfig('agent-a', { name: 'Coordinator', model: 'local-model' });
  await store.saveAgentConfig('agent-b', { name: 'Specialist', model: 'local-model' });
  await store.createTask({ agentId: 'agent-a', taskId: 'main-task', input: 'Build a result', status: 'completed' });
  await store.appendHistory('agent-a', [
    { role: 'user', content: 'Build a result' },
    { role: 'assistant', content: 'The result is ready.' }
  ]);
  await store.sendAgentMessage({
    messageId: 'backup-message', senderAgentId: 'agent-a', recipientAgentId: 'agent-b',
    taskId: 'main-task', payload: { kind: 'handoff', note: 'Review the artifact' }
  });
  const graph = [{ agentId: 'agent-b', taskId: 'dag-node', input: 'Review the output', dependencies: [] }];
  await store.createDagRun({
    dagRunId: 'backup-dag', graphHash: 'a'.repeat(64), graph,
    options: { maxConcurrent: 1, leaseMs: 30000, pollIntervalMs: 250 },
    tasks: [{ ...graph[0], status: 'queued', attempt: 1, maxAttempts: 1, autoRecover: false }]
  });
  const taskArtifact = await store.putTaskArtifact(
    'agent-a', 'main-task', 'final-report.txt', 'Persist this report.',
    { kind: 'artifact', mediaType: 'text/plain', provenance: { producer: 'coordinator' } }
  );
  await toolStore.onAudit({
    traceId: TRACE, agentId: 'agent-a', taskId: 'main-task',
    toolId: 'filesystem.read', version: '1.0.0', ok: true, inputDigest: 'digest'
  });
  await toolStore.onResult({
    traceId: TRACE, agentId: 'agent-a', taskId: 'main-task',
    toolId: 'filesystem.read', version: '1.0.0', ok: true,
    data: { output: 'large tool result '.repeat(80) },
    metadata: { startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(), durationMs: 1 }
  });
  await store.close();

  const made = await backupDirectory(source, backup);
  assert.equal(made.ok, true);
  assert.ok(made.fileCount >= 5);
  assert.deepEqual(made.sqliteDatabases, ['agents/agent-store.sqlite']);
  const verified = await verifyBackup(backup);
  assert.equal(verified.ok, true);
  assert.equal(verified.sqliteDatabases.length, 1);

  const restoredResult = await restoreBackup(backup, restored);
  assert.equal(restoredResult.ok, true);
  const restoredStore = createSqliteAgentStore({ dataDir: path.join(restored, 'agents') });
  const restoredTools = createFileToolStore({
    dataDir: path.join(restored, 'tool-executions'),
    maxInlineBytes: 128, maxArtifactBytes: 4096
  });
  try {
    assert.deepEqual(await restoredStore.listAgents(), [
      { agentId: 'agent-a', config: { name: 'Coordinator', model: 'local-model' } },
      { agentId: 'agent-b', config: { name: 'Specialist', model: 'local-model' } }
    ]);
    assert.equal((await restoredStore.getTask('agent-a', 'main-task')).status, 'completed');
    assert.equal((await restoredStore.loadHistory('agent-a')).length, 2);
    assert.equal((await restoredStore.receiveAgentMessages('agent-b'))[0].messageId, 'backup-message');
    assert.equal((await restoredStore.getDagRun('backup-dag')).status, 'pending');
    const restoredArtifact = await restoredStore.readTaskArtifact('agent-a', taskArtifact.artifactId);
    assert.equal(restoredArtifact.content.toString('utf8'), 'Persist this report.');
    const toolResult = await restoredTools.getResult('agent-a', TRACE);
    assert.equal(toolResult.artifact.id, TRACE);
    assert.match((await restoredTools.readArtifact('agent-a', TRACE)).output, /large tool result/);
  } finally {
    await restoredStore.close();
  }
});

test('backup verification detects modified files and refuses incomplete backup directories', async (t) => {
  const parent = await fs.mkdtemp(path.join(os.tmpdir(), 'grokbot-backup-verify-'));
  const source = path.join(parent, 'source');
  const backup = path.join(parent, 'backup');
  const partial = path.join(parent, 'backup.partial-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
  await fs.mkdir(source);
  await fs.writeFile(path.join(source, 'settings.json'), '{"mode":"local"}');
  t.after(async () => { await fs.rm(parent, { recursive: true, force: true }); });

  await backupDirectory(source, backup);
  await fs.writeFile(path.join(backup, 'data', 'settings.json'), '{"mode":"changed"}');
  await assert.rejects(() => verifyBackup(backup), { code: 'BACKUP_INTEGRITY_ERROR' });

  await fs.mkdir(path.join(partial, 'data'), { recursive: true });
  await fs.writeFile(path.join(partial, 'data', 'settings.json'), '{"mode":"partial"}');
  await assert.rejects(() => verifyBackup(partial), { code: 'BACKUP_MANIFEST_MISSING' });
  await assert.rejects(() => restoreBackup(partial, path.join(parent, 'invalid-restore')), {
    code: 'BACKUP_MANIFEST_MISSING'
  });
  const recovery = await recoverIncompleteBackups(parent);
  assert.equal(recovery.recovered.length, 0);
  assert.equal(recovery.incomplete.length, 1);
  assert.equal(recovery.incomplete[0].status, 'incomplete');
});

test('interrupted publication can recover a complete backup and unsafe source links are rejected', async (t) => {
  const parent = await fs.mkdtemp(path.join(os.tmpdir(), 'grokbot-backup-recovery-'));
  const source = path.join(parent, 'source');
  const destination = path.join(parent, 'snapshot');
  await fs.mkdir(source);
  await fs.writeFile(path.join(source, 'config.json'), '{"safe":true}');
  t.after(async () => { await fs.rm(parent, { recursive: true, force: true }); });

  await backupDirectory(source, destination);
  const partial = destination + '.partial-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  await fs.rename(destination, partial);
  const recovery = await recoverIncompleteBackups(parent);
  assert.deepEqual(recovery.recovered, [{ backupDirectory: destination, status: 'recovered' }]);
  assert.equal((await verifyBackup(destination)).ok, true);

  const outside = path.join(parent, 'outside.txt');
  await fs.writeFile(outside, 'do not include');
  try {
    await fs.symlink(outside, path.join(source, 'linked-secret.txt'), 'file');
  } catch (error) {
    if (['EPERM', 'EACCES', 'ENOTSUP', 'ENOSYS'].includes(error?.code)) {
      t.skip('symlink creation is not available on this runner');
      return;
    }
    throw error;
  }
  await assert.rejects(
    () => backupDirectory(source, path.join(parent, 'must-not-exist')),
    { code: 'BACKUP_SOURCE_UNSAFE' }
  );
  await assert.rejects(() => fs.lstat(path.join(parent, 'must-not-exist')), { code: 'ENOENT' });
});


test('refuses to snapshot a live SQLite database with WAL sidecars', async (t) => {
  const parent = await fs.mkdtemp(path.join(os.tmpdir(), 'grokbot-backup-live-sqlite-'));
  const source = path.join(parent, 'live');
  const backup = path.join(parent, 'backup');
  const store = createSqliteAgentStore({ dataDir: path.join(source, 'agents') });
  t.after(async () => { await store.close().catch(() => {}); await fs.rm(parent, { recursive: true, force: true }); });
  await store.saveAgentConfig('agent-a', { name: 'A' });
  await assert.rejects(() => backupDirectory(source, backup), { code: 'BACKUP_DATABASE_BUSY' });
  await store.close();
  const result = await backupDirectory(source, backup);
  assert.equal(result.ok, true);
  assert.equal((await verifyBackup(backup)).ok, true);
});

test('backup rejects a missing SQLite-referenced task artifact before publishing', async (t) => {
  const parent = await fs.mkdtemp(path.join(os.tmpdir(), 'grokbot-backup-missing-artifact-'));
  const source = path.join(parent, 'live');
  const backup = path.join(parent, 'backup');
  const store = createSqliteAgentStore({ dataDir: path.join(source, 'agents') });
  t.after(async () => { await store.close().catch(() => {}); await fs.rm(parent, { recursive: true, force: true }); });
  await store.createTask({ agentId: 'agent-a', taskId: 'artifact-task', input: 'verify artifact' });
  const artifact = await store.putTaskArtifact('agent-a', 'artifact-task', 'proof.txt', 'required bytes', { mediaType: 'text/plain' });
  await store.close();
  const blob = path.join(source, 'agents', 'task-artifacts', artifact.sha256 + '.blob');
  await fs.rm(blob);
  await assert.rejects(() => backupDirectory(source, backup), { code: 'BACKUP_ARTIFACT_MISSING' });
  await assert.rejects(() => fs.lstat(backup), { code: 'ENOENT' });
});


test('backup, verification, and restore reject hard-linked files outside the selected data tree', async (t) => {
  const parent = await fs.mkdtemp(path.join(os.tmpdir(), 'grokbot-backup-hardlink-'));
  const source = path.join(parent, 'source');
  const backup = path.join(parent, 'backup');
  const restored = path.join(parent, 'restored');
  const outside = path.join(parent, 'outside-secret.txt');
  await fs.mkdir(source);
  await fs.writeFile(outside, 'private external bytes');
  t.after(async () => { await fs.rm(parent, { recursive: true, force: true }); });

  try {
    await fs.link(outside, path.join(source, 'linked-secret.txt'));
  } catch (error) {
    if (['EPERM', 'EACCES', 'ENOTSUP', 'ENOSYS', 'EMLINK'].includes(error?.code)) {
      t.skip('hard-link creation is not available on this runner');
      return;
    }
    throw error;
  }
  await assert.rejects(
    () => backupDirectory(source, backup),
    { code: 'BACKUP_SOURCE_UNSAFE' }
  );
  await assert.rejects(() => fs.lstat(backup), { code: 'ENOENT' });

  await fs.rm(path.join(source, 'linked-secret.txt'));
  await fs.writeFile(path.join(source, 'settings.json'), '{"safe":true}');
  await backupDirectory(source, backup);

  await fs.rm(path.join(backup, 'data', 'settings.json'));
  await fs.link(outside, path.join(backup, 'data', 'settings.json'));
  await assert.rejects(() => verifyBackup(backup), { code: 'BACKUP_SOURCE_UNSAFE' });
  await assert.rejects(() => restoreBackup(backup, restored), { code: 'BACKUP_SOURCE_UNSAFE' });
  await assert.rejects(() => fs.lstat(restored), { code: 'ENOENT' });
});

test('backup verification and restore detect permission-mode changes on POSIX', async (t) => {
  if (process.platform === 'win32') {
    t.skip('Windows ACL and POSIX mode bits have different semantics');
    return;
  }
  const parent = await fs.mkdtemp(path.join(os.tmpdir(), 'grokbot-backup-mode-'));
  const source = path.join(parent, 'source');
  const backup = path.join(parent, 'backup');
  const restored = path.join(parent, 'restored');
  await fs.mkdir(source, { mode: 0o700 });
  await fs.writeFile(path.join(source, 'settings.json'), '{"mode":"private"}', { mode: 0o600 });
  t.after(async () => { await fs.rm(parent, { recursive: true, force: true }); });

  await backupDirectory(source, backup);
  const protectedFile = path.join(backup, 'data', 'settings.json');
  await fs.chmod(protectedFile, 0o644);
  await assert.rejects(() => verifyBackup(backup), { code: 'BACKUP_INTEGRITY_ERROR' });
  await assert.rejects(() => restoreBackup(backup, restored), { code: 'BACKUP_INTEGRITY_ERROR' });
  await assert.rejects(() => fs.lstat(restored), { code: 'ENOENT' });
});


test('backup destination containment resolves symlinked parent directories', async (t) => {
  const parent = await fs.mkdtemp(path.join(os.tmpdir(), 'grokbot-backup-parent-alias-'));
  const realRoot = path.join(parent, 'real-root');
  const source = path.join(realRoot, 'data');
  const aliasRoot = path.join(parent, 'alias-root');
  const destination = path.join(source, 'snapshot');
  await fs.mkdir(source, { recursive: true });
  try {
    await fs.symlink(realRoot, aliasRoot, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    await fs.rm(parent, { recursive: true, force: true });
    if (['EPERM', 'EACCES', 'ENOTSUP', 'ENOSYS'].includes(error?.code)) {
      t.skip('directory symlink/junction creation is not available on this runner');
      return;
    }
    throw error;
  }
  t.after(async () => { await fs.rm(parent, { recursive: true, force: true }); });

  await assert.rejects(
    () => backupDirectory(path.join(aliasRoot, 'data'), destination),
    { code: 'BACKUP_DESTINATION_INVALID' }
  );
  await assert.rejects(() => fs.lstat(destination), { code: 'ENOENT' });
});

test('restore target containment resolves symlinked parent directories', async (t) => {
  const parent = await fs.mkdtemp(path.join(os.tmpdir(), 'grokbot-restore-parent-alias-'));
  const source = path.join(parent, 'source');
  const backupRoot = path.join(parent, 'backup-root');
  const backup = path.join(backupRoot, 'snapshot');
  const aliasRoot = path.join(parent, 'backup-alias');
  await fs.mkdir(source);
  await fs.mkdir(backupRoot);
  await fs.writeFile(path.join(source, 'settings.json'), '{"restore":true}');
  await backupDirectory(source, backup);
  try {
    await fs.symlink(backupRoot, aliasRoot, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    await fs.rm(parent, { recursive: true, force: true });
    if (['EPERM', 'EACCES', 'ENOTSUP', 'ENOSYS'].includes(error?.code)) {
      t.skip('directory symlink/junction creation is not available on this runner');
      return;
    }
    throw error;
  }
  t.after(async () => { await fs.rm(parent, { recursive: true, force: true }); });
  const targetAlias = path.join(aliasRoot, 'snapshot', 'data', 'nested-restore');
  await assert.rejects(
    () => restoreBackup(backup, targetAlias),
    { code: 'RESTORE_TARGET_INVALID' }
  );
  await assert.rejects(() => fs.lstat(path.join(backup, 'data', 'nested-restore')), { code: 'ENOENT' });
});


test('backup and restore create missing nested parent directories safely', async (t) => {
  const parent = await fs.mkdtemp(path.join(os.tmpdir(), 'grokbot-backup-nested-parent-'));
  const source = path.join(parent, 'source');
  const backup = path.join(parent, 'new-backup-root', 'nested', 'snapshot');
  const restored = path.join(parent, 'new-restore-root', 'nested', 'data');
  await fs.mkdir(source);
  await fs.writeFile(path.join(source, 'settings.json'), '{"nested":true}');
  t.after(async () => { await fs.rm(parent, { recursive: true, force: true }); });

  const created = await backupDirectory(source, backup);
  assert.equal(created.ok, true);
  assert.equal((await verifyBackup(backup)).ok, true);
  const result = await restoreBackup(backup, restored);
  assert.equal(result.ok, true);
  assert.equal(await fs.readFile(path.join(restored, 'settings.json'), 'utf8'), '{"nested":true}');
});
