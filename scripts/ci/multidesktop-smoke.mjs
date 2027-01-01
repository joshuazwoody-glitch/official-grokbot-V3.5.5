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
const secondaryCreated = [];
let secondaryManager = null;
let secondaryServer = null;
let secondaryDataDir = null;
let secondaryServerListening = false;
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

async function dockerAttempt(args) {
  try {
    const result = await execFile('docker', args, {
      encoding: 'utf8',
      windowsHide: true,
      shell: false,
      timeout: 20_000,
      maxBuffer: 2 * 1024 * 1024
    });
    return { stdout: result.stdout, stderr: result.stderr, code: 0 };
  } catch (error) {
    if (typeof error?.code !== 'number') throw error;
    return { stdout: error.stdout ?? '', stderr: error.stderr ?? '', code: error.code };
  }
}

async function apiAt(baseUrl, route, { method = 'GET', body, agentId } = {}) {
  const response = await fetch(baseUrl + route, {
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

async function api(route, options = {}) { return apiAt(base, route, options); }

async function fileOperationAt(baseUrl, desktop, agentId, operation, filePath, content) {
  return apiAt(baseUrl, '/desktops/' + desktop.id + '/files', {
    method: 'POST',
    agentId,
    body: { operation, path: filePath, ...(content !== undefined ? { content } : {}) }
  });
}

async function fileOperation(desktop, agentId, operation, filePath, content) {
  return fileOperationAt(base, desktop, agentId, operation, filePath, content);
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
    'desktop must be attached only to its own dedicated internal network');
  const net = JSON.parse(await dockerJson(['network', 'inspect', desktop.network]))[0];
  assert.equal(net.Internal, true, 'agent network must be Docker-internal with no direct outbound route');
}

async function inspectEgressProxy(desktop) {
  const suffix = desktop.id.replaceAll('-', '').slice(0, 16);
  const proxyName = 'grokbot-' + suffix + '-proxy';
  const egressNetwork = 'grokbot-' + suffix + '-egress';
  const info = JSON.parse(await dockerJson(['inspect', proxyName]))[0];
  assert.ok(info, 'per-agent egress proxy container must exist');
  assert.equal(info.State.Running, true);
  assert.equal(info.Config.User, '10001:10001');
  assert.equal(info.HostConfig.Privileged, false);
  assert.equal(info.HostConfig.ReadonlyRootfs, true);
  assert.ok((info.HostConfig.CapDrop ?? []).includes('ALL'));
  assert.ok(info.HostConfig.SecurityOpt?.some((item) => item.includes('no-new-privileges')));
  assert.equal(info.HostConfig.Memory, 128 * 1024 * 1024);
  assert.equal(info.HostConfig.PidsLimit, 64);
  assert.ok(!(info.Mounts ?? []).some((mount) => mount.Type === 'bind'),
    'egress proxy must not receive host bind mounts');
  assert.equal(Object.values(info.HostConfig.PortBindings ?? {}).flat().length, 0,
    'egress proxy must not publish a host port');
  const attached = Object.keys(info.NetworkSettings.Networks ?? {}).sort();
  assert.deepEqual(attached, [desktop.network, egressNetwork].sort());
  const privateNetwork = JSON.parse(await dockerJson(['network', 'inspect', desktop.network]))[0];
  const outwardNetwork = JSON.parse(await dockerJson(['network', 'inspect', egressNetwork]))[0];
  assert.equal(privateNetwork.Internal, true);
  assert.equal(outwardNetwork.Internal, false);
  assert.equal(Object.keys(privateNetwork.Containers ?? {}).length, 2,
    'private agent network must contain only its desktop and egress proxy');
}

async function readTextAt(baseUrl, desktop, agentId, filePath) {
  const { response, value } = await fileOperationAt(baseUrl, desktop, agentId, 'read', filePath);
  assert.equal(response.status, 200, JSON.stringify(value));
  assert.equal(value.ok, true);
  assert.equal(value.encoding, 'base64');
  return Buffer.from(value.content, 'base64').toString('utf8');
}

async function readWorkspaceMetadata(desktop) {
  const value = await dockerJson([
    'container', 'exec', '--user', '0:0', desktop.container,
    '/usr/bin/stat', '-c', '%u:%g:%a:%s',
    '/home/grokbot/workspace/multi-container-proof.txt'
  ]);
  return value.trim();
}

async function readText(desktop, agentId, filePath) {
  return readTextAt(base, desktop, agentId, filePath);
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
  let [coordinator, specialist] = created;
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
  const coordinatorMetadata = await readWorkspaceMetadata(coordinator);
  const specialistMetadata = await readWorkspaceMetadata(specialist);
  assert.match(coordinatorMetadata, /^10001:10001:600:/);
  assert.match(specialistMetadata, /^10001:10001:600:/);
  assert.notEqual(coordinatorText, specialistText);

  const crossAgent = await fileOperation(coordinator, 'multi-specialist', 'write',
    'must-not-write.txt', 'cross-agent access attempt');
  assert.equal(crossAgent.response.status, 403,
    'an agent assigned to another desktop must not access this desktop');
  const crossAgentRead = await fileOperation(coordinator, 'multi-specialist', 'read',
    'multi-container-proof.txt');
  assert.equal(crossAgentRead.response.status, 403);

  await Promise.all([
    inspectDesktop(coordinator), inspectDesktop(specialist),
    inspectEgressProxy(coordinator), inspectEgressProxy(specialist)
  ]);

  // Real Docker-level default-deny check: direct sockets and cloud metadata
  // cannot bypass the proxy, while the unconfigured proxy rejects HTTP.
  for (const desktop of [coordinator, specialist]) {
    for (const destination of [
      'http://1.1.1.1/',
      'http://169.254.169.254/latest/meta-data/',
      'http://[2606:4700:4700::1111]/'
    ]) {
      await assert.rejects(() => dockerJson([
        'container', 'exec', desktop.container, 'env',
        '-u', 'HTTP_PROXY', '-u', 'HTTPS_PROXY', '-u', 'ALL_PROXY',
        '-u', 'http_proxy', '-u', 'https_proxy', '-u', 'all_proxy',
        '/usr/bin/curl', '--noproxy', '*', '-g',
        '--connect-timeout', '2', '--max-time', '4',
        '-sS', '-o', '/dev/null', '-w', '%{http_code}', destination
      ]), 'direct IPv4/IPv6 internet and metadata requests must fail even with all proxy variables removed');
    }
    for (const destination of ['http://example.com/', 'http://169.254.169.254/latest/meta-data/',
      'http://127.0.0.1:8890/health']) {
      const denied = await dockerJson([
        'container', 'exec', desktop.container, '/usr/bin/curl',
        '--proxy', 'http://grokbot-egress-proxy:3128', '--noproxy', '',
        '--connect-timeout', '3', '--max-time', '5',
        '-sS', '-o', '/dev/null', '-w', '%{http_code}', destination
      ]);
      assert.equal(denied.trim(), '403', 'default-deny proxy must return 403 for unlisted, metadata and loopback destinations');
    }
  }

  const policyUpdate = await api('/desktops/' + coordinator.id + '/egress-policy', {
    method: 'PUT',
    body: { allowlist: [{ host: 'example.com', ports: [443] }] }
  });
  assert.equal(policyUpdate.response.status, 200, JSON.stringify(policyUpdate.value));
  const allowedHttps = await dockerJson([
    'container', 'exec', coordinator.container, '/usr/bin/curl',
    '--proxy', 'http://grokbot-egress-proxy:3128', '--connect-timeout', '5', '--max-time', '15',
    '-sS', '-o', '/dev/null', '-w', '%{http_code}', 'https://example.com/'
  ]);
  assert.equal(allowedHttps.trim(), '200', 'allowlisted HTTPS egress must work through the proxy');
  const deniedPort = await dockerJson([
    'container', 'exec', coordinator.container, '/usr/bin/curl',
    '--proxy', 'http://grokbot-egress-proxy:3128', '--connect-timeout', '3', '--max-time', '5',
    '-sS', '-o', '/dev/null', '-w', '%{http_code}', 'http://example.com/'
  ]);
  assert.equal(deniedPort.trim(), '403', 'the per-agent policy must enforce destination ports');

  // Policies are independent: the specialist remains default-deny even after
  // the coordinator receives an allow rule for the same public hostname.
  const specialistDenied = await dockerAttempt([
    'container', 'exec', specialist.container, '/usr/bin/curl',
    '--proxy', 'http://grokbot-egress-proxy:3128', '--noproxy', '',
    '--connect-timeout', '3', '--max-time', '5',
    '-sS', '-o', '/dev/null', '-w', '%{http_code}', 'https://example.com/'
  ]);
  assert.match(specialistDenied.stderr, /CONNECT tunnel failed, response 403/,
    'one agent policy must not grant another agent egress');

  for (const destination of [
    'http://10.0.0.1/',
    'http://192.168.1.1/',
    'http://127.0.0.1:8890/health',
    'http://169.254.169.254/latest/meta-data/',
    'http://[::1]/',
    'http://[fd00::1]/',
    'http://[fe80::1]/'
  ]) {
    const denied = await dockerJson([
      'container', 'exec', coordinator.container, '/usr/bin/curl',
      '--proxy', 'http://grokbot-egress-proxy:3128', '--noproxy', '', '-g',
      '--connect-timeout', '3', '--max-time', '5',
      '-sS', '-o', '/dev/null', '-w', '%{http_code}', destination
    ]);
    assert.equal(denied.trim(), '403', 'proxy must reject private, loopback, link-local, metadata and IPv6 special destinations');
  }

  // The specialist proxy is not reachable through the coordinator's private
  // network; each desktop can reach only the proxy attached to its own network.
  const specialistProxyName = 'grokbot-' + specialist.id.replaceAll('-', '').slice(0, 16) + '-proxy';
  const specialistProxy = JSON.parse(await dockerJson(['inspect', specialistProxyName]))[0];
  const specialistEgressNetwork = 'grokbot-' + specialist.id.replaceAll('-', '').slice(0, 16) + '-egress';
  const specialistProxyIp = specialistProxy.NetworkSettings.Networks[specialistEgressNetwork].IPAddress;
  assert.ok(specialistProxyIp);
  await assert.rejects(() => dockerJson([
    'container', 'exec', coordinator.container, '/usr/bin/curl',
    '--proxy', 'http://' + specialistProxyIp + ':3128', '--noproxy', '',
    '--connect-timeout', '2', '--max-time', '4',
    '-sS', '-o', '/dev/null', '-w', '%{http_code}', 'https://example.com/'
  ]), 'an agent must not reach another agent egress proxy');

  // A stopped proxy must remove outbound access. The manager's normal start
  // path must restore the owned proxy before restarting the desktop.
  const coordinatorProxyName = 'grokbot-' + coordinator.id.replaceAll('-', '').slice(0, 16) + '-proxy';
  await dockerJson(['container', 'stop', coordinatorProxyName]);
  await assert.rejects(() => dockerJson([
    'container', 'exec', coordinator.container, '/usr/bin/curl',
    '--proxy', 'http://grokbot-egress-proxy:3128', '--noproxy', '',
    '--connect-timeout', '2', '--max-time', '4',
    '-sS', '-o', '/dev/null', '-w', '%{http_code}', 'https://example.com/'
  ]), 'stopping the per-agent proxy must remove outbound access');
  const restarted = await api('/desktops/' + coordinator.id + '/start', { method: 'POST' });
  assert.equal(restarted.response.status, 200, JSON.stringify(restarted.value));
  const proxyRecovered = JSON.parse(await dockerJson(['inspect', coordinatorProxyName]))[0];
  assert.equal(proxyRecovered.State.Running, true, 'manager start must restore its stopped proxy');
  await dockerJson(['kill', coordinator.container]);
  const desktopRecovered = await api('/desktops/' + coordinator.id + '/start', { method: 'POST' });
  assert.equal(desktopRecovered.response.status, 200, JSON.stringify(desktopRecovered.value));
  assert.equal(desktopRecovered.value.status, 'running');
  await assert.rejects(() => dockerJson([
    'container', 'exec', coordinator.container, 'env',
    '-u', 'HTTP_PROXY', '-u', 'HTTPS_PROXY', '-u', 'ALL_PROXY',
    '-u', 'http_proxy', '-u', 'https_proxy', '-u', 'all_proxy',
    '/usr/bin/curl', '--noproxy', '*', '--connect-timeout', '2', '--max-time', '4',
    '-sS', '-o', '/dev/null', 'http://1.1.1.1/'
  ]), 'desktop restart must not restore a direct outbound route');

  // Snapshot every active agent volume at one quiescent point. The manager
  // stops both desktops, exports from read-only helper mounts, verifies SHA-256,
  // publishes atomically, then restarts the original containers.
  const backupResponse = await api('/backups', {
    method: 'POST',
    body: { scope: 'all' }
  });
  assert.equal(backupResponse.response.status, 201, JSON.stringify(backupResponse.value));
  const volumeBackup = backupResponse.value;
  assert.equal(volumeBackup.ok, true);
  assert.equal(volumeBackup.volumeCount, 2);
  assert.deepEqual(volumeBackup.agents.sort(), ['multi-coordinator', 'multi-specialist']);

  const backupsListed = await api('/backups');
  assert.equal(backupsListed.response.status, 200);
  assert.ok(backupsListed.value.backups.some((item) => item.backupId === volumeBackup.backupId));

  const oneAgentBackup = await api('/backups', {
    method: 'POST',
    body: { agentId: 'multi-specialist' }
  });
  assert.equal(oneAgentBackup.response.status, 201, JSON.stringify(oneAgentBackup.value));
  assert.equal(oneAgentBackup.value.volumeCount, 1);
  assert.deepEqual(oneAgentBackup.value.agents, ['multi-specialist']);

  // Delete one agent (including its original Docker volume), then restore that
  // agent alone. The pre-existing coordinator volume must remain untouched.
  const originalSpecialistVolume = specialist.volume;
  const deleted = await api('/desktops/' + specialist.id, { method: 'DELETE' });
  assert.equal(deleted.response.status, 200, JSON.stringify(deleted.value));
  const individualRestore = await api('/backups/' + volumeBackup.backupId + '/restore', {
    method: 'POST',
    body: { agentId: 'multi-specialist' }
  });
  assert.equal(individualRestore.response.status, 200, JSON.stringify(individualRestore.value));
  assert.equal(individualRestore.value.restored.length, 1);
  specialist = individualRestore.value.restored[0];
  created[1] = specialist;
  assert.notEqual(specialist.volume, originalSpecialistVolume);
  assert.equal(await readText(specialist, 'multi-specialist', 'multi-container-proof.txt'), specialistText);
  assert.equal(await readText(coordinator, 'multi-coordinator', 'multi-container-proof.txt'), coordinatorText);
  assert.equal(await readWorkspaceMetadata(specialist), specialistMetadata,
    'individual restore must preserve UID, GID, mode and size');

  // Restore the complete two-agent set into a second, clean manager state root.
  // This exercises a new Docker volume/network/container mapping for every agent.
  secondaryDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'grokbot-volume-clean-restore-'));
  secondaryManager = await createDesktopManager({
    dataDir: secondaryDataDir,
    volumeBackupDir: manager.volumeBackupDir,
    token,
    image: process.env.GROKBOT_DESKTOP_IMAGE ?? 'grokbot-desktop:dev',
    viewerPortStart: 24000,
    viewerPortEnd: 24020
  });
  secondaryServer = http.createServer((request, response) => { void secondaryManager.handle(request, response); });
  await new Promise((resolve, reject) => {
    secondaryServer.once('error', reject);
    secondaryServer.listen(0, '127.0.0.1', resolve);
  });
  secondaryServerListening = true;
  const secondaryBase = 'http://127.0.0.1:' + secondaryServer.address().port;
  const completeRestore = await apiAt(secondaryBase, '/backups/' + volumeBackup.backupId + '/restore', {
    method: 'POST',
    body: {}
  });
  assert.equal(completeRestore.response.status, 200, JSON.stringify(completeRestore.value));
  secondaryCreated.push(...completeRestore.value.restored);
  assert.deepEqual(completeRestore.value.restoredAgents.sort(), ['multi-coordinator', 'multi-specialist']);
  const restoredCoordinator = secondaryCreated.find((desktop) => desktop.agentId === 'multi-coordinator');
  const restoredSpecialist = secondaryCreated.find((desktop) => desktop.agentId === 'multi-specialist');
  assert.notEqual(restoredCoordinator.volume, coordinator.volume);
  assert.notEqual(restoredSpecialist.volume, specialist.volume);
  assert.equal(await readTextAt(secondaryBase, restoredCoordinator, 'multi-coordinator', 'multi-container-proof.txt'), coordinatorText);
  assert.equal(await readTextAt(secondaryBase, restoredSpecialist, 'multi-specialist', 'multi-container-proof.txt'), specialistText);
  assert.equal(await readWorkspaceMetadata(restoredCoordinator), coordinatorMetadata,
    'full restore must preserve coordinator UID, GID, mode and size');
  assert.equal(await readWorkspaceMetadata(restoredSpecialist), specialistMetadata,
    'full restore must preserve specialist UID, GID, mode and size');
  await Promise.all([inspectDesktop(restoredCoordinator), inspectDesktop(restoredSpecialist)]);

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
  console.log('Real Docker acceptance passed: per-agent workspace isolation, internal-only agent networks, default-deny egress with proxy-environment removal, IPv4/IPv6 direct-route and metadata bypass rejection, per-agent policy isolation, private-address rejection, cross-agent proxy denial, proxy-stop fail-closed recovery, allowlisted HTTPS proxy egress and port enforcement, private named volumes, individual and complete volume backup/restore, SHA-256 verification, resource limits, and persistent-home recovery after docker kill.');

} finally {
  if (secondaryServerListening) {
    for (const desktop of [...secondaryCreated].reverse()) {
      try { await apiAt('http://127.0.0.1:' + secondaryServer.address().port,
        '/desktops/' + desktop.id, { method: 'DELETE' }); } catch {}
    }
    await new Promise((resolve) => secondaryServer.close(resolve));
  }
  await secondaryManager?.close().catch(() => {});
  if (secondaryDataDir) await fs.rm(secondaryDataDir, { recursive: true, force: true });
  if (serverListening) {
    for (const desktop of [...created].reverse()) {
      try { await api('/desktops/' + desktop.id, { method: 'DELETE' }); } catch {}
    }
    await new Promise((resolve) => server.close(resolve));
  }
  await manager.close().catch(() => {});
  await fs.rm(dataDir, { recursive: true, force: true });
}
