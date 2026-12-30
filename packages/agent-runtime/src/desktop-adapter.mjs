const MAX_SCREENSHOT_BYTES = 8 * 1024 * 1024;
const MAX_SCREENSHOT_B64 = Math.ceil(MAX_SCREENSHOT_BYTES * 4 / 3) + 16;

function loopbackUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw new TypeError('Desktop manager URL must be valid'); }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (url.protocol !== 'http:' || !['127.0.0.1', '::1', 'localhost'].includes(host) ||
      url.username || url.password || url.search || url.hash) {
    throw new TypeError('Desktop manager must be an HTTP loopback endpoint; use the bearer token separately');
  }
  return url.toString().replace(/\/$/, '');
}

function descriptorFor(id, name, description, inputSchema, execute, level, scope) {
  return {
    id, name, description, version: '1.0.0', category: 'computer',
    inputSchema,
    outputSchema: {
      type: 'object',
      properties: {
        ok: { type: 'boolean' }, action: { type: 'string' },
        mimeType: { type: 'string' }, base64: { type: 'string', maxLength: MAX_SCREENSHOT_B64 },
        width: { type: 'integer' }, height: { type: 'integer' },
        capturedAt: { type: 'string' }, screenshotCaptured: { type: 'boolean' }
      },
      required: ['ok'], additionalProperties: true
    },
    permissions: { level, scopes: [scope] },
    supportedAgents: ['*'],
    execution: {
      environment: 'desktop', timeoutMs: 30_000, maxInputBytes: 16 * 1024,
      maxOutputBytes: 12 * 1024 * 1024, maxConcurrent: 1,
      retryPolicy: 'never', maxRetries: 0
    },
    security: { classification: 'internal', requiresApproval: false, redactFields: ['text'] },
    documentation: 'Host-side adapter to the loopback desktop manager.',
    _execute: execute
  };
}

function validAgent(agentId) {
  return typeof agentId === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/.test(agentId);
}

