import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import {
  lstat, mkdir, open, readdir, realpath, rename, rm
} from 'node:fs/promises';
import path from 'node:path';

const FORMAT = 'grokbot-docker-volume-backup';
const VERSION = 1;
const BACKUP_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const AGENT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const DESKTOP_ID = /^[0-9a-f-]{36}$/i;
const VOLUME_NAME = /^grokbot-[a-f0-9]{16}-home$/;
function isValidDockerImageReference(value) {
  if (typeof value !== 'string' || value.length < 1 || value.length > 255 ||
      /[^A-Za-z0-9._/@:-]/.test(value)) return false;
  const pieces = value.split('@');
  if (pieces.length > 2) return false;
  if (pieces.length === 2 && !/^sha256:[a-f0-9]{64}$/.test(pieces[1])) return false;
  const reference = pieces[0];
  const segments = reference.split('/');
  if (segments.some((segment) => !segment)) return false;
  const finalSegment = segments.pop();
  const colon = finalSegment.lastIndexOf(':');
  let finalName = finalSegment;
  if (colon !== -1) {
    const tag = finalSegment.slice(colon + 1);
    if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/.test(tag)) return false;
    finalName = finalSegment.slice(0, colon);
  }
  const component = /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/;
  if (!component.test(finalName) || segments.some((segment) => !component.test(segment))) return false;
  if (segments.length > 0 && (segments[0].includes('.') || segments[0].includes(':') || segments[0] === 'localhost')) {
    if (!/^[a-z0-9.-]+(?::[0-9]{1,5})?$/.test(segments[0])) return false;
    const port = segments[0].includes(':') ? Number(segments[0].split(':').at(-1)) : null;
    if (port !== null && (port < 1 || port > 65535)) return false;
  }
  return true;
}


const MAX_MANIFEST_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_ARCHIVE_BYTES = 16 * 1024 * 1024 * 1024;

export class VolumeBackupError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'VolumeBackupError';
    this.code = code;
  }
}

function isInside(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative));
}

function validateVolumeIdentity(record) {
  if (!record || !AGENT_ID.test(record.agentId ?? '') ||
      !DESKTOP_ID.test(record.id ?? '') ||
      !VOLUME_NAME.test(record.volume ?? '') ||
      typeof record.container !== 'string' || !/^grokbot-[a-f0-9]{16}-desktop$/.test(record.container)) {
    throw new VolumeBackupError('VOLUME_BACKUP_INVALID_SOURCE', 'Desktop record does not contain a manager-generated volume identity');
  }
}

async function ensureRealDirectory(directory, code) {
  let info;
  try { info = await lstat(directory); }
  catch (error) { throw new VolumeBackupError(code, String(error?.message ?? error).slice(0, 300)); }
  if (!info.isDirectory() || info.isSymbolicLink()) {
    throw new VolumeBackupError(code, 'Volume backup paths must be real directories');
  }
  return info;
}

async function writeAll(handle, buffer) {
  let offset = 0;
  while (offset < buffer.length) {
    const result = await handle.write(buffer, offset, buffer.length - offset, null);
    if (!result.bytesWritten) throw new Error('Volume archive write stopped before all bytes were written');
    offset += result.bytesWritten;
  }
}

