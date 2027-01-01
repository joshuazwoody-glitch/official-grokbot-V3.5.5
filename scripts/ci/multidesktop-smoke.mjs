import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile as execFileCallback } from 'node:child_process';
import { promisify } from 'node:util';
import { createDesktopManager } from '../../apps/desktop-manager/src/index.mjs';

const execFile = promisify(execFileCallback);
const token = 'grokbot-real-multidesktop-ci-token-at-least-32-chars';
const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'grokbot-multi-container-'));
const manager = await createDesktopManager({
  dataDir,
  token,
  image: process.env.GROKBOT_DESKTOP_IMAGE ?? 'grokbot-desktop:dev',
  viewerPortStart: 23000,
  viewerPortEnd: 23020
});
const server = http.createServer((request, response) => { void manager.handle(request, response); });
const created = [];
let base;

async function dockerJson(args) {
  const result = await execFile('docker', args, {
    encoding: 'utf8',
    windowsHide: true,
    shell: false,
    timeout: 20_000,
    maxBuffer: 2 * 1024 * 1024
  });
  return result.stdout;
}

async function api(route, { method = 'GET', body, agentId } = {}) {
  const response = await fetch(base + route, {
    method,
    headers: {
      authorization: 'Bearer ' + token,
      ...(agentId ? { 'x-grokbot-agent': agentId } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {})
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(25_000)
  });
  const raw = await response.text();
  let value;
  try { value = raw ? JSON.parse(raw) : null; }
  catch { throw new Error('Desktop manager returned non-JSON response: HTTP ' + response.status); }
  return { response, value };
}

async function fileOperation(desktop, agentId, operation, filePath, content) {
  return api('/desktops/' + desktop.id + '/files', {
    method: 'POST',
    agentId,
    body: { operation, path: filePath, ...(content !== undefined ? { content } : {}) }
  });
}

async function inspectDesktop(desktop) {
  const raw = await dockerJson(['inspect', desktop.container]);
  const info = JSON.parse(raw)[0];
  assert.ok(info, 'Docker inspect must return the created desktop container');
  assert.equal(info.Config.User, '10001:10001', 'desktop must run as the unprivileged GrokBot UID');
  assert.equal(info.HostConfig.Privileged, false, 'desktop must not be privileged');
  assert.equal(info.HostConfig.ReadonlyRootfs, true, 'desktop root filesystem must remain read-only');
  assert.ok((info.HostConfig.CapDrop ?? []).includes('ALL'), 'desktop must drop every Linux capability');
  assert.ok(info.HostConfig.SecurityOpt?.some((item) => item.includes('no-new-privileges')),
    'desktop must enable no-new-privileges');
  assert.ok(info.HostConfig.Memory >= 2 * 1024 * 1024 * 1024, 'desktop must have a 2 GiB memory limit');
  assert.ok(info.HostConfig.NanoCpus >= 2_000_000_000, 'desktop must have a 2 CPU limit');
  assert.equal(info.HostConfig.PidsLimit, 256, 'desktop process count must be bounded');
  assert.equal(info.HostConfig.NetworkMode, desktop.network, 'desktop must use its own managed bridge network');
  assert.ok(!(info.Mounts ?? []).some((mount) => mount.Type === 'bind'),
    'desktop must not receive host bind mounts');
  const home = (info.Mounts ?? []).find((mount) => mount.Destination === '/home/grokbot');
  assert.ok(home, 'desktop must mount its persistent home volume');
  assert.equal(home.Type, 'volume');
  assert.equal(home.Name, desktop.volume);
  assert.deepEqual(Object.keys(info.NetworkSettings.Networks ?? {}), [desktop.network],
    'desktop must be attached only to its own dedicated network');
}

async function readText(desktop, agentId, filePath) {
  const { response, value } = await fileOperation(desktop, agentId, 'read', filePath);
  assert.equal(response.status, 200, JSON.stringify(value));
  assert.equal(value.ok, true);
  assert.equal(value.encoding, 'base64');
  return Buffer.from(value.content, 'base64').toString('utf8');
}

let serverListening = false;
try {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  serverListening = true;
  const address = server.address();
  base = 'http://127.0.0.1:' + address.port;

  for (const agentId of ['multi-coordinator', 'multi-specialist']) {
    const { response, value } = await api('/desktops', { method: 'POST', body: { agentId } });
    assert.equal(response.status, 201, JSON.stringify(value));
    created.push(value);
  }
  const [coordinator, specialist] = created;
  assert.notEqual(coordinator.container, specialist.container);
  assert.notEqual(coordinator.network, specialist.network);
  assert.notEqual(coordinator.volume, specialist.volume);

  const coordinatorText = 'private-to-coordinator-' + coordinator.id;
  const specialistText = 'private-to-specialist-' + specialist.id;
  for (const [desktop, agentId, content] of [
    [coordinator, 'multi-coordinator', coordinatorText],
    [specialist, 'multi-specialist', specialistText]
  ]) {
    const result = await fileOperation(desktop, agentId, 'write', 'multi-container-proof.txt', content);
    assert.equal(result.response.status, 200, JSON.stringify(result.value));
    assert.equal(result.value.ok, true);
  }

  assert.equal(await readText(coordinator, 'multi-coordinator', 'multi-container-proof.txt'), coordinatorText);
  assert.equal(await readText(specialist, 'multi-specialist', 'multi-container-proof.txt'), specialistText);
  assert.notEqual(coordinatorText, specialistText);

  const crossAgent = await fileOperation(coordinator, 'multi-specialist', 'write',
    'must-not-write.txt', 'cross-agent access attempt');
  assert.equal(crossAgent.response.status, 403,
    'an agent assigned to another desktop must not access this desktop');
  const crossAgentRead = await fileOperation(coordinator, 'multi-specialist', 'read',
    'multi-container-proof.txt');
  assert.equal(crossAgentRead.response.status, 403);

  const [coordinatorInspect, specialistInspect] = await Promise.all([
    inspectDesktop(coordinator), inspectDesktop(specialist)
  ]);
  void coordinatorInspect;
  void specialistInspect;

  // Simulate a real container crash, then recover via the same authenticated
  // manager lifecycle route used by the Windows launcher.
  await dockerJson(['kill', specialist.container]);
  const recovered = await api('/desktops/' + specialist.id + '/start', { method: 'POST' });
  assert.equal(recovered.response.status, 200, JSON.stringify(recovered.value));
  assert.equal(recovered.value.status, 'running');
  let recoveredContent = null;
  let lastError;
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      recoveredContent = await readText(specialist, 'multi-specialist', 'multi-container-proof.txt');
      break;
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
  assert.equal(recoveredContent, specialistText, String(lastError?.message ?? lastError));
  console.log('Real two-container acceptance passed: private per-agent files, authorization boundary, dedicated networks/volumes, container privilege/resource limits, and persistent-home recovery after docker kill.');

} finally {
  if (serverListening) {
    for (const desktop of [...created].reverse()) {
      try { await api('/desktops/' + desktop.id, { method: 'DELETE' }); } catch {}
    }
    await new Promise((resolve) => server.close(resolve));
  }
  await manager.close().catch(() => {});
  await fs.rm(dataDir, { recursive: true, force: true });
}
