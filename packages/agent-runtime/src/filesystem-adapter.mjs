import { Buffer } from 'node:buffer';

const MAX_READ_BYTES = 512 * 1024;
const MAX_WRITE_BYTES = 128 * 1024;

function loopbackBase(value) {
  let url;
  try { url = new URL(value); } catch { throw new TypeError('Desktop manager URL is invalid'); }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (url.protocol !== 'http:' || !['127.0.0.1', '::1', 'localhost'].includes(host) ||
      url.username || url.password || url.search || url.hash) {
    throw new TypeError('Filesystem adapter only supports a loopback desktop manager URL');
  }
  return url.toString().replace(/\/$/, '');
}

function validAgent(agentId) {
  return typeof agentId === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/.test(agentId);
}

function validateWorkspacePath(path, allowRoot = false) {
  if (typeof path !== 'string' || path.length > 1024 || path.includes('\0') ||
      path.startsWith('/') || path.includes('\\')) {
    throw new Error('Workspace path must be relative and no longer than 1024 characters');
  }
  if (allowRoot && (path === '' || path === '.')) return '.';
  const segments = path.split('/');
  if (!segments.length || segments.some((part) => !part || part === '.' || part === '..' || part.length > 255)) {
    throw new Error('Workspace path contains an invalid or traversing path segment');
  }
  return path;
}

function descriptor(id, name, description, inputSchema, permission, scope, execute, approval = false) {
  const restricted = permission === 'sensitive-operation';
  return {
    id,
    name,
    description,
    version: '1.0.0',
    category: 'filesystem',
    inputSchema,
    outputSchema: { type: 'object' },
    permissions: { level: permission, scopes: [scope] },
    supportedAgents: ['*'],
    execution: {
      environment: 'desktop',
      timeoutMs: 20_000,
      maxInputBytes: MAX_WRITE_BYTES + 2048,
      maxOutputBytes: 1024 * 1024,
      maxConcurrent: 1,
      retryPolicy: 'never',
      maxRetries: 0
    },
    security: {
      classification: restricted ? 'sensitive' : 'internal',
      requiresApproval: approval,
      redactFields: ['content']
    },
    documentation: 'Workspace-relative filesystem operation inside the assigned desktop container.',
    _execute: execute
  };
}

