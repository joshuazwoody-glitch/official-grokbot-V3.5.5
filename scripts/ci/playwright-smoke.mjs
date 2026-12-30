import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const port = Number(process.argv[2]);
if (!Number.isInteger(port) || port < 1024 || port > 65535) {
  throw new Error('Expected a valid loopback CDP port argument');
}
const browser = await chromium.connectOverCDP('http://127.0.0.1:' + port, { timeout: 15_000 });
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
    </body></html>
  `);
  await page.getByLabel('Name').fill('GrokBot');
  assert.equal(await page.locator('#name').inputValue(), 'GrokBot');
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  assert.equal(await page.locator('#result').innerText(), 'clicked');
  const shot = await page.screenshot({ type: 'png' });
  assert.equal(shot.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  console.log('Playwright CDP smoke passed: connected, filled, clicked, verified DOM state, and captured a PNG.');
} finally {
  await browser.close();
}
