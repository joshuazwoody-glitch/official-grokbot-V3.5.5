import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import net from 'node:net';
import { chromium } from 'playwright-core';
import { createRuntimeHost } from '../../apps/runtime-host/src/index.mjs';

const token = 'dashboard-playwright-test-token-with-more-than-32-characters';
const agents = new Map([
  ['agent-bob', { name: 'Bob', role: 'coordinator', model: 'ollama/qwen3:8b', allowDelegation: true }]
]);
const tasks = [];
let desktopOpened = false;
let nextTask = 1;

const system = {
  initialize: async () => {},
  close: async () => {},
  listAgents: async () => [...agents].map(([agentId, config]) => ({
    agentId, config, assignedTools: [], discoveredTools: []
  })),
  getAgentConfig: async (agentId) => agents.get(agentId) ?? null,
  registerAgent: async (agentId, config) => {
    const next = { ...(agents.get(agentId) ?? {}), ...config };
    agents.set(agentId, next);
    return { agentId, config: next, assignedTools: [], discoveredTools: [] };
  },
  listAgentRoles: () => [
    { id: 'coordinator', description: 'Coordinates bounded specialist work' },
    { id: 'developer', description: 'Builds and tests software' },
    { id: 'researcher', description: 'Researches and summarizes information' }
  ],
  listProviders: () => [{
    id: 'ollama', protocol: 'openai-compatible', configured: true, local: true,
    models: [{
      id: 'qwen3:8b', contextWindow: 32768, maxOutputTokens: 4096,
      capabilities: { tools: true, vision: false, streaming: false }
    }]
  }],
  resolveProviderModel: (value) => {
    if (value !== 'ollama/qwen3:8b') throw new Error('Model is not configured');
    return { provider: 'ollama', id: 'qwen3:8b', capabilities: { tools: true } };
  },
  healthCheckProvider: async (provider) => ({ provider, ok: true, status: 'healthy' }),
  listAllTasks: async ({ limit } = {}) => tasks.slice().reverse().slice(0, limit ?? 200),
  listTasks: async (agentId) => tasks.filter((task) => task.agentId === agentId),
  getTask: async (agentId, taskId) => tasks.find((task) => task.agentId === agentId && task.taskId === taskId) ?? null,
  runTurn: async ({ agentId, input }) => {
    const taskId = 'browser-task-' + nextTask++;
    const output = 'Browser acceptance response: ' + input;
    tasks.push({ agentId, taskId, input, output, status: 'completed', events: [] });
    return { ok: true, status: 'completed', output, taskId };
  },
  discoverTools: () => [],
  listToolResults: async () => [],
  getToolResult: async () => null,
  readToolArtifact: async () => null,
  listApprovals: () => [],
  resolveApproval: () => null,
  listMcpServers: () => [],
  mcpHealth: () => ({ status: 'connected' }),
  ensureDesktop: async () => {
    desktopOpened = true;
    return { status: 'running', viewerUrl: 'about:blank' };
  }
};

const portProbe = net.createServer();
await new Promise((resolve, reject) => {
  portProbe.once('error', reject);
  portProbe.listen(0, '127.0.0.1', resolve);
});
const port = portProbe.address().port;
await new Promise((resolve, reject) => portProbe.close((error) => error ? reject(error) : resolve()));
const baseUrl = 'http://127.0.0.1:' + port;
const host = createRuntimeHost({ token, host: '127.0.0.1', port, allowedOrigins: [baseUrl], system });
await host.listen();
let browser;
try {
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  await page.goto(baseUrl + '/dashboard', { waitUntil: 'networkidle' });

  assert.equal(await page.title(), 'GrokBot · AI workspace');
  assert.equal(await page.locator('#view-workspace').isVisible(), true);
  assert.equal(await page.locator('#view-overview').isVisible(), false);
  assert.equal(await page.locator('#main-nav .nav-item.active').getAttribute('data-view'), 'workspace');

  const unauthenticated = await page.evaluate(async () => (await fetch('/agents')).status);
  assert.equal(unauthenticated, 401, 'management API must reject unauthenticated browser requests');

  await page.locator('#runtime-token').fill(token);
  await page.locator('#connect-form button[type="submit"]').click();
  await page.getByText('Connected', { exact: true }).waitFor();
  assert.equal(await page.locator('#global-agent-select').inputValue(), 'agent-bob');
  assert.match(await page.locator('#workspace-agent-title').innerText(), /Bob/);

  await page.locator('#chat-input').fill('Say hello from the browser test');
  await page.locator('#chat-form button[type="submit"]').click();
  await page.locator('#chat-transcript').getByText('Browser acceptance response: Say hello from the browser test').waitFor();
  assert.equal(await page.locator('#chat-history-list button').count(), 1);

  await page.locator('#chat-history-list button').first().click();
  await page.getByText('SAVED TASK · completed').waitFor();
  await page.locator('#chat-transcript').getByText('Browser acceptance response: Say hello from the browser test').waitFor();

  await page.locator('[data-view="agents"]').click();
  assert.equal(await page.locator('#view-agents').isVisible(), true);
  await page.locator('#new-agent-id').fill('agent-new');
  await page.locator('#new-agent-name').fill('New Agent');
  await page.locator('#new-agent-role').selectOption('developer');
  await page.locator('#create-agent-form button[type="submit"]').click();
  await page.getByText('Created agent-new').waitFor();
  assert.equal(await page.locator('#global-agent-select').inputValue(), 'agent-new');

  await page.locator('#agent-model-select option[value="ollama/qwen3:8b"]').waitFor();
  await page.locator('#agent-model-select').selectOption('ollama/qwen3:8b');
  await page.locator('#agent-model-form button[type="submit"]').click();
  await page.getByText('Model selection saved.').waitFor();

  const popupPromise = page.waitForEvent('popup');
  await page.locator('#open-desktop').click();
  const popup = await popupPromise;
  await popup.waitForLoadState('domcontentloaded').catch(() => {});
  assert.equal(desktopOpened, true, 'desktop action must reach the runtime API');
  await popup.close();

  for (const view of ['tasks', 'providers', 'tools', 'approvals', 'mcp', 'diagnostics', 'settings', 'overview']) {
    await page.locator('[data-view="' + view + '"]').click();
    assert.equal(await page.locator('#view-' + view).isVisible(), true, 'navigation failed for ' + view);
  }

  await page.locator('#theme-toggle').click();
  assert.equal(await page.locator('body').evaluate((element) => element.classList.contains('light-theme')), true);
  await page.locator('#theme-toggle').click();
  assert.equal(await page.locator('body').evaluate((element) => element.classList.contains('light-theme')), false);

  await page.locator('[data-view="workspace"]').click();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(150);
  assert.equal(await page.locator('#global-agent-select').isVisible(), true, 'agent selector must remain available on mobile');
  const mobileLayout = await page.evaluate(() => ({
    width: document.documentElement.clientWidth,
    scrollWidth: document.documentElement.scrollWidth
  }));
  assert.ok(mobileLayout.scrollWidth <= mobileLayout.width + 1, 'mobile layout must not overflow horizontally');
  await mkdir('artifacts', { recursive: true });
  await page.screenshot({ path: 'artifacts/grokbot-chat-mobile.png', fullPage: true });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.screenshot({ path: 'artifacts/grokbot-chat-desktop.png', fullPage: true });

  console.log('Dashboard Playwright acceptance passed: chat-first load, auth gate, runtime chat turn, persisted task history, agent creation/selection, model selection, desktop action, all navigation, theme toggle, responsive layout and screenshots.');
} finally {
  await browser?.close();
  await host.close();
}
