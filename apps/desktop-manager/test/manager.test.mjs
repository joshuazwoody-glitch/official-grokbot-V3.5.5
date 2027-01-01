import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createDesktopManager, buildRunArgs, buildEgressProxyRunArgs, MAX_BODY_BYTES } from '../src/index.mjs';

const TOKEN = 'test-token-with-at-least-32-characters-long';

async function withServer(t, options = {}) {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'grokbot-desktop-test-'));
  const calls = [];
  const binaryCalls = [];
  const jsonCalls = [];
  const terminalCalls = [];
  const dockerTerminalRunner = async (container, payload) => {
    terminalCalls.push({ container, payload });
    if (payload.operation === 'start') return { ok: true, commandId: payload.commandId, status: 'queued' };
    if (payload.operation === 'poll') return {
      ok: true, commandId: payload.commandId, status: 'completed', exitCode: 0,
      stdout: 'terminal-output', stderr: '', durationMs: 12
    };
    return { ok: true, commandId: payload.commandId, status: 'cancellation_requested' };
  };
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
    dataDir, token: TOKEN, dockerRunner, dockerBinaryRunner, dockerJsonRunner, dockerTerminalRunner,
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
  return { base, calls, binaryCalls, jsonCalls, terminalCalls, request, manager, dataDir };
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

  const runCalls = calls.filter((args) => args[0] === 'run' && args.some((arg) => arg.endsWith(':6080')));
  const proxyCalls = calls.filter((args) => args[0] === 'run' && args.includes('/usr/local/bin/grokbot-egress-proxy.mjs'));
  assert.equal(runCalls.length, 2);
  assert.equal(proxyCalls.length, 2);
  assert.ok(runCalls.every((args) => args.includes('--read-only')));
  assert.ok(runCalls.every((args) => args.includes('--cap-drop') && args.includes('ALL')));
  assert.ok(runCalls.every((args) => args.includes('--security-opt') && args.includes('no-new-privileges:true')));
  assert.ok(runCalls.every((args) => args.includes('--user') && args.includes('10001:10001')));
  assert.ok(runCalls.every((args) => args.includes('--env') && args.includes('HTTP_PROXY=http://grokbot-egress-proxy:3128')));
  assert.ok(runCalls.every((args) => !args.some((arg) => arg.includes('/var/run/docker.sock'))));
  assert.ok(runCalls.every((args) => args.some((arg) => arg.startsWith('127.0.0.1:') && arg.endsWith(':6080'))));
  assert.ok(runCalls.every((args) => args.some((arg) => arg.startsWith('127.0.0.1:') && arg.endsWith(':9223'))));
  assert.ok(proxyCalls.every((args) => args.includes('--network') && args.includes('128m') &&
    args.includes('--cap-drop') && args.includes('ALL') && args.includes('--read-only')));
  assert.equal(calls.filter((args) => args[0] === 'network' && args[1] === 'create' && args.includes('--internal')).length, 2);
  assert.equal(calls.filter((args) => args[0] === 'network' && args[1] === 'connect' && args.includes('grokbot-egress-proxy')).length, 2);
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
  assert.ok(args.includes('127.0.0.1:27001:9223'));
});

test('administrator can set a validated per-agent egress allowlist; default is deny and invalid destinations are rejected', async (t) => {
  const { request, manager, calls } = await withServer(t);
  const auth = { authorization: `Bearer ${TOKEN}` };
  const created = await request('/desktops', {
    method: 'POST', headers: auth, body: JSON.stringify({ agentId: 'agent-egress' })
  });
  assert.equal(created.status, 201);
  const desktop = await created.json();

  const initial = await request(`/desktops/${desktop.id}/egress-policy`, { headers: auth });
  assert.equal(initial.status, 200);
  assert.deepEqual((await initial.json()).allowlist, []);

  const invalidIp = await request(`/desktops/${desktop.id}/egress-policy`, {
    method: 'PUT', headers: auth, body: JSON.stringify({ allowlist: [{ host: '169.254.169.254', ports: [443] }] })
  });
  assert.equal(invalidIp.status, 400);
  const invalidPort = await request(`/desktops/${desktop.id}/egress-policy`, {
    method: 'PUT', headers: auth, body: JSON.stringify({ allowlist: [{ host: 'example.com', ports: [22] }] })
  });
  assert.equal(invalidPort.status, 400);

  const changed = await request(`/desktops/${desktop.id}/egress-policy`, {
    method: 'PUT', headers: auth,
    body: JSON.stringify({ allowlist: [
      { host: 'example.com', ports: [443] },
      { host: '*.trusted.example', ports: [80, 443] }
    ] })
  });
  assert.equal(changed.status, 200);
  const value = await changed.json();
  assert.deepEqual(value.allowlist, [
    { host: '*.trusted.example', ports: [80, 443] },
    { host: 'example.com', ports: [443] }
  ]);
  assert.deepEqual(manager.getDesktops()[0].egressAllowlist, value.allowlist);
  const proxyRuns = calls.filter((args) => args[0] === 'run' && args.includes('/usr/local/bin/grokbot-egress-proxy.mjs'));
  assert.ok(proxyRuns.length >= 2, 'policy update must replace the proxy process with an immutable updated policy');
  assert.ok(proxyRuns.at(-1).some((arg) => arg.includes('GROKBOT_EGRESS_POLICY=') &&
    arg.includes('example.com') && arg.includes('trusted.example')));
});

