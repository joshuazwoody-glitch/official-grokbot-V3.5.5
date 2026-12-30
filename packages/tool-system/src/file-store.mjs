import { createHash } from 'node:crypto';
import { chmod, mkdir, open, readFile, stat } from 'node:fs/promises';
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

  async function ensureDirectories() {
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    await mkdir(artifactsDir, { recursive: true, mode: 0o700 });
    await chmod(dataDir, 0o700);
    await chmod(artifactsDir, 0o700);
  }

  async function appendJsonLine(target, record) {
    const serialized = JSON.stringify(record) + '\n';
    const bytes = Buffer.byteLength(serialized, 'utf8');
    if (bytes > maxArtifactBytes) {
      throw new FileToolStoreError('STORE_RECORD_TOO_LARGE', 'Tool execution record exceeds the configured size limit');
    }

    const operation = writeQueue.then(async () => {
      await ensureDirectories();
      let currentBytes = 0;
      try {
        currentBytes = (await stat(target)).size;
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
      }
      if (currentBytes + bytes > maxLogBytes) {
        throw new FileToolStoreError('STORE_CAPACITY', 'Tool execution log reached its configured size limit');
      }
      const handle = await open(target, 'a', 0o600);
      try {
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
      contents = await readFile(target, 'utf8');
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
    const handle = await open(target, 'wx', 0o600);
    try {
      await handle.chmod(0o600);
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
      contents = await readFile(target, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') {
        throw new FileToolStoreError('ARTIFACT_MISSING', 'Stored tool artifact is missing');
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
