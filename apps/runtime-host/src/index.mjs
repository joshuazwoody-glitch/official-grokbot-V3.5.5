import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { timingSafeEqual } from 'node:crypto';
import { pathToFileURL, fileURLToPath } from 'node:url';
import path from 'node:path';
import { createGrokBotSystem } from '../../../packages/agent-runtime/src/system.mjs';

const LOOPBACK = new Set(['127.0.0.1', '::1']);
const MAX_BODY_BYTES = 64 * 1024;
const DASHBOARD_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'dashboard');
const DASHBOARD_ASSETS = new Map([
  ['/dashboard', { file: path.join(DASHBOARD_ROOT, 'index.html'), type: 'text/html; charset=utf-8' }],
  ['/dashboard.js', { file: path.join(DASHBOARD_ROOT, 'app.js'), type: 'text/javascript; charset=utf-8' }],
  ['/dashboard.css', { file: path.join(DASHBOARD_ROOT, 'style.css'), type: 'text/css; charset=utf-8' }]
]);
const DASHBOARD_SECURITY_HEADERS = {
  'content-security-policy': "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; font-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'permissions-policy': 'camera=(), microphone=(), geolocation=()',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff'
};

function sendJson(response, status, body, extraHeaders = {}) {
  const payload = JSON.stringify(body);
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...extraHeaders
  });
  response.end(payload);
}

function authorized(request, token) {
  const header = request.headers.authorization ?? '';
  if (!header.startsWith('Bearer ')) return false;
  const actual = Buffer.from(header.slice(7));
  const expected = Buffer.from(token);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

async function readJson(request) {
  const chunks = [];
  let bytes = 0;
  let tooLarge = false;
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > MAX_BODY_BYTES) {
      tooLarge = true;
      chunks.length = 0;
      continue;
    }
    if (!tooLarge) chunks.push(chunk);
  }
  if (tooLarge) {
    const error = new Error('Request body exceeds 64 KiB');
    error.status = 413;
    throw error;
  }
  if (!bytes) return {};
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    return value;
  } catch {
    const error = new Error('Request body must be a JSON object');
    error.status = 400;
    throw error;
  }
}

function routeParams(pathname, expression) {
  const match = pathname.match(expression);
  if (!match) return null;
  try { return match.slice(1).map((item) => decodeURIComponent(item)); }
  catch {
    const error = new Error('Malformed URL encoding');
    error.status = 400;
    throw error;
  }
}

function requireOnlyKeys(body, keys) {
  const unexpected = Object.keys(body).filter((key) => !keys.includes(key));
  if (unexpected.length) {
    const error = new Error('Unexpected request properties: ' + unexpected.join(', '));
    error.status = 400;
    throw error;
  }
}

function fail(status, message) {
  const error = new Error(message);
  error.status = status;
  throw error;
}