test('egress proxy runs as an isolated unprivileged sidecar with an immutable policy fingerprint', () => {
  const args = buildEgressProxyRunArgs({
    id: '00000000-0000-4000-8000-000000000001',
    agentId: 'agent-egress',
    egressProxy: 'grokbot-0000000000000001-proxy',
    egressNetwork: 'grokbot-0000000000000001-egress',
    image: 'grokbot-desktop:dev',
    egressPolicy: [{ host: 'example.com', ports: [443] }]
  });
  assert.ok(args.includes('--read-only'));
  assert.ok(args.includes('--cap-drop') && args.includes('ALL'));
  assert.ok(args.includes('--user') && args.includes('10001:10001'));
  assert.ok(args.includes('--memory') && args.includes('128m'));
  assert.ok(args.includes('--pids-limit') && args.includes('64'));
  assert.ok(args.includes('--network') && args.includes('grokbot-0000000000000001-egress'));
  assert.ok(args.includes('--entrypoint') && args.includes('/usr/bin/node'));
  assert.ok(args.includes('/usr/local/bin/grokbot-egress-proxy.mjs'));
  assert.ok(!args.some((arg) => arg.includes('--publish') || arg.includes('docker.sock')));
  assert.ok(args.some((arg) => arg.startsWith('com.grokbot.egress-policy-sha256=')));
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
    ['key', { keys: 'ctrl+l' }],
    ['scroll', { x: 120, y: 90, deltaX: 120, deltaY: -240 }]
  ]) {
    const result = await request(`/desktops/${desktop.id}/actions/${action}`, {
      method: 'POST', headers, body: JSON.stringify(body)
    });
    assert.equal(result.status, 200, `action ${action} should execute`);
  }

  const execCalls = calls.filter((args) => args[0] === 'container' && args[1] === 'exec');
  const actionExecCalls = execCalls.filter((args) => args.includes('xdotool'));
  assert.equal(actionExecCalls.length, 6);
  assert.equal(execCalls.length, 7, 'desktop startup also probes the private egress proxy health endpoint');
  assert.ok(execCalls.some((args) => args.includes('/usr/bin/node') && args.includes('127.0.0.1:3128/health')));
  assert.ok(execCalls.some((args) => args.includes('xdotool') && args.includes('mousemove')));
  assert.ok(execCalls.some((args) => args.includes('xdotool') && args.includes('type')));
  assert.ok(execCalls.some((args) => args.includes('xdotool') && args.includes('key')));
  assert.ok(execCalls.some((args) => args.includes('xdotool') && args.includes('4')));
  assert.ok(execCalls.some((args) => args.includes('xdotool') && args.includes('7')));
  assert.ok(execCalls.every((args) => !args.includes('-c')));
});

