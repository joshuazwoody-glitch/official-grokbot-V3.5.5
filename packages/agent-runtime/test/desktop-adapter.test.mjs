import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createToolRegistry } from '../../tool-system/src/registry.mjs';
import { createDesktopRegistryAdapter } from '../src/desktop-adapter.mjs';

const TOKEN = 'desktop-adapter-test-token-at-least-32-characters';

async function withManager(t) {
  const calls = [];
  const desktop = { id: '10000000-0000-4000-8000-000000000001', agentId: 'agent-a', status: 'running' };
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
    calls.push({ method: req.method, url: req.url, agent: req.headers['x-grokbot-agent'], auth: req.headers.authorization, body });
    if (req.url === '/desktops' && req.method === 'GET') return json(res, 200, { desktops: [desktop] });
    if (req.url === '/desktops/' + desktop.id + '/screenshot') {
      const png = Buffer.from('89504e470d0a1a0a00000000000000010000000100000001', 'hex');
      res.writeHead(200, { 'content-type': 'image/png', 'content-length': png.length });
      return res.end(png);
    }
    if (req.url.startsWith('/desktops/' + desktop.id + '/actions/')) {
      return json(res, 200, { ok: true, agentId: 'agent-a', action: req.url.split('/').at(-1) });
    }
    return json(res, 404, { error: 'not found' });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { baseUrl: 'http://127.0.0.1:' + server.address().port, calls };
}

function json(res, status, value) {
  const data = JSON.stringify(value);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) });
  res.end(data);
}

test('registers desktop tools but discovers only explicitly assigned tools', async (t) => {
  const { baseUrl } = await withManager(t);
  const registry = createToolRegistry();
  const adapter = createDesktopRegistryAdapter({ registry, managerUrl: baseUrl, token: TOKEN });
  adapter.assignAgent('agent-a', { allowDesktopControl: true });
  adapter.assignAgent('agent-b');
  assert.deepEqual(registry.discover('agent-a').map((tool) => tool.id).sort(),
    ['desktop.click', 'desktop.double-click', 'desktop.key', 'desktop.move', 'desktop.screenshot', 'desktop.scroll', 'desktop.type']);
  assert.deepEqual(registry.discover('agent-b').map((tool) => tool.id), ['desktop.screenshot']);
});

test('desktop screenshot is returned as validated PNG data for model perception', async (t) => {
  const { baseUrl, calls } = await withManager(t);
  const registry = createToolRegistry();
  const adapter = createDesktopRegistryAdapter({ registry, managerUrl: baseUrl, token: TOKEN });
  adapter.assignAgent('agent-a', { allowDesktopControl: true });
  const result = await registry.invoke({
    toolId: 'desktop.screenshot', version: '1.0.0', agentId: 'agent-a', taskId: 'task-1', input: {}
  });
  assert.equal(result.ok, true);
  assert.equal(result.data.mimeType, 'image/png');
  assert.equal(result.data.width, 1);
  assert.equal(result.data.height, 1);
  assert.ok(result.data.base64.length > 0);
  assert.ok(calls.every((call) => call.auth === 'Bearer ' + TOKEN));
  assert.ok(calls.length > 0);
  assert.ok(calls.every((call) => call.agent === 'agent-a'), JSON.stringify(calls));
  assert.ok(calls.some((call) => call.url.endsWith('/screenshot') && call.agent === 'agent-a'));
});

test('desktop click is followed by a screenshot for action verification', async (t) => {
  const { baseUrl, calls } = await withManager(t);
  const registry = createToolRegistry();
  const adapter = createDesktopRegistryAdapter({ registry, managerUrl: baseUrl, token: TOKEN });
  adapter.assignAgent('agent-a', { allowDesktopControl: true });
  const result = await registry.invoke({
    toolId: 'desktop.click', version: '1.0.0', agentId: 'agent-a', taskId: 'task-2',
    input: { x: 10, y: 20, button: 1 }
  });
  assert.equal(result.ok, true);
  assert.equal(result.data.screenshotCaptured, true);
  assert.equal(result.data.action, 'click');
  assert.ok(calls.some((call) => call.url.endsWith('/actions/click') && call.agent === 'agent-a'));
  assert.ok(calls.some((call) => call.url.endsWith('/screenshot') && call.agent === 'agent-a'));
});

test('unassigned desktop control tool fails before making manager requests', async (t) => {
  const { baseUrl, calls } = await withManager(t);
  const registry = createToolRegistry();
  const adapter = createDesktopRegistryAdapter({ registry, managerUrl: baseUrl, token: TOKEN });
  adapter.assignAgent('agent-a');
  const result = await registry.invoke({
    toolId: 'desktop.click', version: '1.0.0', agentId: 'agent-a', taskId: 'task-3',
    input: { x: 1, y: 1, button: 1 }
  });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'TOOL_UNAUTHORIZED');
  assert.equal(calls.length, 0);
});

test('rejects non-loopback desktop manager endpoints', () => {
  const registry = createToolRegistry();
  assert.throws(() => createDesktopRegistryAdapter({
    registry, managerUrl: 'http://192.168.1.2:8890', token: TOKEN
  }), /loopback/);
});

