import { createHash } from 'node:crypto';
import { lstat, mkdir, open } from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import path from 'node:path';

const AGENT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const TRACE_ID = /^[0-9a-f-]{36}$/i;
const SECRET_KEY = /(password|passwd|secret|token|api[_-]?key|authorization|cookie|private[_-]?key|client[_-]?secret)/i;

export class FileToolStoreError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'FileToolStoreError';
    this.code = code;
  }
}

function redact(value) {
  if (Array.isArray(value)) return value.map(redact);
  if (value && typeof value === 'object') {
    const output = {};
    for (const [key, item] of Object.entries(value)) {
      output[key] = SECRET_KEY.test(key) ? '[REDACTED]' : redact(item);
    }
    return output;
  }
  if (typeof value === 'string') {
    return value
      .replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [REDACTED]')
      .replace(/(access_token|refresh_token|api_key)=([^&\s]+)/gi, '$1=[REDACTED]');
  }
  return value;
}

function assertAgentId(agentId) {
  if (typeof agentId !== 'string' || !AGENT_ID.test(agentId)) {
    throw new FileToolStoreError('INVALID_AGENT_ID', 'A valid agent ID is required for stored-result access');
  }
}

function assertTraceId(traceId) {
  if (typeof traceId !== 'string' || !TRACE_ID.test(traceId)) {
    throw new FileToolStoreError('INVALID_TRACE_ID', 'Invalid tool execution trace ID');
  }
}

function parseLines(contents) {
  const records = [];
  for (const line of contents.split('\n')) {
    if (!line.trim()) continue;
    try {
      records.push(JSON.parse(line));
    } catch {
      throw new FileToolStoreError('STORE_CORRUPT', 'Tool execution store contains an invalid JSONL record');
    }
  }
  return records;
}

