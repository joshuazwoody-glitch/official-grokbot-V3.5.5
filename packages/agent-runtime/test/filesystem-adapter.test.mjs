import test from 'node:test';
import assert from 'node:assert/strict';
import { createToolRegistry } from '../../tool-system/src/registry.mjs';
import { createFilesystemRegistryAdapter } from '../src/filesystem-adapter.mjs';

const TOKEN = 'filesystem-adapter-token-with-more-than-thirty-two-chars';

function fakeDesktopAdapter() {
  const calls = [];
  return {
    calls,
    ensureDesktop: async (agentId) => { calls.push(agentId); return { agentId }; }
  };
}

function fakeFetch(calls) {
  return async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method, agent: init.headers?.['x-grokbot-agent'], token: init.headers?.authorization, body: init.body ? JSON.parse(init.body) : null });
    if (String(url).endsWith('/desktops')) {
      return new Response(JSON.stringify({
        desktops: [
          { id: 'desktop-a', agentId: 'agent-a' },
          { id: 'desktop-b', agentId: 'agent-b' }
        ]
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ ok: true, operation: calls.at(-1).body.operation, path: calls.at(-1).body.path, content: 'aGVsbG8=' }), {
      status: 200, headers: { 'content-type': 'application/json' }
    });
  };
}

test('registers read tools by default and write/delete only by opt-in grant', () => {
  const registry = createToolRegistry();
  const desktopAdapter = fakeDesktopAdapter();
  const adapter = createFilesystemRegistryAdapter({
    registry, desktopAdapter, token: TOKEN, fetchImpl: fakeFetch([])
  });
  adapter.assignAgent('agent-a');
  adapter.assignAgent('agent-b', { allowFilesystemWrite: true });
  assert.deepEqual(registry.discover('agent-a').map(x => x.id).sort(), [
    'filesystem.list', 'filesystem.read', 'filesystem.stat'
  ]);
  assert.deepEqual(registry.discover('agent-b').map(x => x.id).sort(), [
    'filesystem.delete', 'filesystem.list', 'filesystem.mkdir',
    'filesystem.read', 'filesystem.stat', 'filesystem.write'
  ]);
});

test('filesystem reads are routed only to the requesting agent desktop', async () => {
  const registry = createToolRegistry();
  const desktopAdapter = fakeDesktopAdapter();
  const calls = [];
  const adapter = createFilesystemRegistryAdapter({
    registry, desktopAdapter, token: TOKEN, fetchImpl: fakeFetch(calls)
  });
  adapter.assignAgent('agent-a');
  const result = await registry.invoke({
    toolId: 'filesystem.read', version: '1.0.0', agentId: 'agent-a',
    input: { path: 'notes/today.txt' }
  });
  assert.equal(result.ok, true);
  const action = calls.find(x => x.method === 'POST');
  assert.equal(action.url.endsWith('/desktops/desktop-a/files'), true);
  assert.equal(action.agent, 'agent-a');
  assert.equal(action.token, 'Bearer ' + TOKEN);
  assert.equal(action.body.operation, 'read');
});

test('write and delete operations require human approval even when assigned', async () => {
  const approvals = [];
  const registry = createToolRegistry({
    requestApproval: async request => {
      approvals.push(request);
      return { approved: false, inputDigest: request.inputDigest };
    }
  });
  const calls = [];
  const adapter = createFilesystemRegistryAdapter({
    registry, desktopAdapter: fakeDesktopAdapter(), token: TOKEN, fetchImpl: fakeFetch(calls)
  });
  adapter.assignAgent('agent-a', { allowFilesystemWrite: true });
  const result = await registry.invoke({
    toolId: 'filesystem.write', version: '1.0.0', agentId: 'agent-a',
    input: { path: 'notes/today.txt', content: 'hello' }
  });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'TOOL_APPROVAL_DENIED');
  assert.equal(approvals.length, 1);
  assert.equal(calls.filter(x => x.method === 'POST').length, 0);
});

test('unassigned filesystem writes never reach the desktop manager', async () => {
  const registry = createToolRegistry();
  const calls = [];
  const adapter = createFilesystemRegistryAdapter({
    registry, desktopAdapter: fakeDesktopAdapter(), token: TOKEN, fetchImpl: fakeFetch(calls)
  });
  adapter.assignAgent('agent-a');
  const result = await registry.invoke({
    toolId: 'filesystem.write', version: '1.0.0', agentId: 'agent-a',
    input: { path: 'escape.txt', content: 'nope' }
  });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'TOOL_UNAUTHORIZED');
  assert.equal(calls.length, 0);
});

test('rejects a non-loopback manager endpoint', () => {
  const registry = createToolRegistry();
  assert.throws(() => createFilesystemRegistryAdapter({
    registry, desktopAdapter: fakeDesktopAdapter(), token: TOKEN,
    managerUrl: 'http://10.0.0.2:8890'
  }), /loopback/);
});
