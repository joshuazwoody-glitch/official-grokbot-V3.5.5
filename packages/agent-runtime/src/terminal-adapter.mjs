import { randomUUID } from 'node:crypto';
import { Buffer } from 'node:buffer';

const MAX_COMMAND_BYTES = 8192;
const MAX_OUTPUT_BYTES = 64 * 1024;
const MAX_TIMEOUT_MS = 120000;
const COMMAND_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function loopbackBase(value) {
  let url;
  try { url = new URL(value); } catch { throw new TypeError('Desktop manager URL is invalid'); }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (url.protocol !== 'http:' || !['127.0.0.1', '::1', 'localhost'].includes(host) ||
      url.username || url.password || url.search || url.hash) {
    throw new TypeError('Terminal adapter only supports a loopback desktop manager URL');
  }
  return url.toString().replace(/\/$/, '');
}

function validAgent(agentId) {
  return typeof agentId === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/.test(agentId);
}

function descriptor(id, name, description, inputSchema, permission, scope, timeoutMs = 15000) {
  return {
    id, name, description, version: '1.0.0', category: 'development',
    inputSchema, outputSchema: { type: 'object' }, supportedAgents: ['*'],
    permissions: { level: permission, scopes: [scope] },
    execution: {
      environment: 'desktop', timeoutMs, maxInputBytes: 12 * 1024,
      maxOutputBytes: 320 * 1024, maxConcurrent: 1,
      retryPolicy: 'never', maxRetries: 0
    },
    security: {
      // Terminal execution is intentionally enabled only by an explicit
      // per-agent capability grant. Once granted, developer commands should
      // not require a second approval for every shell invocation.
      classification: 'internal',
      requiresApproval: false, redactFields: ['command']
    },
    documentation: 'Runs only inside the requesting agent\'s isolated, non-root desktop container.',
  };
}

