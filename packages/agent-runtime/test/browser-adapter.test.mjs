import test from 'node:test';
import assert from 'node:assert/strict';
import { createToolRegistry } from '../../tool-system/src/registry.mjs';
import { createPlaywrightBrowserAdapter, createBrowserUrlPolicy } from '../src/browser-adapter.mjs';

const TOKEN = 'browser-adapter-test-token-with-more-than-32-characters';
const PNG = Buffer.from('89504e470d0a1a0a00000000000000010000000100000001', 'hex');

function createFakePlaywright() {
  const calls = [];
  let currentUrl = 'about:blank';
  let fieldValue = '';
  let routeHandler;
  let closed = false;
  const body = '<h1>Hello world</h1><button>Continue</button>';
  const locator = {
    count: async () => 1,
    click: async () => { calls.push('click'); },
    fill: async (value) => { fieldValue = value; calls.push('fill:' + value); },
    inputValue: async () => fieldValue,
    nth() { return this; },
    innerText: async () => body,
    evaluateAll: async () => [{ tag: 'button', role: 'button', label: 'Continue', disabled: false }]
  };
  const page = {
    isClosed: () => closed,
    close: async () => { closed = true; calls.push('close'); },
    bringToFront: async () => { calls.push('bringToFront'); },
    url: () => currentUrl,
    title: async () => 'Test Page',
    goto: async (url) => { currentUrl = url; calls.push('goto:' + url); },
    locator: () => locator,
    getByRole: () => locator,
    getByLabel: () => locator,
    getByPlaceholder: () => locator,
    getByText: () => locator,
    getByTestId: () => locator,
    waitForTimeout: async () => {},
    screenshot: async () => PNG,
    mouse: { wheel: async (deltaX, deltaY) => { calls.push('wheel:' + deltaX + ':' + deltaY); } },
    setDefaultTimeout: () => {}
  };
  const context = {
    pages: () => closed ? [] : [page],
    route: async (_pattern, handler) => { routeHandler = handler; },
    newPage: async () => { closed = false; calls.push('newPage'); return page; }
  };
  const browser = {
    contexts: () => [context],
    close: async () => {},
    on: () => {}
  };
  const chromium = {
    connectOverCDP: async (endpoint) => {
      calls.push('connect:' + endpoint);
      return browser;
    }
  };
  return {
    chromium, calls, page, context,
    runRoute: async (url) => {
      let result = 'continued';
      const route = {
        request: () => ({ url: () => url }),
        continue: async () => { result = 'continued'; },
        abort: async () => { result = 'aborted'; }
      };
      await routeHandler(route);
      return result;
    }
  };
}

