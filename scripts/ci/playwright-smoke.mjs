import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const port = Number(process.argv[2]);
if (!Number.isInteger(port) || port < 1024 || port > 65535) {
  throw new Error('Expected a valid loopback CDP port argument');
}
const response = await fetch('http://127.0.0.1:' + port + '/json/version', {
  signal: AbortSignal.timeout(5000),
  redirect: 'error'
});
if (!response.ok) throw new Error('Chromium DevTools discovery returned HTTP ' + response.status);
const info = await response.json();
const websocket = new URL(info.webSocketDebuggerUrl);
if (websocket.protocol !== 'ws:' || !websocket.pathname.startsWith('/devtools/browser/')) {
  throw new Error('Chromium returned an invalid DevTools WebSocket URL');
}
websocket.hostname = '127.0.0.1';
websocket.port = String(port);
const browser = await chromium.connectOverCDP(websocket.toString(), { timeout: 15_000 });
try {
  const context = browser.contexts()[0];
  if (!context) throw new Error('Chromium exposed no default browser context');
  const page = context.pages()[0] ?? await context.newPage();
  await page.setContent(`
    <!doctype html>
    <html><body>
      <label for="name">Name</label>
      <input id="name" />
      <button type="button" id="continue" onclick="document.querySelector('#result').textContent='clicked'">Continue</button>
      <p id="result">not clicked</p>
      <div id="scroll-area" style="height: 5000px">Scrollable test area</div>
    </body></html>
  `);
  await page.getByLabel('Name').fill('GrokBot');
  assert.equal(await page.locator('#name').inputValue(), 'GrokBot');
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  assert.equal(await page.locator('#result').innerText(), 'clicked');
  await page.mouse.wheel(0, 600);
  await page.waitForFunction(() => window.scrollY > 0, { timeout: 5000 });
  assert.ok(await page.evaluate(() => window.scrollY > 0), 'mouse wheel should change page scroll position');
  const shot = await page.screenshot({ type: 'png' });
  assert.equal(shot.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  console.log('Playwright CDP smoke passed: connected, filled, clicked, verified DOM state, scrolled the page, and captured a PNG.');
} finally {
  await browser.close();
}