export function createDesktopRegistryAdapter(options = {}) {
  const registry = options.registry;
  if (!registry || typeof registry.register !== 'function' || typeof registry.assignAgentTool !== 'function') {
    throw new TypeError('A GrokBot tool registry is required');
  }
  const baseUrl = loopbackUrl(options.managerUrl ?? 'http://127.0.0.1:8890');
  const token = options.token;
  if (typeof token !== 'string' || token.length < 32) {
    throw new TypeError('Desktop manager bearer token must be at least 32 characters');
  }
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') throw new TypeError('fetch implementation is required');
  const desktops = new Map();
  const inFlight = new Map();
  let registered = false;

  async function request(path, agentId, init = {}) {
    const response = await fetchImpl(baseUrl + path, {
      ...init,
      headers: {
        authorization: 'Bearer ' + token,
        'x-grokbot-agent': agentId,
        ...(init.body ? { 'content-type': 'application/json' } : {}),
        ...(init.headers ?? {})
      },
      signal: init.signal
    });
    if (!response.ok) {
      let detail = '';
      try { detail = (await response.json()).error ?? ''; } catch {}
      const error = new Error('Desktop manager returned HTTP ' + response.status + (detail ? ': ' + detail : ''));
      error.status = response.status;
      throw error;
    }
    return response;
  }

  async function ensureDesktop(agentId, signal) {
    if (!validAgent(agentId)) throw new Error('Invalid agent ID');
    if (desktops.has(agentId)) return desktops.get(agentId);
    if (inFlight.has(agentId)) return inFlight.get(agentId);
    const pending = (async () => {
      const list = await (await request('/desktops', agentId, { method: 'GET', signal })).json();
      if (!Array.isArray(list.desktops)) throw new Error('Desktop manager returned an invalid desktop list');
      let desktop = list.desktops.find((item) => item.agentId === agentId);
      if (!desktop) {
        try {
          desktop = await (await request('/desktops', agentId, {
            method: 'POST', body: JSON.stringify({ agentId }), signal
          })).json();
        } catch (error) {
          if (error.status !== 409) throw error;
          const refreshed = await (await request('/desktops', agentId, { method: 'GET', signal })).json();
          desktop = refreshed.desktops?.find((item) => item.agentId === agentId);
          if (!desktop) throw error;
        }
      }
      if (!desktop || typeof desktop.id !== 'string' || desktop.agentId !== agentId) {
        throw new Error('Desktop manager did not return an agent-owned desktop');
      }
      if (desktop.status !== 'running') {
        await request('/desktops/' + encodeURIComponent(desktop.id) + '/start', { method: 'POST', signal });
      }
      const active = { ...desktop, status: 'running' };
      desktops.set(agentId, active);
      return active;
    })();
    inFlight.set(agentId, pending);
    try { return await pending; } finally { inFlight.delete(agentId); }
  }

  async function screenshot(agentId, signal) {
    const desktop = await ensureDesktop(agentId, signal);
    const response = await request('/desktops/' + encodeURIComponent(desktop.id) + '/screenshot', agentId, { method: 'GET', signal });
    if (response.headers.get('content-type') !== 'image/png') throw new Error('Desktop screenshot did not return PNG content');
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length < 24 || bytes.length > MAX_SCREENSHOT_BYTES ||
        bytes.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') {
      throw new Error('Desktop screenshot was invalid or exceeded the image size limit');
    }
    return {
      ok: true, mimeType: 'image/png', base64: bytes.toString('base64'),
      width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20),
      capturedAt: new Date().toISOString()
    };
  }

  async function action(agentId, actionName, body, signal) {
    const desktop = await ensureDesktop(agentId, signal);
    const response = await request('/desktops/' + encodeURIComponent(desktop.id) + '/actions/' + actionName, agentId, {
      method: 'POST', body: JSON.stringify(body), signal
    });
    const result = await response.json();
    if (result.ok !== true || result.agentId !== agentId) {
      throw new Error('Desktop action did not return an agent-scoped success result');
    }
    const screen = await screenshot(agentId, signal);
    return {
      ok: true, action: actionName, screenshotCaptured: true, mimeType: screen.mimeType,
      base64: screen.base64, width: screen.width, height: screen.height, capturedAt: screen.capturedAt
    };
  }

  function register() {
    if (registered) return;
    const items = [
      descriptorFor('desktop.screenshot', 'Desktop screenshot',
        'Capture your assigned desktop. Inspect the image before deciding what to click or type.',
        { type: 'object', properties: {}, required: [], additionalProperties: false },
        (_args, context) => screenshot(context.agentId, context.signal), 'read-only', 'desktop:read'),
      descriptorFor('desktop.click', 'Desktop click',
        'Click a pixel on your assigned desktop and capture a fresh screenshot. Inspect the screenshot to verify the change before repeating.',
        { type: 'object', properties: {
          x: { type: 'integer', minimum: 0, maximum: 4095 },
          y: { type: 'integer', minimum: 0, maximum: 4095 },
          button: { type: 'integer', enum: [1, 2, 3] }
        }, required: ['x', 'y', 'button'], additionalProperties: false },
        (args, context) => action(context.agentId, 'click', args, context.signal), 'normal-execution', 'desktop:control'),
      descriptorFor('desktop.doubleClick', 'Desktop double-click',
        'Double-click a pixel on your assigned desktop and capture a fresh screenshot to verify the result.',
        { type: 'object', properties: {
          x: { type: 'integer', minimum: 0, maximum: 4095 },
          y: { type: 'integer', minimum: 0, maximum: 4095 },
          button: { type: 'integer', enum: [1, 2, 3] }
        }, required: ['x', 'y', 'button'], additionalProperties: false },
        (args, context) => action(context.agentId, 'double-click', args, context.signal), 'normal-execution', 'desktop:control'),
      descriptorFor('desktop.move', 'Desktop move pointer',
        'Move the pointer to a pixel on your assigned desktop and capture a fresh screenshot to verify the pointer location.',
        { type: 'object', properties: {
          x: { type: 'integer', minimum: 0, maximum: 4095 },
          y: { type: 'integer', minimum: 0, maximum: 4095 }
        }, required: ['x', 'y'], additionalProperties: false },
        (args, context) => action(context.agentId, 'move', args, context.signal), 'normal-execution', 'desktop:control'),
      descriptorFor('desktop.doubleClick', 'Desktop double-click',
        'Double-click a pixel on your assigned desktop and capture a fresh screenshot to verify the result.',
        { type: 'object', properties: {
          x: { type: 'integer', minimum: 0, maximum: 4095 },
          y: { type: 'integer', minimum: 0, maximum: 4095 },
          button: { type: 'integer', enum: [1, 2, 3] }
        }, required: ['x', 'y', 'button'], additionalProperties: false },
        (args, context) => action(context.agentId, 'double-click', args, context.signal), 'normal-execution', 'desktop:control'),
      descriptorFor('desktop.move', 'Desktop move pointer',
        'Move the pointer to a pixel on your assigned desktop and capture a fresh screenshot to verify the pointer location.',
        { type: 'object', properties: {
          x: { type: 'integer', minimum: 0, maximum: 4095 },
          y: { type: 'integer', minimum: 0, maximum: 4095 }
        }, required: ['x', 'y'], additionalProperties: false },
        (args, context) => action(context.agentId, 'move', args, context.signal), 'normal-execution', 'desktop:control'),
      descriptorFor('desktop.type', 'Desktop type text',
        'Type text into the focused desktop element and capture a fresh screenshot. Inspect it; do not blindly repeat text entry.',
        { type: 'object', properties: { text: { type: 'string', minLength: 1, maxLength: 4000 } },
          required: ['text'], additionalProperties: false },
        (args, context) => action(context.agentId, 'type', args, context.signal), 'normal-execution', 'desktop:control'),
      descriptorFor('desktop.key', 'Desktop key press',
        'Press a key or combination on your assigned desktop and capture a fresh screenshot. Inspect the result before repeating.',
        { type: 'object', properties: { keys: { type: 'string', minLength: 1, maxLength: 64 } },
          required: ['keys'], additionalProperties: false },
        (args, context) => action(context.agentId, 'key', args, context.signal), 'normal-execution', 'desktop:control'),
      descriptorFor('desktop.scroll', 'Desktop scroll',
        'Scroll vertically or horizontally at the given pointer location and inspect the fresh screenshot to verify the visible change.',
        { type: 'object', properties: {
          x: { type: 'integer', minimum: 0, maximum: 4095 },
          y: { type: 'integer', minimum: 0, maximum: 4095 },
          deltaX: { type: 'integer', minimum: -2000, maximum: 2000 },
          deltaY: { type: 'integer', minimum: -2000, maximum: 2000 }
        }, required: ['deltaX', 'deltaY'], additionalProperties: false },
        (args, context) => action(context.agentId, 'scroll', args, context.signal), 'normal-execution', 'desktop:control')
    ];
    for (const original of items) {
      const execute = original._execute;
      const { _execute, ...descriptor } = original;
      registry.register({ descriptor, execute });
    }
    registered = true;
  }

  function assignAgent(agentId, options = {}) {
    if (!validAgent(agentId)) throw new TypeError('Invalid agent ID');
    register();
    const assigned = [registry.assignAgentTool(agentId, 'desktop.screenshot', {
      scopes: ['desktop:read'], maxPermissionLevel: 'read-only'
    })];
    if (options.allowDesktopControl === true) {
      for (const id of ['desktop.click', 'desktop.doubleClick', 'desktop.move', 'desktop.type', 'desktop.key', 'desktop.scroll']) {
        assigned.push(registry.assignAgentTool(agentId, id, {
          scopes: ['desktop:control'], maxPermissionLevel: 'normal-execution'
        }));
      }
    }
    return assigned;
  }

  return { register, assignAgent, ensureDesktop, screenshot, action };
}