test('desktop scroll is a registry-authorized action followed by a fresh screenshot', async (t) => {
  const { baseUrl, calls } = await withManager(t);
  const registry = createToolRegistry();
  const adapter = createDesktopRegistryAdapter({ registry, managerUrl: baseUrl, token: TOKEN });
  adapter.assignAgent('agent-a', { allowDesktopControl: true });
  const result = await registry.invoke({
    toolId: 'desktop.scroll', version: '1.0.0', agentId: 'agent-a', taskId: 'task-scroll',
    input: { x: 20, y: 30, deltaX: 0, deltaY: 400 }
  });
  assert.equal(result.ok, true);
  assert.equal(result.data.action, 'scroll');
  assert.equal(result.data.screenshotCaptured, true);
  assert.ok(calls.some((call) => call.url.endsWith('/actions/scroll') &&
    call.agent === 'agent-a' && call.body.deltaY === 400));
  assert.ok(calls.some((call) => call.url.endsWith('/screenshot') && call.agent === 'agent-a'));
});

test('desktop scroll is not discoverable or executable without desktop-control grant', async (t) => {
  const { baseUrl, calls } = await withManager(t);
  const registry = createToolRegistry();
  const adapter = createDesktopRegistryAdapter({ registry, managerUrl: baseUrl, token: TOKEN });
  adapter.assignAgent('agent-a');
  assert.ok(!registry.discover('agent-a').some((tool) => tool.id === 'desktop.scroll'));
  const result = await registry.invoke({
    toolId: 'desktop.scroll', version: '1.0.0', agentId: 'agent-a',
    input: { deltaX: 0, deltaY: 100 }
  });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'TOOL_UNAUTHORIZED');
  assert.equal(calls.length, 0);
});


test('double-click and pointer movement are assigned controls with screenshot verification', async (t) => {
  const { baseUrl, calls } = await withManager(t);
  const registry = createToolRegistry();
  const adapter = createDesktopRegistryAdapter({ registry, managerUrl: baseUrl, token: TOKEN });
  adapter.assignAgent('agent-a', { allowDesktopControl: true });
  const doubleClick = await registry.invoke({
    toolId: 'desktop.double-click', version: '1.0.0', agentId: 'agent-a', taskId: 'task-double-click',
    input: { x: 40, y: 50, button: 1 }
  });
  assert.equal(doubleClick.ok, true);
  assert.equal(doubleClick.data.action, 'double-click');
  assert.equal(doubleClick.data.screenshotCaptured, true);
  const move = await registry.invoke({
    toolId: 'desktop.move', version: '1.0.0', agentId: 'agent-a', taskId: 'task-move',
    input: { x: 100, y: 120 }
  });
  assert.equal(move.ok, true);
  assert.equal(move.data.action, 'move');
  assert.equal(move.data.screenshotCaptured, true);
  assert.ok(calls.some((call) => call.url.endsWith('/actions/double-click') && call.body.x === 40));
  assert.ok(calls.some((call) => call.url.endsWith('/actions/move') && call.body.y === 120));
});

test('double-click and pointer movement are not discoverable without desktop-control grant', async (t) => {
  const { baseUrl, calls } = await withManager(t);
  const registry = createToolRegistry();
  const adapter = createDesktopRegistryAdapter({ registry, managerUrl: baseUrl, token: TOKEN });
  adapter.assignAgent('agent-a');
  for (const toolId of ['desktop.double-click', 'desktop.move']) {
    assert.ok(!registry.discover('agent-a').some((tool) => tool.id === toolId));
    const input = toolId === 'desktop.double-click'
      ? { x: 10, y: 20, button: 1 }
      : { x: 10, y: 20 };
    const result = await registry.invoke({
      toolId, version: '1.0.0', agentId: 'agent-a', input
    });
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'TOOL_UNAUTHORIZED');
  }
  assert.equal(calls.length, 0);
});

  
test('double-click and pointer movement are assigned controls with screenshot verification', async (t) => {
  const { baseUrl, calls } = await withManager(t);
  const registry = createToolRegistry();
  const adapter = createDesktopRegistryAdapter({ registry, managerUrl: baseUrl, token: TOKEN });
  adapter.assignAgent('agent-a', { allowDesktopControl: true });
  const doubleClick = await registry.invoke({
    toolId: 'desktop.double-click', version: '1.0.0', agentId: 'agent-a', taskId: 'task-double-click',
    input: { x: 40, y: 50, button: 1 }
  });
  assert.equal(doubleClick.ok, true);
  assert.equal(doubleClick.data.action, 'double-click');
  assert.equal(doubleClick.data.screenshotCaptured, true);
  const move = await registry.invoke({
    toolId: 'desktop.move', version: '1.0.0', agentId: 'agent-a', taskId: 'task-move',
    input: { x: 100, y: 120 }
  });
  assert.equal(move.ok, true);
  assert.equal(move.data.action, 'move');
  assert.equal(move.data.screenshotCaptured, true);
  assert.ok(calls.some((call) => call.url.endsWith('/actions/double-click') && call.body.x === 40));
  assert.ok(calls.some((call) => call.url.endsWith('/actions/move') && call.body.y === 120));
});

test('double-click and pointer movement are not discoverable without desktop-control grant', async (t) => {
  const { baseUrl, calls } = await withManager(t);
  const registry = createToolRegistry();
  const adapter = createDesktopRegistryAdapter({ registry, managerUrl: baseUrl, token: TOKEN });
  adapter.assignAgent('agent-a');
  for (const toolId of ['desktop.double-click', 'desktop.move']) {
    assert.ok(!registry.discover('agent-a').some((tool) => tool.id === toolId));
    const result = await registry.invoke({
      toolId, version: '1.0.0', agentId: 'agent-a', input: { x: 10, y: 20, button: 1 }
    });
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'TOOL_UNAUTHORIZED');
  }
  assert.equal(calls.length, 0);
});