test('desktop scroll validates bounds and enforces per-agent ownership', async (t) => {
  const { request, calls } = await withServer(t);
  const auth = { authorization: `Bearer ${TOKEN}` };
  const headers = { ...auth, 'x-grokbot-agent': 'agent-scroll' };
  const created = await request('/desktops', {
    method: 'POST', headers: auth, body: JSON.stringify({ agentId: 'agent-scroll' })
  });
  const desktop = await created.json();

  const invalidZero = await request(`/desktops/${desktop.id}/actions/scroll`, {
    method: 'POST', headers, body: JSON.stringify({ deltaX: 0, deltaY: 0 })
  });
  assert.equal(invalidZero.status, 400);
  const invalidRange = await request(`/desktops/${desktop.id}/actions/scroll`, {
    method: 'POST', headers, body: JSON.stringify({ deltaX: 0, deltaY: 2500 })
  });
  assert.equal(invalidRange.status, 400);
  const invalidPair = await request(`/desktops/${desktop.id}/actions/scroll`, {
    method: 'POST', headers, body: JSON.stringify({ x: 20, deltaX: 0, deltaY: 100 })
  });
  assert.equal(invalidPair.status, 400);

  const denied = await request(`/desktops/${desktop.id}/actions/scroll`, {
    method: 'POST', headers: { ...headers, 'x-grokbot-agent': 'agent-other' },
    body: JSON.stringify({ deltaX: 0, deltaY: 100 })
  });
  assert.equal(denied.status, 403);

  const valid = await request(`/desktops/${desktop.id}/actions/scroll`, {
    method: 'POST', headers, body: JSON.stringify({ x: 30, y: 40, deltaX: -150, deltaY: 180 })
  });
  assert.equal(valid.status, 200);
  const scrollCalls = calls.filter((args) => args.includes('xdotool'));
  assert.ok(scrollCalls.some((args) => args.includes('mousemove') && args.includes('30') && args.includes('40')));
  assert.ok(scrollCalls.some((args) => args.includes('6')));
  assert.ok(scrollCalls.some((args) => args.includes('5')));
});

