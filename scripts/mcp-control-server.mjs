#!/usr/bin/env node
import { pathToFileURL } from 'node:url';

const AGENT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const TASK_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const MAX_LINE_BYTES = 1024 * 1024;
const MAX_RESPONSE_BYTES = 256 * 1024;
const DEFAULT_TIMEOUT_MS = 10_000;
const validId = (value, pattern) => typeof value === 'string' && pattern.test(value);
const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

const TOOLS = [
  { name: 'list_agents', description: 'List registered agents using a safe summary. Credentials and private configuration are never returned.', inputSchema: { type: 'object', properties: {}, additionalProperties: false }, annotations: { readOnlyHint: true } },
  { name: 'list_tasks', description: 'List recent task summaries across agents. Task prompts and raw outputs are not returned.', inputSchema: { type: 'object', properties: { limit: { type: 'integer', minimum: 1, maximum: 1000 } }, additionalProperties: false }, annotations: { readOnlyHint: true } },
  { name: 'get_agent_tasks', description: 'List task summaries for one agent.', inputSchema: { type: 'object', properties: { agentId: { type: 'string', minLength: 1, maxLength: 64 } }, required: ['agentId'], additionalProperties: false }, annotations: { readOnlyHint: true } },
  { name: 'get_task', description: 'Get a safe status summary for one task owned by one agent.', inputSchema: { type: 'object', properties: { agentId: { type: 'string', minLength: 1, maxLength: 64 }, taskId: { type: 'string', minLength: 1, maxLength: 128 } }, required: ['agentId', 'taskId'], additionalProperties: false }, annotations: { readOnlyHint: true } },
  { name: 'list_providers', description: 'List configured provider names and model summaries without exposing API keys.', inputSchema: { type: 'object', properties: {}, additionalProperties: false }, annotations: { readOnlyHint: true } },
  { name: 'list_agent_tools', description: 'List tools assigned to one agent, including their permission levels and scopes.', inputSchema: { type: 'object', properties: { agentId: { type: 'string', minLength: 1, maxLength: 64 } }, required: ['agentId'], additionalProperties: false }, annotations: { readOnlyHint: true } }
];

function projectAgent(agent) {
  const config = isRecord(agent?.config) ? agent.config : agent;
  return {
    agentId: typeof agent?.agentId === 'string' ? agent.agentId : null,
    name: typeof config?.name === 'string' ? config.name : null,
    role: typeof config?.role === 'string' ? config.role : null,
    model: typeof config?.model === 'string' ? config.model : null,
    status: typeof agent?.status === 'string' ? agent.status : null
  };
}

function projectTask(task) {
  return {
    agentId: typeof task?.agentId === 'string' ? task.agentId : null,
    taskId: typeof task?.taskId === 'string' ? task.taskId : null,
    status: typeof task?.status === 'string' ? task.status : null,
    startedAt: typeof task?.startedAt === 'string' ? task.startedAt : null,
    updatedAt: typeof task?.updatedAt === 'string' ? task.updatedAt : null,
    heartbeatAt: typeof task?.heartbeatAt === 'string' ? task.heartbeatAt : null,
    attempt: Number.isInteger(task?.attempt) ? task.attempt : null
  };
}

function projectProvider(provider) {
  return {
    id: typeof provider?.id === 'string' ? provider.id : null,
    name: typeof provider?.name === 'string' ? provider.name : null,
    configured: provider?.configured === true,
    models: Array.isArray(provider?.models) ? provider.models.slice(0, 100).map((model) => ({
      id: typeof model?.id === 'string' ? model.id : null,
      name: typeof model?.name === 'string' ? model.name : null
    })) : []
  };
}

function projectTool(tool) {
  return {
    id: typeof tool?.id === 'string' ? tool.id : null,
    name: typeof tool?.name === 'string' ? tool.name : null,
    description: typeof tool?.description === 'string' ? tool.description.slice(0, 500) : null,
    permissions: isRecord(tool?.permissions) ? {
      level: typeof tool.permissions.level === 'string' ? tool.permissions.level : null,
      scopes: Array.isArray(tool.permissions.scopes) ? tool.permissions.scopes.filter((v) => typeof v === 'string').slice(0, 32) : []
    } : null
  };
}

