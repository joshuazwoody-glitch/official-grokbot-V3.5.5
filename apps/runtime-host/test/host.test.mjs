import test from 'node:test';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import { createRuntimeHost } from '../src/index.mjs';

const TOKEN = 'runtime-host-test-token-with-more-than-32-characters';

function fakeSystem() {
  const agents = [];
  const approvals = [];
  return {
    agents, approvals,
    listAgents: async () => agents,
    registerAgent: async (agentId, config) => {
      const value = { agentId, config, assignedTools: [], discoveredTools: [] };
      agents.push(value);
      return value;
    },
    discoverTools: (agentId) => [{ id: 'desktop.screenshot', version: '1.0.0', name: 'Screenshot', permissions: { level: 'read-only' } }],
    invokeTool: async (agentId, toolId, input, options = {}) => ({
      ok: true, data: { agentId, toolId, input, taskId: options.taskId }
    }),
    assignTool: async (agentId, assignment) => ({ agentId, ...assignment }),
    revokeTool: async (agentId, toolId) => ({ agentId, toolId }),
    reconnectMcpServer: async (serverId, agentId) => ({ serverId, agentId, status: 'connected' }),
    removeMcpServer: async (serverId) => serverId === 'records-server',
    assignTool: async (agentId, assignment) => ({ agentId, ...assignment }),
    revokeTool: async (agentId, toolId) => ({ agentId, toolId }),
    reconnectMcpServer: async (serverId, agentId) => ({ serverId, agentId, status: 'connected' }),
    removeMcpServer: async (serverId) => serverId === 'records-server',
    runTurn: async (request) => ({ ok: true, status: 'completed', output: 'done', ...request }),
    listProviders: () => [{ id: 'ollama', configured: true, local: true, models: [{ id: 'qwen3:8b', capabilities: { tools: true } }] }],
    healthCheckProvider: async (id) => ({ provider: id, ok: id === 'ollama', status: id === 'ollama' ? 'healthy' : 'unreachable' }),
    resolveProviderModel: (value) => {
      if (value !== 'ollama/qwen3:8b') throw new Error('Unknown provider model');
      return { provider: 'ollama', id: 'qwen3:8b', capabilities: { tools: true } };
    },
    listTasks: async () => [],
    listAllTasks: async ({ limit } = {}) => [{ agentId: 'agent-a', taskId: 'task-a', status: 'completed' }].slice(0, limit ?? 200),
    listAgentRoles: () => [{ id: 'coordinator' }, { id: 'developer' }, { id: 'researcher' }],
    reconcileStalledTasks: async () => ({ stalled: [{ agentId: 'agent-a', taskId: 'stale-task' }] }),
    delegateTask: async (agentId, input) => ({
      ok: true, status: 'completed', parentAgentId: agentId, workerAgentId: input.targetAgentId,
      workerTaskId: 'child-task-1', role: input.role, output: 'specialist result'
    }),
    startDelegationTask: async (agentId, input) => ({
      ok: true, status: 'running', parentAgentId: agentId,
      parentTaskId: 'parent-task-async-1', role: input.role,
      targetAgentId: input.targetAgentId
    }),
    cancelDelegation: (agentId, taskId) => agentId === 'quinn' && taskId === 'child-task-1',
    getTask: async () => null,
    listToolResults: async () => [],
    getToolResult: async () => null,
    readToolArtifact: async () => null,
    listMcpServers: () => [],
    connectMcpServer: async (config) => ({ installed: { id: config.id }, agents: [] }),
    listApprovals: () => approvals,
    resolveApproval: (id, decision) => ({ approvalId: id, decision }),
    ensureDesktop: async (agentId) => ({ id: 'desktop-1', agentId, status: 'running' }),
    mcpHealth: async (serverId, agentId) => ({ status: 'connected', serverId, agentId }),
    close: async () => {}
  };
}