export function createFilesystemRegistryAdapter(options = {}) {
  const registry = options.registry;
  const desktopAdapter = options.desktopAdapter;
  if (!registry || typeof registry.register !== 'function' || typeof registry.assignAgentTool !== 'function') {
    throw new TypeError('A GrokBot tool registry is required');
  }
  if (!desktopAdapter || typeof desktopAdapter.ensureDesktop !== 'function') {
    throw new TypeError('A desktop adapter is required');
  }
  const baseUrl = loopbackBase(options.managerUrl ?? 'http://127.0.0.1:8890');
  const token = options.token;
  if (typeof token !== 'string' || token.length < 32) {
    throw new TypeError('Desktop manager token must be at least 32 characters');
  }
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') throw new TypeError('fetch implementation is required');
  let registered = false;

  async function invoke(agentId, operation, input, signal) {
    if (!validAgent(agentId)) throw new Error('Invalid agent ID');
    const allowRoot = operation === 'list' || operation === 'search';
    const workspacePath = validateWorkspacePath(input.path ?? (allowRoot ? '.' : ''), allowRoot);
    if (operation === 'write' &&
        (typeof input.content !== 'string' || Buffer.byteLength(input.content, 'utf8') > MAX_WRITE_BYTES)) {
      throw new Error('Workspace writes are limited to 128 KiB of UTF-8 text');
    }
    if (operation === 'search' &&
        (typeof input.query !== 'string' || input.query.length < 1 || input.query.length > 256)) {
      throw new Error('Workspace search query must contain 1-256 characters');
    }

    const desktop = await desktopAdapter.ensureDesktop(agentId, signal);
    if (!desktop || typeof desktop.id !== 'string' || desktop.agentId !== agentId) {
      throw new Error('Filesystem operation did not resolve an agent-owned desktop');
    }
    const body = {
      operation,
      path: workspacePath,
      ...(operation === 'write' ? { content: input.content } : {}),
      ...(operation === 'search' ? { query: input.query } : {})
    };
    const response = await fetchImpl(
      baseUrl + '/desktops/' + encodeURIComponent(desktop.id) + '/files',
      {
        method: 'POST',
        headers: {
          authorization: 'Bearer ' + token,
          'x-grokbot-agent': agentId,
          'content-type': 'application/json'
        },
        body: JSON.stringify(body),
        signal,
        redirect: 'error'
      }
    );
    let result;
    try { result = await response.json(); }
    catch { throw new Error('Desktop manager returned invalid filesystem JSON'); }
    if (!response.ok || result?.ok !== true) {
      throw new Error('Workspace operation failed (HTTP ' + response.status + ')' +
        (result?.error ? ': ' + String(result.error).slice(0, 400) : ''));
    }
    if (operation === 'read' && result.encoding === 'base64' && typeof result.content === 'string') {
      const data = Buffer.from(result.content, 'base64');
      if (data.length > MAX_READ_BYTES) throw new Error('Filesystem read exceeded 512 KiB');
      try {
        result = {
          ...result,
          encoding: 'utf-8',
          content: new TextDecoder('utf-8', { fatal: true }).decode(data)
        };
      } catch {
        // Preserve binary data as base64 rather than returning corrupted text.
      }
    }
    return result;
  }

  function register() {
    if (registered) return;
    const path = { type: 'string', minLength: 1, maxLength: 1024 };
    const definitions = [
      descriptor('filesystem.list', 'List workspace files',
        'List entries in your assigned workspace. Results are bounded; symlinks are omitted.',
        { type: 'object', properties: { path }, required: [], additionalProperties: false },
        'read-only', 'filesystem:read',
        (args, context) => invoke(context.agentId, 'list', args, context.signal)),
      descriptor('filesystem.stat', 'Inspect workspace metadata',
        'Inspect the type and size of one workspace-relative file or directory. Symlinks are inaccessible.',
        { type: 'object', properties: { path }, required: ['path'], additionalProperties: false },
        'read-only', 'filesystem:read',
        (args, context) => invoke(context.agentId, 'stat', args, context.signal)),
      descriptor('filesystem.read', 'Read workspace file',
        'Read one regular file from your workspace, up to 512 KiB. UTF-8 text is returned as text; binary files remain base64.',
        { type: 'object', properties: { path }, required: ['path'], additionalProperties: false },
        'read-only', 'filesystem:read',
        (args, context) => invoke(context.agentId, 'read', args, context.signal)),
      descriptor('filesystem.search', 'Search workspace text',
        'Search bounded UTF-8 text files in your workspace by case-insensitive substring. Symlink targets are never followed.',
        { type: 'object', properties: {
          path: { type: 'string', maxLength: 1024 },
          query: { type: 'string', minLength: 1, maxLength: 256 }
        }, required: ['query'], additionalProperties: false },
        'read-only', 'filesystem:read',
        (args, context) => invoke(context.agentId, 'search', args, context.signal)),
      descriptor('filesystem.write', 'Write workspace file',
        'Create or replace a UTF-8 text file in your workspace, up to 128 KiB. Requires an explicit filesystem-write grant.',
        { type: 'object', properties: {
          path: { type: 'string', minLength: 1, maxLength: 1024 },
          content: { type: 'string', maxLength: MAX_WRITE_BYTES }
        }, required: ['path', 'content'], additionalProperties: false },
        'normal-execution', 'filesystem:write',
        (args, context) => invoke(context.agentId, 'write', args, context.signal)),
      descriptor('filesystem.mkdir', 'Create workspace directory',
        'Create one directory inside your workspace. Requires an explicit filesystem-write grant.',
        { type: 'object', properties: { path }, required: ['path'], additionalProperties: false },
        'normal-execution', 'filesystem:write',
        (args, context) => invoke(context.agentId, 'mkdir', args, context.signal)),
      descriptor('filesystem.delete', 'Delete workspace file',
        'Delete one regular workspace file. Symbolic links and directories cannot be deleted. Human approval is required.',
        { type: 'object', properties: { path }, required: ['path'], additionalProperties: false },
        'sensitive-operation', 'filesystem:delete',
        (args, context) => invoke(context.agentId, 'delete', args, context.signal), true)
    ];
    for (const item of definitions) {
      const execute = item._execute;
      const { _execute, ...toolDescriptor } = item;
      registry.register({ descriptor: toolDescriptor, execute });
    }
    registered = true;
  }

  function assignAgent(agentId, config = {}) {
    if (!validAgent(agentId)) throw new TypeError('Invalid agent ID');
    register();
    const assigned = [];
    const allowRead = config.allowFilesystemAccess === true || config.allowFilesystemWrite === true;
    if (allowRead) {
      for (const id of ['filesystem.list', 'filesystem.stat', 'filesystem.read', 'filesystem.search']) {
        assigned.push(registry.assignAgentTool(agentId, id, {
          scopes: ['filesystem:read'],
          maxPermissionLevel: 'read-only'
        }));
      }
    }
    if (config.allowFilesystemWrite === true) {
      for (const id of ['filesystem.write', 'filesystem.mkdir']) {
        assigned.push(registry.assignAgentTool(agentId, id, {
          scopes: ['filesystem:write'],
          maxPermissionLevel: 'normal-execution'
        }));
      }
      assigned.push(registry.assignAgentTool(agentId, 'filesystem.delete', {
        scopes: ['filesystem:delete'],
        maxPermissionLevel: 'sensitive-operation'
      }));
    }
    return assigned;
  }

  return { register, assignAgent, invoke };
}
