import http from 'node:http';
import { execFile as execFileCallback } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID, timingSafeEqual, createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  createVolumeBackupSet, listVolumeBackupSets,
  verifyVolumeBackupSet, exportDockerVolume, restoreDockerVolume
} from './volume-backup.mjs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { normalizeEgressPolicy } from '../../../runtimes/docker-desktop/grokbot-egress-proxy.mjs';

const execFile = promisify(execFileCallback);
const DEFAULT_IMAGE = 'grokbot-desktop:dev';
const AGENT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const DESKTOP_ID = /^[0-9a-f-]{36}$/i;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1']);
const EGRESS_PROXY_ALIAS = 'grokbot-egress-proxy';
const EGRESS_PROXY_URL = 'http://' + EGRESS_PROXY_ALIAS + ':3128';
const EGRESS_ISOLATION_VERSION = 1;
export const MAX_BODY_BYTES = 160 * 1024;

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export async function runDocker(args, timeoutMs = 120_000) {
  if (!Array.isArray(args) || args.some((value) => typeof value !== 'string')) {
    throw new TypeError('Docker arguments must be an array of strings');
  }
  try {
    const result = await execFile('docker', args, {
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: 1024 * 1024,
      windowsHide: true,
      shell: false
    });
    return { stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
  } catch (error) {
    const detail = [error?.stderr, error?.stdout, error?.message]
      .filter(Boolean).join('\n').slice(-4000);
    const wrapped = new Error(detail || 'Docker command failed');
    wrapped.code = error?.code;
    throw wrapped;
  }
}

export async function runDockerBinary(args, timeoutMs = 15_000) {
  if (!Array.isArray(args) || args.some((value) => typeof value !== 'string')) {
    throw new TypeError('Docker arguments must be an array of strings');
  }
  try {
    const result = await execFile('docker', args, {
      encoding: 'buffer',
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
      shell: false
    });
    return Buffer.from(result.stdout ?? []);
  } catch (error) {
    const detail = [error?.stderr, error?.stdout, error?.message]
      .filter(Boolean).map((v) => Buffer.isBuffer(v) ? v.toString('utf8') : String(v))
      .join('\n').slice(-2000);
    throw new Error(detail || 'Docker binary operation failed');
  }
}

export async function runDockerJson(container, payload, timeoutMs = 15_000) {
  const { spawn } = await import('node:child_process');
  const child = spawn('docker', ['container', 'exec', '-i', container, '/usr/local/bin/grokbot-fs'], {
    windowsHide: true,
    shell: false,
    stdio: ['pipe', 'pipe', 'pipe']
  });
  const stdout = [];
  const stderr = [];
  let outBytes = 0;
  let errBytes = 0;
  let settled = false;
  return await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill();
      finish(new Error('Filesystem operation timed out'));
    }, timeoutMs);
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(value);
    };
    child.on('error', (error) => finish(error));
    child.stdout.on('data', (chunk) => {
      outBytes += chunk.length;
      if (outBytes > 1024 * 1024) {
        child.kill();
        finish(new Error('Filesystem response exceeded 1 MiB'));
      } else stdout.push(chunk);
    });
    child.stderr.on('data', (chunk) => {
      errBytes += chunk.length;
      if (errBytes <= 16 * 1024) stderr.push(chunk);
    });
    child.on('close', (code) => {
      if (settled) return;
      const output = Buffer.concat(stdout).toString('utf8');
      let parsed;
      try { parsed = JSON.parse(output); }
      catch { return finish(new Error('Filesystem helper returned invalid JSON: ' + Buffer.concat(stderr).toString('utf8').slice(0, 500))); }
      if (code !== 0 || parsed.ok !== true) {
        return finish(new Error(String(parsed.error ?? Buffer.concat(stderr).toString('utf8') ?? 'Filesystem operation failed').slice(0, 500)));
      }
      finish(null, parsed);
    });
    child.stdin.end(JSON.stringify(payload));
  });
}

export async function runDockerTerminal(container, payload, timeoutMs = 15_000) {
  const { spawn } = await import('node:child_process');
  const child = spawn('docker', ['container', 'exec', '-i', container, '/usr/local/bin/grokbot-terminal'], {
    windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'pipe']
  });
  const stdout = [];
  const stderr = [];
  let outBytes = 0;
  let settled = false;
  return await new Promise((resolve, reject) => {
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(value);
    };
    const timer = setTimeout(() => {
      child.kill();
      finish(new Error('Terminal control operation timed out'));
    }, timeoutMs);
    child.on('error', (error) => finish(error));
    child.stdout.on('data', (chunk) => {
      outBytes += chunk.length;
      if (outBytes > 512 * 1024) {
        child.kill();
        finish(new Error('Terminal control response exceeded 512 KiB'));
      } else stdout.push(chunk);
    });
    child.stderr.on('data', (chunk) => {
      if (stderr.reduce((n, part) => n + part.length, 0) < 16 * 1024) stderr.push(chunk);
    });
    child.on('close', (code) => {
      if (settled) return;
      let parsed;
      try { parsed = JSON.parse(Buffer.concat(stdout).toString('utf8')); }
      catch {
        return finish(new Error('Terminal helper returned invalid JSON: ' +
          Buffer.concat(stderr).toString('utf8').slice(0, 500)));
      }
      if (code !== 0 || parsed?.ok !== true) {
        return finish(new Error(String(parsed?.error ?? 'Terminal operation failed').slice(0, 500)));
      }
      finish(null, parsed);
    });
    child.stdin.end(JSON.stringify(payload));
  });
}

function safeRecord(record) {
  return {
    id: record.id,
    agentId: record.agentId,
    container: record.container,
    network: record.network,
    volume: record.volume,
    viewerPort: record.viewerPort,
    browserPort: Number.isInteger(record.browserPort) ? record.browserPort : null,
    image: record.image,
    egressAllowlist: normalizeEgressPolicy(record.egressPolicy ?? []),
    egressIsolation: record.egressIsolation ?? 0,
    status: record.status,
    createdAt: record.createdAt,
    viewerUrl: `http://127.0.0.1:${record.viewerPort}/vnc.html?autoconnect=true&resize=scale`
  };
}

