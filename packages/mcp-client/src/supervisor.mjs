import { createHash } from 'node:crypto';
import { realpath, stat } from 'node:fs/promises';
import { isIP } from 'node:net';
import { isAbsolute, relative, sep } from 'node:path';

const ID_PATTERN = /^[a-z][a-z0-9-]{1,62}$/;
const AGENT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const TOOL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const DEFAULT_TIMEOUT = 30_000;
const DEFAULT_MAX_OUTPUT = 256 * 1024;

export class McpError extends Error {
  constructor(code, message, options = {}) {
    super(message);
    this.name = 'McpError';
    this.code = code;
    this.retryable = options.retryable === true;
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function safeError(error, serverUrl) {
  let message = String(error?.message ?? error ?? 'MCP operation failed').slice(0, 1000);
  if (serverUrl) message = message.replaceAll(serverUrl, '[MCP_SERVER_URL]');
  message = message.replace(/Bearer\s+[^\s,;]+/gi, 'Bearer [REDACTED]');
  return message;
}

function digest(value) {
  try {
    return createHash('sha256').update(JSON.stringify(value)).digest('hex');
  } catch {
    return 'unavailable';
  }
}

function jsonSize(value) {
  let serialized;
  try {
    serialized = JSON.stringify(value);
  } catch {
    throw new McpError('MCP_INVALID_RESULT', 'MCP returned a result that cannot be represented as JSON');
  }
  if (serialized === undefined) throw new McpError('MCP_INVALID_RESULT', 'MCP returned an undefined result');
  return Buffer.byteLength(serialized, 'utf8');
}

function validateAgentAccess(value) {
  if (!isPlainObject(value) || Object.keys(value).length === 0) {
    throw new TypeError('agentAccess must explicitly configure at least one agent');
  }
  const normalized = {};
  for (const [agentId, access] of Object.entries(value)) {
    if (!AGENT_PATTERN.test(agentId)) throw new TypeError('Invalid MCP agent ID: ' + agentId);
    if (!isPlainObject(access)) throw new TypeError('Agent access must be an object for ' + agentId);
    for (const field of ['tools', 'resources', 'prompts', 'resourceTemplates']) {
      if (!Array.isArray(access[field] ?? [])) throw new TypeError(agentId + '.' + field + ' must be an array');
      if ((access[field] ?? []).some((item) => typeof item !== 'string' || item.length > 2048)) {
        throw new TypeError(agentId + '.' + field + ' must contain bounded strings');
      }
    }
    const unique = (items) => [...new Set(items ?? [])];
    normalized[agentId] = {
      tools: unique(access.tools),
      resources: unique(access.resources),
      prompts: unique(access.prompts),
      resourceTemplates: unique(access.resourceTemplates),
      toolPolicies: {}
    };
    const policies = access.toolPolicies ?? {};
    if (!isPlainObject(policies)) throw new TypeError(agentId + '.toolPolicies must be an object');
    const permittedLevels = new Set(['read-only', 'normal-execution', 'external-communication', 'sensitive-operation', 'administrative-operation']);
    for (const [toolName, policy] of Object.entries(policies)) {
      if (!normalized[agentId].tools.includes(toolName) || !isPlainObject(policy)) {
        throw new TypeError('toolPolicies may only describe tools in the agent allowlist');
      }
      const level = policy.level ?? 'sensitive-operation';
      const scopes = policy.scopes ?? [];
      const requiresApproval = policy.requiresApproval ?? (level !== 'read-only' && level !== 'normal-execution');
      if (!permittedLevels.has(level) || !Array.isArray(scopes) ||
          scopes.some((scope) => typeof scope !== 'string') || typeof requiresApproval !== 'boolean') {
        throw new TypeError('Invalid tool policy for ' + toolName);
      }
      normalized[agentId].toolPolicies[toolName] = { level, scopes: [...new Set(scopes)], requiresApproval };
    }
    if (normalized[agentId].tools.some((name) => !TOOL_PATTERN.test(name)) ||
        normalized[agentId].prompts.some((name) => !TOOL_PATTERN.test(name))) {
      throw new TypeError('Tool and prompt allowlists must contain valid names');
    }
  }
  return normalized;
}

function validateRemote(remote, options) {
  if (!isPlainObject(remote) || typeof remote.url !== 'string') {
    throw new TypeError('Remote MCP config requires a URL');
  }
  let url;
  try {
    url = new URL(remote.url);
  } catch {
    throw new TypeError('Remote MCP URL is invalid');
  }
  if (url.username || url.password || url.hash || url.search) {
    throw new TypeError('Remote MCP URL must not contain credentials, query strings, or a fragment; use a secret reference for authentication');
  }
  const normalizedHost = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const localNames = new Set(['localhost', '127.0.0.1', '::1']);
  const local = localNames.has(normalizedHost);
  const literalIp = isIP(normalizedHost) !== 0;
  if (literalIp && !local) throw new TypeError('Remote MCP IP literals are blocked; use an administrator-approved hostname');
  if (local) {
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new TypeError('Local MCP URL must use HTTP or HTTPS');
    if (remote.trustAcknowledged !== true) throw new TypeError('Local MCP servers require explicit trust acknowledgement');
  } else {
    if (url.protocol !== 'https:') throw new TypeError('Remote MCP servers must use HTTPS');
    const allowed = new Set(options.allowedRemoteHosts ?? []);
    const hostWithPort = url.port ? url.hostname.toLowerCase() + ':' + url.port : url.hostname.toLowerCase();
    if (!allowed.has(url.hostname.toLowerCase()) && !allowed.has(hostWithPort)) {
      throw new TypeError('Remote MCP hostname is not in the administrator allowlist');
    }
  }
  const auth = remote.auth ?? { mode: 'none' };
  if (!isPlainObject(auth) || !['none', 'bearer-secret', 'oauth-provider'].includes(auth.mode)) {
    throw new TypeError('Unsupported MCP authentication mode');
  }
  if (auth.mode === 'bearer-secret' && (typeof auth.secretRef !== 'string' || auth.secretRef.length < 3 || auth.secretRef.length > 256)) {
    throw new TypeError('Bearer auth requires a secret reference, not a token value');
  }
  return {
    url: url.toString(),
    trustAcknowledged: remote.trustAcknowledged === true,
    auth: {
      mode: auth.mode,
      ...(auth.secretRef ? { secretRef: auth.secretRef } : {})
    }
  };
}

function validateStdio(stdio) {
  if (!isPlainObject(stdio)) throw new TypeError('Stdio MCP config is required');
  if (stdio.trustAcknowledged !== true || stdio.executionBoundary !== 'trusted-host') {
    throw new TypeError('Host stdio launch requires explicit trusted-host acknowledgement; isolate untrusted servers before enabling them');
  }
  if (typeof stdio.command !== 'string' || !isAbsolute(stdio.command)) {
    throw new TypeError('Stdio MCP command must be an absolute executable path');
  }
  if (!Array.isArray(stdio.args ?? []) || (stdio.args ?? []).length > 64 ||
      (stdio.args ?? []).some((arg) => typeof arg !== 'string' || arg.length > 2048)) {
    throw new TypeError('Stdio MCP args must be a bounded array of fixed strings');
  }
  if (stdio.cwd !== undefined && (typeof stdio.cwd !== 'string' || !isAbsolute(stdio.cwd))) {
    throw new TypeError('Stdio working directory must be absolute');
  }
  const refs = stdio.environmentRefs ?? {};
  if (!isPlainObject(refs) || Object.entries(refs).some(([key, value]) =>
    !/^[A-Z][A-Z0-9_]{0,63}$/.test(key) || typeof value !== 'string' || value.length < 3 || value.length > 256
  )) {
    throw new TypeError('Stdio environmentRefs must map safe variable names to secret references');
  }
  return {
    command: stdio.command,
    args: [...(stdio.args ?? [])],
    ...(stdio.cwd ? { cwd: stdio.cwd } : {}),
    trustAcknowledged: true,
    executionBoundary: 'trusted-host',
    environmentRefs: { ...refs }
  };
}

export function validateMcpServerConfig(input, options = {}) {
  if (!isPlainObject(input)) throw new TypeError('MCP server config must be an object');
  if (typeof input.id !== 'string' || !ID_PATTERN.test(input.id)) throw new TypeError('MCP server ID must be a lowercase slug');
  if (typeof input.name !== 'string' || !input.name.trim() || input.name.length > 120) throw new TypeError('MCP server name is required');
  if (!['stdio', 'streamable-http'].includes(input.transport)) throw new TypeError('MCP transport must be stdio or streamable-http');

  const config = {
    id: input.id,
    name: input.name.trim(),
    transport: input.transport,
    enabled: input.enabled !== false,
    agentAccess: validateAgentAccess(input.agentAccess),
    requestTimeoutMs: input.requestTimeoutMs ?? DEFAULT_TIMEOUT,
    maxOutputBytes: input.maxOutputBytes ?? DEFAULT_MAX_OUTPUT
  };
  if (!Number.isInteger(config.requestTimeoutMs) || config.requestTimeoutMs < 100 || config.requestTimeoutMs > 300_000) {
    throw new TypeError('requestTimeoutMs must be between 100 and 300000');
  }
  if (!Number.isInteger(config.maxOutputBytes) || config.maxOutputBytes < 1024 || config.maxOutputBytes > 5 * 1024 * 1024) {
    throw new TypeError('maxOutputBytes must be between 1024 and 5242880');
  }
  if (input.transport === 'stdio') config.stdio = validateStdio(input.stdio);
  else config.remote = validateRemote(input.remote, options);
  return config;
}

export async function resolveAllowedWorkingDirectory(candidate, roots) {
  if (typeof candidate !== 'string' || !isAbsolute(candidate) ||
      !Array.isArray(roots) || roots.length === 0 ||
      roots.some((root) => typeof root !== 'string' || !isAbsolute(root))) {
    throw new McpError('MCP_STDIO_CWD_DENIED', 'Stdio working directory and allowlist roots must be absolute paths');
  }
  let canonicalCandidate;
  let canonicalRoots;
  try {
    [canonicalCandidate, canonicalRoots] = await Promise.all([
      realpath(candidate),
      Promise.all(roots.map((root) => realpath(root)))
    ]);
    const candidateInfo = await stat(canonicalCandidate);
    if (!candidateInfo.isDirectory()) throw new Error('Working directory is not a directory');
  } catch {
    throw new McpError('MCP_STDIO_CWD_DENIED', 'Stdio working directory or an approved root does not exist as a directory');
  }
  const allowed = canonicalRoots.some((root) => {
    const rel = relative(root, canonicalCandidate);
    return rel === '' || (!rel.startsWith('..' + sep) && rel !== '..' && !isAbsolute(rel));
  });
  if (!allowed) {
    throw new McpError('MCP_STDIO_CWD_DENIED', 'Stdio working directory resolves outside the approved working-directory roots');
  }
  // Pass the canonical path to the child rather than the caller-supplied path,
  // so a symlink swap cannot redirect the process after this authorization.
  return canonicalCandidate;
}

function bounded(value, maxBytes) {
  const bytes = jsonSize(value);
  if (bytes > maxBytes) throw new McpError('MCP_OUTPUT_TOO_LARGE', 'MCP result exceeded its configured output limit');
  return value;
}

async function withTimeout(promise, timeoutMs, message) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new McpError('MCP_TIMEOUT', message, { retryable: false })), timeoutMs);
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export function createMcpSupervisor(options = {}) {
  const connectorFactory = options.connectorFactory;
  if (typeof connectorFactory !== 'function') throw new TypeError('connectorFactory is required');
  const audit = options.onAudit ?? (async () => {});
  const authorizeTool = options.authorizeTool;
  const resolveSecret = options.resolveSecret ?? (async () => { throw new McpError('MCP_SECRET_UNAVAILABLE', 'No secret resolver is configured'); });
  const allowedRemoteHosts = options.allowedRemoteHosts ?? [];
  const servers = new Map();
  const connections = new Map();
  const maxConnections = options.maxConnections ?? 32;

  function connectionKey(serverId, agentId) {
    return serverId + ':' + agentId;
  }

  function getConfig(serverId) {
    const state = servers.get(serverId);
    if (!state) throw new McpError('MCP_SERVER_NOT_FOUND', 'MCP server is not installed');
    if (!state.config.enabled) throw new McpError('MCP_SERVER_DISABLED', 'MCP server is disabled');
    return state.config;
  }

  function accessFor(config, agentId) {
    if (!AGENT_PATTERN.test(agentId) || !Object.hasOwn(config.agentAccess, agentId)) {
      throw new McpError('MCP_AGENT_UNAUTHORIZED', 'This MCP server is not assigned to the agent');
    }
    return config.agentAccess[agentId];
  }

  function getSession(serverId, agentId) {
    const session = connections.get(connectionKey(serverId, agentId));
    if (!session || session.status !== 'connected') throw new McpError('MCP_NOT_CONNECTED', 'MCP server is not connected for this agent');
    return session;
  }

  async function auditEvent(event) {
    try { await audit(event); } catch {
      throw new McpError('MCP_AUDIT_FAILED', 'MCP audit event could not be persisted');
    }
  }

  async function connect(serverId, agentId) {
    const config = getConfig(serverId);
    accessFor(config, agentId);
    const key = connectionKey(serverId, agentId);
    const existing = connections.get(key);
    if (existing?.status === 'connected') return health(serverId, agentId);
    if (connections.size >= maxConnections) throw new McpError('MCP_CONNECTION_LIMIT', 'MCP connection limit reached');

    const session = {
      serverId, agentId, status: 'connecting', client: null, close: null,
      connectedAt: null, lastCheckedAt: null, lastError: null,
      tools: [], resources: [], resourceTemplates: [], prompts: []
    };
    connections.set(key, session);
    let connector;
    try {
      connector = await connectorFactory({
        config,
        agentId,
        resolveSecret: (secretRef) => resolveSecret({ serverId, agentId, secretRef })
      });
      if (!connector || !connector.client || typeof connector.client.connect !== 'function') {
        throw new McpError('MCP_CONNECTOR_INVALID', 'Connector factory did not return an MCP client');
      }
      session.client = connector.client;
      session.close = connector.close ?? (() => connector.client.close());
      if (connector.transport) await connector.client.connect(connector.transport);
      else if (!connector.connected) throw new McpError('MCP_CONNECTOR_INVALID', 'Connector did not connect its MCP client');

      session.status = 'connected';
      session.connectedAt = new Date().toISOString();
      await refresh(serverId, agentId);
      session.lastCheckedAt = session.connectedAt;
      session.lastError = null;
      await auditEvent({ kind: 'mcp-connected', serverId, agentId, transport: config.transport, at: session.connectedAt });
      return health(serverId, agentId);
    } catch (error) {
      session.status = 'failed';
      session.lastError = safeError(error, config.remote?.url);
      try { await session.close?.(); } catch {}
      session.client = null;
      session.close = null;
      throw new McpError('MCP_CONNECT_FAILED', session.lastError);
    }
  }

  async function refresh(serverId, agentId) {
    const config = getConfig(serverId);
    accessFor(config, agentId);
    const session = getSession(serverId, agentId);
    try {
      const requestOptions = { maxTotalTimeout: config.requestTimeoutMs };
      const capabilities = typeof session.client.getServerCapabilities === 'function'
        ? session.client.getServerCapabilities()
        : null;
      const supports = (name) => capabilities === null || capabilities?.[name] !== undefined;
      const [tools, resources, resourceTemplates, prompts] = await withTimeout(Promise.all([
        supports('tools') ? session.client.listTools({}, requestOptions) : Promise.resolve({ tools: [] }),
        supports('resources') ? session.client.listResources({}, requestOptions) : Promise.resolve({ resources: [] }),
        supports('resources')
          ? session.client.listResourceTemplates?.({}, requestOptions) ?? Promise.resolve({ resourceTemplates: [] })
          : Promise.resolve({ resourceTemplates: [] }),
        supports('prompts') ? session.client.listPrompts({}, requestOptions) : Promise.resolve({ prompts: [] })
      ]), config.requestTimeoutMs, 'MCP discovery timed out');
      session.tools = tools.tools ?? [];
      session.resources = resources.resources ?? [];
      session.resourceTemplates = resourceTemplates.resourceTemplates ?? [];
      session.prompts = prompts.prompts ?? [];
      bounded({ tools: session.tools, resources: session.resources, resourceTemplates: session.resourceTemplates, prompts: session.prompts }, config.maxOutputBytes);
      session.lastCheckedAt = new Date().toISOString();
      session.status = 'connected';
      session.lastError = null;
      return discover(serverId, agentId);
    } catch (error) {
      session.status = 'degraded';
      session.lastError = safeError(error, config.remote?.url);
      throw new McpError('MCP_DISCOVERY_FAILED', session.lastError);
    }
  }

  function discover(serverId, agentId) {
    const config = getConfig(serverId);
    const access = accessFor(config, agentId);
    const session = getSession(serverId, agentId);
    const tools = session.tools.filter((item) => access.tools.includes(item.name)).map((item) => ({
      id: 'mcp.' + serverId + '.' + item.name,
      name: item.name,
      description: String(item.description ?? '').slice(0, 4000),
      inputSchema: item.inputSchema,
      outputSchema: item.outputSchema ?? null,
      annotations: item.annotations ?? {},
      policy: access.toolPolicies[item.name] ?? { level: 'sensitive-operation', scopes: [], requiresApproval: true },
      serverId,
      agentId
    }));
    const resources = session.resources.filter((item) => access.resources.includes(item.uri));
    const resourceTemplates = session.resourceTemplates.filter((item) =>
      access.resourceTemplates.includes(item.uriTemplate)
    );
    const prompts = session.prompts.filter((item) => access.prompts.includes(item.name));
    return { serverId, agentId, tools, resources, resourceTemplates, prompts };
  }

  async function invokeTool(serverId, agentId, toolName, args, authorizationContext = null) {
    const config = getConfig(serverId);
    const access = accessFor(config, agentId);
    const session = getSession(serverId, agentId);
    if (!access.tools.includes(toolName)) throw new McpError('MCP_TOOL_UNAUTHORIZED', 'Tool is not assigned to this agent');
    if (!session.tools.some((tool) => tool.name === toolName)) throw new McpError('MCP_TOOL_NOT_FOUND', 'MCP tool was not discovered');
    if (!isPlainObject(args)) throw new McpError('MCP_INVALID_INPUT', 'MCP tool arguments must be a JSON object');

    const startedAt = new Date().toISOString();
    const inputDigest = digest(args);
    const policy = access.toolPolicies[toolName] ?? { level: 'sensitive-operation', scopes: [], requiresApproval: true };
    if (typeof authorizeTool !== 'function') {
      throw new McpError('MCP_POLICY_NOT_CONFIGURED', 'MCP tool calls must be routed through the central tool permission and approval policy');
    }
    const authorized = await authorizeTool({
      serverId, agentId, toolId: 'mcp.' + serverId + '.' + toolName,
      toolName, permissionLevel: policy.level, requiredScopes: policy.scopes,
      requiresApproval: policy.requiresApproval, inputDigest, authorizationContext
    });
    if (authorized !== true && authorized?.allowed !== true) {
      throw new McpError('MCP_TOOL_UNAUTHORIZED', 'Central tool policy denied this MCP tool call');
    }
    let result;
    try {
      result = await withTimeout(session.client.callTool({ name: toolName, arguments: args }, {
        maxTotalTimeout: config.requestTimeoutMs
      }), config.requestTimeoutMs, 'MCP tool call timed out');
      bounded(result, config.maxOutputBytes);
      await auditEvent({ kind: 'mcp-tool-call', serverId, agentId, toolName, inputDigest, isError: result.isError === true, at: startedAt });
      return { ok: result.isError !== true, serverId, agentId, toolName, result };
    } catch (error) {
      await auditEvent({ kind: 'mcp-tool-error', serverId, agentId, toolName, inputDigest, errorCode: error.code ?? 'MCP_CALL_FAILED', at: startedAt });
      throw error instanceof McpError ? error : new McpError('MCP_CALL_FAILED', safeError(error, config.remote?.url));
    }
  }

  async function readResource(serverId, agentId, uri) {
    const config = getConfig(serverId);
    const access = accessFor(config, agentId);
    const session = getSession(serverId, agentId);
    if (!access.resources.includes(uri)) throw new McpError('MCP_RESOURCE_UNAUTHORIZED', 'Resource URI is not assigned to this agent');
    if (!session.resources.some((item) => item.uri === uri)) throw new McpError('MCP_RESOURCE_NOT_FOUND', 'Resource URI was not discovered');
    const result = await withTimeout(session.client.readResource({ uri }, { maxTotalTimeout: config.requestTimeoutMs }), config.requestTimeoutMs, 'MCP resource read timed out');
    bounded(result, config.maxOutputBytes);
    await auditEvent({ kind: 'mcp-resource-read', serverId, agentId, resourceDigest: digest(uri), at: new Date().toISOString() });
    return result;
  }

  async function getPrompt(serverId, agentId, promptName, args = {}) {
    const config = getConfig(serverId);
    const access = accessFor(config, agentId);
    const session = getSession(serverId, agentId);
    if (!access.prompts.includes(promptName)) throw new McpError('MCP_PROMPT_UNAUTHORIZED', 'Prompt is not assigned to this agent');
    if (!session.prompts.some((item) => item.name === promptName)) throw new McpError('MCP_PROMPT_NOT_FOUND', 'Prompt was not discovered');
    const result = await withTimeout(session.client.getPrompt({ name: promptName, arguments: args }, { maxTotalTimeout: config.requestTimeoutMs }), config.requestTimeoutMs, 'MCP prompt request timed out');
    bounded(result, config.maxOutputBytes);
    await auditEvent({ kind: 'mcp-prompt-get', serverId, agentId, promptName, inputDigest: digest(args), at: new Date().toISOString() });
    return result;
  }

  async function disconnect(serverId, agentId) {
    const key = connectionKey(serverId, agentId);
    const session = connections.get(key);
    if (!session) return;
    connections.delete(key);
    try { await session.close?.(); } catch {}
    await auditEvent({ kind: 'mcp-disconnected', serverId, agentId, at: new Date().toISOString() });
  }

  async function reconnect(serverId, agentId) {
    await disconnect(serverId, agentId);
    return connect(serverId, agentId);
  }

  async function removeServer(serverId) {
    const state = servers.get(serverId);
    if (!state) return false;
    const open = [...connections.values()].filter((s) => s.serverId === serverId);
    for (const session of open) await disconnect(serverId, session.agentId);
    servers.delete(serverId);
    return true;
  }

  async function setEnabled(serverId, enabled) {
    if (typeof enabled !== 'boolean') throw new TypeError('enabled must be boolean');
    const state = servers.get(serverId);
    if (!state) throw new McpError('MCP_SERVER_NOT_FOUND', 'MCP server is not installed');
    state.config.enabled = enabled;
    if (!enabled) {
      for (const session of [...connections.values()].filter((s) => s.serverId === serverId)) {
        await disconnect(serverId, session.agentId);
      }
    }
  }

  function health(serverId, agentId) {
    const config = servers.get(serverId)?.config;
    if (!config) throw new McpError('MCP_SERVER_NOT_FOUND', 'MCP server is not installed');
    accessFor(config, agentId);
    const session = connections.get(connectionKey(serverId, agentId));
    return {
      serverId,
      agentId,
      transport: config.transport,
      status: session?.status ?? 'disconnected',
      connectedAt: session?.connectedAt ?? null,
      lastCheckedAt: session?.lastCheckedAt ?? null,
      lastError: session?.lastError ?? null,
      discovered: {
        tools: session?.tools.length ?? 0,
        resources: session?.resources.length ?? 0,
        resourceTemplates: session?.resourceTemplates.length ?? 0,
        prompts: session?.prompts.length ?? 0
      }
    };
  }

  function listServers() {
    return [...servers.values()].map(({ config }) => ({
      id: config.id,
      name: config.name,
      transport: config.transport,
      enabled: config.enabled,
      assignedAgents: Object.keys(config.agentAccess),
      connections: [...connections.values()].filter((s) => s.serverId === config.id).map((s) => ({
        agentId: s.agentId, status: s.status, connectedAt: s.connectedAt,
        lastCheckedAt: s.lastCheckedAt, lastError: s.lastError
      }))
    }));
  }

  function addServer(input) {
    const config = validateMcpServerConfig(input, { allowedRemoteHosts });
    if (servers.has(config.id)) throw new McpError('MCP_SERVER_EXISTS', 'MCP server ID is already installed');
    servers.set(config.id, { config });
    return { id: config.id, name: config.name, transport: config.transport, assignedAgents: Object.keys(config.agentAccess) };
  }

  return {
    addServer, removeServer, listServers, connect, refresh, discover,
    invokeTool, readResource, getPrompt, disconnect, reconnect, setEnabled, health
  };
}

