import test from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { createToolRegistry } from '../../tool-system/src/registry.mjs';
import { createFilesystemRegistryAdapter } from '../src/filesystem-adapter.mjs';

const TOKEN = 'filesystem-adapter-test-token-more-than-32-characters';

function fakeDesktopAdapter() {
  const calls = [];
  return {
    calls,
    ensureDesktop: async (agentId) => {
      calls.push(agentId);
      return { id: 'desktop-' + agentId, agentId, status: 'running' };
    }
  };
}

function fakeFetch(calls) {
  const workspace = new Map();
  return async (url, init = {}) => {
    calls.push({
      url: String(url),
      method: init.method,
      agent: init.headers?.['x-grokbot-agent'],
      token: init.headers?.authorization,
      body: init.body ? JSON.parse(init.body) : null
    });
    const body = calls.at(-1).body;
    if (String(url).endsWith('/files')) {
      if (body.operation === 'write') {
        workspace.set(calls.at(-1).agent + ':' + body.path, body.content);
        return new Response(JSON.stringify({ ok: true, path: body.path, bytes: Buffer.byteLength(body.content) }), {
          status: 200, headers: { 'content-type': 'application/json' }
        });
      }
      if (body.operation === 'read') {
        const content = workspace.get(calls.at(-1).agent + ':' + body.path) ?? 'hello workspace';
        return new Response(JSON.stringify({
          ok: true, path: body.path, encoding: 'base64',
          content: Buffer.from(content, 'utf8').toString('base64'),
          bytes: Buffer.byteLength(content)
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (body.operation === 'search') {
        return new Response(JSON.stringify({
          ok: true, path: body.path, query: body.query, filesScanned: 1,
          results: [{ path: 'src/main.mjs', line: 3, excerpt: 'registry.invoke()' }],
          truncated: false
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({ ok: true, path: body.path }), {
        status: 200, headers: { 'content-type': 'application/json' }
      });
    }
    return new Response(JSON.stringify({ error: 'not found' }), { status: 404 });
  };
}

function setup() {
  const calls = [];
  const approvals = [];
  const registry = createToolRegistry({
    requestApproval: async (request) => {
      approvals.push(request);
      return { approved: false, inputDigest: request.inputDigest };
    }
  });
  const desktopAdapter = fakeDesktopAdapter();
  const adapter = createFilesystemRegistryAdapter({
    registry,
    desktopAdapter,
    token: TOKEN,
    fetchImpl: fakeFetch(calls)
  });
  return { adapter, registry, calls, approvals, desktopAdapter };
}

test('filesystem tools are default-deny and split read/write permissions per agent', () => {
  const { adapter, registry } = setup();
  adapter.assignAgent('agent-none');
  adapter.assignAgent('agent-read', { allowFilesystemAccess: true });
  adapter.assignAgent('agent-write', { allowFilesystemWrite: true });
  assert.deepEqual(registry.discover('agent-none').map(tool => tool.id), []);
  assert.deepEqual(registry.discover('agent-read').map(tool => tool.id).sort(), [
    'filesystem.list', 'filesystem.read', 'filesystem.search', 'filesystem.stat'
  ]);
  assert.deepEqual(registry.discover('agent-write').map(tool => tool.id).sort(), [
    'filesystem.delete', 'filesystem.list', 'filesystem.mkdir', 'filesystem.read',
    'filesystem.search', 'filesystem.stat', 'filesystem.write'
  ]);
});

test('filesystem reads route only to the requesting agent desktop and decode UTF-8', async () => {
  const { adapter, registry, calls } = setup();
  adapter.assignAgent('agent-a', { allowFilesystemAccess: true });
  const result = await registry.invoke({
    toolId: 'filesystem.read', version: '1.0.0', agentId: 'agent-a',
    input: { path: 'src/main.mjs' }
  });
  assert.equal(result.ok, true);
  assert.equal(result.data.encoding, 'utf-8');
  assert.equal(result.data.content, 'hello workspace');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url.endsWith('/desktops/desktop-agent-a/files'), true);
  assert.equal(calls[0].agent, 'agent-a');
  assert.equal(calls[0].token, 'Bearer ' + TOKEN);
  assert.deepEqual(calls[0].body, { operation: 'read', path: 'src/main.mjs' });
});

test('search and write use bounded operation-specific manager requests', async () => {
  const { adapter, registry, calls } = setup();
  adapter.assignAgent('agent-a', { allowFilesystemWrite: true });
  const search = await registry.invoke({
    toolId: 'filesystem.search', version: '1.0.0', agentId: 'agent-a',
    input: { path: 'src', query: 'registry' }
  });
  assert.equal(search.ok, true);
  assert.equal(search.data.results[0].line, 3);

  const write = await registry.invoke({
    toolId: 'filesystem.write', version: '1.0.0', agentId: 'agent-a',
    input: { path: 'src/new.mjs', content: 'export const ready = true;' }
  });
  assert.equal(write.ok, true);
  assert.deepEqual(calls[1].body, { operation: 'write', path: 'src/new.mjs', content: 'export const ready = true;' });
});

test('workspace traversal is rejected before making an HTTP request', async () => {
  const { adapter, registry, calls } = setup();
  adapter.assignAgent('agent-a', { allowFilesystemAccess: true });
  const result = await registry.invoke({
    toolId: 'filesystem.read', version: '1.0.0', agentId: 'agent-a',
    input: { path: '../outside.txt' }
  });
  assert.equal(result.ok, false);
  assert.equal(calls.length, 0);
});

test('unassigned filesystem access is denied before reaching the manager', async () => {
  const { adapter, registry, calls } = setup();
  adapter.assignAgent('agent-a');
  const result = await registry.invoke({
    toolId: 'filesystem.read', version: '1.0.0', agentId: 'agent-a',
    input: { path: 'notes.txt' }
  });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'TOOL_UNAUTHORIZED');
  assert.equal(calls.length, 0);
});

test('filesystem delete requires exact central approval before the manager is called', async () => {
  const { adapter, registry, approvals, calls } = setup();
  adapter.assignAgent('agent-a', { allowFilesystemWrite: true });
  const result = await registry.invoke({
    toolId: 'filesystem.delete', version: '1.0.0', agentId: 'agent-a',
    input: { path: 'tmp/old.txt' }
  });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'TOOL_APPROVAL_DENIED');
  assert.equal(approvals.length, 1);
  assert.equal(calls.length, 0);
});