async function spawnDockerOutput({ dockerExecutable = 'docker', args, destination, maxBytes, timeoutMs = 10 * 60_000 }) {
  let output;
  let child;
  let timer;
  let stderr = '';
  let bytes = 0;
  const hash = createHash('sha256');
  try {
    output = await open(destination, 'wx', 0o600);
    child = spawn(dockerExecutable, args, {
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    const exited = new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code, signal) => resolve({ code, signal }));
    });
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 16 * 1024) stderr += chunk.toString('utf8').slice(0, 16 * 1024 - stderr.length);
    });
    timer = setTimeout(() => child.kill(), timeoutMs);
    for await (const chunk of child.stdout) {
      bytes += chunk.length;
      if (bytes > maxBytes) {
        child.kill();
        throw new VolumeBackupError('VOLUME_BACKUP_TOO_LARGE', 'Docker volume archive exceeds the configured maximum size');
      }
      hash.update(chunk);
      await writeAll(output, chunk);
    }
    const exit = await exited;
    if (exit.code !== 0) {
      throw new VolumeBackupError('VOLUME_BACKUP_EXPORT_FAILED',
        'Docker volume export helper failed: ' +
        (stderr.trim() || ('exit ' + exit.code + (exit.signal ? ' (' + exit.signal + ')' : ''))).slice(0, 700) +
        '; docker executable=' + dockerExecutable +
        '; docker argv=' + JSON.stringify(args).slice(0, 1800));
    }
    await output.sync();
    return { bytes, sha256: hash.digest('hex') };
  } catch (error) {
    child?.kill();
    await rm(destination, { force: true }).catch(() => {});
    if (error instanceof VolumeBackupError) throw error;
    throw new VolumeBackupError('VOLUME_BACKUP_EXPORT_FAILED', String(error?.message ?? error).slice(0, 1000));
  } finally {
    clearTimeout(timer);
    await output?.close().catch(() => {});
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill();
    }
  }
}

export function buildVolumeHelperArgs({ image, volume, operation }) {
  if (!isValidDockerImageReference(image)) {
    throw new VolumeBackupError('VOLUME_BACKUP_INVALID_IMAGE', 'Configured Docker image reference is invalid');
  }
  if (typeof volume !== 'string' || !VOLUME_NAME.test(volume)) {
    throw new VolumeBackupError('VOLUME_BACKUP_INVALID_VOLUME', 'Docker volume name is not a manager-generated GrokBot home volume');
  }
  if (!['backup', 'restore'].includes(operation)) {
    throw new VolumeBackupError('VOLUME_BACKUP_INVALID_OPERATION', 'Docker volume helper operation must be backup or restore');
  }
  const target = operation === 'backup' ? '/source' : '/target';
  const args = [
    'run', '--rm',
    ...(operation === 'restore' ? ['--interactive'] : []),
    '--network=none',
    '--read-only',
    '--memory=512m',
    '--cpus=1',
    '--pids-limit=64',
    '--shm-size=16m',
    '--user=0:0',
    '--cap-drop=ALL',
    ...(operation === 'backup' ? ['--cap-add=DAC_READ_SEARCH'] : [
      '--cap-add=CHOWN', '--cap-add=DAC_OVERRIDE', '--cap-add=FOWNER'
    ]),
    '--security-opt=no-new-privileges:true',
    '--volume', `${volume}:${target}${operation === 'backup' ? ':ro' : ''}`,
    '--entrypoint', '/usr/local/bin/grokbot-volume',
    image,
    operation
  ];
  const imageIndex = args.indexOf(image);
  if (imageIndex < 2 || args[imageIndex - 2] !== '--entrypoint' ||
      args[imageIndex - 1] !== '/usr/local/bin/grokbot-volume' ||
      args[imageIndex + 1] !== operation || imageIndex !== args.length - 2) {
    throw new VolumeBackupError('VOLUME_BACKUP_COMMAND_INVALID', 'Docker helper arguments do not have a valid IMAGE COMMAND ordering');
  }
  return args;
}

export async function exportDockerVolume({
  dockerExecutable = 'docker', image, volume, destination,
  maxArchiveBytes = DEFAULT_MAX_ARCHIVE_BYTES, timeoutMs
}) {
  const args = buildVolumeHelperArgs({ image, volume, operation: 'backup' });
  const parent = path.dirname(path.resolve(destination));
  await ensureRealDirectory(parent, 'VOLUME_BACKUP_PATH_UNSAFE');
  return spawnDockerOutput({
    dockerExecutable, args, destination: path.resolve(destination),
    maxBytes: maxArchiveBytes, timeoutMs
  });
}