async function withHost(t, options = {}) {
  const system = fakeSystem();
  const host = createRuntimeHost({
    token: TOKEN,
    host: '127.0.0.1',
    port: 0,
    system,
    allowedOrigins: ['http://127.0.0.1:3000'],
    ...options
  });
  const address = await host.listen();
  const baseUrl = 'http://127.0.0.1:' + address.port;
  t.after(() => host.close());
  return { host, system, baseUrl };
}

test('health is public; all management API routes require the bearer token', async (t) => {
  const { baseUrl } = await withHost(t);
  assert.equal((await fetch(baseUrl + '/health')).status, 200);
  assert.equal((await fetch(baseUrl + '/agents')).status, 401);
});

test('creates agent and exposes current assigned tools and task history', async (t) => {
  const { baseUrl, system } = await withHost(t);
  const headers = { authorization: 'Bearer ' + TOKEN, 'content-type': 'application/json' };
  const created = await fetch(baseUrl + '/agents', {
    method: 'POST', headers,
    body: JSON.stringify({ agentId: 'agent-a', config: { name: 'Bob' } })
  });
  assert.equal(created.status, 201);
  assert.equal(system.agents[0].agentId, 'agent-a');

  const tools = await fetch(baseUrl + '/agents/agent-a/tools', { headers: { authorization: 'Bearer ' + TOKEN } });
  assert.equal(tools.status, 200);
  assert.equal((await tools.json()).tools[0].id, 'desktop.screenshot');

  const tasks = await fetch(baseUrl + '/agents/agent-a/tasks', { headers: { authorization: 'Bearer ' + TOKEN } });
  assert.equal(tasks.status, 200);
});

test('runs an agent turn and forwards only accepted turn fields', async (t) => {
  const { baseUrl, system } = await withHost(t);
  const headers = { authorization: 'Bearer ' + TOKEN, 'content-type': 'application/json' };
  const response = await fetch(baseUrl + '/agents/agent-a/turn', {
    method: 'POST', headers,
    body: JSON.stringify({ input: 'Look at the desktop.', taskId: 'task-1' })
  });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.result.output, 'done');
  assert.equal(system.agents.length, 0);
});

test('rejects unknown turn properties and untrusted Origins', async (t) => {
  const { baseUrl } = await withHost(t);
  const headers = { authorization: 'Bearer ' + TOKEN, 'content-type': 'application/json' };
  const badTurn = await fetch(baseUrl + '/agents/agent-a/turn', {
    method: 'POST', headers, body: JSON.stringify({ input: 'test', dockerArgs: ['--privileged'] })
  });
  assert.equal(badTurn.status, 400);
  const originDenied = await fetch(baseUrl + '/agents', {
    headers: { authorization: 'Bearer ' + TOKEN, origin: 'https://evil.example' }
  });
  assert.equal(originDenied.status, 403);
});

test('approval endpoint rejects invalid decisions and resolves valid decisions', async (t) => {
  const { baseUrl } = await withHost(t);
  const headers = { authorization: 'Bearer ' + TOKEN, 'content-type': 'application/json' };
  const invalid = await fetch(baseUrl + '/approvals/approval-1', {
    method: 'POST', headers, body: JSON.stringify({ decision: 'always' })
  });
  assert.equal(invalid.status, 400);
  const valid = await fetch(baseUrl + '/approvals/approval-1', {
    method: 'POST', headers, body: JSON.stringify({ decision: 'approve' })
  });
  assert.equal(valid.status, 200);
});

test('agent tool grant and revoke routes call the central system assignment API', async (t) => {
  const { baseUrl, system } = await withHost(t);
  const headers = { authorization: 'Bearer ' + TOKEN, 'content-type': 'application/json' };
  const grant = await fetch(baseUrl + '/agents/agent-a/tools', {
    method: 'POST', headers,
    body: JSON.stringify({ toolId: 'custom.notes.search', scopes: ['notes:read'], maxPermissionLevel: 'read-only' })
  });
  assert.equal(grant.status, 200);
  assert.equal((await grant.json()).assignment.toolId, 'custom.notes.search');

  const revoked = await fetch(baseUrl + '/agents/agent-a/tools/custom.notes.search', {
    method: 'DELETE', headers: { authorization: 'Bearer ' + TOKEN }
  });
  assert.equal(revoked.status, 200);
  assert.equal(system.agents.length, 0);
});