export function createTerminalRegistryAdapter(options = {}) {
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
  const createId = options.randomUUID ?? randomUUID;
  let registered = false;

  async function invoke(agentId, operation, input = {}, signal) {
    if (!validAgent(agentId)) throw new Error('Invalid agent ID');
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Terminal input must be an object');
    if (operation === 'start') {
      if (typeof input.command !== 'string' || !input.command.trim() ||
          Buffer.byteLength(input.command, 'utf8') > MAX_COMMAND_BYTES) {
        throw new Error('Command must contain 1-8192 UTF-8 bytes');
      }
      if (input.cwd !== undefined &&
          (typeof input.cwd !== 'string' || input.cwd.length > 1024 || input.cwd.includes('\\') ||
           input.cwd.startsWith('/') || (input.cwd !== '' && input.cwd !== '.' &&
           input.cwd.split('/').some((part) => part === '.' || part === '..' || part === '')))) {
        throw new Error('Working directory must be a safe relative workspace path');
      }
      if (input.timeoutMs !== undefined &&
          (!Number.isInteger(input.timeoutMs) || input.timeoutMs < 1000 || input.timeoutMs > MAX_TIMEOUT_MS)) {
        throw new Error('timeoutMs must be between 1000 and 120000');
      }
      if (input.maxOutputBytes !== undefined &&
          (!Number.isInteger(input.maxOutputBytes) || input.maxOutputBytes < 1024 || input.maxOutputBytes > MAX_OUTPUT_BYTES)) {
        throw new Error('maxOutputBytes must be between 1024 and 65536');
      }
    } else if (operation === 'poll' || operation === 'cancel') {
      if (typeof input.commandId !== 'string' || !COMMAND_ID.test(input.commandId)) {
        throw new Error('A valid commandId is required');
      }
    }

    const desktop = await desktopAdapter.ensureDesktop(agentId, signal);
    if (!desktop || typeof desktop.id !== 'string' || desktop.agentId !== agentId) {
      throw new Error('Terminal operation did not resolve an agent-owned desktop');
    }
    const commandId = operation === 'start' ? createId() : input.commandId;
    if (!COMMAND_ID.test(commandId)) throw new Error('Command ID generator returned an invalid UUID');
    const payload = operation === 'start'
      ? {
          operation, commandId, command: input.command,
          cwd: input.cwd || '.', timeoutMs: input.timeoutMs ?? 60000,
          maxOutputBytes: input.maxOutputBytes ?? MAX_OUTPUT_BYTES
        }
      : { operation, commandId };

    const url = baseUrl + '/desktops/' + encodeURIComponent(desktop.id) + '/terminal';
    const request = async (body, requestSignal) => {
      const response = await fetchImpl(url, {
        method: 'POST',
        headers: {
          authorization: 'Bearer ' + token,
          'x-grokbot-agent': agentId,
          'content-type': 'application/json'
        },
        body: JSON.stringify(body),
        signal: requestSignal,
        redirect: 'error'
      });
      let result;
      try { result = await response.json(); }
      catch { throw new Error('Desktop manager returned invalid terminal JSON'); }
      if (!response.ok || result?.ok !== true) {
        throw new Error('Terminal operation failed (HTTP ' + response.status + ')' +
          (result?.error ? ': ' + String(result.error).slice(0, 400) : ''));
      }
      return result;
    };

    try {
      return await request(payload, signal);
    } catch (error) {
      if (operation === 'start' && signal?.aborted) {
        try { await request({ operation: 'cancel', commandId }); } catch {}
        throw new Error('Terminal start was cancelled; cancellation was sent to the desktop');
      }
      throw error;
    }
  }

  function register() {
    if (registered) return;
    const definitions = [
      [descriptor('terminal.start', 'Start isolated terminal command',
        'Start a bounded shell command in your own persistent workspace. Use git, Node.js/npm, Python, build tools, tests and development servers here. Returns a commandId; poll it to collect output. Commands run as non-root inside your desktop container, not on the host.',
        { type: 'object', properties: {
          command: { type: 'string', minLength: 1, maxLength: MAX_COMMAND_BYTES },
          cwd: { type: 'string', maxLength: 1024 },
          timeoutMs: { type: 'integer', minimum: 1000, maximum: MAX_TIMEOUT_MS },
          maxOutputBytes: { type: 'integer', minimum: 1024, maximum: MAX_OUTPUT_BYTES }
        }, required: ['command'], additionalProperties: false },
        'normal-execution', 'terminal:execute'), 'start'],
      [descriptor('terminal.poll', 'Get terminal command output',
        'Read the current state, bounded stdout/stderr, exit code and duration for one command in your workspace.',
        { type: 'object', properties: {
          commandId: { type: 'string', minLength: 36, maxLength: 36 }
        }, required: ['commandId'], additionalProperties: false },
        'read-only', 'terminal:read'), 'poll'],
      [descriptor('terminal.cancel', 'Cancel terminal command',
        'Request termination of a running command and its process group inside your desktop container.',
        { type: 'object', properties: {
          commandId: { type: 'string', minLength: 36, maxLength: 36 }
        }, required: ['commandId'], additionalProperties: false },
        'normal-execution', 'terminal:control'), 'cancel']
    ];
    for (const [toolDescriptor, operation] of definitions) {
      registry.register({
        descriptor: toolDescriptor,
        execute: (args, context) => invoke(context.agentId, operation, args, context.signal)
      });
    }
    registered = true;
  }

  function assignAgent(agentId, config = {}) {
    if (!validAgent(agentId)) throw new TypeError('Invalid agent ID');
    register();
    if (config.allowTerminalExecution !== true) return [];
    return [
      registry.assignAgentTool(agentId, 'terminal.start', {
        scopes: ['terminal:execute'], maxPermissionLevel: 'normal-execution'
      }),
      registry.assignAgentTool(agentId, 'terminal.poll', {
        scopes: ['terminal:read'], maxPermissionLevel: 'read-only'
      }),
      registry.assignAgentTool(agentId, 'terminal.cancel', {
        scopes: ['terminal:control'], maxPermissionLevel: 'normal-execution'
      })
    ];
  }

  return { register, assignAgent, invoke };
}