export async function restoreDockerVolume({
  dockerExecutable = 'docker', image, volume, archivePath, timeoutMs
}) {
  const args = buildVolumeHelperArgs({ image, volume, operation: 'restore' });
  const absolute = path.resolve(archivePath);
  const before = await lstat(absolute);
  if (!before.isFile() || before.isSymbolicLink() || before.nlink > 1) {
    throw new VolumeBackupError('VOLUME_BACKUP_ARCHIVE_UNSAFE', 'Restore archive must be a single-link regular file');
  }
  let handle;
  let child;
  let stderr = '';
  let timer;
  try {
    handle = await open(absolute, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    const opened = await handle.stat();
    const after = await lstat(absolute);
    if (!opened.isFile() || opened.nlink > 1 || after.isSymbolicLink() ||
        !after.isFile() || after.nlink > 1 || opened.dev !== before.dev ||
        opened.dev !== after.dev ||
        (opened.ino !== 0 && before.ino !== 0 && opened.ino !== before.ino) ||
        (opened.ino !== 0 && after.ino !== 0 && opened.ino !== after.ino)) {
      throw new VolumeBackupError('VOLUME_BACKUP_ARCHIVE_UNSAFE', 'Restore archive changed during secure open');
    }
    child = spawn(dockerExecutable, args, {
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'ignore', 'pipe']
    });
    const exited = new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code, signal) => resolve({ code, signal }));
    });
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 16 * 1024) stderr += chunk.toString('utf8').slice(0, 16 * 1024 - stderr.length);
    });
    timer = setTimeout(() => child.kill(), timeoutMs ?? 10 * 60_000);
    const pump = pipeline(handle.createReadStream({ autoClose: false }), child.stdin).catch((error) => {
      child.kill();
      throw error;
    });
    const [, exit] = await Promise.all([pump, exited]);
    if (exit.code !== 0) {
      throw new VolumeBackupError('VOLUME_BACKUP_RESTORE_FAILED',
        'Docker volume restore helper failed: ' + (stderr.trim() || ('exit ' + exit.code)).slice(0, 1000));
    }
    return { ok: true };
  } catch (error) {
    child?.kill();
    if (error instanceof VolumeBackupError) throw error;
    throw new VolumeBackupError('VOLUME_BACKUP_RESTORE_FAILED', String(error?.message ?? error).slice(0, 1000));
  } finally {
    clearTimeout(timer);
    await handle?.close().catch(() => {});
    if (child && child.exitCode === null && child.signalCode === null) child.kill();
  }
}

function normalizeVolumeMetadata(info, record) {
  if (!info || info.Name !== record.volume || info.Driver !== 'local' || info.Scope !== 'local') {
    throw new VolumeBackupError('VOLUME_BACKUP_INCOMPATIBLE', 'Only local Docker volumes with the expected manager-generated name can be backed up');
  }
  const labels = info.Labels && typeof info.Labels === 'object' ? info.Labels : {};
  if (labels['com.grokbot.managed'] !== 'true' ||
      (labels['com.grokbot.agent-id'] && labels['com.grokbot.agent-id'] !== record.agentId) ||
      (labels['com.grokbot.desktop-id'] && labels['com.grokbot.desktop-id'] !== record.id)) {
    throw new VolumeBackupError('VOLUME_BACKUP_IDENTITY_MISMATCH', 'Docker volume labels do not match the desktop owner');
  }
  const options = info.Options && typeof info.Options === 'object' ? info.Options : {};
  const optionKeys = Object.keys(options).sort();
  const optionsSha256 = createHash('sha256').update(JSON.stringify(options)).digest('hex');
  return {
    driver: info.Driver,
    scope: info.Scope,
    optionKeys,
    optionsSha256,
    labels: {
      managed: labels['com.grokbot.managed'] ?? null,
      agentId: labels['com.grokbot.agent-id'] ?? null,
      desktopId: labels['com.grokbot.desktop-id'] ?? null
    }
  };
}