test('MCP reconnect and removal routes call system lifecycle methods', async (t) => {
  const { baseUrl } = await withHost(t);
  const headers = { authorization: 'Bearer ' + TOKEN };
  const reconnect = await fetch(baseUrl + '/mcp/servers/records-server/agents/agent-a/reconnect', {
    method: 'POST', headers
  });
  assert.equal(reconnect.status, 200);
  assert.equal((await reconnect.json()).connection.status, 'connected');

  const removed = await fetch(baseUrl + '/mcp/servers/records-server', {
    method: 'DELETE', headers
  });
  assert.equal(removed.status, 200);
});

test('agent tool grant and revoke routes call the system assignment API', async (t) => {
  const { baseUrl, system } = await withHost(t);
  const headers = { authorization: 'Bearer ' + TOKEN, 'content-type': 'application/json' };
  const grant = await fetch(baseUrl + '/agents/agent-a/tools', {
    method: 'POST', headers,
    body: JSON.stringify({ toolId: 'custom.notes.search', scopes: ['notes:read'], maxPermissionLevel: 'read-only' })
  });
  assert.equal(grant.status, 200);
  assert.equal((await grant.json()).assignment.toolId, 'custom.notes.search');
  const revoked = await fetch(baseUrl + '/agents/agent-a/tools/custom.notes.search', {
    method: 'DELETE', headers: { authorization: 'Bearer ' + TOKEN }
  });
  assert.equal(revoked.status, 200);
  assert.equal(system.agents.length, 0);
});

test('MCP reconnect and removal routes call system lifecycle methods', async (t) => {
  const { baseUrl } = await withHost(t);
  const headers = { authorization: 'Bearer ' + TOKEN };
  const reconnect = await fetch(baseUrl + '/mcp/servers/records-server/agents/agent-a/reconnect', {
    method: 'POST', headers
  });
  assert.equal(reconnect.status, 200);
  assert.equal((await reconnect.json()).connection.status, 'connected');
  const removed = await fetch(baseUrl + '/mcp/servers/records-server', {
    method: 'DELETE', headers
  });
  assert.equal(removed.status, 200);
});


test('role and global task endpoints expose bounded orchestration status behind authentication', async (t) => {
  const { baseUrl } = await withHost(t);
  const headers = { authorization: 'Bearer ' + TOKEN };
  assert.equal((await fetch(baseUrl + '/roles')).status, 401);
  const roles = await fetch(baseUrl + '/roles', { headers });
  assert.equal(roles.status, 200);
  assert.deepEqual((await roles.json()).roles.map((role) => role.id), ['coordinator', 'developer', 'researcher']);

  const tasks = await fetch(baseUrl + '/tasks?limit=10', { headers });
  assert.equal(tasks.status, 200);
  assert.equal((await tasks.json()).tasks[0].taskId, 'task-a');
  assert.equal((await fetch(baseUrl + '/tasks?limit=1001', { headers })).status, 400);

  const reconciled = await fetch(baseUrl + '/tasks/reconcile-stalled', { method: 'POST', headers });
  assert.equal(reconciled.status, 200);
  assert.equal((await reconciled.json()).result.stalled[0].taskId, 'stale-task');
});

test('runtime host delegates and cancels tasks through coordinator-scoped system methods', async (t) => {
  const { baseUrl } = await withHost(t);
  const headers = { authorization: 'Bearer ' + TOKEN, 'content-type': 'application/json' };
  const delegated = await fetch(baseUrl + '/agents/quinn/delegations', {
    method: 'POST', headers,
    body: JSON.stringify({
      role: 'developer', targetAgentId: 'developer-a', task: 'Implement and test a parser'
    })
  });
  assert.equal(delegated.status, 200);
  const result = (await delegated.json()).result;
  assert.equal(result.workerAgentId, 'developer-a');
  assert.equal(result.workerTaskId, 'child-task-1');

  const invalid = await fetch(baseUrl + '/agents/quinn/delegations', {
    method: 'POST', headers,
    body: JSON.stringify({
      role: 'developer', targetAgentId: 'developer-a', task: 'Do work',
      dockerArgs: ['--privileged']
    })
  });
  assert.equal(invalid.status, 400);

  const cancelled = await fetch(baseUrl + '/agents/quinn/delegations/child-task-1/cancel', {
    method: 'POST', headers
  });
  assert.equal(cancelled.status, 200);
  const wrongOwner = await fetch(baseUrl + '/agents/another/delegations/child-task-1/cancel', {
    method: 'POST', headers
  });
  assert.equal(wrongOwner.status, 404);
});