export function createFileToolStore(options = {}) {
  const dataDir = path.resolve(options.dataDir ?? './data/tool-executions');
  const auditPath = path.join(dataDir, 'audit.jsonl');
  const resultsPath = path.join(dataDir, 'results.jsonl');
  const artifactsDir = path.join(dataDir, 'artifacts');
  const maxInlineBytes = options.maxInlineBytes ?? 64 * 1024;
  const maxArtifactBytes = options.maxArtifactBytes ?? 5 * 1024 * 1024;
  const maxLogBytes = options.maxLogBytes ?? 64 * 1024 * 1024;
  const now = options.now ?? (() => new Date().toISOString());
  let writeQueue = Promise.resolve();

  if (!Number.isInteger(maxInlineBytes) || maxInlineBytes < 128 ||
      !Number.isInteger(maxArtifactBytes) || maxArtifactBytes < maxInlineBytes ||
      !Number.isInteger(maxLogBytes) || maxLogBytes < 1024) {
    throw new TypeError('Invalid file tool-store size limits');
  }

  async function ensureSafeDirectory(directory, mode) {
    await mkdir(directory, { recursive: true, mode });
    const before = await lstat(directory);
    if (!before.isDirectory() || before.isSymbolicLink()) {
      throw new FileToolStoreError('STORE_PATH_UNSAFE', 'Tool store directories must not be symbolic links');
    }
    if (process.platform === 'win32') {
      // Windows cannot open directory handles through Node's fs.open flags.
      // Reject links and verify identity; directory ACLs inherit from dataDir.
      const after = await lstat(directory);
      if (!after.isDirectory() || after.isSymbolicLink() ||
          after.dev !== before.dev ||
          (before.ino !== 0 && after.ino !== 0 && before.ino !== after.ino)) {
        throw new FileToolStoreError('STORE_PATH_UNSAFE', 'Tool store directory changed during validation');
      }
      return;
    }
    let handle;
    try {
      handle = await open(directory, fsConstants.O_RDONLY |
        (fsConstants.O_DIRECTORY ?? 0) | (fsConstants.O_NOFOLLOW ?? 0));
      const opened = await handle.stat();
      if (!opened.isDirectory() || opened.dev !== before.dev ||
          (before.ino !== 0 && opened.ino !== 0 && before.ino !== opened.ino)) {
        throw new FileToolStoreError('STORE_PATH_UNSAFE', 'Tool store directory changed during secure open');
      }
      await handle.chmod(mode);
    } catch (error) {
      if (error instanceof FileToolStoreError) throw error;
      throw new FileToolStoreError('STORE_PATH_UNSAFE', 'Tool store directory could not be opened without following links');
    } finally {
      await handle?.close().catch(() => {});
    }
  }

  async function ensureDirectories() {
    await ensureSafeDirectory(dataDir, 0o700);
    await ensureSafeDirectory(artifactsDir, 0o700);
  }

  async function openSafeFile(target, flags, mode = 0o600) {
    let before = null;
    try {
      before = await lstat(target);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    if (before && (!before.isFile() || before.isSymbolicLink())) {
      throw new FileToolStoreError('STORE_PATH_UNSAFE', 'Tool store files must be regular files, not links or special files');
    }
    let handle;
    try {
      handle = await open(target, flags | (fsConstants.O_NOFOLLOW ?? 0), mode);
      const opened = await handle.stat();
      const after = await lstat(target);
      if (!opened.isFile() || !after.isFile() || after.isSymbolicLink() ||
          opened.nlink > 1 || after.nlink > 1 ||
          opened.dev !== after.dev ||
          (opened.ino !== 0 && after.ino !== 0 && opened.ino !== after.ino) ||
          (before && (before.dev !== after.dev ||
            (before.ino !== 0 && after.ino !== 0 && before.ino !== after.ino)))) {
        throw new FileToolStoreError('STORE_PATH_UNSAFE', 'Tool store file changed during secure open');
      }
      await handle.chmod(0o600);
      return handle;
    } catch (error) {
      await handle?.close().catch(() => {});
      if (error instanceof FileToolStoreError) throw error;
      if (error?.code === 'ELOOP') {
        throw new FileToolStoreError('STORE_PATH_UNSAFE', 'Tool store file must not be a symbolic link');
      }
      throw error;
    }
  }

  async function readSafeFile(target) {
    const handle = await openSafeFile(target, fsConstants.O_RDONLY);
    try { return await handle.readFile('utf8'); }
    finally { await handle.close(); }
  }

  async function appendJsonLine(target, record) {
    const serialized = JSON.stringify(record) + '\n';
    const bytes = Buffer.byteLength(serialized, 'utf8');
    if (bytes > maxArtifactBytes) {
      throw new FileToolStoreError('STORE_RECORD_TOO_LARGE', 'Tool execution record exceeds the configured size limit');
    }

    const operation = writeQueue.then(async () => {
      await ensureDirectories();
      const handle = await openSafeFile(target, fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT);
      try {
        const currentBytes = (await handle.stat()).size;
        if (currentBytes + bytes > maxLogBytes) {
          throw new FileToolStoreError('STORE_CAPACITY', 'Tool execution log reached its configured size limit');
        }
        await handle.writeFile(serialized, 'utf8');
        await handle.sync();
      } finally {
        await handle.close();
      }
    });
    writeQueue = operation.catch(() => {});
    return operation;
  }

  async function readRecords(target) {
    await writeQueue;
    let contents;
    try {
      await ensureDirectories();
      contents = await readSafeFile(target);
    } catch (error) {
      if (error?.code === 'ENOENT') return [];
      throw error;
    }
    if (Buffer.byteLength(contents, 'utf8') > maxLogBytes) {
      throw new FileToolStoreError('STORE_CAPACITY', 'Tool execution log exceeds its configured read limit');
    }
    return parseLines(contents);
  }

  async function writeArtifact(traceId, data) {
    assertTraceId(traceId);
    const serialized = JSON.stringify(data);
    const bytes = Buffer.byteLength(serialized, 'utf8');
    if (bytes > maxArtifactBytes) {
      throw new FileToolStoreError('ARTIFACT_TOO_LARGE', 'Tool result is too large for the artifact store');
    }
    await ensureDirectories();
    const target = path.join(artifactsDir, traceId + '.json');
    const handle = await openSafeFile(target, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL);
    try {
      await handle.writeFile(serialized, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    return {
      id: traceId,
      mediaType: 'application/json',
      bytes,
      sha256: createHash('sha256').update(serialized).digest('hex')
    };
  }

  async function onAudit(event) {
    if (!event || typeof event !== 'object' || Array.isArray(event)) {
      throw new FileToolStoreError('INVALID_AUDIT_EVENT', 'Audit event must be an object');
    }
    await appendJsonLine(auditPath, {
      kind: 'tool-audit',
      recordedAt: now(),
      event: redact(event)
    });
  }

  async function onResult(result) {
    if (!result || typeof result !== 'object' || Array.isArray(result)) {
      throw new FileToolStoreError('INVALID_TOOL_RESULT', 'Tool result must be an object');
    }
    assertAgentId(result.agentId);
    assertTraceId(result.traceId);
    if (result.taskId !== null && result.taskId !== undefined &&
        (typeof result.taskId !== 'string' || result.taskId.length > 128)) {
      throw new FileToolStoreError('INVALID_TASK_ID', 'Task ID must be a bounded string');
    }

    const stored = redact(structuredClone(result));
    if (Object.prototype.hasOwnProperty.call(stored, 'data')) {
      const bytes = Buffer.byteLength(JSON.stringify(stored.data), 'utf8');
      if (bytes > maxInlineBytes) {
        stored.artifact = await writeArtifact(stored.traceId, stored.data);
        delete stored.data;
      }
    }
    stored.recordedAt = now();
    await appendJsonLine(resultsPath, stored);
  }

  async function listAudit(agentId, options = {}) {
    assertAgentId(agentId);
    const limit = Math.min(Math.max(Number(options.limit ?? 100), 1), 500);
    const records = await readRecords(auditPath);
    return records
      .filter((record) => record.event?.agentId === agentId)
      .slice(-limit)
      .reverse()
      .map((record) => structuredClone(record));
  }

  async function listResults(agentId, options = {}) {
    assertAgentId(agentId);
    const limit = Math.min(Math.max(Number(options.limit ?? 100), 1), 500);
    const taskId = options.taskId;
    const records = await readRecords(resultsPath);
    return records
      .filter((record) => record.agentId === agentId && (taskId === undefined || record.taskId === taskId))
      .slice(-limit)
      .reverse()
      .map((record) => structuredClone(record));
  }

  async function getResult(agentId, traceId) {
    assertAgentId(agentId);
    assertTraceId(traceId);
    const records = await readRecords(resultsPath);
    const found = [...records].reverse().find((record) => record.agentId === agentId && record.traceId === traceId);
    return found ? structuredClone(found) : null;
  }

  async function readArtifact(agentId, traceId) {
    assertAgentId(agentId);
    assertTraceId(traceId);
    const result = await getResult(agentId, traceId);
    if (!result?.artifact) return null;
    const target = path.join(artifactsDir, traceId + '.json');
    let contents;
    try {
      await ensureDirectories();
      contents = await readSafeFile(target);
    } catch (error) {
      if (error?.code === 'ENOENT') {
        throw new FileToolStoreError('ARTIFACT_MISSING', 'Stored tool artifact is missing');
      }
      if (error?.code === 'STORE_PATH_UNSAFE') {
        throw new FileToolStoreError('ARTIFACT_PATH_UNSAFE', 'Stored tool artifact cannot be read through a link');
      }
      throw error;
    }
    if (Buffer.byteLength(contents, 'utf8') > maxArtifactBytes) {
      throw new FileToolStoreError('ARTIFACT_TOO_LARGE', 'Stored tool artifact exceeded its configured read limit');
    }
    const digest = createHash('sha256').update(contents).digest('hex');
    if (digest !== result.artifact.sha256) {
      throw new FileToolStoreError('ARTIFACT_INTEGRITY_ERROR', 'Stored tool artifact failed its integrity check');
    }
    return JSON.parse(contents);
  }

  return {
    dataDir,
    onAudit,
    onResult,
    listAudit,
    listResults,
    getResult,
    readArtifact
  };
}