function validateManifest(manifest, backupId) {
  if (!manifest || manifest.format !== FORMAT || manifest.version !== VERSION ||
      manifest.backupId !== backupId || !Number.isFinite(Date.parse(manifest.createdAt)) ||
      !isValidDockerImageReference(manifest.image) ||
      !Array.isArray(manifest.volumes) || manifest.volumes.length < 1 || manifest.volumes.length > 256) {
    throw new VolumeBackupError('VOLUME_BACKUP_MANIFEST_INVALID', 'Volume backup manifest format or metadata is invalid');
  }
  const agents = new Set();
  const desktops = new Set();
  const archives = new Set();
  for (let index = 0; index < manifest.volumes.length; index++) {
    const item = manifest.volumes[index];
    validateVolumeIdentity({
      agentId: item?.agentId,
      id: item?.desktopId,
      volume: item?.sourceVolume,
      container: item?.sourceContainer
    });
    const archivePath = `volumes/${String(index).padStart(3, '0')}.tar.gz`;
    if (item.archive?.path !== archivePath ||
        !Number.isSafeInteger(item.archive.size) || item.archive.size <= 0 ||
        typeof item.archive.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(item.archive.sha256) ||
        agents.has(item.agentId) || desktops.has(item.desktopId) || archives.has(archivePath) ||
        item.volumeMetadata?.driver !== 'local' || item.volumeMetadata?.scope !== 'local' ||
        !Array.isArray(item.volumeMetadata.optionKeys) || item.volumeMetadata.optionKeys.length !== 0) {
      throw new VolumeBackupError('VOLUME_BACKUP_MANIFEST_INVALID', 'Volume backup contains invalid or incompatible volume metadata');
    }
    agents.add(item.agentId);
    desktops.add(item.desktopId);
    archives.add(archivePath);
  }
  return manifest;
}

async function hashRegularFile(filename) {
  const before = await lstat(filename);
  if (!before.isFile() || before.isSymbolicLink() || before.nlink > 1) {
    throw new VolumeBackupError('VOLUME_BACKUP_ARCHIVE_UNSAFE', 'Volume backup archive must be a single-link regular file');
  }
  const handle = await open(filename, 'r');
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.nlink > 1 || opened.dev !== before.dev ||
        (opened.ino !== 0 && before.ino !== 0 && opened.ino !== before.ino)) {
      throw new VolumeBackupError('VOLUME_BACKUP_ARCHIVE_UNSAFE', 'Volume backup archive changed during open');
    }
    const hash = createHash('sha256');
    const buffer = Buffer.alloc(1024 * 1024);
    let bytes = 0;
    while (true) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (!bytesRead) break;
      bytes += bytesRead;
      hash.update(buffer.subarray(0, bytesRead));
    }
    return { bytes, sha256: hash.digest('hex') };
  } finally {
    await handle.close();
  }
}

async function readManifest(root, backupId) {
  const file = path.join(root, 'manifest.json');
  let handle;
  try {
    handle = await open(file, 'r');
    const info = await handle.stat();
    const after = await lstat(file);
    if (!info.isFile() || info.nlink > 1 || info.size > MAX_MANIFEST_BYTES ||
        after.isSymbolicLink() || !after.isFile() || after.dev !== info.dev ||
        (info.ino !== 0 && after.ino !== 0 && info.ino !== after.ino)) {
      throw new VolumeBackupError('VOLUME_BACKUP_MANIFEST_INVALID', 'Volume backup manifest must be a small, single-link regular file');
    }
    const manifest = JSON.parse(await handle.readFile('utf8'));
    return validateManifest(manifest, backupId);
  } catch (error) {
    if (error instanceof VolumeBackupError) throw error;
    throw new VolumeBackupError('VOLUME_BACKUP_MANIFEST_INVALID', String(error?.message ?? error).slice(0, 500));
  } finally {
    await handle?.close().catch(() => {});
  }
}

