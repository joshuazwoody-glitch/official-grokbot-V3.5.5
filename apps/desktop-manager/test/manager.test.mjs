import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createDesktopManager, buildRunArgs, MAX_BODY_BYTES } from '../src/index.mjs';

const TOKEN = 'test-token-with-at-least-32-characters-long';

async function withServer(t, options = {}) {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'grokbot-desktop-test-'));
  const calls = [];
  const binaryCalls = [];
  const jsonCalls = [];
  const dockerJsonRunner = async (container, payload) => {
    jsonCalls.push({ container, payload });
    if (payload.operation === 'list') return { ok: true, entries: [] };
    return { ok: true, path: payload.path, bytes: Buffer.byteLength(payload.content ?? '') };
  };
  const dockerBinaryRunner = async (args) => {
    binaryCalls.push([...args]);
    return Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  };
  const dockerRunner = async (args) => {
    calls.push([...args]);
    return { stdout: 'ok\n', stderr: '' };
  };
  const manager = await createDesktopManager({
    dataDir, token: TOKEN, dockerRunner, dockerBinaryRunner, dockerJsonRunner,
    viewerPortStart: 17000, viewerPortEnd: 17020,
    ...options
  });
  const server = http.createServer((req, res) => { void manager.handle(req, res); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const base = `http://127.0.0.1:${address.port}`;
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(dataDir, { recursive: true, force: true });
  });
  const request = (url, init = {}) => fetch(base + url, {
    ...init,
    headers: {
      ...(init.body ? { 'content-type': 'application/json' } : {}),
      ...(init.headers ?? {})
    }
  });
  return { base, calls, binaryCalls, jsonCalls, request };
}

test('health is public but management routes require bearer authentication', async (t) => {
  const { request } = await withServer(t);
  assert.equal((await request('/health')).status, 200);
  assert.equal((await request('/desktops')).status, 401);
});

test('rejects malformed bodies, invalid agent IDs, and unknown properties', async (t) => {
  const { request } = await withServer(t);
  const auth = { authorization: `Bearer ${TOKEN}` };
  assert.equal((await request('/desktops', { method: 'POST', headers: auth, body: '{' })).status, 400);
  assert.equal((await request('/desktops', { method: 'POST', headers: auth, body: JSON.stringify({ agentId: '../host' }) })).status, 400);
  assert.equal((await request('/desktops', { method: 'POST', headers: auth, body: JSON.stringify({ agentId: 'agent-a', dockerArgs: ['--privileged'] }) })).status, 400);
});

test('creates isolated resources per agent and rejects duplicate agent desktop', async (t) => {
  const { request, calls } = await withServer(t);
  const headers = { authorization: `Bearer ${TOKEN}` };
  const a = await request('/desktops', { method: 'POST', headers, body: JSON.stringify({ agentId: 'agent-alpha' }) });
  assert.equal(a.status, 201);
  const first = await a.json();
  assert.equal(first.status, 'running');
  assert.match(first.viewerUrl, /^http:\/\/127\.0\.0\.1:17\d+\/vnc\.html/);

  const duplicate = await request('/desktops', { method: 'POST', headers, body: JSON.stringify({ agentId: 'agent-alpha' }) });
  assert.equal(duplicate.status, 409);

  const b = await request('/desktops', { method: 'POST', headers, body: JSON.stringify({ agentId: 'agent-beta' }) });
  assert.equal(b.status, 201);
  const second = await b.json();
  assert.notEqual(first.id, second.id);
  assert.notEqual(first.container, second.container);
  assert.notEqual(first.network, second.network);
  assert.notEqual(first.volume, second.volume);
  assert.notEqual(first.viewerPort, second.viewerPort);
  assert.notEqual(first.browserPort, second.browserPort);
  assert.equal(first.browserPort, first.viewerPort + 10000);

  const runCalls = calls.filter((args) => args[0] === 'run');
  assert.equal(runCalls.length, 2);
  assert.ok(runCalls.every((args) => args.includes('--read-only')));
  assert.ok(runCalls.every((args) => args.includes('--cap-drop') && args.includes('ALL')));
  assert.ok(runCalls.every((args) => args.includes('--security-opt') && args.includes('no-new-privileges:true')));
  assert.ok(runCalls.every((args) => args.includes('--user') && args.includes('10001:10001')));
  assert.ok(runCalls.every((args) => !args.some((arg) => arg.includes('/var/run/docker.sock'))));
  assert.ok(runCalls.every((args) => args.some((arg) => arg.startsWith('127.0.0.1:') && arg.endsWith(':6080'))));
  assert.ok(runCalls.every((args) => args.some((arg) => arg.startsWith('127.0.0.1:') && arg.endsWith(':9222'))));
});