test('provider endpoints are authenticated, redact secrets and expose provider health', async (t) => {
  const { baseUrl } = await withHost(t);
  const headers = { authorization: 'Bearer ' + TOKEN };
  assert.equal((await fetch(baseUrl + '/providers')).status, 401);
  const response = await fetch(baseUrl + '/providers', { headers });
  assert.equal(response.status, 200);
  const providers = (await response.json()).providers;
  assert.equal(providers[0].id, 'ollama');
  assert.ok(!JSON.stringify(providers).includes('apiKey'));
  const health = await fetch(baseUrl + '/providers/ollama/health', { method: 'POST', headers });
  assert.equal(health.status, 200);
  assert.equal((await health.json()).result.status, 'healthy');
});

test('per-agent model selection validates the only accepted field and returns capabilities', async (t) => {
  const { baseUrl, system } = await withHost(t);
  system.getAgentConfig = async (agentId) => agentId === 'agent-a' ? { name: 'A', role: 'developer' } : null;
  system.registerAgent = async (agentId, config) => ({ agentId, config, assignedTools: [], discoveredTools: [] });
  const headers = { authorization: 'Bearer ' + TOKEN, 'content-type': 'application/json' };
  const changed = await fetch(baseUrl + '/agents/agent-a/model', {
    method: 'PUT', headers, body: JSON.stringify({ model: 'ollama/qwen3:8b' })
  });
  assert.equal(changed.status, 200);
  const response = await changed.json();
  assert.equal(response.model, 'ollama/qwen3:8b');
  assert.equal(response.providerModel.capabilities.tools, true);
  const secretAttempt = await fetch(baseUrl + '/agents/agent-a/model', {
    method: 'PUT', headers,
    body: JSON.stringify({ model: 'ollama/qwen3:8b', apiKey: 'must-not-be-accepted' })
  });
  assert.equal(secretAttempt.status, 400);
  assert.equal((await fetch(baseUrl + '/agents/missing/model', { headers })).status, 404);
  system.resolveProviderModel = () => { throw new Error('Model is not configured'); };
  const unknown = await fetch(baseUrl + '/agents/agent-a/model', {
    method: 'PUT', headers, body: JSON.stringify({ model: 'ollama/not-configured' })
  });
  assert.equal(unknown.status, 400);
});


test('serves the same-origin dashboard shell and static assets with a strict content policy', async (t) => {
  const { baseUrl } = await withHost(t);
  const page = await fetch(baseUrl + '/dashboard');
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type'), /text\/html/);
  assert.match(page.headers.get('content-security-policy'), /script-src 'self'/);
  assert.match(page.headers.get('content-security-policy'), /connect-src 'self'/);
  assert.equal(page.headers.get('x-frame-options'), 'DENY');
  const html = await page.text();
  assert.match(html, /GrokBot/);
  assert.match(html, /id="view-workspace" class="view active"/);
  assert.match(html, /id="new-chat"/);
  assert.match(html, /id="chat-history-list"/);
  assert.match(html, /data-view="workspace">/);
  assert.match(html, /id="theme-toggle"/);
  assert.doesNotMatch(html, /GrokBot Control Room/);
  assert.match(html, /dashboard\.js/);
  assert.match(html, /dashboard\.css/);
  assert.match(html, /workspace-file-form/);
  assert.match(html, /terminal-form/);
  assert.match(html, /delegation-form/);
  assert.doesNotMatch(html, /runtime-host-test-token-with-more-than-32-characters/);

  const script = await fetch(baseUrl + '/dashboard.js');
  assert.equal(script.status, 200);
  assert.match(script.headers.get('content-type'), /javascript/);
  const scriptSource = await script.text();
  assert.match(scriptSource, /Authorization/);
  assert.match(scriptSource, /appendChatMessage/);
  assert.match(scriptSource, /open-history/);
  assert.match(scriptSource, /grokbot_theme/);
  assert.match(scriptSource, /\/turn/);
  assert.doesNotThrow(() => new vm.Script(scriptSource), 'dashboard JavaScript must parse');
  assert.match((await fetch(baseUrl + '/dashboard.css')).headers.get('content-type'), /text\/css/);

  // Public assets do not weaken the authentication requirement for management APIs.
  assert.equal((await fetch(baseUrl + '/providers')).status, 401);
  assert.equal((await fetch(baseUrl + '/agents')).status, 401);
});