export async function verifyVolumeBackupSet(backupRoot, backupId) {
  if (!BACKUP_ID.test(backupId ?? '')) {
    throw new VolumeBackupError('VOLUME_BACKUP_NOT_FOUND', 'Invalid volume backup ID');
  }
  await ensureRealDirectory(path.resolve(backupRoot), 'VOLUME_BACKUP_PATH_UNSAFE');
  const root = path.resolve(backupRoot, backupId);
  await ensureRealDirectory(root, 'VOLUME_BACKUP_NOT_FOUND');
  const canonicalRoot = await realpath(root);
  const manifest = await readManifest(canonicalRoot, backupId);
  const expected = new Set(['manifest.json', ...manifest.volumes.map((item) => item.archive.path)]);
  async function visit(directory, relative) {
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      const rel = relative ? relative + '/' + entry.name : entry.name;
      const absolute = path.join(directory, entry.name);
      const info = await lstat(absolute);
      if (info.isSymbolicLink() || (!info.isDirectory() && !info.isFile()) ||
          (info.isFile() && info.nlink > 1)) {
        throw new VolumeBackupError('VOLUME_BACKUP_ARCHIVE_UNSAFE', 'Volume backup contains a symlink, hard link, or special file');
      }
      if (info.isDirectory()) await visit(absolute, rel);
      else if (!expected.has(rel)) throw new VolumeBackupError('VOLUME_BACKUP_FILE_SET_MISMATCH', 'Volume backup contains an unexpected file');
    }
  }
  await visit(canonicalRoot, '');
  for (const name of expected) {
    if (name === 'manifest.json') continue;
    const absolute = path.join(canonicalRoot, ...name.split('/'));
    const actual = await hashRegularFile(absolute);
    const wanted = manifest.volumes.find((item) => item.archive.path === name).archive;
    if (actual.bytes !== wanted.size || actual.sha256 !== wanted.sha256) {
      throw new VolumeBackupError('VOLUME_BACKUP_INTEGRITY_ERROR', 'Volume archive failed its size or SHA-256 check');
    }
  }
  const actualFiles = new Set();
  async function collect(directory, relative) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const rel = relative ? relative + '/' + entry.name : entry.name;
      if (entry.isDirectory()) await collect(path.join(directory, entry.name), rel);
      else actualFiles.add(rel);
    }
  }
  await collect(canonicalRoot, '');
  if (actualFiles.size !== expected.size || [...expected].some((name) => !actualFiles.has(name))) {
    throw new VolumeBackupError('VOLUME_BACKUP_FILE_SET_MISMATCH', 'Volume backup has missing or unexpected files');
  }
  return { ok: true, backupId, createdAt: manifest.createdAt, image: manifest.image, volumes: manifest.volumes, root: canonicalRoot };
}

