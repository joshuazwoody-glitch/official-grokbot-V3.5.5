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
      maxInputBytes: 160 * 1024,
      maxOutputBytes: 768 * 1024,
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
  if (typeof options.token !== 'string' || options.token.length < 32) {
    throw new TypeError('Desktop manager token must be at least 32 characters');
  }
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') throw new TypeError('fetch implementation is required');
  const token = options.token;
  let registered = false;

  async function invoke(agentId, operation, input, signal) {
    await desktopAdapter.ensureDesktop(agentId, signal);
    const listResponse = await fetchImpl(baseUrl + '/desktops', {
      method: 'GET',
      headers: { authorization: 'Bearer ' + token, 'x-grokbot-agent': agentId },
      signal
    });
    if (!listResponse.ok) throw new Error('Could not list assigned desktops (HTTP ' + listResponse.status + ')');
    const list = await listResponse.json();
    const desktop = list.desktops?.find((item) => item.agentId === agentId);
    if (!desktop || typeof desktop.id !== 'string') throw new Error('Agent has no assigned desktop');
    const response = await fetchImpl(baseUrl + '/desktops/' + encodeURIComponent(desktop.id) + '/files', {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + token,
        'x-grokbot-agent': agentId,
        'content-type': 'application/json'
      },
      body: JSON.stringify({ operation, ...input }),
      signal
    });
    if (!response.ok) {
      let message = '';
      try { message = (await response.json()).error ?? ''; } catch {}
      throw new Error('Workspace operation failed (HTTP ' + response.status + ')' + (message ? ': ' + message : ''));
    }
    const result = await response.json();
    if (result.ok !== true) throw new Error('Workspace helper did not confirm the operation');
    return result;
  }

  function register() {
    if (registered) return;
    const path = { type: 'string', minLength: 1, maxLength: 1024 };
    const items = [
      descriptor('filesystem.list', 'List workspace files',
        'List files and directories in your own workspace. Paths are relative to the workspace; use "." for the root.',
        { type: 'object', properties: { path }, required: ['path'], additionalProperties: false },
        'read-only', 'filesystem:read',
        (args, context) => invoke(context.agentId, 'list', args, context.signal)),
      descriptor('filesystem.stat', 'Inspect workspace file metadata',
        'Inspect the type and size of a file or directory in your own workspace.',
        { type: 'object', properties: { path }, required: ['path'], additionalProperties: false },
        'read-only', 'filesystem:read',
        (args, context) => invoke(context.agentId, 'stat', args, context.signal)),
      descriptor('filesystem.read', 'Read workspace file',
        'Read a regular file from your own workspace. The result contains base64-encoded bytes.',
        { type: 'object', properties: { path }, required: ['path'], additionalProperties: false },
        'read-only', 'filesystem:read',
        (args, context) => invoke(context.agentId, 'read', args, context.signal)),
      descriptor('filesystem.write', 'Write workspace file',
        'Create or replace a UTF-8 text file in your workspace. Requires human approval.',
        { type: 'object', properties: { path, content: { type: 'string', maxLength: 131072 } },
          required: ['path', 'content'], additionalProperties: false },
        'sensitive-operation', 'filesystem:write',
        (args, context) => invoke(context.agentId, 'write', args, context.signal), true),
      descriptor('filesystem.mkdir', 'Create workspace directory',
        'Create a single directory in your workspace. Requires human approval.',
        { type: 'object', properties: { path }, required: ['path'], additionalProperties: false },
        'sensitive-operation', 'filesystem:write',
        (args, context) => invoke(context.agentId, 'mkdir', args, context.signal), true),
      descriptor('filesystem.delete', 'Delete workspace file',
        'Delete a regular file in your workspace. Directories and symbolic links cannot be deleted. Requires human approval.',
        { type: 'object', properties: { path }, required: ['path'], additionalProperties: false },
        'sensitive-operation', 'filesystem:write',
        (args, context) => invoke(context.agentId, 'delete', args, context.signal), true)
    ];
    for (const item of items) {
      const execute = item._execute;
      const { _execute, ...toolDescriptor } = item;
      registry.register({ descriptor: toolDescriptor, execute });
    }
    registered = true;
  }

  function assignAgent(agentId, options = {}) {
    if (!validAgent(agentId)) throw new TypeError('Invalid agent ID');
    register();
    const assigned = [];
    for (const id of ['filesystem.list', 'filesystem.stat', 'filesystem.read']) {
      assigned.push(registry.assignAgentTool(agentId, id, {
        scopes: ['filesystem:read'],
        maxPermissionLevel: 'read-only'
      }));
    }
    if (options.allowFilesystemWrite === true) {
      for (const id of ['filesystem.write', 'filesystem.mkdir', 'filesystem.delete']) {
        assigned.push(registry.assignAgentTool(agentId, id, {
          scopes: ['filesystem:write'],
          maxPermissionLevel: 'sensitive-operation'
        }));
      }
    }
    return assigned;
  }

  return { register, assignAgent, invoke };
}