export function buildRunArgs(record) {
  return [
    'run', '--detach', '--init',
    '--name', record.container,
    '--network', record.network,
    '--label', 'com.grokbot.managed=true',
    '--label', `com.grokbot.desktop-id=${record.id}`,
    '--label', `com.grokbot.agent-id=${record.agentId}`,
    '--restart', 'unless-stopped',
    '--user', '10001:10001',
    '--read-only',
    '--tmpfs', '/tmp:rw,nosuid,nodev,uid=10001,gid=10001,mode=1777,size=512m',
    '--tmpfs', '/run:rw,nosuid,nodev,uid=10001,gid=10001,mode=755,size=64m',
    '--mount', `type=volume,src=${record.volume},dst=/home/grokbot`,
    '--env', `HTTP_PROXY=${EGRESS_PROXY_URL}`,
    '--env', `HTTPS_PROXY=${EGRESS_PROXY_URL}`,
    '--env', `ALL_PROXY=${EGRESS_PROXY_URL}`,
    '--env', `http_proxy=${EGRESS_PROXY_URL}`,
    '--env', `https_proxy=${EGRESS_PROXY_URL}`,
    '--env', `all_proxy=${EGRESS_PROXY_URL}`,
    '--env', 'NO_PROXY=localhost,127.0.0.1,::1',
    '--env', 'no_proxy=localhost,127.0.0.1,::1',
    '--publish', `127.0.0.1:${record.viewerPort}:6080`,
    '--publish', `127.0.0.1:${record.browserPort}:9223`,
    '--memory', '2g',
    '--cpus', '2',
    '--pids-limit', '256',
    '--shm-size', '512m',
    '--cap-drop', 'ALL',
    '--security-opt', 'no-new-privileges:true',
    record.image
  ];
}

export function egressPolicyFingerprint(recordOrPolicy) {
  const policy = Array.isArray(recordOrPolicy)
    ? normalizeEgressPolicy(recordOrPolicy)
    : normalizeEgressPolicy(recordOrPolicy?.egressPolicy ?? []);
  return createHash('sha256').update(JSON.stringify(policy)).digest('hex');
}

export function buildEgressProxyRunArgs(record) {
  const policy = normalizeEgressPolicy(record.egressPolicy ?? []);
  return [
    'run', '--detach', '--init',
    '--name', record.egressProxy,
    '--network', record.egressNetwork,
    '--label', 'com.grokbot.managed=true',
    '--label', 'com.grokbot.kind=egress-proxy',
    '--label', `com.grokbot.desktop-id=${record.id}`,
    '--label', `com.grokbot.agent-id=${record.agentId}`,
    '--label', `com.grokbot.egress-policy-sha256=${egressPolicyFingerprint(policy)}`,
    '--restart', 'unless-stopped',
    '--user', '10001:10001',
    '--read-only',
    '--tmpfs', '/tmp:rw,nosuid,nodev,uid=10001,gid=10001,mode=1777,size=16m',
    '--memory', '128m',
    '--cpus', '0.5',
    '--pids-limit', '64',
    '--cap-drop', 'ALL',
    '--security-opt', 'no-new-privileges:true',
    '--env', 'GROKBOT_EGRESS_POLICY=' + JSON.stringify(policy),
    '--entrypoint', '/usr/bin/node',
    record.image,
    '/usr/local/bin/grokbot-egress-proxy.mjs'
  ];
}

async function readBody(request) {
  const chunks = [];
  let bytes = 0;
  let oversized = false;
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > MAX_BODY_BYTES) {
      oversized = true;
      chunks.length = 0;
      continue;
    }
    if (!oversized) chunks.push(chunk);
  }
  if (oversized) throw new HttpError(413, 'Request body is too large');
  if (!bytes) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'Request body must be valid JSON');
  }
}

function sendJson(response, status, body) {
  const payload = JSON.stringify(body);
  response.writeHead(status, {
    ...response.getHeaders(),
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff'
  });
  response.end(payload);
}

