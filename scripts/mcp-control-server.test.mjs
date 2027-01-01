import test from 'node:test';
import assert from 'node:assert/strict';
import { createMcpControlServer } from './mcp-control-server.mjs';

const TOKEN = 'grokbot-test-token-with-more-than-32-characters';

function fakeFetch(payload, calls = []) {
  return async (url, init) => {
    calls.push({ url: String(url), init });
    return new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } });
  };
}

test('MCP server exposes only bounded read-only control tools', async () => {
  const server = createMcpControlServer({ token: TOKEN, fetchImpl: fakeFetch({ agents: [] }) });
  const result = await server.handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.equal(result.result.tools.length, 6);
  assert.ok(result.result.tools.every((tool) => tool.annotations.readOnlyHint === true));
  assert.ok(!result.result.tools.some((tool) => /approval|delete|credential|desktop|invoke|delegate/i.test(tool.name)));
});

test('agent listing projects safe fields and never returns private config values', async () => {
  const calls = [];
  const server = createMcpControlServer({
    token: TOKEN,
    fetchImpl: fakeFetch({ agents: [{ agentId: 'alpha', status: 'idle', config: {
      name: 'Alpha', role: 'researcher', model: 'ollama/qwen3:4b', environment: { API_KEY: 'never-return-this' }
    } }] }, calls)
  });
  const result = await server.handle({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_agents', arguments: {} } });
  const value = JSON.parse(result.result.content[0].text);
  assert.deepEqual(value.agents[0], {
    agentId: 'alpha', name: 'Alpha', role: 'researcher', model: 'ollama/qwen3:4b', status: 'idle'
  });
  assert.equal(JSON.stringify(result).includes('never-return-this'), false);
  assert.equal(calls[0].init.headers.authorization, 'Bearer ' + TOKEN);
});

test('agent and task identifiers are validated before any request', async () => {
  let called = false;
  const server = createMcpControlServer({ token: TOKEN, fetchImpl: async () => { called = true; throw new Error('unexpected'); } });
  const result = await server.handle({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: {
    name: 'get_task', arguments: { agentId: '../other', taskId: 'task-1' }
  } });
  assert.equal(result.result.isError, true);
  assert.equal(called, false);
  const wrongType = await server.handle({ jsonrpc: '2.0', id: 30, method: 'tools/call', params: {
    name: 'get_agent_tasks', arguments: { agentId: 123 }
  } });
  assert.equal(wrongType.result.isError, true);
});

test('remote and non-loopback runtime URLs are rejected', () => {
  assert.throws(() => createMcpControlServer({ token: TOKEN, baseUrl: 'http://192.0.2.10:8891' }), /loopback/);
  assert.throws(() => createMcpControlServer({ token: TOKEN, baseUrl: 'https://example.com' }), /loopback/);
  assert.throws(() => createMcpControlServer({ token: 'short' }), /32 characters/);
});

test('runtime errors do not reveal credentials', async () => {
  const server = createMcpControlServer({ token: TOKEN, fetchImpl: async () => new Response('secret response', { status: 403 }) });
  const result = await server.handle({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'list_agents', arguments: {} } });
  assert.equal(result.result.isError, true);
  assert.equal(result.result.content[0].text.includes(TOKEN), false);
  assert.match(result.result.content[0].text, /HTTP 403/);
});

test('initialization and notifications follow JSON-RPC behavior', async () => {
  const server = createMcpControlServer({ token: TOKEN, fetchImpl: fakeFetch({}) });
  const init = await server.handle({ jsonrpc: '2.0', id: 'init', method: 'initialize', params: {} });
  assert.equal(init.result.serverInfo.name, 'grokbot-control');
  assert.equal(await server.handle({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
});