test('dashboard workspace invokes only assigned runtime registry tools through authenticated API', async (t) => {
  const { baseUrl, system } = await withHost(t);
  const route = baseUrl + '/agents/agent-a/tools/filesystem.list/invoke';
  const body = { input: { path: '.' }, taskId: 'dashboard-task-1' };
  assert.equal((await fetch(route, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).status, 401);
  const response = await fetch(route, {
    method: 'POST',
    headers: { authorization: 'Bearer ' + TOKEN, 'content-type': 'application/json' },
    body: JSON.stringify(body)
  });
  assert.equal(response.status, 200);
  const result = (await response.json()).result;
  assert.equal(result.data.agentId, 'agent-a');
  assert.equal(result.data.toolId, 'filesystem.list');
  assert.deepEqual(result.data.input, { path: '.' });
  assert.equal(result.data.taskId, 'dashboard-task-1');

  const extra = await fetch(route, {
    method: 'POST',
    headers: { authorization: 'Bearer ' + TOKEN, 'content-type': 'application/json' },
    body: JSON.stringify({ ...body, shell: 'rm -rf /' })
  });
  assert.equal(extra.status, 400);
  const invalidInput = await fetch(route, {
    method: 'POST',
    headers: { authorization: 'Bearer ' + TOKEN, 'content-type': 'application/json' },
    body: JSON.stringify({ input: 'not-an-object' })
  });
  assert.equal(invalidInput.status, 400);
});


test('MCP health endpoint is authenticated and scoped to the requested agent', async (t) => {
  const { baseUrl } = await withHost(t);
  const url = baseUrl + '/mcp/servers/server-a/agents/agent-a/health';
  assert.equal((await fetch(url)).status, 401);
  const response = await fetch(url, { headers: { authorization: 'Bearer ' + TOKEN } });
  assert.equal(response.status, 200);
  const health = (await response.json()).health;
  assert.equal(health.serverId, 'server-a');
  assert.equal(health.agentId, 'agent-a');
  assert.equal(health.status, 'connected');
});


test('runtime host starts asynchronous delegation and returns a durable parent task ID', async (t) => {
  const { baseUrl } = await withHost(t);
  const headers = { authorization: 'Bearer ' + TOKEN, 'content-type': 'application/json' };
  const response = await fetch(baseUrl + '/agents/quinn/delegations/start', {
    method: 'POST', headers,
    body: JSON.stringify({
      role: 'developer', targetAgentId: 'developer-a', task: 'Implement a UI component'
    })
  });
  assert.equal(response.status, 202);
  const result = (await response.json()).result;
  assert.equal(result.status, 'running');
  assert.equal(result.parentTaskId, 'parent-task-async-1');

  const invalid = await fetch(baseUrl + '/agents/quinn/delegations/start', {
    method: 'POST', headers,
    body: JSON.stringify({
      role: 'developer', targetAgentId: 'developer-a', task: 'Do work',
      unrestricted: true
    })
  });
  assert.equal(invalid.status, 400);
});
