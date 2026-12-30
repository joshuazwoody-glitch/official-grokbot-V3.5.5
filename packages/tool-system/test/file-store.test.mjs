import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createFileToolStore } from '../src/file-store.mjs';

const TRACE = '10000000-0000-4000-8000-000000000001';

test('persists task-linked audit and result records across store instances', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'grokbot-tool-store-'));
  try {
    const first = createFileToolStore({ dataDir: dir });
    await first.onAudit({
      traceId: TRACE, toolId: 'core.echo', version: '1.0.0',
      agentId: 'agent-a', taskId: 'task-1', inputDigest: 'abc',
      ok: true, durationMs: 4
    });
    await first.onResult({
      traceId: TRACE, toolId: 'core.echo', toolVersion: '1.0.0',
      agentId: 'agent-a', taskId: 'task-1', ok: true,
      data: { message: 'hello' }, metadata: { durationMs: 4 }
    });

    const reopened = createFileToolStore({ dataDir: dir });
    const results = await reopened.listResults('agent-a', { taskId: 'task-1' });
    assert.equal(results.length, 1);
    assert.equal(results[0].data.message, 'hello');
    assert.equal((await reopened.listAudit('agent-a')).length, 1);
    assert.equal(await reopened.getResult('agent-b', TRACE), null);
    assert.equal(await reopened.readArtifact('agent-b', TRACE), null);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('redacts sensitive keys and moves large result data to an agent-scoped artifact', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'grokbot-tool-artifact-'));
  try {
    const store = createFileToolStore({ dataDir: dir, maxInlineBytes: 256, maxArtifactBytes: 4096 });
    await store.onResult({
      traceId: TRACE, toolId: 'filesystem.read', toolVersion: '1.0.0',
      agentId: 'agent-a', taskId: 'task-big', ok: true,
      data: { content: 'x'.repeat(600), apiToken: 'not-to-store' },
      metadata: { outputBytes: 620 }
    });
    const stored = await store.getResult('agent-a', TRACE);
    assert.equal(stored.data, undefined);
    assert.equal(stored.artifact.id, TRACE);
    const payload = await store.readArtifact('agent-a', TRACE);
    assert.equal(payload.content.length, 600);
    assert.equal(payload.apiToken, '[REDACTED]');
    assert.equal(await store.readArtifact('agent-b', TRACE), null);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('serializes concurrent writes into valid JSONL records', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'grokbot-tool-concurrent-'));
  try {
    const store = createFileToolStore({ dataDir: dir });
    await Promise.all(Array.from({ length: 24 }, (_, index) => store.onAudit({
      traceId: TRACE, toolId: 'core.test', agentId: 'agent-a',
      taskId: 'task-concurrent', inputDigest: String(index), ok: true,
      startedAt: new Date().toISOString()
    })));
    const events = await store.listAudit('agent-a', { limit: 100 });
    assert.equal(events.length, 24);
    assert.equal(new Set(events.map((event) => event.event.inputDigest)).size, 24);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