export async function createVolumeBackupSet({
  backupRoot, records, image, inspectVolume, exportVolume,
  maxArchiveBytes = DEFAULT_MAX_ARCHIVE_BYTES, now = () => new Date().toISOString()
}) {
  if (!Array.isArray(records) || records.length < 1 || records.length > 256 ||
      typeof inspectVolume !== 'function' || typeof exportVolume !== 'function' ||
      !isValidDockerImageReference(image)) {
    throw new VolumeBackupError('VOLUME_BACKUP_INVALID_REQUEST', 'A bounded desktop list, configured image, and Docker volume callbacks are required');
  }
  const seenAgents = new Set();
  for (const record of records) {
    validateVolumeIdentity(record);
    if (record.image !== image || seenAgents.has(record.agentId)) {
      throw new VolumeBackupError('VOLUME_BACKUP_INVALID_SOURCE', 'Desktop list contains duplicate agents or an incompatible image');
    }
    seenAgents.add(record.agentId);
  }
  await mkdir(backupRoot, { recursive: true, mode: 0o700 });
  await ensureRealDirectory(backupRoot, 'VOLUME_BACKUP_PATH_UNSAFE');
  const root = await realpath(backupRoot);
  await ensureRealDirectory(root, 'VOLUME_BACKUP_PATH_UNSAFE');
  const backupId = randomUUID();
  const staging = path.join(root, '.' + backupId + '.partial');
  const destination = path.join(root, backupId);
  await mkdir(staging, { mode: 0o700 });
  try {
    const archivesDirectory = path.join(staging, 'volumes');
    await mkdir(archivesDirectory, { mode: 0o700 });
    const volumes = [];
    for (let index = 0; index < records.length; index++) {
      const record = records[index];
      const volumeInfo = await inspectVolume(record);
      const volumeMetadata = normalizeVolumeMetadata(volumeInfo, record);
      if (volumeMetadata.optionKeys.length) {
        throw new VolumeBackupError('VOLUME_BACKUP_INCOMPATIBLE', 'Docker volume uses driver options that are not supported by portable restore');
      }
      const archiveName = `volumes/${String(index).padStart(3, '0')}.tar.gz`;
      const archivePath = path.join(staging, ...archiveName.split('/'));
      const result = await exportVolume({
        volume: record.volume, image, destination: archivePath, maxArchiveBytes
      });
      if (!result || !Number.isSafeInteger(result.bytes) || result.bytes <= 0 ||
          typeof result.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(result.sha256)) {
        throw new VolumeBackupError('VOLUME_BACKUP_EXPORT_FAILED', 'Docker helper returned invalid archive metadata');
      }
      volumes.push({
        agentId: record.agentId,
        desktopId: record.id,
        sourceContainer: record.container,
        sourceVolume: record.volume,
        sourceImage: record.image,
        desktopCreatedAt: record.createdAt,
        volumeMetadata,
        archive: { path: archiveName, size: result.bytes, sha256: result.sha256 }
      });
    }
    const manifest = {
      format: FORMAT,
      version: VERSION,
      backupId,
      createdAt: now(),
      image,
      volumes
    };
    const manifestPath = path.join(staging, 'manifest.json');
    const handle = await open(manifestPath, 'wx', 0o600);
    try {
      await handle.writeFile(JSON.stringify(manifest, null, 2), 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    const stagedManifest = validateManifest(manifest, backupId);
    for (const item of stagedManifest.volumes) {
      const file = path.join(staging, ...item.archive.path.split('/'));
      const actual = await hashRegularFile(file);
      if (actual.bytes !== item.archive.size || actual.sha256 !== item.archive.sha256) {
        throw new VolumeBackupError('VOLUME_BACKUP_INTEGRITY_ERROR', 'Staged volume archive failed SHA-256 verification');
      }
    }
    await rename(staging, destination);
    return await verifyVolumeBackupSet(root, backupId);
  } catch (error) {
    await rm(staging, { recursive: true, force: true }).catch(() => {});
    if (error instanceof VolumeBackupError) throw error;
    throw new VolumeBackupError('VOLUME_BACKUP_FAILED', String(error?.message ?? error).slice(0, 1000));
  }
}

export async function listVolumeBackupSets(backupRoot) {
  await mkdir(backupRoot, { recursive: true, mode: 0o700 });
  await ensureRealDirectory(backupRoot, 'VOLUME_BACKUP_PATH_UNSAFE');
  const result = [];
  for (const entry of await readdir(backupRoot, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.isSymbolicLink() || !BACKUP_ID.test(entry.name)) continue;
    try {
      const verified = await verifyVolumeBackupSet(backupRoot, entry.name);
      result.push({
        backupId: verified.backupId,
        createdAt: verified.createdAt,
        volumeCount: verified.volumes.length,
        agents: verified.volumes.map((item) => item.agentId)
      });
    } catch {
      result.push({ backupId: entry.name, status: 'invalid' });
    }
  }
  return result.sort((a, b) => String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')));
}

export async function restoreVolumeFromBackup({
  backupRoot, backupId, agentId, image, volume, restoreVolume
}) {
  const verified = await verifyVolumeBackupSet(backupRoot, backupId);
  if (verified.image !== image) {
    throw new VolumeBackupError('VOLUME_BACKUP_INCOMPATIBLE', 'Backup was created by a different desktop image');
  }
  const selected = verified.volumes.filter((item) => item.agentId === agentId);
  if (selected.length !== 1) {
    throw new VolumeBackupError('VOLUME_BACKUP_AGENT_NOT_FOUND', 'Backup does not contain exactly one matching agent');
  }
  const item = selected[0];
  if (typeof restoreVolume !== 'function' || !VOLUME_NAME.test(volume ?? '')) {
    throw new VolumeBackupError('VOLUME_BACKUP_INVALID_TARGET', 'Restore requires a new manager-generated destination volume');
  }
  await restoreVolume({
    volume, image, archivePath: path.join(verified.root, ...item.archive.path.split('/'))
  });
  return {
    agentId: item.agentId,
    sourceDesktopId: item.desktopId,
    sourceVolume: item.sourceVolume,
    restoredVolume: volume
  };
}