export function createRuntimeHost(options = {}) {
  const token = options.token ?? process.env.GROKBOT_RUNTIME_TOKEN;
  if (typeof token !== 'string' || token.length < 32) {
    throw new Error('GROKBOT_RUNTIME_TOKEN must be a random secret of at least 32 characters');
  }
  const host = options.host ?? process.env.GROKBOT_RUNTIME_HOST ?? '127.0.0.1';
  if (!LOOPBACK.has(host)) throw new Error('Runtime host must bind to a loopback address');
  const port = Number(options.port ?? process.env.GROKBOT_RUNTIME_PORT ?? 8891);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid runtime port');
  const allowedOrigins = new Set(options.allowedOrigins ?? (process.env.GROKBOT_RUNTIME_ALLOWED_ORIGINS ?? '')
    .split(',').map((value) => value.trim()).filter(Boolean));
  const browserHosts = options.systemOptions?.allowedBrowserHosts ??
    (process.env.GROKBOT_BROWSER_ALLOWED_HOSTS ?? '').split(',').map((value) => value.trim()).filter(Boolean);
  const system = options.system ?? createGrokBotSystem({
    allowedBrowserHosts: browserHosts,
    ...(options.systemOptions ?? {}),
    onApprovalPending: async (approval) => {
      await options.systemOptions?.onApprovalPending?.(approval);
      await options.onApprovalPending?.(approval);
    }
  });

  async function handle(request, response) {
    try {
      const url = new URL(request.url ?? '/', 'http://127.0.0.1');
      if (request.method === 'GET' && url.pathname === '/health') {
        return sendJson(response, 200, { ok: true, service: 'grokbot-runtime-host', version: 1 });
      }

      const dashboardAsset = DASHBOARD_ASSETS.get(url.pathname);
      if (request.method === 'GET' && dashboardAsset) {
        const body = await readFile(dashboardAsset.file);
        response.writeHead(200, {
          ...DASHBOARD_SECURITY_HEADERS,
          'content-type': dashboardAsset.type,
          'content-length': body.length
        });
        response.end(body);
        return;
      }

      const origin = request.headers.origin;
      if (origin) {
        if (!allowedOrigins.has(origin)) fail(403, 'Origin is not allowed');
        response.setHeader('access-control-allow-origin', origin);
        response.setHeader('vary', 'Origin');
        response.setHeader('access-control-allow-methods', 'GET, POST, PUT, DELETE, OPTIONS');
        response.setHeader('access-control-allow-headers', 'Authorization, Content-Type');
        response.setHeader('access-control-max-age', '600');
        if (request.method === 'OPTIONS') {
          response.writeHead(204);
          response.end();
          return;
        }
      }
      if (!authorized(request, token)) fail(401, 'Bearer token required');

      if (request.method === 'GET' && url.pathname === '/providers') {
        if (typeof system.listProviders !== 'function') fail(501, 'Provider manager is unavailable');
        return sendJson(response, 200, { providers: system.listProviders() });
      }
      const providerHealthParams = routeParams(url.pathname, /^\/providers\/([^/]+)\/health$/);
      if (request.method === 'POST' && providerHealthParams) {
        if (typeof system.healthCheckProvider !== 'function') fail(501, 'Provider manager is unavailable');
        return sendJson(response, 200, { result: await system.healthCheckProvider(providerHealthParams[0]) });
      }
      if (request.method === 'GET' && url.pathname === '/roles') {
        if (typeof system.listAgentRoles !== 'function') fail(501, 'Agent role profiles are unavailable');
        return sendJson(response, 200, { roles: system.listAgentRoles() });
      }
      if (request.method === 'GET' && url.pathname === '/tasks') {
        if (typeof system.listAllTasks !== 'function') fail(501, 'Global task listing is unavailable');
        const requestedLimit = url.searchParams.get('limit');
        const limit = requestedLimit === null ? 200 : Number(requestedLimit);
        if (!Number.isInteger(limit) || limit < 1 || limit > 1000) fail(400, 'limit must be from 1 to 1000');
        return sendJson(response, 200, { tasks: await system.listAllTasks({ limit }) });
      }
      if (request.method === 'POST' && url.pathname === '/tasks/reconcile-stalled') {
        if (typeof system.reconcileStalledTasks !== 'function') fail(501, 'Task reconciliation is unavailable');
        return sendJson(response, 200, { result: await system.reconcileStalledTasks() });
      }
      if (request.method === 'GET' && url.pathname === '/agents') {
        return sendJson(response, 200, { agents: await system.listAgents() });
      }
      if (request.method === 'POST' && url.pathname === '/agents') {
        const body = await readJson(request);
        requireOnlyKeys(body, ['agentId', 'config']);
        if (typeof body.agentId !== 'string') fail(400, 'agentId is required');
        return sendJson(response, 201, await system.registerAgent(body.agentId, body.config ?? {}));
      }

      const agentModelParams = routeParams(url.pathname, /^\/agents\/([^/]+)\/model$/);
      if (request.method === 'GET' && agentModelParams) {
        const config = await system.getAgentConfig(agentModelParams[0]);
        if (!config) fail(404, 'Agent not found');
        return sendJson(response, 200, { agentId: agentModelParams[0], model: config.model ?? null });
      }
      if (request.method === 'PUT' && agentModelParams) {
        const body = await readJson(request);
        requireOnlyKeys(body, ['model']);
        if (typeof body.model !== 'string' || !body.model.trim() || body.model.length > 384) {
          fail(400, 'model must be a non-empty provider/model-id string');
        }
        const existing = await system.getAgentConfig(agentModelParams[0]);
        if (!existing) fail(404, 'Agent not found');
        let providerModel = null;
        try {
          if (typeof system.resolveProviderModel === 'function') {
            providerModel = system.resolveProviderModel(body.model);
          }
          const updated = await system.registerAgent(agentModelParams[0], { ...existing, model: body.model });
          return sendJson(response, 200, {
            agentId: agentModelParams[0],
            model: updated.config.model,
            providerModel
          });
        } catch (error) {
          fail(400, String(error?.message ?? error).slice(0, 400));
        }
      }

      const agentConfigParams = routeParams(url.pathname, /^\/agents\/([^/]+)$/);
      if (request.method === 'GET' && agentConfigParams) {
        const config = await system.getAgentConfig(agentConfigParams[0]);
        if (!config) fail(404, 'Agent not found');
        return sendJson(response, 200, { agentId: agentConfigParams[0], config });
      }
      if (request.method === 'PUT' && agentConfigParams) {
        const body = await readJson(request);
        return sendJson(response, 200, await system.registerAgent(agentConfigParams[0], body));
      }
      if (request.method === 'GET' && url.pathname === '/mcp/servers') {
        return sendJson(response, 200, { servers: system.listMcpServers() });
      }
      if (request.method === 'POST' && url.pathname === '/mcp/servers') {
        const body = await readJson(request);
        const connected = await system.connectMcpServer(body);
        return sendJson(response, 201, connected);
      }
      const removeMcpParams = routeParams(url.pathname, /^\/mcp\/servers\/([^/]+)$/);
      if (request.method === 'DELETE' && removeMcpParams) {
        const removed = await system.removeMcpServer(removeMcpParams[0]);
        if (!removed) fail(404, 'MCP server not found');
        return sendJson(response, 200, { ok: true, removed: true });
      }
      const mcpHealthParams = routeParams(url.pathname, /^\/mcp\/servers\/([^/]+)\/agents\/([^/]+)\/health$/);
      if (request.method === 'GET' && mcpHealthParams) {
        if (typeof system.mcpHealth !== 'function') fail(501, 'MCP health is unavailable');
        return sendJson(response, 200, { health: await system.mcpHealth(mcpHealthParams[0], mcpHealthParams[1]) });
      }
      const reconnectMcpParams = routeParams(url.pathname, /^\/mcp\/servers\/([^/]+)\/agents\/([^/]+)\/reconnect$/);
      if (request.method === 'POST' && reconnectMcpParams) {
        const result = await system.reconnectMcpServer(reconnectMcpParams[0], reconnectMcpParams[1]);
        return sendJson(response, 200, { connection: result });
      }
      if (request.method === 'GET' && url.pathname === '/approvals') {
        return sendJson(response, 200, { approvals: system.listApprovals() });
      }

      const approvalId = routeParams(url.pathname, /^\/approvals\/([^/]+)$/);
      if (request.method === 'POST' && approvalId) {
        const body = await readJson(request);
        requireOnlyKeys(body, ['decision']);
        if (!['approve', 'deny'].includes(body.decision)) fail(400, 'decision must be approve or deny');
        const result = system.resolveApproval(approvalId[0], body.decision);
        if (!result) fail(404, 'Approval not found or already resolved');
        return sendJson(response, 200, { ok: true, approval: result });
      }

      const toolsParams = routeParams(url.pathname, /^\/agents\/([^/]+)\/tools$/);
      if (request.method === 'GET' && toolsParams) {
        return sendJson(response, 200, { tools: system.discoverTools(toolsParams[0]) });
      }

      if (request.method === 'POST' && toolsParams) {
        const body = await readJson(request);
        requireOnlyKeys(body, ['toolId', 'scopes', 'maxPermissionLevel']);
        return sendJson(response, 200, { assignment: await system.assignTool(toolsParams[0], body) });
      }
      const revokeToolParams = routeParams(url.pathname, /^\/agents\/([^/]+)\/tools\/([^/]+)$/);
      if (request.method === 'DELETE' && revokeToolParams) {
        const revoked = await system.revokeTool(revokeToolParams[0], revokeToolParams[1]);
        return sendJson(response, 200, { ok: true, revoked });
      }

      const desktopParams = routeParams(url.pathname, /^\/agents\/([^/]+)\/desktop$/);
      if (request.method === 'POST' && desktopParams) {
        const desktop = await system.ensureDesktop(desktopParams[0]);
        return sendJson(response, 200, { desktop });
      }

      const delegationStartParams = routeParams(url.pathname, /^\/agents\/([^/]+)\/delegations\/start$/);
      if (request.method === 'POST' && delegationStartParams) {
        if (typeof system.startDelegationTask !== 'function') fail(501, 'Asynchronous delegation is unavailable');
        const body = await readJson(request);
        requireOnlyKeys(body, ['role', 'targetAgentId', 'task', 'dependsOn', 'fallbackAgentIds', 'maxAttempts']);
        if (typeof body.role !== 'string' || typeof body.targetAgentId !== 'string' ||
            typeof body.task !== 'string' || !body.task.trim()) {
          fail(400, 'role, targetAgentId and non-empty task are required');
        }
        const result = await system.startDelegationTask(delegationStartParams[0], body);
        return sendJson(response, 202, { result });
      }

      const delegationCancelParams = routeParams(url.pathname, /^\/agents\/([^/]+)\/delegations\/([^/]+)\/cancel$/);
      if (request.method === 'POST' && delegationCancelParams) {
        if (typeof system.cancelDelegation !== 'function') fail(501, 'Delegation cancellation is unavailable');
        const cancelled = system.cancelDelegation(delegationCancelParams[0], delegationCancelParams[1]);
        if (!cancelled) fail(404, 'No active delegation belongs to this coordinator and task');
        return sendJson(response, 200, { ok: true, cancelled: true });
      }
      const delegationParams = routeParams(url.pathname, /^\/agents\/([^/]+)\/delegations$/);
      if (request.method === 'POST' && delegationParams) {
        if (typeof system.delegateTask !== 'function') fail(501, 'Task delegation is unavailable');
        const body = await readJson(request);
        requireOnlyKeys(body, ['role', 'targetAgentId', 'task', 'dependsOn', 'fallbackAgentIds', 'maxAttempts']);
        if (typeof body.role !== 'string' || typeof body.targetAgentId !== 'string' ||
            typeof body.task !== 'string' || !body.task.trim()) {
          fail(400, 'role, targetAgentId and non-empty task are required');
        }
        const result = await system.delegateTask(delegationParams[0], body);
        return sendJson(response, result.ok ? 200 : 409, { result });
      }

      const invokeToolParams = routeParams(url.pathname, /^\/agents\/([^/]+)\/tools\/([^/]+)\/invoke$/);
      if (request.method === 'POST' && invokeToolParams) {
        if (typeof system.invokeTool !== 'function') fail(501, 'Registry tool invocation is unavailable');
        const body = await readJson(request);
        requireOnlyKeys(body, ['input', 'taskId']);
        if (!body.input || typeof body.input !== 'object' || Array.isArray(body.input)) {
          fail(400, 'input must be a JSON object');
        }
        if (body.taskId !== undefined && (typeof body.taskId !== 'string' || body.taskId.length > 128)) {
          fail(400, 'taskId must be a string no longer than 128 characters');
        }
        const result = await system.invokeTool(invokeToolParams[0], invokeToolParams[1], body.input,
          body.taskId ? { taskId: body.taskId } : {});
        return sendJson(response, result.ok ? 200 : (result.error?.code === 'TOOL_UNAUTHORIZED' ? 403 : 409), { result });
      }

      const turnParams = routeParams(url.pathname, /^\/agents\/([^/]+)\/turn$/);
      if (request.method === 'POST' && turnParams) {
        const body = await readJson(request);
        requireOnlyKeys(body, ['input', 'taskId', 'model']);
        if (typeof body.input !== 'string' || !body.input.trim()) fail(400, 'input must be a non-empty string');
        if (body.taskId !== undefined && (typeof body.taskId !== 'string' || body.taskId.length > 128)) {
          fail(400, 'taskId must be a string no longer than 128 characters');
        }
        if (body.model !== undefined && (typeof body.model !== 'string' || body.model.length > 128)) {
          fail(400, 'model must be a string no longer than 128 characters');
        }
        const result = await system.runTurn({
          agentId: turnParams[0],
          input: body.input,
          ...(body.taskId ? { taskId: body.taskId } : {}),
          ...(body.model ? { model: body.model } : {})
        });
        return sendJson(response, result.ok ? 200 : 409, { result });
      }

      const tasksParams = routeParams(url.pathname, /^\/agents\/([^/]+)\/tasks$/);
      if (request.method === 'GET' && tasksParams) {
        return sendJson(response, 200, { tasks: await system.listTasks(tasksParams[0]) });
      }

      const taskParams = routeParams(url.pathname, /^\/agents\/([^/]+)\/tasks\/([^/]+)$/);
      if (request.method === 'GET' && taskParams) {
        const task = await system.getTask(taskParams[0], taskParams[1]);
        if (!task) fail(404, 'Task not found');
        return sendJson(response, 200, { task });
      }

      const resultsParams = routeParams(url.pathname, /^\/agents\/([^/]+)\/tool-results$/);
      if (request.method === 'GET' && resultsParams) {
        const taskId = url.searchParams.get('taskId') ?? undefined;
        return sendJson(response, 200, {
          results: await system.listToolResults(resultsParams[0], { taskId })
        });
      }

      const resultParams = routeParams(url.pathname, /^\/agents\/([^/]+)\/tool-results\/([^/]+)$/);
      if (request.method === 'GET' && resultParams) {
        const result = await system.getToolResult(resultParams[0], resultParams[1]);
        if (!result) fail(404, 'Tool result not found');
        return sendJson(response, 200, { result });
      }

      const artifactParams = routeParams(url.pathname, /^\/agents\/([^/]+)\/artifacts\/([^/]+)$/);
      if (request.method === 'GET' && artifactParams) {
        const artifact = await system.readToolArtifact(artifactParams[0], artifactParams[1]);
        if (artifact === null) fail(404, 'Artifact not found for this agent');
        return sendJson(response, 200, { artifact });
      }

      const mcpHealthParams = routeParams(url.pathname, /^\/mcp\/servers\/([^/]+)\/agents\/([^/]+)\/health$/);
      if (request.method === 'GET' && mcpHealthParams) {
        return sendJson(response, 200, {
          health: system.mcpHealth(mcpHealthParams[0], mcpHealthParams[1])
        });
      }

      fail(404, 'Route not found');
    } catch (error) {
      const status = Number.isInteger(error?.status) ? error.status : 500;
      const message = status === 500 ? 'Internal runtime host error' : String(error.message);
      if (!response.headersSent) sendJson(response, status, { ok: false, error: message });
      else response.destroy();
    }
  }

  const server = http.createServer((request, response) => { void handle(request, response); });
  return {
    system,
    server,
    handle,
    listen: async () => {
      await system.initialize?.();
      return new Promise((resolve, reject) => {
      const onError = (error) => { server.off('listening', onListening); reject(error); };
      const onListening = () => {
        server.off('error', onError);
        resolve(server.address());
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(port, host);
      });
    },
    close: async () => {
      if (server.listening) await new Promise((resolve, reject) =>
        server.close((error) => error ? reject(error) : resolve())
      );
      await system.close?.();
    }
  };
}

async function main() {
  const host = createRuntimeHost();
  const address = await host.listen();
  console.log('[grokbot] runtime host listening on http://' + host.server.address().address + ':' + address.port);
  const shutdown = () => { void host.close().finally(() => process.exit(0)); };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

const thisFile = fileURLToPath(import.meta.url);
if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === pathToFileURL(thisFile).href) {
  main().catch((error) => {
    console.error('[grokbot] runtime host failed:', error.message);
    process.exitCode = 1;
  });
}