test('start, stop, list and delete use only manager-owned resource identifiers', async (t) => {
  const { request, calls } = await withServer(t);
  const headers = { authorization: `Bearer ${TOKEN}` };
  const create = await request('/desktops', { method: 'POST', headers, body: JSON.stringify({ agentId: 'agent-gamma' }) });
  const desktop = await create.json();

  assert.equal((await request(`/desktops/${desktop.id}/stop`, { method: 'POST', headers })).status, 200);
  assert.equal((await request(`/desktops/${desktop.id}/start`, { method: 'POST', headers })).status, 200);
  const list = await (await request('/desktops', { headers })).json();
  assert.equal(list.desktops.length, 1);
  assert.equal((await request(`/desktops/${desktop.id}`, { headers })).status, 200);
  assert.equal((await request(`/desktops/${desktop.id}`, { method: 'DELETE', headers })).status, 200);
  assert.equal((await (await request('/desktops', { headers })).json()).desktops.length, 0);

  assert.ok(calls.some((args) => args[0] === 'container' && args[1] === 'stop'));
  assert.ok(calls.some((args) => args[0] === 'container' && args[1] === 'start'));
  assert.ok(calls.some((args) => args[0] === 'volume' && args[1] === 'rm'));
});

test('persists manager records across manager restart', async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'grokbot-persist-test-'));
  const dockerRunner = async () => ({ stdout: 'ok', stderr: '' });
  const options = { dataDir, token: TOKEN, dockerRunner, viewerPortStart: 17100, viewerPortEnd: 17110 };
  try {
    const manager = await createDesktopManager(options);
    const server = http.createServer((req, res) => { void manager.handle(req, res); });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const response = await fetch(base + '/desktops', {
      method: 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ agentId: 'persist-agent' })
    });
    const created = await response.json();
    await new Promise((resolve) => server.close(resolve));

    const restarted = await createDesktopManager(options);
    assert.equal(restarted.getDesktops().length, 1);
    assert.equal(restarted.getDesktops()[0].id, created.id);
    assert.equal(restarted.getDesktops()[0].status, 'unknown');
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test('run arguments enforce the container boundary and do not expose caller mounts', () => {
  const args = buildRunArgs({
    id: '00000000-0000-4000-8000-000000000001',
    agentId: 'agent-one',
    container: 'grokbot-one-desktop',
    network: 'grokbot-one-net',
    volume: 'grokbot-one-home',
    viewerPort: 17001,
    browserPort: 27001,
    image: 'grokbot-desktop:dev'
  });
  assert.ok(args.includes('--read-only'));
  assert.ok(args.includes('--cap-drop'));
  assert.ok(args.includes('ALL'));
  assert.ok(args.includes('--memory'));
  assert.ok(args.includes('--pids-limit'));
  const mount = args[args.indexOf('--mount') + 1];
  assert.ok(mount.startsWith('type=volume,src='));
  assert.ok(mount.endsWith(',dst=/home/grokbot'));
  assert.ok(!args.some((arg) => arg.includes('type=bind') || arg.includes('docker.sock')));
  assert.ok(args.includes('grokbot-desktop:dev'));
  assert.ok(args.includes('127.0.0.1:27001:9222'));
});

test('enforces exact CORS origins and supports authenticated dashboard preflight', async (t) => {
  const allowedOrigin = 'http://127.0.0.1:5173';
  const { request } = await withServer(t, { allowedOrigins: [allowedOrigin] });
  const denied = await request('/desktops', { headers: { origin: 'https://untrusted.example' } });
  assert.equal(denied.status, 403);

  const preflight = await request('/desktops', {
    method: 'OPTIONS',
    headers: {
      origin: allowedOrigin,
      'access-control-request-method': 'POST',
      'access-control-request-headers': 'authorization,content-type,x-grokbot-agent'
    }
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), allowedOrigin);
  assert.match(preflight.headers.get('access-control-allow-headers') ?? '', /X-GrokBot-Agent/i);
  assert.equal(preflight.headers.get('access-control-allow-credentials'), null);
});

function jsonBodyWithExactByteLength(value, targetBytes) {
  const base = JSON.stringify(value);
  const baseBytes = Buffer.byteLength(base, 'utf8');
  if (baseBytes > targetBytes) throw new Error('Target is smaller than the serialized JSON payload');
  return base + ' '.repeat(targetBytes - baseBytes);
}

test('accepts valid JSON bodies below and exactly at the configured body-size limit', async (t) => {
  const { request } = await withServer(t);
  const headers = { authorization: `Bearer ${TOKEN}` };
  const below = await request('/desktops', {
    method: 'POST',
    headers,
    body: jsonBodyWithExactByteLength({ agentId: 'agent-below-limit' }, MAX_BODY_BYTES - 1)
  });
  assert.equal(below.status, 201);

  const exact = await request('/desktops', {
    method: 'POST',
    headers,
    body: jsonBodyWithExactByteLength({ agentId: 'agent-exact-limit' }, MAX_BODY_BYTES)
  });
  assert.equal(exact.status, 201);
});