test('filesystem search validates bounded query and routes only to the assigned desktop', async (t) => {
  const { request, jsonCalls } = await withServer(t);
  const auth = { authorization: `Bearer ${TOKEN}` };
  const create = await request('/desktops', {
    method: 'POST', headers: auth,
    body: JSON.stringify({ agentId: 'agent-search' })
  });
  const desktop = await create.json();
  const headers = { ...auth, 'x-grokbot-agent': 'agent-search' };

  const empty = await request(`/desktops/${desktop.id}/files`, {
    method: 'POST', headers, body: JSON.stringify({ operation: 'search', query: '' })
  });
  assert.equal(empty.status, 400);
  const extra = await request(`/desktops/${desktop.id}/files`, {
    method: 'POST', headers, body: JSON.stringify({ operation: 'list', query: 'needle' })
  });
  assert.equal(extra.status, 400);

  const denied = await request(`/desktops/${desktop.id}/files`, {
    method: 'POST', headers: { ...headers, 'x-grokbot-agent': 'agent-other' },
    body: JSON.stringify({ operation: 'search', path: '.', query: 'needle' })
  });
  assert.equal(denied.status, 403);

  const found = await request(`/desktops/${desktop.id}/files`, {
    method: 'POST', headers,
    body: JSON.stringify({ operation: 'search', path: 'src', query: 'registry' })
  });
  assert.equal(found.status, 200);
  assert.deepEqual(jsonCalls[0].payload, { operation: 'search', path: 'src', query: 'registry' });
  assert.equal(jsonCalls[0].container, desktop.container);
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


test('restart lifecycle action restarts only the selected desktop and persists running state', async (t) => {
  const { request, calls } = await withServer(t);
  const headers = { authorization: `Bearer ${TOKEN}` };
  const created = await request('/desktops', {
    method: 'POST', headers, body: JSON.stringify({ agentId: 'agent-restart' })
  });
  const desktop = await created.json();
  const stopped = await request(`/desktops/${desktop.id}/stop`, { method: 'POST', headers });
  assert.equal(stopped.status, 200);
  const restarted = await request(`/desktops/${desktop.id}/restart`, { method: 'POST', headers });
  assert.equal(restarted.status, 200);
  assert.equal((await restarted.json()).status, 'running');
  assert.ok(calls.some((args) => args[0] === 'container' && args[1] === 'restart' && args.includes(desktop.container)));
});

test('double-click and pointer movement validate coordinates and execute fixed xdotool arguments', async (t) => {
  const { request, calls } = await withServer(t);
  const auth = { authorization: `Bearer ${TOKEN}` };
  const headers = { ...auth, 'x-grokbot-agent': 'agent-pointer' };
  const created = await request('/desktops', {
    method: 'POST', headers: auth, body: JSON.stringify({ agentId: 'agent-pointer' })
  });
  const desktop = await created.json();
  const doubleClick = await request(`/desktops/${desktop.id}/actions/double-click`, {
    method: 'POST', headers, body: JSON.stringify({ x: 400, y: 250, button: 1 })
  });
  assert.equal(doubleClick.status, 200);
  const move = await request(`/desktops/${desktop.id}/actions/move`, {
    method: 'POST', headers, body: JSON.stringify({ x: 900, y: 600 })
  });
  assert.equal(move.status, 200);
  const invalid = await request(`/desktops/${desktop.id}/actions/move`, {
    method: 'POST', headers, body: JSON.stringify({ x: 5000, y: 10 })
  });
  assert.equal(invalid.status, 400);
  assert.ok(calls.some((args) => args.includes('--repeat') && args.includes('2') && args.includes('--delay') && args.includes('100')));
  assert.ok(calls.some((args) => args.includes('mousemove') && args.includes('900') && args.includes('600')));
});

test('restart lifecycle action restarts only the selected desktop and persists running state', async (t) => {
  const { request, calls } = await withServer(t);
  const headers = { authorization: `Bearer ${TOKEN}` };
  const created = await request('/desktops', {
    method: 'POST', headers, body: JSON.stringify({ agentId: 'agent-restart' })
  });
  const desktop = await created.json();
  const stopped = await request(`/desktops/${desktop.id}/stop`, { method: 'POST', headers });
  assert.equal(stopped.status, 200);
  const restarted = await request(`/desktops/${desktop.id}/restart`, { method: 'POST', headers });
  assert.equal(restarted.status, 200);
  assert.equal((await restarted.json()).status, 'running');
  assert.ok(calls.some((args) => args[0] === 'container' && args[1] === 'restart' && args.includes(desktop.container)));
});

test('double-click and pointer movement validate coordinates and execute fixed xdotool arguments', async (t) => {
  const { request, calls } = await withServer(t);
  const auth = { authorization: `Bearer ${TOKEN}` };
  const headers = { ...auth, 'x-grokbot-agent': 'agent-pointer' };
  const created = await request('/desktops', {
    method: 'POST', headers: auth, body: JSON.stringify({ agentId: 'agent-pointer' })
  });
  const desktop = await created.json();
  const doubleClick = await request(`/desktops/${desktop.id}/actions/double-click`, {
    method: 'POST', headers, body: JSON.stringify({ x: 400, y: 250, button: 1 })
  });
  assert.equal(doubleClick.status, 200);
  const move = await request(`/desktops/${desktop.id}/actions/move`, {
    method: 'POST', headers, body: JSON.stringify({ x: 900, y: 600 })
  });
  assert.equal(move.status, 200);
  const invalid = await request(`/desktops/${desktop.id}/actions/move`, {
    method: 'POST', headers, body: JSON.stringify({ x: 5000, y: 10 })
  });
  assert.equal(invalid.status, 400);
  assert.ok(calls.some((args) => args.includes('--repeat') && args.includes('2') && args.includes('--delay') && args.includes('100')));
  assert.ok(calls.some((args) => args.includes('mousemove') && args.includes('900') && args.includes('600')));
});


test('terminal operations are authenticated, agent-scoped and limited to a fixed helper protocol', async (t) => {
  const { request, terminalCalls } = await withServer(t);
  const auth = { authorization: `Bearer ${TOKEN}` };
  const created = await request('/desktops', {
    method: 'POST', headers: auth, body: JSON.stringify({ agentId: 'terminal-agent' })
  });
  const desktop = await created.json();
  const commandId = '10000000-0000-4000-8000-000000000001';

  const denied = await request(`/desktops/${desktop.id}/terminal`, {
    method: 'POST', headers: { ...auth, 'x-grokbot-agent': 'other-agent' },
    body: JSON.stringify({ operation: 'start', commandId, command: 'id' })
  });
  assert.equal(denied.status, 403);
  assert.equal(terminalCalls.length, 0);

  const invalid = await request(`/desktops/${desktop.id}/terminal`, {
    method: 'POST', headers: { ...auth, 'x-grokbot-agent': 'terminal-agent' },
    body: JSON.stringify({ operation: 'start', commandId, command: 'id', dockerArgs: ['--privileged'] })
  });
  assert.equal(invalid.status, 400);
  assert.equal(terminalCalls.length, 0);

  const headers = { ...auth, 'x-grokbot-agent': 'terminal-agent' };
  const started = await request(`/desktops/${desktop.id}/terminal`, {
    method: 'POST', headers,
    body: JSON.stringify({
      operation: 'start', commandId, command: 'npm test', cwd: 'src',
      timeoutMs: 30000, maxOutputBytes: 8192
    })
  });
  assert.equal(started.status, 200);
  assert.equal((await started.json()).status, 'queued');

  const polled = await request(`/desktops/${desktop.id}/terminal`, {
    method: 'POST', headers, body: JSON.stringify({ operation: 'poll', commandId })
  });
  const pollResult = await polled.json();
  assert.equal(pollResult.stdout, 'terminal-output');

  const cancelled = await request(`/desktops/${desktop.id}/terminal`, {
    method: 'POST', headers, body: JSON.stringify({ operation: 'cancel', commandId })
  });
  assert.equal((await cancelled.json()).status, 'cancellation_requested');
  assert.equal(terminalCalls.length, 3);
  assert.ok(terminalCalls.every((call) => call.container === desktop.container));
  assert.deepEqual(terminalCalls.map((call) => call.payload.operation), ['start', 'poll', 'cancel']);
  assert.ok(terminalCalls.every((call) => !Object.hasOwn(call.payload, 'dockerArgs')));
});

test('terminal API rejects oversized commands and invalid command IDs before invoking the runner', async (t) => {
  const { request, terminalCalls } = await withServer(t);
  const auth = { authorization: `Bearer ${TOKEN}` };
  const created = await request('/desktops', {
    method: 'POST', headers: auth, body: JSON.stringify({ agentId: 'terminal-size-agent' })
  });
  const desktop = await created.json();
  const headers = { ...auth, 'x-grokbot-agent': 'terminal-size-agent' };

  const badId = await request(`/desktops/${desktop.id}/terminal`, {
    method: 'POST', headers,
    body: JSON.stringify({ operation: 'poll', commandId: '../other' })
  });
  assert.equal(badId.status, 400);
  const large = await request(`/desktops/${desktop.id}/terminal`, {
    method: 'POST', headers,
    body: JSON.stringify({
      operation: 'start', commandId: '10000000-0000-4000-8000-000000000002',
      command: 'x'.repeat(8193)
    })
  });
  assert.equal(large.status, 400);
  assert.equal(terminalCalls.length, 0);
});


test('ignores tampered persisted Docker resource names before lifecycle operations', async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'grokbot-tampered-desktop-state-'));
  const id = '11111111-1111-4111-8111-111111111111';
  await fs.writeFile(path.join(dataDir, 'desktops.json'), JSON.stringify({
    version: 1,
    desktops: [{
      id,
      agentId: 'agent-victim',
      container: 'unrelated-container',
      network: 'unrelated-network',
      volume: 'unrelated-volume',
      viewerPort: 17001,
      browserPort: 27001,
      image: 'grokbot-desktop:dev',
      status: 'running',
      createdAt: new Date().toISOString()
    }]
  }), { mode: 0o600 });
  const dockerCalls = [];
  const manager = await createDesktopManager({
    dataDir, token: TOKEN, viewerPortStart: 17000, viewerPortEnd: 17020,
    dockerRunner: async (args) => { dockerCalls.push(args); return { stdout: 'ok', stderr: '' }; }
  });
  const server = http.createServer((req, res) => { void manager.handle(req, res); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(dataDir, { recursive: true, force: true });
  });
  const base = 'http://127.0.0.1:' + server.address().port;
  const response = await fetch(base + '/desktops/' + id, {
    method: 'DELETE',
    headers: { authorization: 'Bearer ' + TOKEN }
  });
  assert.equal(response.status, 404);
  assert.deepEqual(dockerCalls, []);
  assert.deepEqual(manager.getDesktops(), []);
});