function fakeFetch() {
  return async (url, init = {}) => {
    if (String(url).endsWith('/json/version')) {
      return new Response(JSON.stringify({
        webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/browser/test-browser-id'
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    assert.equal(init.headers.authorization, 'Bearer ' + TOKEN);
    assert.equal(init.headers['x-grokbot-agent'], 'agent-a');
    if (String(url).endsWith('/desktops')) {
      return new Response(JSON.stringify({
        desktops: [{ id: '10000000-0000-4000-8000-000000000001', agentId: 'agent-a', status: 'running', browserPort: 26001 }]
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ error: 'not found' }), { status: 404 });
  };
}

function setup(options = {}) {
  const approvals = [];
  const registry = createToolRegistry({
    requestApproval: async (request) => {
      approvals.push(request);
      return { approved: true, inputDigest: request.inputDigest };
    }
  });
  const desktopAdapter = { ensureDesktop: async () => ({ agentId: 'agent-a' }) };
  const fake = createFakePlaywright();
  const adapter = createPlaywrightBrowserAdapter({
    registry,
    desktopAdapter,
    token: TOKEN,
    managerUrl: 'http://127.0.0.1:8890',
    fetchImpl: fakeFetch(),
    chromium: fake.chromium,
    allowedHosts: ['docs.example.test'],
    resolveHost: async () => [{ address: '93.184.216.34', family: 4 }],
    ...options
  });
  return { registry, adapter, approvals, fake };
}

test('registers Playwright tools and applies distinct read/control grants per agent', async () => {
  const { registry, adapter } = setup();
  await adapter.assignAgent('agent-a', { allowBrowserControl: true });
  await adapter.assignAgent('agent-b', { allowBrowserControl: false });
  assert.deepEqual(registry.discover('agent-a').map((tool) => tool.id).sort(), [
    'browser.click', 'browser.fill', 'browser.inspect', 'browser.navigate', 'browser.screenshot', 'browser.scroll',
    'browser.tab.close', 'browser.tab.new', 'browser.tab.select', 'browser.tabs'
  ]);
  assert.deepEqual(registry.discover('agent-b').map((tool) => tool.id).sort(), [
    'browser.inspect', 'browser.screenshot', 'browser.tabs'
  ]);
});

test('blocks navigation outside the explicit host allowlist and blocks private addresses', async () => {
  const policy = createBrowserUrlPolicy({
    allowedHosts: ['docs.example.test'],
    resolveHost: async () => [{ address: '192.168.1.10', family: 4 }]
  });
  await assert.rejects(() => policy.assertAllowedUrl('https://other.example.test/'), /administrator allowlist/);
  await assert.rejects(() => policy.assertAllowedUrl('https://docs.example.test/'), /private or non-public/);
  await assert.rejects(() => policy.assertAllowedUrl('http://127.0.0.1/'), /local or IP-literal/);
});

test('inspects page text and interactive elements without running page-supplied code', async () => {
  const { registry, adapter } = setup();
  await adapter.assignAgent('agent-a');
  const result = await registry.invoke({
    toolId: 'browser.inspect', version: '1.0.0', agentId: 'agent-a', input: {}
  });
  assert.equal(result.ok, true);
  assert.equal(result.data.title, 'Test Page');
  assert.match(result.data.text, /Hello world/);
  assert.equal(result.data.interactiveElements[0].label, 'Continue');
});

test('navigation and actions require central approval and return a fresh screenshot', async () => {
  const { registry, adapter, approvals, fake } = setup();
  await adapter.assignAgent('agent-a', { allowBrowserControl: true });
  const navigate = await registry.invoke({
    toolId: 'browser.navigate', version: '1.0.0', agentId: 'agent-a',
    input: { url: 'https://docs.example.test/start' }
  });
  assert.equal(navigate.ok, true);
  assert.equal(navigate.data.mimeType, 'image/png');
  assert.ok(approvals.some((entry) => entry.toolId === 'browser.navigate'));
  const clicked = await registry.invoke({
    toolId: 'browser.click', version: '1.0.0', agentId: 'agent-a',
    input: { locator: { kind: 'role', role: 'button', value: 'Continue' } }
  });
  assert.equal(clicked.ok, true);
  assert.equal(clicked.data.actionVerifiedBy, 'post-action DOM and screenshot');
  assert.ok(approvals.some((entry) => entry.toolId === 'browser.click'));
  assert.ok(fake.calls.some((call) => call.startsWith('connect:ws://127.0.0.1:26001/devtools/browser/test-browser-id')));
});

test('blocks ambiguous locators and verifies field contents after fill', async () => {
  const { registry, adapter, fake } = setup();
  await adapter.assignAgent('agent-a', { allowBrowserControl: true });
  const fill = await registry.invoke({
    toolId: 'browser.fill', version: '1.0.0', agentId: 'agent-a',
    input: { locator: { kind: 'label', value: 'Name' }, value: 'Joshua' }
  });
  assert.equal(fill.ok, true);
  assert.equal(fill.data.actionVerifiedBy, 'post-fill field value, DOM and screenshot');
  assert.ok(fake.calls.includes('fill:Joshua'));
});

test('rejects browser control by default and refuses navigation without a host allowlist', async () => {
  const { registry, adapter, fake } = setup({ allowedHosts: [] });
  await adapter.assignAgent('agent-a');
  const denied = await registry.invoke({
    toolId: 'browser.navigate', version: '1.0.0', agentId: 'agent-a',
    input: { url: 'https://docs.example.test/' }
  });
  assert.equal(denied.ok, false);
  assert.equal(denied.error.code, 'TOOL_UNAUTHORIZED');
  assert.equal(fake.calls.length, 0);
});

test('browser context request guard blocks subresources outside the administrator allowlist', async () => {
  const { adapter, fake } = setup();
  await adapter.assignAgent('agent-a');
  await adapter.tabs('agent-a');
  assert.equal(await fake.runRoute('https://docs.example.test/app.js'), 'continued');
  assert.equal(await fake.runRoute('https://not-allowed.example/track.js'), 'aborted');
  assert.equal(await fake.runRoute('http://127.0.0.1/admin'), 'aborted');
});

test('browser scroll is granted only with browser control and returns DOM/screenshot verification', async () => {
  const { registry, adapter, fake } = setup();
  await adapter.assignAgent('agent-a', { allowBrowserControl: true });
  await adapter.assignAgent('agent-b', { allowBrowserControl: false });
  assert.ok(registry.discover('agent-a').some((tool) => tool.id === 'browser.scroll'));
  assert.ok(!registry.discover('agent-b').some((tool) => tool.id === 'browser.scroll'));
  const result = await registry.invoke({
    toolId: 'browser.scroll', version: '1.0.0', agentId: 'agent-a',
    input: { deltaX: 0, deltaY: 600 }
  });
  assert.equal(result.ok, true);
  assert.equal(result.data.actionVerifiedBy, 'post-scroll DOM and screenshot');
  assert.match(fake.calls.find((call) => call.startsWith('wheel:')), /^wheel:0:600$/);
});


test('browser tab select, create and close are scoped, verified and approval-gated where destructive', async () => {
  const { registry, adapter, approvals, fake } = setup();
  await adapter.assignAgent('agent-a', { allowBrowserControl: true });
  await adapter.assignAgent('agent-b', { allowBrowserControl: false });

  const selected = await registry.invoke({
    toolId: 'browser.tab.select', version: '1.0.0', agentId: 'agent-a', input: { index: 0 }
  });
  assert.equal(selected.ok, true);
  assert.equal(selected.data.selectedTab, 0);
  assert.equal(selected.data.actionVerifiedBy, 'selected tab URL, DOM and screenshot');
  assert.ok(fake.calls.includes('bringToFront'));

  const created = await registry.invoke({
    toolId: 'browser.tab.new', version: '1.0.0', agentId: 'agent-a', input: {}
  });
  assert.equal(created.ok, true);
  assert.equal(created.data.actionVerifiedBy, 'new tab created and screenshot captured');
  assert.ok(fake.calls.includes('newPage'));

  const closed = await registry.invoke({
    toolId: 'browser.tab.close', version: '1.0.0', agentId: 'agent-a', input: { index: 0 }
  });
  assert.equal(closed.ok, true);
  assert.equal(closed.data.actionVerifiedBy, 'closed tab absent; browser has no remaining tabs');
  assert.ok(approvals.some((entry) => entry.toolId === 'browser.tab.close'));

  for (const toolId of ['browser.tab.select', 'browser.tab.new', 'browser.tab.close']) {
    assert.ok(!registry.discover('agent-b').some((tool) => tool.id === toolId));
  }
});

test('browser tab operations reject out-of-range indexes without changing the browser', async () => {
  const { adapter, fake } = setup();
  await adapter.assignAgent('agent-a', { allowBrowserControl: true });
  await assert.rejects(() => adapter.selectTab('agent-a', 2), /outside the open tab list/);
  await assert.rejects(() => adapter.closeTab('agent-a', -1), /index must be an integer/);
  assert.ok(!fake.calls.includes('close'));
});