test('returns HTTP 413 only when the request body exceeds the configured byte limit', async (t) => {
  const { request } = await withServer(t);
  const response = await request('/desktops', {
    method: 'POST',
    headers: { authorization: `Bearer ${TOKEN}` },
    body: jsonBodyWithExactByteLength({ agentId: 'agent-over-limit' }, MAX_BODY_BYTES + 1)
  });
  assert.equal(response.status, 413);
});

test('returns HTTP 400 for malformed JSON that is within the configured byte limit', async (t) => {
  const { request } = await withServer(t);
  const response = await request('/desktops', {
    method: 'POST',
    headers: { authorization: `Bearer ${TOKEN}` },
    body: '{"agentId":'
  });
  assert.equal(response.status, 400);
});

test('agent-scoped screenshot returns image bytes and blocks other agents', async (t) => {
  const { request, binaryCalls } = await withServer(t);
  const headers = { authorization: `Bearer ${TOKEN}` };
  const created = await request('/desktops', {
    method: 'POST', headers, body: JSON.stringify({ agentId: 'agent-screen' })
  });
  const desktop = await created.json();

  const denied = await request(`/desktops/${desktop.id}/screenshot`, {
    headers: { ...headers, 'x-grokbot-agent': 'agent-other' }
  });
  assert.equal(denied.status, 403);

  const response = await request(`/desktops/${desktop.id}/screenshot`, {
    headers: { ...headers, 'x-grokbot-agent': 'agent-screen' }
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]));
  assert.ok(binaryCalls[0].includes('/usr/bin/import'));
});

test('agent-scoped click, type and key actions validate input and use fixed command arguments', async (t) => {
  const { request, calls } = await withServer(t);
  const auth = { authorization: `Bearer ${TOKEN}` };
  const headers = { ...auth, 'x-grokbot-agent': 'agent-input' };
  const created = await request('/desktops', {
    method: 'POST', headers: auth,
    body: JSON.stringify({ agentId: 'agent-input' })
  });
  const desktop = await created.json();

  const wrongAgent = await request(`/desktops/${desktop.id}/actions/click`, {
    method: 'POST', headers: { ...headers, 'x-grokbot-agent': 'agent-other' },
    body: JSON.stringify({ x: 10, y: 20, button: 1 })
  });
  assert.equal(wrongAgent.status, 403);

  const invalid = await request(`/desktops/${desktop.id}/actions/click`, {
    method: 'POST', headers, body: JSON.stringify({ x: -1, y: 20, button: 1 })
  });
  assert.equal(invalid.status, 400);

  for (const [action, body] of [
    ['click', { x: 120, y: 80, button: 1 }],
    ['type', { text: 'hello from grokbot' }],
    ['key', { keys: 'ctrl+l' }]
  ]) {
    const result = await request(`/desktops/${desktop.id}/actions/${action}`, {
      method: 'POST', headers, body: JSON.stringify(body)
    });
    assert.equal(result.status, 200, `action ${action} should execute`);
  }

  const execCalls = calls.filter((args) => args[0] === 'container' && args[1] === 'exec');
  assert.equal(execCalls.length, 3);
  assert.ok(execCalls.some((args) => args.includes('xdotool') && args.includes('mousemove')));
  assert.ok(execCalls.some((args) => args.includes('xdotool') && args.includes('type')));
  assert.ok(execCalls.some((args) => args.includes('xdotool') && args.includes('key')));
  assert.ok(execCalls.every((args) => !args.includes('-c')));
});

test('filesystem API is restricted to the assigned agent and fixed workspace operations', async (t) => {
  const { request, jsonCalls } = await withServer(t);
  const headers = { authorization: `Bearer ${TOKEN}`, 'x-grokbot-agent': 'agent-fs' };
  const create = await request('/desktops', {
    method: 'POST',
    headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify({ agentId: 'agent-fs' })
  });
  const desktop = await create.json();
  const denied = await request(`/desktops/${desktop.id}/files`, {
    method: 'POST',
    headers: { authorization: `Bearer ${TOKEN}`, 'x-grokbot-agent': 'other' , 'content-type':'application/json' },
    body: JSON.stringify({ operation: 'list', path: '.' })
  });
  assert.equal(denied.status, 403);

  const listed = await request(`/desktops/${desktop.id}/files`, {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify({ operation: 'list', path: '.' })
  });
  assert.equal(listed.status, 200);
  assert.equal((await listed.json()).ok, true);
  assert.equal(jsonCalls[0].container, desktop.container);
  assert.deepEqual(jsonCalls[0].payload, { operation: 'list', path: '.' });
});