export function createSdkMcpConnectorFactory(options = {}) {
  const resolveEnvironment = options.resolveEnvironment ?? (async () => ({}));
  const resolveOAuthProvider = options.resolveOAuthProvider ?? (async () => undefined);
  const allowedWorkingDirectories = options.allowedWorkingDirectories ?? [];

  return async ({ config, agentId, resolveSecret }) => {
    const { Client, StreamableHTTPClientTransport } = await import('@modelcontextprotocol/client');
    const client = new Client(
      { name: 'grokbot', version: '0.1.0' },
      { versionNegotiation: { mode: 'auto' }, listMaxPages: 64 }
    );

    if (config.transport === 'streamable-http') {
      const remote = config.remote;
      const transportOptions = { redirectPolicy: 'same-origin' };
      if (remote.auth.mode === 'bearer-secret') {
        transportOptions.authProvider = {
          token: async () => {
            const token = await resolveSecret(remote.auth.secretRef);
            if (typeof token !== 'string' || !token) throw new McpError('MCP_SECRET_UNAVAILABLE', 'MCP bearer secret is unavailable');
            return token;
          }
        };
      } else if (remote.auth.mode === 'oauth-provider') {
        const provider = await resolveOAuthProvider({ serverId: config.id, agentId });
        if (!provider) throw new McpError('MCP_OAUTH_UNAVAILABLE', 'No OAuth provider is configured for this MCP server');
        transportOptions.authProvider = provider;
      }
      const transport = new StreamableHTTPClientTransport(new URL(remote.url), transportOptions);
      await client.connect(transport);
      return { client, close: () => client.close(), connected: true };
    }

    const stdio = config.stdio;
    const workingDirectory = stdio.cwd
      ? await resolveAllowedWorkingDirectory(stdio.cwd, allowedWorkingDirectories)
      : undefined;
    const { StdioClientTransport } = await import('@modelcontextprotocol/client/stdio');
    const platformEnv = {};
    for (const key of ['PATH', 'HOME', 'SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'LANG', 'LC_ALL']) {
      if (typeof process.env[key] === 'string') platformEnv[key] = process.env[key];
    }
    const secretEnv = await resolveEnvironment({ serverId: config.id, agentId, environmentRefs: stdio.environmentRefs });
    if (!isPlainObject(secretEnv) || Object.keys(secretEnv).some((key) => !Object.hasOwn(stdio.environmentRefs, key) ||
        typeof secretEnv[key] !== 'string' || secretEnv[key].length > 8192)) {
      throw new McpError('MCP_STDIO_ENV_DENIED', 'Resolved environment variables do not match the approved variable references');
    }
    const transport = new StdioClientTransport({
      command: stdio.command,
      args: [...stdio.args],
      ...(workingDirectory ? { cwd: workingDirectory } : {}),
      env: { ...platformEnv, ...secretEnv },
      stderr: 'pipe'
    });
    await client.connect(transport);
    return { client, close: () => client.close(), connected: true };
  };
}

export function assertMcpAgentAssignment(server, agentId) {
  if (!server?.agentAccess || !Object.hasOwn(server.agentAccess, agentId)) {
    throw new McpError('MCP_AGENT_UNAUTHORIZED', 'Agent is not assigned to this MCP server');
  }
  return true;
}