function isAuthorized(request, token) {
  const header = request.headers.authorization ?? '';
  const prefix = 'Bearer ';
  if (!header.startsWith(prefix)) return false;
  const actual = Buffer.from(header.slice(prefix.length));
  const expected = Buffer.from(token);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function dockerName(id, suffix) {
  return `grokbot-${id.replaceAll('-', '').slice(0, 16)}-${suffix}`;
}

function notFoundError(error) {
  return /no such (container|network|volume)|not found|does not exist/i.test(String(error?.message ?? error));
}

export async function createDesktopManager(options = {}) {
  const token = options.token ?? process.env.GROKBOT_DESKTOP_TOKEN;
  if (typeof token !== 'string' || token.length < 32) {
    throw new Error('GROKBOT_DESKTOP_TOKEN must be set to a random value of at least 32 characters');
  }
  const docker = options.dockerRunner ?? runDocker;
  const dockerBinary = options.dockerBinaryRunner ?? runDockerBinary;
  const dockerJson = options.dockerJsonRunner ?? runDockerJson;
  const dockerTerminal = options.dockerTerminalRunner ?? runDockerTerminal;
  const image = options.image ?? process.env.GROKBOT_DESKTOP_IMAGE ?? DEFAULT_IMAGE;
  const dataDir = path.resolve(options.dataDir ?? process.env.GROKBOT_DESKTOP_DATA ?? '../../data');
  const storePath = path.join(dataDir, 'desktops.json');
  const volumeBackupDir = path.resolve(options.volumeBackupDir ?? path.join(dataDir, 'volume-backups'));
  const dockerExecutable = options.dockerExecutable ?? 'docker';
  const volumeExport = options.volumeExport ?? ((args) => exportDockerVolume({ ...args, dockerExecutable }));
  const volumeRestore = options.volumeRestore ?? ((args) => restoreDockerVolume({ ...args, dockerExecutable }));
  const volumeInspect = options.volumeInspect ?? (async (record) => {
    const result = await docker(['volume', 'inspect', record.volume], 30_000);
    let parsed;
    try { parsed = JSON.parse(result.stdout); }
    catch { throw new Error('Docker returned invalid volume metadata'); }
    if (!Array.isArray(parsed) || parsed.length !== 1) throw new Error('Docker volume metadata is missing');
    return parsed[0];
  });
  const portStart = Number(options.viewerPortStart ?? process.env.GROKBOT_VIEWER_PORT_START ?? 16000);
  const portEnd = Number(options.viewerPortEnd ?? process.env.GROKBOT_VIEWER_PORT_END ?? 16100);
  const allowedOrigins = new Set(options.allowedOrigins ?? (process.env.GROKBOT_ALLOWED_ORIGINS ?? '')
    .split(',').map((x) => x.trim()).filter(Boolean));

  if (!Number.isInteger(portStart) || !Number.isInteger(portEnd) || portStart < 1024 || portEnd < portStart || portEnd - portStart > 1000) {
    throw new Error('Viewer port range must be a bounded range of valid unprivileged ports');
  }

  let records = [];
  let mutationQueue = Promise.resolve();

  const exclusive = (work) => {
    const next = mutationQueue.then(work, work);
    mutationQueue = next.catch(() => {});
    return next;
  };

  async function persist() {
    await fs.mkdir(dataDir, { recursive: true });
    const temp = `${storePath}.${process.pid}.tmp`;
    await fs.writeFile(temp, JSON.stringify({ version: 2, desktops: records }, null, 2), { mode: 0o600 });
    await fs.rename(temp, storePath);
  }

  await fs.mkdir(dataDir, { recursive: true });
  try {
    const saved = JSON.parse(await fs.readFile(storePath, 'utf8'));
    if ((saved?.version === 1 || saved?.version === 2) && Array.isArray(saved.desktops)) {
      const seenIds = new Set();
      const seenAgents = new Set();
      const seenPorts = new Set();
      records = saved.desktops.filter((r) => {
        if (!r || !DESKTOP_ID.test(r.id) || !AGENT_ID.test(r.agentId) ||
            r.container !== dockerName(r.id, 'desktop') ||
            r.network !== dockerName(r.id, 'net') ||
            r.volume !== dockerName(r.id, 'home') ||
            (r.egressIsolation === EGRESS_ISOLATION_VERSION &&
              (r.egressProxy !== dockerName(r.id, 'proxy') ||
               r.egressNetwork !== dockerName(r.id, 'egress'))) ||
            !Number.isInteger(r.viewerPort) || r.viewerPort < portStart || r.viewerPort > portEnd ||
            r.browserPort !== r.viewerPort + 10_000 || r.browserPort > 65535 ||
            r.image !== image || typeof r.createdAt !== 'string' ||
            !Number.isFinite(Date.parse(r.createdAt)) ||
            seenIds.has(r.id) || seenAgents.has(r.agentId) || seenPorts.has(r.viewerPort)) {
          return false;
        }
        seenIds.add(r.id);
        seenAgents.add(r.agentId);
        seenPorts.add(r.viewerPort);
        return true;
      }).map((r) => ({
        ...r,
        egressProxy: r.egressProxy ?? dockerName(r.id, 'proxy'),
        egressNetwork: r.egressNetwork ?? dockerName(r.id, 'egress'),
        egressPolicy: normalizeEgressPolicy(r.egressPolicy ?? []),
        egressIsolation: r.egressIsolation ?? 0,
        status: r.egressIsolation === EGRESS_ISOLATION_VERSION ? 'unknown' : 'egress-migration-required'
      }));
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') throw new Error(`Cannot read desktop state file: ${error.message}`);
  }

  async function waitForEgressProxy(record) {
    const check = "require('node:http').get('http://127.0.0.1:3128/health',(r)=>{let b='';r.setEncoding('utf8');r.on('data',v=>b+=v);r.on('end',()=>{try{if(r.statusCode!==200||JSON.parse(b).ok!==true)process.exit(1)}catch{process.exit(1)}})}).on('error',()=>process.exit(1))";
    let lastError;
    for (let attempt = 0; attempt < 15; attempt++) {
      try {
        await docker(['container', 'exec', record.egressProxy, '/usr/bin/node', '-e', check], 3000);
        return;
      } catch (error) {
        lastError = error;
        if (attempt < 14) await new Promise((resolve) => setTimeout(resolve, 200));
      }
    }
    let logs = '';
    try {
      const result = await docker(['container', 'logs', '--tail', '40', record.egressProxy], 5000);
      logs = [result.stdout, result.stderr].filter((value) => typeof value === 'string' && value.length)
        .join('\n').slice(-2500);
    } catch (error) {
      logs = 'container logs unavailable: ' + String(error?.message ?? error).slice(0, 300);
    }
    let state = '';
    try {
      const result = await docker(['container', 'inspect', '--format',
        '{{.State.Status}}|{{.State.ExitCode}}|{{.State.Error}}|{{.RestartCount}}', record.egressProxy], 5000);
      state = result.stdout.trim();
    } catch (error) {
      state = 'container inspect unavailable: ' + String(error?.message ?? error).slice(0, 300);
    }
    throw new Error('Egress proxy did not become healthy after 15 bounded probes: ' +
      String(lastError?.message ?? lastError).slice(0, 500) +
      (state ? '; state=' + state : '') + (logs ? '; recent logs: ' + logs : ''));
  }

  async function createEgressProxy(record) {
    await docker(buildEgressProxyRunArgs(record), 60_000);
    try {
      await docker(['network', 'connect', '--alias', EGRESS_PROXY_ALIAS, record.network, record.egressProxy], 30_000);
      await waitForEgressProxy(record);
    } catch (error) {
      await docker(['container', 'rm', '--force', record.egressProxy], 30_000).catch(() => {});
      throw error;
    }
  }

  async function inspectManagedNetwork(name) {
    let result;
    try {
      result = await docker([
        'network', 'inspect', '--format',
        '{{index .Labels "com.grokbot.managed"}}|{{index .Labels "com.grokbot.agent-id"}}|{{index .Labels "com.grokbot.desktop-id"}}|{{.Internal}}',
        name
      ], 15_000);
    } catch (error) {
      if (notFoundError(error)) return null;
      throw error;
    }
    const [managed, agentId, desktopId, internal] = result.stdout.trim().split('|');
    if (managed !== 'true' || !['true', 'false'].includes(internal)) {
      throw new Error('Docker network ownership metadata does not match the manager');
    }
    return { agentId: agentId === '<no value>' ? '' : agentId,
      desktopId: desktopId === '<no value>' ? '' : desktopId,
      internal: internal === 'true' };
  }

  async function ensureEgressProxy(record) {
    let inspect = '';
    try {
      const result = await docker([
        'container', 'inspect', '--format',
        '{{.State.Running}}|{{index .Config.Labels "com.grokbot.egress-policy-sha256"}}|' +
          '{{index .Config.Labels "com.grokbot.desktop-id"}}|{{index .Config.Labels "com.grokbot.agent-id"}}',
        record.egressProxy
      ], 15_000);
      inspect = result.stdout.trim();
    } catch (error) {
      if (!notFoundError(error)) throw error;
    }
    const [running, fingerprint, desktopId, agentId] = inspect.split('|');
    const expected = egressPolicyFingerprint(record);
    if (inspect && (fingerprint !== expected || desktopId !== record.id || agentId !== record.agentId)) {
      await docker(['container', 'rm', '--force', record.egressProxy], 30_000).catch((error) => {
        if (!notFoundError(error)) throw error;
      });
      await createEgressProxy(record);
      return;
    }
    if (!inspect) {
      await createEgressProxy(record);
      return;
    }
    if (running !== 'true') await docker(['container', 'start', record.egressProxy], 30_000);
    // Safe to call repeatedly; Docker reports a duplicate endpoint if it is
    // already attached, while a missing endpoint is restored after a crash.
    await docker(['network', 'connect', '--alias', EGRESS_PROXY_ALIAS,
      record.network, record.egressProxy], 30_000).catch((error) => {
      if (!/already exists|endpoint.*exists/i.test(String(error?.message ?? error))) throw error;
    });
    await waitForEgressProxy(record);
  }

  async function migrateLegacyDesktop(record) {
    // Old manager state used a public bridge. Stop and replace that container
    // before enabling it again; its persistent volume is deliberately retained.
    try { await docker(['container', 'stop', '--time', '2', record.container], 15_000); }
    catch (error) {
      if (!notFoundError(error) && !/not running|is not running/i.test(String(error?.message ?? error))) throw error;
    }
    await docker(['container', 'rm', '--force', record.container], 30_000).catch((error) => {
      if (!notFoundError(error)) throw error;
    });
    const priorNetwork = await inspectManagedNetwork(record.network);
    if (priorNetwork && !(priorNetwork.agentId === record.agentId && priorNetwork.internal)) {
      // The pre-policy manager created a normal bridge with only its generic
      // managed label. Any other identity is foreign and must not be replaced.
      if (priorNetwork.agentId !== '' || priorNetwork.desktopId !== '' || priorNetwork.internal) {
        throw new Error('Existing desktop network is not the expected legacy GrokBot bridge');
      }
      await docker(['network', 'rm', record.network], 30_000);
    }
    const isolatedNetwork = await inspectManagedNetwork(record.network);
    if (!isolatedNetwork) {
      await docker([
        'network', 'create', '--driver', 'bridge', '--internal',
        '--label', 'com.grokbot.managed=true',
        '--label', `com.grokbot.agent-id=${record.agentId}`,
        record.network
      ], 60_000);
    } else if (isolatedNetwork.agentId !== record.agentId || !isolatedNetwork.internal) {
      throw new Error('Existing desktop network failed isolated-network verification');
    }
    const egressNetwork = await inspectManagedNetwork(record.egressNetwork);
    if (!egressNetwork) {
      await docker([
        'network', 'create', '--driver', 'bridge',
        '--label', 'com.grokbot.managed=true',
        '--label', 'com.grokbot.kind=egress',
        '--label', `com.grokbot.desktop-id=${record.id}`,
        record.egressNetwork
      ], 60_000);
    } else if (egressNetwork.desktopId !== record.id || egressNetwork.internal) {
      throw new Error('Existing egress network failed manager ownership verification');
    }
    await createEgressProxy(record);
    await docker(buildRunArgs(record), 180_000);
    record.egressIsolation = EGRESS_ISOLATION_VERSION;
    record.status = 'running';
    await persist();
    return safeRecord(record);
  }

  // Legacy v1 records are stopped immediately. They may be restarted only
  // after their public bridge is replaced with an internal network.
  for (const record of records.filter((item) => item.egressIsolation !== EGRESS_ISOLATION_VERSION)) {
    try {
      await docker(['container', 'stop', '--time', '2', record.container], 15_000);
      record.status = 'egress-migration-required';
      await persist();
    } catch (error) {
      if (!notFoundError(error) && !/not running|is not running/i.test(String(error?.message ?? error))) {
        throw new Error('Could not stop legacy desktop before network isolation migration: ' + String(error?.message ?? error).slice(0, 500));
      }
      record.status = 'egress-migration-required';
      await persist();
    }
  }

  function findPort() {
    const used = new Set(records.map((r) => r.viewerPort));
    for (let port = portStart; port <= portEnd; port++) {
      if (!used.has(port)) return port;
    }
    throw new HttpError(503, 'No viewer ports are available; stop or delete an unused desktop');
  }

  async function createDesktop(agentId, restoreArchivePath = null) {
    if (!AGENT_ID.test(agentId)) throw new HttpError(400, 'agentId must be 1-64 safe identifier characters');
    if (records.some((r) => r.agentId === agentId)) throw new HttpError(409, 'This agent already has a registered desktop');

    const id = randomUUID();
    const viewerPort = findPort();
    const record = {
      id,
      agentId,
      container: dockerName(id, 'desktop'),
      network: dockerName(id, 'net'),
      egressNetwork: dockerName(id, 'egress'),
      egressProxy: dockerName(id, 'proxy'),
      egressPolicy: [],
      egressIsolation: EGRESS_ISOLATION_VERSION,
      volume: dockerName(id, 'home'),
      viewerPort,
      browserPort: viewerPort + 10_000,
      image,
      status: 'creating',
      createdAt: new Date().toISOString()
    };
    let networkCreated = false;
    let egressNetworkCreated = false;
    let proxyCreated = false;
    let volumeCreated = false;
    try {
      await docker([
        'network', 'create', '--driver', 'bridge', '--internal',
        '--label', 'com.grokbot.managed=true',
        '--label', `com.grokbot.agent-id=${record.agentId}`,
        record.network
      ], 60_000);
      networkCreated = true;
      await docker([
        'network', 'create', '--driver', 'bridge',
        '--label', 'com.grokbot.managed=true',
        '--label', 'com.grokbot.kind=egress',
        '--label', `com.grokbot.desktop-id=${record.id}`,
        record.egressNetwork
      ], 60_000);
      egressNetworkCreated = true;
      await docker([
        'volume', 'create',
        '--label', 'com.grokbot.managed=true',
        '--label', `com.grokbot.agent-id=${record.agentId}`,
        '--label', `com.grokbot.desktop-id=${record.id}`,
        record.volume
      ], 60_000);
      volumeCreated = true;
      if (restoreArchivePath) {
        await volumeRestore({
          image: record.image,
          volume: record.volume,
          archivePath: restoreArchivePath
        });
      }
      await createEgressProxy(record);
      proxyCreated = true;
      await docker(buildRunArgs(record), 180_000);
      record.status = 'running';
      records.push(record);
      try {
        await persist();
      } catch (error) {
        records = records.filter((r) => r.id !== record.id);
        throw error;
      }
      return safeRecord(record);
    } catch (error) {
      try { await docker(['container', 'rm', '--force', record.container], 30_000); } catch {}
      if (proxyCreated) try { await docker(['container', 'rm', '--force', record.egressProxy], 30_000); } catch {}
      if (networkCreated) try { await docker(['network', 'rm', record.network], 30_000); } catch {}
      if (egressNetworkCreated) try { await docker(['network', 'rm', record.egressNetwork], 30_000); } catch {}
      if (volumeCreated) try { await docker(['volume', 'rm', record.volume], 30_000); } catch {}
      throw new HttpError(502, `Could not create desktop: ${String(error?.message ?? error).slice(0, 1000)}`);
    }
  }

  function findDesktop(id) {
    if (!DESKTOP_ID.test(id)) throw new HttpError(400, 'Invalid desktop ID');
    const record = records.find((r) => r.id === id);
    if (!record) throw new HttpError(404, 'Desktop not found');
    return record;
  }

  async function startDesktop(id) {
    const record = findDesktop(id);
    try {
      if (record.egressIsolation !== EGRESS_ISOLATION_VERSION) return await migrateLegacyDesktop(record);
      await ensureEgressProxy(record);
      await docker(['container', 'start', record.container], 60_000);
      record.status = 'running';
      await persist();
      return safeRecord(record);
    } catch (error) {
      throw new HttpError(502, `Could not start desktop: ${String(error?.message ?? error).slice(0, 800)}`);
    }
  }

  async function stopDesktop(id) {
    const record = findDesktop(id);
    try {
      await docker(['container', 'stop', '--time', '10', record.container], 30_000);
      record.status = 'stopped';
      await persist();
      return safeRecord(record);
    } catch (error) {
      throw new HttpError(502, `Could not stop desktop: ${String(error?.message ?? error).slice(0, 800)}`);
    }
  }

  async function restartDesktop(id) {
    const record = findDesktop(id);
    try {
      if (record.egressIsolation !== EGRESS_ISOLATION_VERSION) return await migrateLegacyDesktop(record);
      await ensureEgressProxy(record);
      await docker(['container', 'restart', '--time', '10', record.container], 60_000);
      record.status = 'running';
      await persist();
      return safeRecord(record);
    } catch (error) {
      throw new HttpError(502, `Could not restart desktop: ${String(error?.message ?? error).slice(0, 800)}`);
    }
  }

  async function deleteDesktop(id) {
    const record = findDesktop(id);
    const cleanupErrors = [];
    for (const args of [
      ['container', 'rm', '--force', record.container],
      ['container', 'rm', '--force', record.egressProxy],
      ['network', 'rm', record.network],
      ['network', 'rm', record.egressNetwork],
      ['volume', 'rm', record.volume]
    ]) {
      try {
        await docker(args, 60_000);
      } catch (error) {
        if (!notFoundError(error)) cleanupErrors.push(String(error?.message ?? error));
      }
    }
    if (cleanupErrors.length) {
      record.status = 'cleanup-error';
      await persist();
      throw new HttpError(502, `Desktop cleanup incomplete: ${cleanupErrors.join('; ').slice(0, 800)}`);
    }
    records = records.filter((r) => r.id !== id);
    await persist();
    return { ok: true, deletedId: id };
  }

  async function containerIsRunning(record) {
    if (record.status === 'running') return true;
    if (record.status === 'stopped') return false;
    try {
      const inspected = await docker([
        'container', 'inspect', '--format', '{{.State.Running}}', record.container
      ], 30_000);
      return inspected.stdout.trim() === 'true';
    } catch (error) {
      if (notFoundError(error)) return false;
      throw error;
    }
  }

  async function backupVolumes(onlyAgentId) {
    const selectedRecords = onlyAgentId
      ? records.filter((record) => record.agentId === onlyAgentId)
      : [...records];
    if (!selectedRecords.length) throw new HttpError(onlyAgentId ? 404 : 409, onlyAgentId ? 'Agent desktop not found' : 'There are no registered agent desktops to back up');
    const prior = [];
    let backup = null;
    let operationError = null;
    const restartErrors = [];
    try {
      // Stop every selected desktop before snapshotting any volume. This
      // creates one quiescent point across the whole set instead of a series
      // of independently moving snapshots.
      for (const record of selectedRecords) {
        let wasRunning = await containerIsRunning(record);
        prior.push({ record, wasRunning });
        if (wasRunning) {
          try {
            await docker(['container', 'stop', '--time', '15', record.container], 45_000);
          } catch (error) {
            if (/not running|is not running/i.test(String(error?.message ?? error))) {
              prior[prior.length - 1].wasRunning = false;
              wasRunning = false;
            } else throw error;
          }
        }
        record.status = 'stopped';
      }
      await persist();
      backup = await createVolumeBackupSet({
        backupRoot: volumeBackupDir,
        records: selectedRecords.map((record) => ({ ...record })),
        image,
        inspectVolume: volumeInspect,
        exportVolume: volumeExport,
        maxArchiveBytes: options.maxVolumeBackupBytes
      });
    } catch (error) {
      operationError = error;
    } finally {
      for (const item of [...prior].reverse()) {
        if (!item.wasRunning) continue;
        try {
          await docker(['container', 'start', item.record.container], 60_000);
          item.record.status = 'running';
        } catch (error) {
          item.record.status = 'stopped';
          restartErrors.push(item.record.agentId + ': ' + String(error?.message ?? error).slice(0, 300));
        }
      }
      await persist().catch((error) => restartErrors.push('state persistence: ' + String(error?.message ?? error).slice(0, 300)));
    }
    if (operationError) {
      const suffix = restartErrors.length ? '; restart issues: ' + restartErrors.join('; ') : '';
      throw new HttpError(502, 'Volume backup failed: ' + String(operationError?.message ?? operationError).slice(0, 700) + suffix);
    }
    if (restartErrors.length) {
      throw new HttpError(502, 'Volume backup was published but one or more desktops could not be restarted: ' + restartErrors.join('; ').slice(0, 700));
    }
    return {
      ok: true,
      backupId: backup.backupId,
      createdAt: backup.createdAt,
      volumeCount: backup.volumes.length,
      agents: backup.volumes.map((item) => item.agentId)
    };
  }

  async function restoreBackupVolumes(backupId, onlyAgentId) {
    let verified;
    try {
      verified = await verifyVolumeBackupSet(volumeBackupDir, backupId);
    } catch (error) {
      throw new HttpError(400, 'Volume backup verification failed: ' + String(error?.message ?? error).slice(0, 700));
    }
    if (verified.image !== image) {
      throw new HttpError(409, 'Volume backup was created with a different desktop image');
    }
    const selected = onlyAgentId
      ? verified.volumes.filter((item) => item.agentId === onlyAgentId)
      : verified.volumes;
    if (!selected.length) throw new HttpError(404, 'Backup does not contain the requested agent');
    const conflicts = selected.filter((item) => records.some((record) => record.agentId === item.agentId));
    if (conflicts.length) {
      throw new HttpError(409, 'Restore will not overwrite existing agent desktops: ' + conflicts.map((item) => item.agentId).join(', '));
    }
    const created = [];
    try {
      for (const item of selected) {
        const archivePath = path.join(verified.root, ...item.archive.path.split('/'));
        const desktop = await createDesktop(item.agentId, archivePath);
        created.push(desktop);
      }
      return {
        ok: true,
        backupId,
        restored: created,
        restoredAgents: created.map((desktop) => desktop.agentId)
      };
    } catch (error) {
      const cleanupErrors = [];
      for (const desktop of [...created].reverse()) {
        try { await deleteDesktop(desktop.id); }
        catch (cleanupError) { cleanupErrors.push(String(cleanupError?.message ?? cleanupError).slice(0, 300)); }
      }
      throw new HttpError(502, 'Volume restore failed; newly created desktops were rolled back' +
        (cleanupErrors.length ? ' (rollback issues: ' + cleanupErrors.join('; ') + ')' : '') +
        ': ' + String(error?.message ?? error).slice(0, 700));
    }
  }


  async function handle(request, response) {
    try {
      const url = new URL(request.url ?? '/', 'http://127.0.0.1');
      if (request.method === 'GET' && url.pathname === '/health') {
        return sendJson(response, 200, { ok: true, service: 'grokbot-desktop-manager', version: 1 });
      }

      const origin = request.headers.origin;
      if (origin) {
        if (!allowedOrigins.has(origin)) throw new HttpError(403, 'Origin is not allowed');
        response.setHeader('access-control-allow-origin', origin);
        response.setHeader('vary', 'Origin');
        response.setHeader('access-control-allow-methods', 'GET, POST, PUT, DELETE, OPTIONS');
        response.setHeader('access-control-allow-headers', 'Authorization, Content-Type, X-GrokBot-Agent');
        response.setHeader('access-control-max-age', '600');
        if (request.method === 'OPTIONS') {
          response.writeHead(204);
          response.end();
          return;
        }
      }
      if (!isAuthorized(request, token)) throw new HttpError(401, 'Bearer token required');

      if (request.method === 'GET' && url.pathname === '/backups') {
        return sendJson(response, 200, { backups: await listVolumeBackupSets(volumeBackupDir) });
      }
      if (request.method === 'POST' && url.pathname === '/backups') {
        const body = await readBody(request);
        if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length !== 1) {
          throw new HttpError(400, 'Expected JSON body containing scope: "all" or a single agentId');
        }
        if (Object.keys(body).length === 1 && body.scope === 'all') {
          return sendJson(response, 201, await exclusive(() => backupVolumes(undefined)));
        }
        if (Object.keys(body).length === 1 && typeof body.agentId === 'string' && AGENT_ID.test(body.agentId)) {
          return sendJson(response, 201, await exclusive(() => backupVolumes(body.agentId)));
        }
        throw new HttpError(400, 'Expected either scope: "all" or one valid agentId');
      }
      const restoreMatch = url.pathname.match(/^\/backups\/([0-9a-f-]{36})\/restore$/i);
      if (restoreMatch && request.method === 'POST') {
        const body = await readBody(request);
        if (!body || typeof body !== 'object' || Array.isArray(body) ||
            Object.keys(body).some((key) => key !== 'agentId') ||
            (body.agentId !== undefined && (typeof body.agentId !== 'string' || !AGENT_ID.test(body.agentId)))) {
          throw new HttpError(400, 'Restore body may contain only an optional valid agentId');
        }
        return sendJson(response, 200, await exclusive(() => restoreBackupVolumes(restoreMatch[1], body.agentId)));
      }

      if (request.method === 'GET' && url.pathname === '/desktops') {
        return sendJson(response, 200, { desktops: records.map(safeRecord) });
      }
      if (request.method === 'POST' && url.pathname === '/desktops') {
        const body = await readBody(request);
        if (!body || typeof body !== 'object' || Array.isArray(body) ||
            Object.keys(body).some((key) => key !== 'agentId') ||
            typeof body.agentId !== 'string') {
          throw new HttpError(400, 'Expected JSON body containing only agentId');
        }
        const created = await exclusive(() => createDesktop(body.agentId));
        return sendJson(response, 201, created);
      }

      const egressMatch = url.pathname.match(/^\/desktops\/([^/]+)\/egress-policy$/);
      if (egressMatch && (request.method === 'GET' || request.method === 'PUT')) {
        const record = findDesktop(decodeURIComponent(egressMatch[1]));
        if (record.egressIsolation !== EGRESS_ISOLATION_VERSION) {
          throw new HttpError(409, 'Desktop must be restarted to migrate to isolated egress before configuring its allowlist');
        }
        if (request.method === 'GET') return sendJson(response, 200, {
          agentId: record.agentId, allowlist: normalizeEgressPolicy(record.egressPolicy ?? [])
        });
        const body = await readBody(request);
        if (!body || typeof body !== 'object' || Array.isArray(body) ||
            Object.keys(body).length !== 1 || !Array.isArray(body.allowlist)) {
          throw new HttpError(400, 'Expected JSON body containing only an allowlist array');
        }
        let nextPolicy;
        try { nextPolicy = normalizeEgressPolicy(body.allowlist); }
        catch (error) {
          throw new HttpError(400, String(error?.message ?? 'Invalid egress allowlist').slice(0, 300));
        }
        return sendJson(response, 200, await exclusive(async () => {
          const previous = record.egressPolicy;
          await docker(['container', 'stop', '--time', '2', record.egressProxy], 15_000).catch((error) => {
            if (!notFoundError(error) && !/not running|is not running/i.test(String(error?.message ?? error))) throw error;
          });
          await docker(['container', 'rm', '--force', record.egressProxy], 30_000).catch((error) => {
            if (!notFoundError(error)) throw error;
          });
          record.egressPolicy = nextPolicy;
          try {
            await createEgressProxy(record);
            await persist();
          } catch (error) {
            await docker(['container', 'rm', '--force', record.egressProxy], 30_000).catch(() => {});
            record.egressPolicy = previous;
            try { await createEgressProxy(record); }
            catch (rollbackError) {
              record.status = 'egress-failed-closed';
              await persist().catch(() => {});
              throw new HttpError(502, 'Egress policy update failed and proxy rollback failed closed: ' +
                String(rollbackError?.message ?? rollbackError).slice(0, 400));
            }
            throw new HttpError(502, 'Egress policy update failed; previous allowlist was restored: ' +
              String(error?.message ?? error).slice(0, 400));
          }
          return { agentId: record.agentId, allowlist: nextPolicy };
        }));
      }

      const match = url.pathname.match(/^\/desktops\/([^/]+)(?:\/(start|stop|restart|screenshot|actions\/click|actions\/double-click|actions\/move|actions\/type|actions\/key|actions\/scroll))?$/);
      if (match) {
        const id = decodeURIComponent(match[1]);
        const action = match[2] ?? null;
        if (request.method === 'GET' && !action) return sendJson(response, 200, safeRecord(findDesktop(id)));
        if (request.method === 'POST' && action === 'start') {
          return sendJson(response, 200, await exclusive(() => startDesktop(id)));
        }
        if (request.method === 'POST' && action === 'stop') {
          return sendJson(response, 200, await exclusive(() => stopDesktop(id)));
        }
        if (request.method === 'POST' && action === 'restart') {
          return sendJson(response, 200, await exclusive(() => restartDesktop(id)));
        }
        if (request.method === 'DELETE' && !action) {
          return sendJson(response, 200, await exclusive(() => deleteDesktop(id)));
        }
        if (action === 'screenshot' && request.method === 'GET') {
          const desktop = findDesktop(id);
          if (request.headers['x-grokbot-agent'] !== desktop.agentId) {
            throw new HttpError(403, 'Agent is not assigned to this desktop');
          }
          const bytes = await dockerBinary([
            'container', 'exec', desktop.container,
            '/usr/bin/import', '-display', ':99', '-window', 'root', 'png:-'
          ], 15_000);
          if (!Buffer.isBuffer(bytes) || bytes.length < 8 || bytes.length > 8 * 1024 * 1024) {
            throw new HttpError(502, 'Desktop screenshot returned invalid or oversized image data');
          }
          response.writeHead(200, {
            ...response.getHeaders(),
            'content-type': 'image/png',
            'content-length': bytes.length,
            'cache-control': 'no-store',
            'x-content-type-options': 'nosniff'
          });
          response.end(bytes);
          return;
        }
        if (request.method === 'POST' && action?.startsWith('actions/')) {
          const desktop = findDesktop(id);
          if (request.headers['x-grokbot-agent'] !== desktop.agentId) {
            throw new HttpError(403, 'Agent is not assigned to this desktop');
          }
          const body = await readBody(request);
          const commands = [];
          if (action === 'actions/click' || action === 'actions/double-click') {
            if (!body || Object.keys(body).some((key) => !['x', 'y', 'button'].includes(key)) ||
                !Number.isInteger(body.x) || !Number.isInteger(body.y) ||
                body.x < 0 || body.x > 4095 || body.y < 0 || body.y > 4095 ||
                ![1, 2, 3].includes(body.button)) {
              throw new HttpError(400, 'Click requires integer x/y coordinates from 0-4095 and button 1, 2, or 3');
            }
            if (action === 'actions/double-click') {
              commands.push(['xdotool', 'mousemove', String(body.x), String(body.y)]);
              commands.push(['xdotool', 'click', '--repeat', '2', '--delay', '100', String(body.button)]);
            } else {
              commands.push(['xdotool', 'mousemove', String(body.x), String(body.y), 'click', String(body.button)]);
            }
          } else if (action === 'actions/move') {
            if (!body || Object.keys(body).some((key) => !['x', 'y'].includes(key)) ||
                !Number.isInteger(body.x) || !Number.isInteger(body.y) ||
                body.x < 0 || body.x > 4095 || body.y < 0 || body.y > 4095) {
              throw new HttpError(400, 'Move requires integer x/y coordinates from 0-4095');
            }
            commands.push(['xdotool', 'mousemove', String(body.x), String(body.y)]);
          } else if (action === 'actions/type') {
            if (!body || Object.keys(body).some((key) => key !== 'text') ||
                typeof body.text !== 'string' || body.text.length < 1 || body.text.length > 4000) {
              throw new HttpError(400, 'Type action requires text between 1 and 4000 characters');
            }
            commands.push(['xdotool', 'type', '--clearmodifiers', '--delay', '1', '--', body.text]);
          } else if (action === 'actions/key') {
            const keyParts = typeof body?.keys === 'string' ? body.keys.split('+') : [];
            if (!body || Object.keys(body).some((key) => key !== 'keys') ||
                typeof body.keys !== 'string' || body.keys.length > 64 ||
                keyParts.length < 1 || keyParts.length > 4 ||
                keyParts.some((part) => !/^[A-Za-z0-9_]{1,32}$/.test(part))) {
              throw new HttpError(400, 'Key action requires a safe key name or combination');
            }
            commands.push(['xdotool', 'key', '--clearmodifiers', body.keys]);
          } else if (action === 'actions/scroll') {
            const allowed = ['x', 'y', 'deltaX', 'deltaY'];
            const deltaX = body?.deltaX ?? 0;
            const deltaY = body?.deltaY ?? 0;
            if (!body || Object.keys(body).some((key) => !allowed.includes(key)) ||
                !Number.isInteger(deltaX) || !Number.isInteger(deltaY) ||
                Math.abs(deltaX) > 2000 || Math.abs(deltaY) > 2000 ||
                (deltaX === 0 && deltaY === 0) ||
                ((body.x === undefined) !== (body.y === undefined)) ||
                (body.x !== undefined && (!Number.isInteger(body.x) || body.x < 0 || body.x > 4095 ||
                  !Number.isInteger(body.y) || body.y < 0 || body.y > 4095))) {
              throw new HttpError(400, 'Scroll requires deltaX/deltaY between -2000 and 2000; optional x/y must be valid paired coordinates');
            }
            if (body.x !== undefined) commands.push(['xdotool', 'mousemove', String(body.x), String(body.y)]);
            if (deltaY !== 0) {
              const ticks = Math.min(20, Math.max(1, Math.ceil(Math.abs(deltaY) / 100)));
              commands.push(['xdotool', 'click', '--repeat', String(ticks), '--delay', '50', deltaY < 0 ? '4' : '5']);
            }
            if (deltaX !== 0) {
              const ticks = Math.min(20, Math.max(1, Math.ceil(Math.abs(deltaX) / 100)));
              commands.push(['xdotool', 'click', '--repeat', String(ticks), '--delay', '50', deltaX < 0 ? '6' : '7']);
            }
          }
          for (const command of commands) {
            await docker(['container', 'exec', desktop.container, ...command], 15_000);
          }
          return sendJson(response, 200, { ok: true, action, agentId: desktop.agentId });
        }
      }
      const terminalMatch = url.pathname.match(/^\/desktops\/([^/]+)\/terminal$/);
      if (request.method === 'POST' && terminalMatch) {
        const id = decodeURIComponent(terminalMatch[1]);
        const desktop = findDesktop(id);
        if (request.headers['x-grokbot-agent'] !== desktop.agentId) {
          throw new HttpError(403, 'Agent is not assigned to this desktop');
        }
        const body = await readBody(request);
        if (!body || typeof body !== 'object' || Array.isArray(body) ||
            !['start', 'poll', 'cancel'].includes(body.operation)) {
          throw new HttpError(400, 'Terminal operation must be start, poll, or cancel');
        }
        const validCommandId = (value) => typeof value === 'string' &&
          /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
        let payload;
        if (body.operation === 'start') {
          if (Object.keys(body).some((key) => !['operation', 'commandId', 'command', 'cwd', 'timeoutMs', 'maxOutputBytes'].includes(key)) ||
              !validCommandId(body.commandId) || typeof body.command !== 'string' ||
              !body.command.trim() || Buffer.byteLength(body.command, 'utf8') > 8192 ||
              (body.cwd !== undefined && (typeof body.cwd !== 'string' || body.cwd.length > 1024)) ||
              (body.timeoutMs !== undefined && (!Number.isInteger(body.timeoutMs) || body.timeoutMs < 1000 || body.timeoutMs > 120000)) ||
              (body.maxOutputBytes !== undefined && (!Number.isInteger(body.maxOutputBytes) || body.maxOutputBytes < 1024 || body.maxOutputBytes > 65536))) {
            throw new HttpError(400, 'Terminal start requires a command (max 8192 bytes), a UUID, and bounded optional cwd/timeout/output values');
          }
          payload = { operation: 'start', commandId: body.commandId, command: body.command,
            cwd: body.cwd ?? '.', timeoutMs: body.timeoutMs ?? 60000,
            maxOutputBytes: body.maxOutputBytes ?? 65536 };
        } else {
          if (Object.keys(body).some((key) => !['operation', 'commandId'].includes(key)) ||
              !validCommandId(body.commandId)) {
            throw new HttpError(400, 'Terminal poll/cancel requires only a valid commandId');
          }
          payload = { operation: body.operation, commandId: body.commandId };
        }
        if (body.operation === 'start') {
          let clientAborted = false;
          const cancelIfDisconnected = () => {
            if (clientAborted || response.writableEnded) return;
            clientAborted = true;
            void dockerTerminal(desktop.container, { operation: 'cancel', commandId: body.commandId }, 5000).catch(() => {});
          };
          request.once('aborted', cancelIfDisconnected);
          response.once('close', cancelIfDisconnected);
          const result = await dockerTerminal(desktop.container, payload, 15000);
          if (clientAborted || response.destroyed) return;
          return sendJson(response, 200, result);
        }
        const result = await dockerTerminal(desktop.container, payload, 10000);
        return sendJson(response, 200, result);
      }

      const filesMatch = url.pathname.match(/^\/desktops\/([^/]+)\/files$/);
      if (request.method === 'POST' && filesMatch) {
        const id = decodeURIComponent(filesMatch[1]);
        const desktop = findDesktop(id);
        if (request.headers['x-grokbot-agent'] !== desktop.agentId) {
          throw new HttpError(403, 'Agent is not assigned to this desktop');
        }
        const body = await readBody(request);
        if (!body || typeof body !== 'object' || Array.isArray(body) ||
            Object.keys(body).some((key) => !['operation', 'path', 'content', 'query'].includes(key)) ||
            !['list', 'stat', 'read', 'write', 'mkdir', 'delete', 'search'].includes(body.operation)) {
          throw new HttpError(400, 'Filesystem request requires operation and optional relative path/content');
        }
        if (body.path !== undefined && (typeof body.path !== 'string' || body.path.length > 1024)) {
          throw new HttpError(400, 'Filesystem path must be a relative string no longer than 1024 characters');
        }
        if (body.operation === 'write' && (typeof body.content !== 'string' || Buffer.byteLength(body.content, 'utf8') > 128 * 1024)) {
          throw new HttpError(400, 'Filesystem write content must be UTF-8 text no larger than 128 KiB');
        }
        if (body.operation !== 'write' && body.content !== undefined) {
          throw new HttpError(400, 'content is only accepted for write operations');
        }
        if (body.operation === 'search' &&
            (typeof body.query !== 'string' || body.query.length < 1 || body.query.length > 256)) {
          throw new HttpError(400, 'search requires a query between 1 and 256 characters');
        }
        if (body.operation !== 'search' && body.query !== undefined) {
          throw new HttpError(400, 'query is only accepted for search operations');
        }
        try {
          const result = await dockerJson(desktop.container, {
            operation: body.operation,
            path: body.path ?? '.',
            ...(body.content !== undefined ? { content: body.content } : {}),
            ...(body.query !== undefined ? { query: body.query } : {})
          });
          return sendJson(response, 200, result);
        } catch (error) {
          throw new HttpError(400, String(error?.message ?? error).slice(0, 500));
        }
      }
      throw new HttpError(404, 'Route not found');
    } catch (error) {
      const status = Number.isInteger(error?.status) ? error.status : 500;
      const message = status === 500 ? 'Internal desktop manager error' : String(error.message);
      if (!response.headersSent) sendJson(response, status, { ok: false, error: message });
      else response.destroy();
    }
  }

  return {
    handle,
    getDesktops: () => records.map(safeRecord),
    volumeBackupDir,
    close: async () => {}
  };
}

async function main() {
  const host = process.env.GROKBOT_DESKTOP_HOST ?? '127.0.0.1';
  if (!LOOPBACK_HOSTS.has(host)) throw new Error('Desktop manager host must be loopback-only');
  const port = Number(process.env.GROKBOT_DESKTOP_MANAGER_PORT ?? 8890);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid manager port');

  const manager = await createDesktopManager();
  const server = http.createServer((request, response) => { void manager.handle(request, response); });
  server.listen(port, host, () => {
    console.log(`[grokbot] desktop manager listening on http://${host}:${port}`);
  });
  const shutdown = () => server.close(() => process.exit(0));
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

const thisFile = fileURLToPath(import.meta.url);
if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === pathToFileURL(thisFile).href) {
  main().catch((error) => {
    console.error(`[grokbot] desktop manager failed: ${error.message}`);
    process.exitCode = 1;
  });
}