test('named-volume backup snapshots all stopped agents and restores into fresh per-agent volumes', async (t) => {
  const restored = [];
  const volumeInspect = async (record) => ({
    Name: record.volume,
    Driver: 'local',
    Scope: 'local',
    Options: {},
    Labels: {
      'com.grokbot.managed': 'true',
      'com.grokbot.agent-id': record.agentId,
      'com.grokbot.desktop-id': record.id
    }
  });
  const volumeExport = async ({ volume, destination }) => {
    const bytes = Buffer.from('snapshot:' + volume);
    await fs.writeFile(destination, bytes, { mode: 0o600 });
    return { bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
  };
  const volumeRestore = async ({ volume, archivePath }) => {
    const bytes = await fs.readFile(archivePath);
    restored.push({ volume, text: bytes.toString('utf8') });
  };
  const first = await withServer(t, { volumeInspect, volumeExport });
  const auth = { authorization: `Bearer ${TOKEN}` };
  for (const agentId of ['backup-agent-a', 'backup-agent-b']) {
    const created = await first.request('/desktops', {
      method: 'POST', headers: auth, body: JSON.stringify({ agentId })
    });
    assert.equal(created.status, 201);
  }

  assert.equal((await first.request('/backups', { headers: auth })).status, 200);
  const made = await first.request('/backups', {
    method: 'POST', headers: auth, body: JSON.stringify({ scope: 'all' })
  });
  assert.equal(made.status, 201);
  const backup = await made.json();
  assert.equal(backup.ok, true);
  assert.equal(backup.volumeCount, 2);
  assert.deepEqual(backup.agents.sort(), ['backup-agent-a', 'backup-agent-b']);
  assert.equal(first.calls.filter((args) => args[0] === 'container' && args[1] === 'stop').length, 2);
  assert.equal(first.calls.filter((args) => args[0] === 'container' && args[1] === 'start').length, 2);

  const listed = await first.request('/backups', { headers: auth });
  assert.equal(listed.status, 200);
  assert.equal((await listed.json()).backups[0].backupId, backup.backupId);

  const singleAgentBackup = await first.request('/backups', {
    method: 'POST', headers: auth, body: JSON.stringify({ agentId: 'backup-agent-a' })
  });
  assert.equal(singleAgentBackup.status, 201);
  const singleAgentResult = await singleAgentBackup.json();
  assert.equal(singleAgentResult.volumeCount, 1);
  assert.deepEqual(singleAgentResult.agents, ['backup-agent-a']);

  const second = await withServer(t, {
    volumeBackupDir: first.manager.volumeBackupDir,
    volumeRestore
  });
  const restoredResponse = await second.request(`/backups/${backup.backupId}/restore`, {
    method: 'POST', headers: auth, body: JSON.stringify({})
  });
  const restoredBody = await restoredResponse.clone().json();
  assert.equal(restoredResponse.status, 200, JSON.stringify(restoredBody));
  const result = restoredBody;
  assert.deepEqual(result.restoredAgents.sort(), ['backup-agent-a', 'backup-agent-b']);
  assert.equal(restored.length, 2);
  assert.ok(restored.every((entry) => entry.text.startsWith('snapshot:grokbot-') && entry.volume.endsWith('-home')));
  const desktops = await (await second.request('/desktops', { headers: auth })).json();
  assert.equal(desktops.desktops.length, 2);
  assert.notEqual(desktops.desktops[0].volume, desktops.desktops[1].volume);
});

test('failed multi-agent named-volume restore rolls back newly-created desktops without changing existing managers', async (t) => {
  const volumeInspect = async (record) => ({
    Name: record.volume, Driver: 'local', Scope: 'local', Options: {},
    Labels: {
      'com.grokbot.managed': 'true',
      'com.grokbot.agent-id': record.agentId,
      'com.grokbot.desktop-id': record.id
    }
  });
  const volumeExport = async ({ volume, destination }) => {
    const bytes = Buffer.from('snapshot:' + volume);
    await fs.writeFile(destination, bytes);
    return { bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
  };
  const first = await withServer(t, { volumeInspect, volumeExport });
  const auth = { authorization: `Bearer ${TOKEN}` };
  for (const agentId of ['rollback-agent-a', 'rollback-agent-b']) {
    assert.equal((await first.request('/desktops', {
      method: 'POST', headers: auth, body: JSON.stringify({ agentId })
    })).status, 201);
  }
  const backupResponse = await first.request('/backups', {
    method: 'POST', headers: auth, body: JSON.stringify({ scope: 'all' })
  });
  assert.equal(backupResponse.status, 201);
  const backup = await backupResponse.json();
  let restoreCount = 0;
  const second = await withServer(t, {
    volumeBackupDir: first.manager.volumeBackupDir,
    volumeRestore: async () => {
      restoreCount++;
      if (restoreCount === 2) throw new Error('simulated restore interruption');
    }
  });
  const failed = await second.request(`/backups/${backup.backupId}/restore`, {
    method: 'POST', headers: auth, body: JSON.stringify({})
  });
  const failedBody = await failed.clone().json();
  assert.equal(failed.status, 502, JSON.stringify(failedBody));
  assert.equal((await (await second.request('/desktops', { headers: auth })).json()).desktops.length, 0);
  assert.ok(second.calls.some((args) => args[0] === 'volume' && args[1] === 'rm'),
    'rollback removes newly-created restore volumes');
});