export function createMcpControlServer(options = {}) {
  const baseUrl = options.baseUrl ?? process.env.GROKBOT_RUNTIME_URL ?? 'http://127.0.0.1:8891';
  const token = options.token ?? process.env.GROKBOT_RUNTIME_TOKEN;
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  let parsed;
  try { parsed = new URL(baseUrl); } catch { throw new TypeError('GROKBOT_RUNTIME_URL must be a valid URL'); }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (parsed.username || parsed.password || parsed.search || parsed.hash ||
      !(parsed.protocol === 'http:' && ['127.0.0.1', 'localhost', '::1'].includes(host))) {
    throw new TypeError('MCP control server only connects to a loopback runtime host');
  }
  if (typeof token !== 'string' || token.length < 32) throw new TypeError('GROKBOT_RUNTIME_TOKEN must contain at least 32 characters');
  if (typeof fetchImpl !== 'function') throw new TypeError('fetchImpl must be a function');
  if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 60_000) throw new TypeError('timeoutMs must be from 100 to 60000');

  async function get(path) {
    let response;
    try {
      response = await fetchImpl(new URL(path, parsed), {
        method: 'GET',
        headers: { authorization: 'Bearer ' + token, accept: 'application/json' },
        cache: 'no-store',
        signal: AbortSignal.timeout(timeoutMs)
      });
    } catch {
      throw new Error('Runtime host is unavailable or the request timed out');
    }
    if (!response.ok) throw new Error('Runtime host rejected the read request (HTTP ' + response.status + ')');
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > MAX_RESPONSE_BYTES) throw new Error('Runtime host response exceeded the MCP output limit');
    try { return JSON.parse(text); } catch { throw new Error('Runtime host returned invalid JSON'); }
  }

  async function callTool(name, args) {
    if (!isRecord(args)) throw new TypeError('Tool arguments must be a JSON object');
    switch (name) {
      case 'list_agents': {
        if (Object.keys(args).length) throw new TypeError('list_agents takes no arguments');
        const data = await get('/agents');
        return { agents: (Array.isArray(data.agents) ? data.agents : []).slice(0, 500).map(projectAgent) };
      }
      case 'list_tasks': {
        if (Object.keys(args).some((key) => key !== 'limit')) throw new TypeError('Unexpected list_tasks argument');
        const limit = args.limit ?? 100;
        if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new TypeError('limit must be from 1 to 1000');
        const data = await get('/tasks?limit=' + limit);
        return { tasks: (Array.isArray(data.tasks) ? data.tasks : []).slice(0, limit).map(projectTask) };
      }
      case 'get_agent_tasks': {
        if (Object.keys(args).length !== 1 || !validId(args.agentId, AGENT_ID)) throw new TypeError('A valid agentId is required');
        const data = await get('/agents/' + encodeURIComponent(args.agentId) + '/tasks');
        return { tasks: (Array.isArray(data.tasks) ? data.tasks : []).slice(0, 500).map(projectTask) };
      }
      case 'get_task': {
        if (Object.keys(args).length !== 2 || !validId(args.agentId, AGENT_ID) || !validId(args.taskId, TASK_ID)) {
          throw new TypeError('A valid agentId and taskId are required');
        }
        const data = await get('/agents/' + encodeURIComponent(args.agentId) + '/tasks/' + encodeURIComponent(args.taskId));
        return { task: projectTask(data.task ?? data) };
      }
      case 'list_providers': {
        if (Object.keys(args).length) throw new TypeError('list_providers takes no arguments');
        const data = await get('/providers');
        return { providers: (Array.isArray(data.providers) ? data.providers : []).slice(0, 100).map(projectProvider) };
      }
      case 'list_agent_tools': {
        if (Object.keys(args).length !== 1 || !validId(args.agentId, AGENT_ID)) throw new TypeError('A valid agentId is required');
        const data = await get('/agents/' + encodeURIComponent(args.agentId) + '/tools');
        return { tools: (Array.isArray(data.tools) ? data.tools : []).slice(0, 500).map(projectTool) };
      }
      default: throw new Error('Unknown MCP tool');
    }
  }

  async function handle(message) {
    if (!isRecord(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
      return { jsonrpc: '2.0', id: message?.id ?? null, error: { code: -32600, message: 'Invalid Request' } };
    }
    const hasId = Object.hasOwn(message, 'id');
    const id = message.id ?? null;
    if (message.method === 'notifications/initialized' || message.method === 'notifications/cancelled') return null;
    if (message.method === 'ping') return hasId ? { jsonrpc: '2.0', id, result: {} } : null;
    if (message.method === 'initialize') {
      if (!hasId) return null;
      return { jsonrpc: '2.0', id, result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'grokbot-control', version: '0.1.0' }
      } };
    }
    if (message.method === 'tools/list') return hasId ? { jsonrpc: '2.0', id, result: { tools: TOOLS } } : null;
    if (message.method === 'tools/call') {
      if (!hasId) return null;
      const params = message.params;
      if (!isRecord(params) || typeof params.name !== 'string') {
        return { jsonrpc: '2.0', id, error: { code: -32602, message: 'Invalid tool call parameters' } };
      }
      try {
        const result = await callTool(params.name, params.arguments ?? {});
        return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(result) }], isError: false } };
      } catch (error) {
        return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: String(error?.message ?? 'Tool call failed').slice(0, 300) }], isError: true } };
      }
    }
    return hasId ? { jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } } : null;
  }

  return { handle, tools: TOOLS.map((tool) => ({ ...tool })) };
}

export async function runMcpControlServer(options = {}) {
  const input = options.stdin ?? process.stdin;
  const output = options.stdout ?? process.stdout;
  const server = options.server ?? createMcpControlServer(options);
  let pending = Buffer.alloc(0);
  for await (const chunk of input) {
    pending = Buffer.concat([pending, Buffer.from(chunk)]);
    if (pending.length > MAX_LINE_BYTES && !pending.includes(10)) throw new Error('MCP input line exceeded 1 MiB');
    let newline;
    while ((newline = pending.indexOf(10)) !== -1) {
      if (newline > MAX_LINE_BYTES) throw new Error('MCP input line exceeded 1 MiB');
      const line = pending.subarray(0, newline).toString('utf8');
      pending = pending.subarray(newline + 1);
      if (!line.trim()) continue;
      let message;
      try { message = JSON.parse(line); }
      catch {
        output.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }) + '\n');
        continue;
      }
      const response = await server.handle(message);
      if (response) output.write(JSON.stringify(response) + '\n');
    }
  }
  if (pending.length) throw new Error('MCP input ended with an incomplete JSON-RPC line');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runMcpControlServer().catch((error) => {
    process.stderr.write('[grokbot-mcp] ' + String(error?.message ?? 'MCP server failed').slice(0, 300) + '\n');
    process.exitCode = 1;
  });
}
