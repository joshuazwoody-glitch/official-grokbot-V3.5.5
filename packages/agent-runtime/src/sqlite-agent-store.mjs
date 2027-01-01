import { createHash, randomUUID } from 'node:crypto';
import { chmod, lstat, mkdir, open, readFile, readdir, unlink } from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import path from 'node:path';
import { AgentStoreError } from './agent-store.mjs';
import { createSqliteDatabase, migrationChecksum } from './sqlite-database.mjs';

const AGENT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const TASK_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const MCP_SERVER_ID = /^[a-z][a-z0-9-]{1,62}$/;
const SECRET_FIELD = /(api.?key|token|secret|password|credential|authorization)/i;
const SCHEMA_SOURCE = 'grokbot-agent-store-v1:agent_configs,agent_histories,mcp_server_configs,tasks,legacy_imports,legacy_import_conflicts';

const MIGRATIONS = [{
  id: '001_create_agent_store',
  checksum: migrationChecksum(SCHEMA_SOURCE),
  up(db) {
    db.exec(`
      CREATE TABLE agent_configs (
        agent_id TEXT PRIMARY KEY NOT NULL,
        config_json TEXT NOT NULL CHECK (json_valid(config_json)),
        updated_at TEXT NOT NULL
      ) STRICT;
      CREATE TABLE agent_histories (
        agent_id TEXT PRIMARY KEY NOT NULL,
        items_json TEXT NOT NULL CHECK (json_valid(items_json)),
        updated_at TEXT NOT NULL
      ) STRICT;
      CREATE TABLE mcp_server_configs (
        server_id TEXT PRIMARY KEY NOT NULL,
        config_json TEXT NOT NULL CHECK (json_valid(config_json)),
        updated_at TEXT NOT NULL
      ) STRICT;
      CREATE TABLE tasks (
        agent_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        started_at TEXT NOT NULL,
        status TEXT NOT NULL,
        record_json TEXT NOT NULL CHECK (json_valid(record_json)),
        PRIMARY KEY (agent_id, task_id)
      ) STRICT;
      CREATE INDEX tasks_started_at_idx ON tasks(started_at DESC, agent_id, task_id);
      CREATE INDEX tasks_status_idx ON tasks(status, started_at DESC);
      CREATE TABLE legacy_imports (
        source_path TEXT PRIMARY KEY NOT NULL,
        sha256 TEXT NOT NULL,
        entity_type TEXT NOT NULL,
        entity_key TEXT NOT NULL,
        imported_at TEXT NOT NULL
      ) STRICT;
      CREATE TABLE legacy_import_conflicts (
        id INTEGER PRIMARY KEY,
        source_path TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        entity_type TEXT NOT NULL,
        entity_key TEXT NOT NULL,
        reason TEXT NOT NULL,
        raw_json TEXT NOT NULL,
        detected_at TEXT NOT NULL,
        UNIQUE(source_path, sha256, reason)
      ) STRICT;
    `);
  }
}, {
  id: '002_durable_task_coordination',
  checksum: migrationChecksum('grokbot-agent-store-v2:task_leases,task_fence_counters,agent_messages'),
  up(db) {
    db.exec(`
      CREATE TABLE task_fence_counters (
        agent_id TEXT NOT NULL, task_id TEXT NOT NULL, next_token INTEGER NOT NULL CHECK(next_token > 0),
        PRIMARY KEY(agent_id, task_id)
      ) STRICT;
      CREATE TABLE task_leases (
        agent_id TEXT NOT NULL, task_id TEXT NOT NULL, owner_id TEXT NOT NULL,
        lease_id TEXT NOT NULL UNIQUE, fencing_token INTEGER NOT NULL CHECK(fencing_token > 0),
        coordinator_id TEXT, expires_at INTEGER NOT NULL, heartbeat_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        PRIMARY KEY(agent_id, task_id)
      ) STRICT;
      CREATE INDEX task_leases_expiry_idx ON task_leases(expires_at);
      CREATE INDEX task_leases_coordinator_idx ON task_leases(coordinator_id, expires_at);
      CREATE TABLE agent_messages (
        message_id TEXT PRIMARY KEY NOT NULL, sender_agent_id TEXT NOT NULL,
        recipient_agent_id TEXT NOT NULL, task_id TEXT, payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),
        created_at INTEGER NOT NULL, delivered_at INTEGER
      ) STRICT;
      CREATE INDEX agent_messages_inbox_idx ON agent_messages(recipient_agent_id, delivered_at, created_at);
    `);
  }
}, {
  id: '003_agent_message_claims',
  checksum: migrationChecksum('grokbot-agent-store-v3:agent_message_claims'),
  up(db) {
    db.exec(`
      CREATE TABLE agent_message_claims (
        message_id TEXT PRIMARY KEY NOT NULL,
        owner_id TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        attempts INTEGER NOT NULL CHECK(attempts > 0),
        FOREIGN KEY(message_id) REFERENCES agent_messages(message_id) ON DELETE CASCADE
      ) STRICT;
      CREATE INDEX agent_message_claims_expiry_idx ON agent_message_claims(expires_at);
    `);
  }
}, {
  id: '004_persistent_dag_runs',
  checksum: migrationChecksum('grokbot-agent-store-v4:dag_runs,dag_run_fence_counters'),
  up(db) {
    db.exec(`
      CREATE TABLE dag_runs (
        dag_run_id TEXT PRIMARY KEY NOT NULL,
        graph_hash TEXT NOT NULL CHECK(length(graph_hash)=64),
        graph_json TEXT NOT NULL CHECK(json_valid(graph_json)),
        status TEXT NOT NULL,
        progress_json TEXT NOT NULL CHECK(json_valid(progress_json)),
        result_json TEXT CHECK(result_json IS NULL OR json_valid(result_json)),
        error TEXT,
        lease_owner TEXT,
        lease_id TEXT UNIQUE,
        fencing_token INTEGER,
        lease_expires_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX dag_runs_resume_idx ON dag_runs(status, lease_expires_at, updated_at);
      CREATE TABLE dag_run_fence_counters (
        dag_run_id TEXT PRIMARY KEY NOT NULL,
        next_token INTEGER NOT NULL CHECK(next_token > 0)
      ) STRICT;
    `);
  }
}, {
  id: '005_dag_scheduler_options',
  checksum: migrationChecksum('grokbot-agent-store-v5:dag_scheduler_options'),
  up(db) {
    db.exec(`ALTER TABLE dag_runs ADD COLUMN scheduler_options_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(scheduler_options_json))`);
  }
}, {
  id: '006_shared_task_artifacts',
  checksum: migrationChecksum('grokbot-agent-store-v6:task_artifacts,task_context_grants'),
  up(db) {
    db.exec(`
      CREATE TABLE task_artifacts (
        artifact_id TEXT PRIMARY KEY NOT NULL,
        owner_agent_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        name TEXT NOT NULL,
        version INTEGER NOT NULL CHECK(version > 0),
        kind TEXT NOT NULL CHECK(kind IN ('artifact', 'context', 'attachment')),
        sha256 TEXT NOT NULL CHECK(length(sha256)=64),
        byte_length INTEGER NOT NULL CHECK(byte_length >= 0),
        media_type TEXT NOT NULL,
        provenance_json TEXT NOT NULL CHECK(json_valid(provenance_json)),
        created_at INTEGER NOT NULL,
        UNIQUE(owner_agent_id, task_id, name, version),
        FOREIGN KEY(owner_agent_id, task_id) REFERENCES tasks(agent_id, task_id) ON DELETE CASCADE
      ) STRICT;
      CREATE INDEX task_artifacts_task_idx ON task_artifacts(owner_agent_id, task_id, name, version DESC);
      CREATE INDEX task_artifacts_hash_idx ON task_artifacts(sha256);
      CREATE TABLE task_context_grants (
        owner_agent_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        grantee_agent_id TEXT NOT NULL,
        granted_at INTEGER NOT NULL,
        granted_by_agent_id TEXT NOT NULL,
        PRIMARY KEY(owner_agent_id, task_id, grantee_agent_id),
        FOREIGN KEY(owner_agent_id, task_id) REFERENCES tasks(agent_id, task_id) ON DELETE CASCADE
      ) STRICT;
      CREATE INDEX task_context_grants_grantee_idx ON task_context_grants(grantee_agent_id, owner_agent_id, task_id);
    `);
  }
}];

function assertId(value, pattern, label) {
  if (typeof value !== 'string' || !pattern.test(value)) throw new AgentStoreError('INVALID_ID', 'Invalid ' + label);
}
function isSecretField(key) {
  const normalized = String(key).toLowerCase().replace(/[^a-z0-9]/g, '');
  if (normalized.endsWith('secretref')) return false;
  return SECRET_FIELD.test(key);
}
function redactSecrets(value) {
  if (Array.isArray(value)) return value.map(redactSecrets);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, item] of Object.entries(value)) out[key] = isSecretField(key) ? '[REDACTED]' : redactSecrets(item);
    return out;
  }
  return value;
}
function containsRedaction(value) {
  if (value === '[REDACTED]') return true;
  if (Array.isArray(value)) return value.some(containsRedaction);
  if (value && typeof value === 'object') return Object.values(value).some(containsRedaction);
  return false;
}
function pruneOldImages(history, keep = 3) {
  let images = 0;
  const out = [...history];
  for (let i = out.length - 1; i >= 0; i--) {
    const item = out[i];
    const content = item?.type === 'function_call_output' ? item.output : item?.role === 'user' ? item.content : null;
    if (!Array.isArray(content) || !content.some((part) => part?.type === 'input_image')) continue;
    images++;
    if (images > keep) {
      const replaced = content.map((part) => part?.type === 'input_image'
        ? { type: 'input_text', text: '[older screenshot omitted from persisted history]' } : part);
      out[i] = item.type === 'function_call_output' ? { ...item, output: replaced } : { ...item, content: replaced };
    }
  }
  return out;
}
function parseJson(value, label) {
  try { return JSON.parse(value); }
  catch (error) { throw new AgentStoreError('STORE_CORRUPT', label + ' contains invalid JSON: ' + String(error?.message ?? error).slice(0, 200)); }
}
function makeTaskRecord(task) {
  if (!task || typeof task !== 'object' || Array.isArray(task)) throw new TypeError('Task must be an object');
  assertId(task.agentId, AGENT_ID, 'agent ID');
  assertId(task.taskId, TASK_ID, 'task ID');
  if (task.dagRunId !== undefined && task.dagRunId !== null) assertId(task.dagRunId, TASK_ID, 'DAG run ID');
  const startedAt = task.startedAt ?? new Date().toISOString();
  let parentTask = null;
  if (task.parentTask !== undefined && task.parentTask !== null) {
    assertId(task.parentTask.agentId, AGENT_ID, 'parent agent ID');
    assertId(task.parentTask.taskId, TASK_ID, 'parent task ID');
    parentTask = { agentId: task.parentTask.agentId, taskId: task.parentTask.taskId };
  }
  const dependencies = task.dependencies ?? [];
  if (!Array.isArray(dependencies) || dependencies.length > 8) throw new AgentStoreError('INVALID_DEPENDENCIES', 'Tasks may have no more than eight dependencies');
  const seen = new Set();
  const safeDependencies = dependencies.map((entry) => {
    assertId(entry?.agentId, AGENT_ID, 'dependency agent ID');
    assertId(entry?.taskId, TASK_ID, 'dependency task ID');
    const key = entry.agentId + ':' + entry.taskId;
    if (seen.has(key)) throw new AgentStoreError('INVALID_DEPENDENCIES', 'A task dependency cannot be repeated');
    seen.add(key);
    return { agentId: entry.agentId, taskId: entry.taskId };
  });
  const attempt = task.attempt ?? 1;
  const maxAttempts = task.maxAttempts ?? 2;
  if (!Number.isInteger(attempt) || attempt < 1 || attempt > 2 ||
      !Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 2 || attempt > maxAttempts) {
    throw new AgentStoreError('INVALID_ATTEMPT', 'Task attempts must be bounded to 1-2');
  }
  return {
    agentId: task.agentId, taskId: task.taskId,
    input: String(task.input ?? '').slice(0, 20_000),
    status: task.status ?? 'running', toolCalls: 0, startedAt,
    heartbeatAt: task.heartbeatAt ?? startedAt,
    assignedRole: typeof task.assignedRole === 'string' ? task.assignedRole : null,
    parentTask, dependencies: safeDependencies, attempt, maxAttempts, events: [],
    recoveryState: task.recoveryState ?? 'none', retryHistory: [], nextRetryAt: null,
    failureReason: null, recoveryClaimOwner: null, recoveryClaimExpiresAt: null,
    autoRecover: task.autoRecover !== false, dagRunId: task.dagRunId ?? null
  };
}

export function createSqliteAgentStore(options = {}) {
  const root = path.resolve(options.dataDir ?? './data/agents');
  const clock = typeof options.clock === 'function' ? options.clock : Date.now;
  const filename = path.resolve(options.databasePath ?? path.join(root, 'agent-store.sqlite'));
  const taskArtifactsDir = path.join(root, 'task-artifacts');
  const maxTaskArtifactBytes = options.maxTaskArtifactBytes ?? 32 * 1024 * 1024;
  if (!Number.isInteger(maxTaskArtifactBytes) || maxTaskArtifactBytes < 1024 || maxTaskArtifactBytes > 64 * 1024 * 1024) {
    throw new TypeError('maxTaskArtifactBytes must be between 1024 and 67108864');
  }
  const maxHistoryMessages = options.maxHistoryMessages ?? 500;
  const maxRecordBytes = options.maxRecordBytes ?? 12 * 1024 * 1024;
  let database = null;
  let readyPromise = null;

  function assertRecordSize(json) {
    if (Buffer.byteLength(json, 'utf8') > maxRecordBytes) {
      throw new AgentStoreError('STORE_RECORD_TOO_LARGE', 'Agent store record exceeds configured size limit');
    }
  }
  function serialize(value) {
    const json = JSON.stringify(value);
    assertRecordSize(json);
    return json;
  }
  function insertTask(db, record) {
    const json = serialize(record);
    try {
      db.prepare('INSERT INTO tasks (agent_id, task_id, started_at, status, record_json) VALUES (?, ?, ?, ?, ?)')
        .run(record.agentId, record.taskId, record.startedAt, record.status, json);
    } catch (error) {
      if (/UNIQUE constraint failed|PRIMARY KEY/i.test(String(error?.message))) {
        throw new AgentStoreError('TASK_EXISTS', 'Task ID already exists for this agent');
      }
      throw error;
    }
    return record;
  }
  function appendHistoryInTransaction(db, agentId, items) {
    const row = db.prepare('SELECT items_json FROM agent_histories WHERE agent_id = ?').get(agentId);
    const existing = row ? parseJson(row.items_json, 'Agent history') : [];
    if (!Array.isArray(existing)) throw new AgentStoreError('STORE_CORRUPT', 'Agent history must be an array');
    const next = pruneOldImages([...existing, ...items]).slice(-maxHistoryMessages);
    const json = serialize(next);
    db.prepare(`INSERT INTO agent_histories (agent_id, items_json, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(agent_id) DO UPDATE SET items_json=excluded.items_json, updated_at=excluded.updated_at`)
      .run(agentId, json, new Date().toISOString());
    return next.length;
  }

  async function initialize() {
    if (readyPromise) return readyPromise;
    const attempt = (async () => {
      await mkdir(root, { recursive: true, mode: 0o700 });
      await chmod(root, 0o700);
      database = await createSqliteDatabase({ filename, busyTimeoutMs: options.busyTimeoutMs });
      database.migrate(MIGRATIONS);
      const report = await importLegacyFiles();
      return { databasePath: filename, ...report };
    })();
    readyPromise = attempt.catch(async (error) => {
      readyPromise = null;
      try { await database?.close(); } catch {}
      database = null;
      throw error;
    });
    return readyPromise;
  }
  async function ready() {
    if (!database || !database.isOpen) await initialize();
    return database;
  }

  async function listLegacySources() {
    const sources = [];
    async function readLegacyDirectory(relativeDir) {
      const directory = path.join(root, relativeDir);
      let info;
      try { info = await lstat(directory); }
      catch (error) { if (error?.code === 'ENOENT') return []; throw error; }
      if (info.isSymbolicLink() || !info.isDirectory()) {
        throw new AgentStoreError('LEGACY_UNSAFE_PATH', 'Legacy directory must be a real directory: ' + relativeDir);
      }
      return readdir(directory, { withFileTypes: true });
    }
    async function addDirectory(relativeDir, accept) {
      const entries = await readLegacyDirectory(relativeDir);
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (entry.isSymbolicLink()) throw new AgentStoreError('LEGACY_UNSAFE_PATH', 'Symbolic links are not imported: ' + path.join(relativeDir, entry.name));
        if (entry.isFile() && entry.name.endsWith('.json')) sources.push(await accept(relativeDir, entry.name));
      }
    }
    await addDirectory('agents', async (dir, name) => {
      const match = /^(.+)\.(config|history)\.json$/.exec(name);
      if (!match) throw new AgentStoreError('LEGACY_INVALID_PATH', 'Unrecognized agent JSON file: ' + name);
      assertId(match[1], AGENT_ID, 'legacy agent ID');
      return { type: match[2] === 'config' ? 'agent-config' : 'agent-history', key: match[1], relative: dir + '/' + name, absolute: path.join(root, dir, name) };
    });
    await addDirectory('mcp-servers', async (dir, name) => {
      const serverId = name.slice(0, -'.json'.length);
      assertId(serverId, MCP_SERVER_ID, 'legacy MCP server ID');
      return { type: 'mcp-config', key: serverId, relative: dir + '/' + name, absolute: path.join(root, dir, name) };
    });
    const agents = await readLegacyDirectory('tasks');
    agents.sort((a, b) => a.name.localeCompare(b.name));
    const tasksDirectory = path.join(root, 'tasks');
    for (const agent of agents) {
      if (agent.isSymbolicLink()) throw new AgentStoreError('LEGACY_UNSAFE_PATH', 'Symbolic-link task directory is not imported');
      if (!agent.isDirectory()) continue;
      assertId(agent.name, AGENT_ID, 'legacy task agent ID');
      const dir = path.join(tasksDirectory, agent.name);
      const files = await readdir(dir, { withFileTypes: true });
      files.sort((a, b) => a.name.localeCompare(b.name));
      for (const file of files) {
        if (file.isSymbolicLink()) throw new AgentStoreError('LEGACY_UNSAFE_PATH', 'Symbolic-link task file is not imported');
        if (!file.isFile() || !file.name.endsWith('.json')) continue;
        const taskId = file.name.slice(0, -'.json'.length);
        assertId(taskId, TASK_ID, 'legacy task ID');
        sources.push({ type: 'task', key: agent.name + ':' + taskId, agentId: agent.name, taskId,
          relative: 'tasks/' + agent.name + '/' + file.name, absolute: path.join(dir, file.name) });
      }
    }
    return sources.sort((a, b) => a.relative.localeCompare(b.relative));
  }

  function decodeLegacy(source, raw) {
    if (raw.length > maxRecordBytes) throw new AgentStoreError('STORE_RECORD_TOO_LARGE', 'Legacy record exceeds configured size limit: ' + source.relative);
    let record;
    try { record = JSON.parse(raw.toString('utf8')); }
    catch (error) { throw new AgentStoreError('LEGACY_INVALID_JSON', 'Invalid legacy JSON at ' + source.relative + ': ' + String(error?.message ?? error).slice(0, 200)); }
    if (!record || typeof record !== 'object' || Array.isArray(record)) throw new AgentStoreError('LEGACY_INVALID_RECORD', 'Invalid legacy record at ' + source.relative);
    switch (source.type) {
      case 'agent-config':
        if (record.agentId !== source.key || !record.config || typeof record.config !== 'object' || Array.isArray(record.config)) throw new AgentStoreError('LEGACY_ID_MISMATCH', 'Agent config path and record ID do not match: ' + source.relative);
        return { sql: 'INSERT INTO agent_configs (agent_id, config_json, updated_at) VALUES (?, ?, ?)', args: [source.key, serialize(record.config), record.updatedAt ?? new Date().toISOString()] };
      case 'agent-history':
        if (!Array.isArray(record.items)) throw new AgentStoreError('LEGACY_INVALID_RECORD', 'Agent history items must be an array: ' + source.relative);
        return { sql: 'INSERT INTO agent_histories (agent_id, items_json, updated_at) VALUES (?, ?, ?)', args: [source.key, serialize(record.items), record.updatedAt ?? new Date().toISOString()] };
      case 'mcp-config':
        if (record.serverId !== source.key || !record.config || typeof record.config !== 'object' || Array.isArray(record.config) || record.config.id !== source.key) throw new AgentStoreError('LEGACY_ID_MISMATCH', 'MCP config path and record ID do not match: ' + source.relative);
        return { sql: 'INSERT INTO mcp_server_configs (server_id, config_json, updated_at) VALUES (?, ?, ?)', args: [source.key, serialize(record.config), record.updatedAt ?? new Date().toISOString()] };
      case 'task':
        if (record.agentId !== source.agentId || record.taskId !== source.taskId) throw new AgentStoreError('LEGACY_ID_MISMATCH', 'Task path and record IDs do not match: ' + source.relative);
        return { sql: 'INSERT INTO tasks (agent_id, task_id, started_at, status, record_json) VALUES (?, ?, ?, ?, ?)', args: [source.agentId, source.taskId, record.startedAt ?? '', record.status ?? 'unknown', serialize(record)] };
      default: throw new AgentStoreError('LEGACY_INVALID_RECORD', 'Unknown legacy record type');
    }
  }

  async function importLegacyFiles() {
    const sources = await listLegacySources();
    const report = { imported: 0, skipped: 0, conflicts: 0 };
    for (const source of sources) {
      const raw = await readFile(source.absolute);
      const checksum = createHash('sha256').update(raw).digest('hex');
      const decoded = decodeLegacy(source, raw);
      const result = database.transaction((db) => {
        const previous = db.prepare('SELECT sha256 FROM legacy_imports WHERE source_path = ?').get(source.relative);
        const existing = source.type === 'agent-config'
          ? db.prepare('SELECT 1 AS found FROM agent_configs WHERE agent_id = ?').get(source.key)
          : source.type === 'agent-history'
            ? db.prepare('SELECT 1 AS found FROM agent_histories WHERE agent_id = ?').get(source.key)
            : source.type === 'mcp-config'
              ? db.prepare('SELECT 1 AS found FROM mcp_server_configs WHERE server_id = ?').get(source.key)
              : db.prepare('SELECT 1 AS found FROM tasks WHERE agent_id = ? AND task_id = ?').get(source.agentId, source.taskId);
        if (previous) {
          if (previous.sha256 === checksum && existing) return 'skipped';
          const reason = previous.sha256 !== checksum ? 'source-changed-after-import' : 'imported-row-missing';
          db.prepare(`INSERT OR IGNORE INTO legacy_import_conflicts
            (source_path, sha256, entity_type, entity_key, reason, raw_json, detected_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)`)
            .run(source.relative, checksum, source.type, source.key, reason, raw.toString('utf8'), new Date().toISOString());
          return 'conflict';
        }
        if (existing) {
          db.prepare(`INSERT OR IGNORE INTO legacy_import_conflicts
            (source_path, sha256, entity_type, entity_key, reason, raw_json, detected_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)`)
            .run(source.relative, checksum, source.type, source.key, 'database-key-already-exists', raw.toString('utf8'), new Date().toISOString());
          return 'conflict';
        }
        db.prepare(decoded.sql).run(...decoded.args);
        db.prepare('INSERT INTO legacy_imports (source_path, sha256, entity_type, entity_key, imported_at) VALUES (?, ?, ?, ?, ?)')
          .run(source.relative, checksum, source.type, source.key, new Date().toISOString());
        return 'imported';
      });
      report[result]++;
      if (result === 'conflict') {
        throw new AgentStoreError('LEGACY_IMPORT_CONFLICT', 'Legacy data conflict at ' + source.relative + '; original JSON was preserved and no database row was overwritten');
      }
    }
    return report;
  }

  async function saveAgentConfig(agentId, config) {
    assertId(agentId, AGENT_ID, 'agent ID');
    if (!config || typeof config !== 'object' || Array.isArray(config)) throw new TypeError('Agent config must be an object');
    const safe = redactSecrets(config);
    if (containsRedaction(safe)) throw new AgentStoreError('SECRET_IN_CONFIG', 'Agent configuration cannot contain credentials; store secret references only');
    const json = serialize(safe);
    const db = await ready();
    db.transaction((tx) => tx.prepare(`INSERT INTO agent_configs (agent_id, config_json, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(agent_id) DO UPDATE SET config_json=excluded.config_json, updated_at=excluded.updated_at`)
      .run(agentId, json, new Date().toISOString()));
    return safe;
  }
  async function getAgentConfig(agentId) {
    assertId(agentId, AGENT_ID, 'agent ID');
    const db = await ready();
    const row = db.prepare('SELECT config_json FROM agent_configs WHERE agent_id = ?').get(agentId);
    return row ? parseJson(row.config_json, 'Agent config') : null;
  }
  async function listAgents() {
    const db = await ready();
    return db.prepare('SELECT agent_id, config_json FROM agent_configs ORDER BY agent_id').all()
      .map((row) => ({ agentId: row.agent_id, config: parseJson(row.config_json, 'Agent config') }));
  }
  async function saveMcpServerConfig(config) {
    if (!config || typeof config !== 'object' || Array.isArray(config)) throw new TypeError('MCP server configuration must be an object');
    assertId(config.id, MCP_SERVER_ID, 'MCP server ID');
    const safe = redactSecrets(config);
    if (containsRedaction(safe)) throw new AgentStoreError('SECRET_IN_CONFIG', 'MCP configuration must store credential references, never credential values');
    const json = serialize(safe);
    const db = await ready();
    db.transaction((tx) => tx.prepare(`INSERT INTO mcp_server_configs (server_id, config_json, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(server_id) DO UPDATE SET config_json=excluded.config_json, updated_at=excluded.updated_at`)
      .run(config.id, json, new Date().toISOString()));
    return safe;
  }
  async function getMcpServerConfig(serverId) {
    assertId(serverId, MCP_SERVER_ID, 'MCP server ID');
    const db = await ready();
    const row = db.prepare('SELECT config_json FROM mcp_server_configs WHERE server_id = ?').get(serverId);
    return row ? parseJson(row.config_json, 'MCP server config') : null;
  }
  async function listMcpServerConfigs() {
    const db = await ready();
    return db.prepare('SELECT config_json FROM mcp_server_configs ORDER BY server_id').all()
      .map((row) => parseJson(row.config_json, 'MCP server config'));
  }
  async function deleteMcpServerConfig(serverId) {
    assertId(serverId, MCP_SERVER_ID, 'MCP server ID');
    const db = await ready();
    return db.transaction((tx) => tx.prepare('DELETE FROM mcp_server_configs WHERE server_id = ?').run(serverId).changes === 1);
  }
  async function loadHistory(agentId) {
    assertId(agentId, AGENT_ID, 'agent ID');
    const db = await ready();
    const row = db.prepare('SELECT items_json FROM agent_histories WHERE agent_id = ?').get(agentId);
    if (!row) return [];
    const items = parseJson(row.items_json, 'Agent history');
    if (!Array.isArray(items)) throw new AgentStoreError('STORE_CORRUPT', 'Agent history must be an array');
    return items;
  }
  async function appendHistory(agentId, items) {
    assertId(agentId, AGENT_ID, 'agent ID');
    if (!Array.isArray(items)) throw new TypeError('History append must be an array');
    const db = await ready();
    return db.transaction((tx) => appendHistoryInTransaction(tx, agentId, items));
  }
  async function createTask(task) {
    const record = makeTaskRecord(task);
    const db = await ready();
    return db.transaction((tx) => insertTask(tx, record));
  }
  async function createTaskWithHistory(task, agentId, items) {
    const record = makeTaskRecord(task);
    assertId(agentId, AGENT_ID, 'agent ID');
    if (record.agentId !== agentId) throw new AgentStoreError('INVALID_ID', 'Task and history agent IDs must match');
    if (!Array.isArray(items)) throw new TypeError('History append must be an array');
    const db = await ready();
    db.transaction((tx) => {
      insertTask(tx, record);
      appendHistoryInTransaction(tx, agentId, items);
    });
    return record;
  }
  async function updateTask(agentId, taskId, patch) {
    assertId(agentId, AGENT_ID, 'agent ID');
    assertId(taskId, TASK_ID, 'task ID');
    const db = await ready();
    return db.transaction((tx) => {
      const row = tx.prepare('SELECT record_json FROM tasks WHERE agent_id = ? AND task_id = ?').get(agentId, taskId);
      if (!row) throw new AgentStoreError('TASK_NOT_FOUND', 'Task does not exist');
      const record = parseJson(row.record_json, 'Task record');
      const terminal = new Set(['completed', 'failed', 'cancelled', 'blocked', 'manual_review', 'limit_reached']);
      if (terminal.has(record.status) && Object.hasOwn(patch, 'status') && patch.status !== record.status) {
        throw new AgentStoreError(record.status === 'cancelled' ? 'TASK_CANCELLED' : 'TASK_TERMINAL', 'A terminal task state cannot be overwritten');
      }
      for (const key of ['status', 'output', 'error', 'toolCalls', 'finishedAt', 'heartbeatAt', 'attempt', 'recoveryState', 'retryHistory', 'nextRetryAt', 'failureReason', 'recoveryClaimOwner', 'recoveryClaimExpiresAt']) {
        if (Object.hasOwn(patch, key)) record[key] = patch[key];
      }
      if (patch.event) {
        record.events.push(redactSecrets(patch.event));
        if (record.events.length > 200) record.events = record.events.slice(-200);
      }
      record.updatedAt = new Date().toISOString();
      tx.prepare('UPDATE tasks SET started_at = ?, status = ?, record_json = ? WHERE agent_id = ? AND task_id = ?')
        .run(record.startedAt, record.status, serialize(record), agentId, taskId);
      return record;
    });
  }
  async function appendHistoryWithFence(agentId, items, lease) {
    assertId(agentId, AGENT_ID, 'agent ID');
    if (!Array.isArray(items)) throw new TypeError('History append must be an array');
    const db = await ready();
    return db.transaction((tx) => {
      const now = clock();
      const active = tx.prepare(`SELECT 1 AS valid FROM task_leases WHERE agent_id=? AND task_id=?
        AND owner_id=? AND lease_id=? AND fencing_token=? AND expires_at>?`)
        .get(agentId, lease?.taskId, lease?.ownerId, lease?.leaseId, lease?.fencingToken, now);
      if (!active) throw new AgentStoreError('STALE_FENCE', 'History append rejected because the task lease is expired or fenced');
      const row = tx.prepare('SELECT status FROM tasks WHERE agent_id=? AND task_id=?').get(agentId, lease.taskId);
      if (!row || row.status !== 'running') {
        throw new AgentStoreError(row?.status === 'cancelled' ? 'TASK_CANCELLED' : 'TASK_NOT_RUNNING', 'History append rejected because the task is not running');
      }
      return appendHistoryInTransaction(tx, agentId, items);
    });
  }
  async function requestTaskCancellation(agentId, taskId, reason = 'Cancellation requested') {
    assertId(agentId, AGENT_ID, 'agent ID'); assertId(taskId, TASK_ID, 'task ID');
    const db = await ready(), now = new Date().toISOString();
    return db.transaction((tx) => {
      const row = tx.prepare('SELECT record_json FROM tasks WHERE agent_id=? AND task_id=?').get(agentId, taskId);
      if (!row) return false;
      const record = parseJson(row.record_json, 'Task record');
      if (!['queued', 'running', 'interrupted'].includes(record.status)) return false;
      const requiresReconciliation = (record.toolCalls ?? 0) > 0 ||
        (record.events ?? []).some((event) => event?.type === 'tool.execution_committed');
      record.status = 'cancelled';
      record.recoveryState = requiresReconciliation ? 'manual_review' : 'cancelled';
      record.failureReason = String(reason).slice(0, 500);
      record.error = record.failureReason;
      record.finishedAt = now;
      record.updatedAt = now;
      record.events = [...(record.events ?? []), {
        type: 'task.cancel_requested', at: now, requiresReconciliation
      }].slice(-200);
      // Cancellation revokes the worker's fencing token in the same transaction.
      tx.prepare('DELETE FROM task_leases WHERE agent_id=? AND task_id=?').run(agentId, taskId);
      tx.prepare('UPDATE tasks SET status=?, record_json=? WHERE agent_id=? AND task_id=?').run('cancelled', serialize(record), agentId, taskId);
      return true;
    });
  }
  async function getTask(agentId, taskId) {
    assertId(agentId, AGENT_ID, 'agent ID'); assertId(taskId, TASK_ID, 'task ID');
    const db = await ready();
    const row = db.prepare('SELECT record_json FROM tasks WHERE agent_id = ? AND task_id = ?').get(agentId, taskId);
    return row ? parseJson(row.record_json, 'Task record') : null;
  }
  async function listTasks(agentId) {
    assertId(agentId, AGENT_ID, 'agent ID');
    const db = await ready();
    return db.prepare('SELECT record_json FROM tasks WHERE agent_id = ? ORDER BY started_at DESC, task_id')
      .all(agentId).map((row) => parseJson(row.record_json, 'Task record'));
  }
  async function listAllTasks(listOptions = {}) {
    const limit = listOptions.limit ?? 200;
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new AgentStoreError('INVALID_LIMIT', 'Task listing limit must be from 1 to 1000');
    const db = await ready();
    return db.prepare('SELECT record_json FROM tasks ORDER BY started_at DESC, agent_id, task_id LIMIT ?')
      .all(limit).map((row) => parseJson(row.record_json, 'Task record'));
  }
  async function claimTaskLease(input) {
    assertId(input?.agentId, AGENT_ID, 'agent ID');
    assertId(input?.taskId, TASK_ID, 'task ID');
    if (typeof input.ownerId !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(input.ownerId)) throw new AgentStoreError('INVALID_OWNER', 'Lease owner ID is invalid');
    const leaseMs = input.leaseMs ?? 30_000;
    if (!Number.isInteger(leaseMs) || leaseMs < 1000 || leaseMs > 10 * 60_000) throw new AgentStoreError('INVALID_LEASE', 'Lease duration must be 1 second to 10 minutes');
    const maxPerWorker = input.maxPerWorker ?? 1, maxPerCoordinator = input.maxPerCoordinator ?? 2, maxGlobal = input.maxGlobal ?? 4;
    for (const [name, value] of Object.entries({ maxPerWorker, maxPerCoordinator, maxGlobal })) if (!Number.isInteger(value) || value < 1 || value > 128) throw new AgentStoreError('INVALID_CAPACITY', name + ' must be from 1 to 128');
    const db = await ready(), now = clock(), expiresAt = now + leaseMs;
    return db.transaction((tx) => {
      const task = tx.prepare('SELECT status, record_json FROM tasks WHERE agent_id = ? AND task_id = ?').get(input.agentId, input.taskId);
      if (task) {
        if (!['running', 'queued', 'retry_claimed'].includes(task.status)) {
          const code = ['interrupted', 'stalled', 'retry_wait', 'manual_review'].includes(task.status) ? 'TASK_RECOVERY_REQUIRED' : 'TASK_NOT_CLAIMABLE';
          throw new AgentStoreError(code, 'Task status does not permit direct execution; use the recovery scheduler');
        }
        if (task.status === 'retry_claimed') {
          const record = parseJson(task.record_json, 'Task record');
          if (record.recoveryClaimOwner !== input.recoveryOwnerId ||
              !Number.isFinite(record.recoveryClaimExpiresAt) || record.recoveryClaimExpiresAt <= now) {
            return { acquired: false, reason: 'recovery-claim-owned' };
          }
        }
      }
      const current = tx.prepare('SELECT * FROM task_leases WHERE agent_id = ? AND task_id = ?').get(input.agentId, input.taskId);
      if (current && current.expires_at > now) {
        if (current.owner_id === input.ownerId) return { acquired: true, agentId: input.agentId, taskId: input.taskId, ownerId: current.owner_id, leaseId: current.lease_id, fencingToken: current.fencing_token, expiresAt: current.expires_at };
        return { acquired: false, reason: 'leased', expiresAt: current.expires_at };
      }
      const active = tx.prepare('SELECT agent_id, task_id, owner_id, coordinator_id FROM task_leases WHERE expires_at > ?').all(now);
      if (active.filter((row) => row.agent_id === input.agentId && row.task_id !== input.taskId).length >= maxPerWorker) return { acquired: false, reason: 'worker-capacity' };
      if (input.coordinatorId && active.filter((row) => row.coordinator_id === input.coordinatorId).length >= maxPerCoordinator) return { acquired: false, reason: 'coordinator-capacity' };
      if (active.length >= maxGlobal) return { acquired: false, reason: 'global-capacity' };
      const previous = tx.prepare('SELECT next_token FROM task_fence_counters WHERE agent_id = ? AND task_id = ?').get(input.agentId, input.taskId);
      const token = previous?.next_token ?? 1;
      tx.prepare(`INSERT INTO task_fence_counters(agent_id, task_id, next_token) VALUES(?, ?, ?)
        ON CONFLICT(agent_id, task_id) DO UPDATE SET next_token=excluded.next_token`).run(input.agentId, input.taskId, token + 1);
      const leaseId = randomUUID();
      tx.prepare(`INSERT INTO task_leases(agent_id, task_id, owner_id, lease_id, fencing_token, coordinator_id, expires_at, heartbeat_at, created_at, updated_at)
        VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(agent_id, task_id) DO UPDATE SET owner_id=excluded.owner_id, lease_id=excluded.lease_id,
        fencing_token=excluded.fencing_token, coordinator_id=excluded.coordinator_id, expires_at=excluded.expires_at,
        heartbeat_at=excluded.heartbeat_at, created_at=excluded.created_at, updated_at=excluded.updated_at`)
        .run(input.agentId, input.taskId, input.ownerId, leaseId, token, input.coordinatorId ?? null, expiresAt, now, now, now);
      return { acquired: true, agentId: input.agentId, taskId: input.taskId, ownerId: input.ownerId, leaseId, fencingToken: token, expiresAt };
    });
  }
  async function getTaskLease(agentId, taskId) {
    assertId(agentId, AGENT_ID, 'agent ID'); assertId(taskId, TASK_ID, 'task ID');
    const db = await ready(), now = clock();
    const row = db.prepare(`SELECT owner_id, lease_id, fencing_token, coordinator_id, expires_at, heartbeat_at
      FROM task_leases WHERE agent_id=? AND task_id=?`).get(agentId, taskId);
    if (!row) return null;
    return {
      agentId, taskId, ownerId: row.owner_id, leaseId: row.lease_id,
      fencingToken: row.fencing_token, coordinatorId: row.coordinator_id,
      expiresAt: row.expires_at, heartbeatAt: row.heartbeat_at,
      active: row.expires_at > now
    };
  }
  async function renewTaskLease(input) {
    const db = await ready(), now = clock(), leaseMs = input.leaseMs ?? 30_000;
    if (!Number.isInteger(leaseMs) || leaseMs < 1000 || leaseMs > 10 * 60_000) throw new AgentStoreError('INVALID_LEASE', 'Lease duration must be 1 second to 10 minutes');
    return db.transaction((tx) => {
      const result = tx.prepare(`UPDATE task_leases SET expires_at=?, heartbeat_at=?, updated_at=?
        WHERE agent_id=? AND task_id=? AND owner_id=? AND lease_id=? AND fencing_token=? AND expires_at>?`)
        .run(now + leaseMs, now, now, input.agentId, input.taskId, input.ownerId, input.leaseId, input.fencingToken, now);
      return result.changes === 1;
    });
  }
  async function releaseTaskLease(input) {
    const db = await ready();
    return db.transaction((tx) => tx.prepare(`DELETE FROM task_leases
      WHERE agent_id=? AND task_id=? AND owner_id=? AND lease_id=? AND fencing_token=?`)
      .run(input.agentId, input.taskId, input.ownerId, input.leaseId, input.fencingToken).changes === 1);
  }
  async function updateTaskWithFence(agentId, taskId, lease, patch) {
    assertId(agentId, AGENT_ID, 'agent ID'); assertId(taskId, TASK_ID, 'task ID');
    const db = await ready();
    return db.transaction((tx) => {
      const active = tx.prepare(`SELECT 1 AS valid FROM task_leases WHERE agent_id=? AND task_id=?
        AND owner_id=? AND lease_id=? AND fencing_token=? AND expires_at>?`)
        .get(agentId, taskId, lease?.ownerId, lease?.leaseId, lease?.fencingToken, clock());
      if (!active) throw new AgentStoreError('STALE_FENCE', 'Task write rejected because its lease is expired or fenced by a newer owner');
      const row = tx.prepare('SELECT record_json FROM tasks WHERE agent_id=? AND task_id=?').get(agentId, taskId);
      if (!row) throw new AgentStoreError('TASK_NOT_FOUND', 'Task does not exist');
      const record = parseJson(row.record_json, 'Task record');
      const terminal = new Set(['completed', 'failed', 'cancelled', 'blocked', 'manual_review', 'limit_reached']);
      if (terminal.has(record.status) && Object.hasOwn(patch, 'status') && patch.status !== record.status) {
        throw new AgentStoreError(record.status === 'cancelled' ? 'TASK_CANCELLED' : 'TASK_TERMINAL', 'A terminal task state cannot be overwritten');
      }
      for (const key of ['status', 'output', 'error', 'toolCalls', 'finishedAt', 'heartbeatAt', 'attempt', 'recoveryState', 'retryHistory', 'nextRetryAt', 'failureReason', 'recoveryClaimOwner', 'recoveryClaimExpiresAt']) if (Object.hasOwn(patch, key)) record[key] = patch[key];
      if (patch.event) { record.events.push(redactSecrets(patch.event)); if (record.events.length > 200) record.events = record.events.slice(-200); }
      record.updatedAt = new Date().toISOString();
      tx.prepare('UPDATE tasks SET started_at=?, status=?, record_json=? WHERE agent_id=? AND task_id=?').run(record.startedAt, record.status, serialize(record), agentId, taskId);
      return record;
    });
  }
  async function recoverExpiredTaskLeases(options = {}) {
    const db = await ready(), now = options.now ?? clock();
    return db.transaction((tx) => {
      const expired = tx.prepare('SELECT agent_id, task_id, owner_id, fencing_token FROM task_leases WHERE expires_at <= ?').all(now);
      tx.prepare('DELETE FROM task_leases WHERE expires_at <= ?').run(now);
      const recovered = [];
      for (const lease of expired) {
        const row = tx.prepare('SELECT record_json FROM tasks WHERE agent_id=? AND task_id=?').get(lease.agent_id, lease.task_id);
        if (!row) continue;
        const record = parseJson(row.record_json, 'Task record');
        if (record.status === 'running') {
          record.status = 'interrupted';
          record.recoveryState = 'interrupted';
          record.failureReason = 'Worker lease expired before the task reached a terminal state.';
          record.error = record.failureReason;
          record.heartbeatAt = new Date(now).toISOString();
          record.updatedAt = record.heartbeatAt;
          record.events = [...(record.events ?? []), {
            type: 'task.lease_expired', at: record.heartbeatAt, fencingToken: lease.fencing_token
          }].slice(-200);
          tx.prepare('UPDATE tasks SET status=?, record_json=? WHERE agent_id=? AND task_id=?')
            .run(record.status, serialize(record), lease.agent_id, lease.task_id);
          recovered.push({ agentId: lease.agent_id, taskId: lease.task_id, status: 'interrupted' });
        }
      }
      return recovered;
    });
  }
  async function scheduleRecoverableTasks(options = {}) {
    const now = options.now ?? clock();
    const baseDelayMs = options.baseDelayMs ?? 5000;
    const maxDelayMs = options.maxDelayMs ?? 60_000;
    if (!Number.isInteger(baseDelayMs) || baseDelayMs < 100 || baseDelayMs > 10 * 60_000 ||
        !Number.isInteger(maxDelayMs) || maxDelayMs < baseDelayMs || maxDelayMs > 60 * 60_000) {
      throw new AgentStoreError('INVALID_RECOVERY_POLICY', 'Recovery backoff must be bounded between 100ms and 1 hour');
    }
    const db = await ready();
    return db.transaction((tx) => {
      const rows = tx.prepare("SELECT agent_id, task_id, record_json FROM tasks WHERE status IN ('interrupted', 'failed', 'stalled', 'limit_reached') ORDER BY started_at").all();
      const scheduled = [];
      for (const row of rows) {
        const record = parseJson(row.record_json, 'Task record');
        if (!['interrupted', 'failed', 'stalled', 'limit_reached'].includes(record.status)) continue;
        // DAG-owned tasks are retried or reconciled only by their fenced DAG scheduler.
        if (record.dagRunId) continue;
        const liveLease = tx.prepare('SELECT 1 AS active FROM task_leases WHERE agent_id=? AND task_id=? AND expires_at>?')
          .get(row.agent_id, row.task_id, now);
        if (liveLease) continue;
        const reason = String(record.error ?? record.failureReason ?? 'Task execution did not complete').slice(0, 1000);
        if (record.autoRecover === false) {
          record.status = 'manual_review';
          record.recoveryState = 'manual_review';
          record.failureReason = reason;
          record.error = 'Automatic retry is disabled for this orchestrated task; reconcile its parent workflow before continuing.';
          record.nextRetryAt = null;
          record.retryHistory = [...(record.retryHistory ?? []), {
            attempt: record.attempt ?? 1, decision: 'manual_review', reason, decidedAt: new Date(now).toISOString()
          }].slice(-20);
          record.events = [...(record.events ?? []), {
            type: 'task.recovery_manual_review', at: new Date(now).toISOString(), reason: 'automatic-recovery-disabled'
          }].slice(-200);
          tx.prepare('UPDATE tasks SET status=?, record_json=? WHERE agent_id=? AND task_id=?')
            .run(record.status, serialize(record), row.agent_id, row.task_id);
          scheduled.push({ agentId: row.agent_id, taskId: row.task_id, status: 'manual_review' });
          continue;
        }
        const sideEffect = (record.toolCalls ?? 0) > 0 || (record.events ?? []).some((event) => event?.type === 'tool.execution_committed');
        const at = new Date(now).toISOString();
        if (sideEffect) {
          record.status = 'manual_review';
          record.recoveryState = 'manual_review';
          record.failureReason = reason;
          record.nextRetryAt = null;
          record.recoveryClaimOwner = null;
          record.recoveryClaimExpiresAt = null;
          record.error = 'Automatic retry blocked: a tool execution may have caused an external side effect. Reconcile before manually continuing.';
          record.retryHistory = [...(record.retryHistory ?? []), {
            attempt: record.attempt ?? 1, decision: 'manual_review', reason, decidedAt: at,
            toolCalls: record.toolCalls ?? 0
          }].slice(-20);
          record.events = [...(record.events ?? []), { type: 'task.recovery_manual_review', at, reason }].slice(-200);
          tx.prepare('UPDATE tasks SET status=?, record_json=? WHERE agent_id=? AND task_id=?')
            .run(record.status, serialize(record), row.agent_id, row.task_id);
          scheduled.push({ agentId: row.agent_id, taskId: row.task_id, status: 'manual_review' });
          continue;
        }
        const attempt = record.attempt ?? 1;
        const maxAttempts = record.maxAttempts ?? 1;
        if (attempt >= maxAttempts) {
          record.status = 'failed';
          record.recoveryState = 'exhausted';
          record.failureReason = reason;
          record.nextRetryAt = null;
          record.retryHistory = [...(record.retryHistory ?? []), {
            attempt, decision: 'exhausted', reason, decidedAt: at, toolCalls: record.toolCalls ?? 0
          }].slice(-20);
          record.events = [...(record.events ?? []), { type: 'task.recovery_exhausted', at, attempt, reason }].slice(-200);
          tx.prepare('UPDATE tasks SET status=?, record_json=? WHERE agent_id=? AND task_id=?')
            .run(record.status, serialize(record), row.agent_id, row.task_id);
          scheduled.push({ agentId: row.agent_id, taskId: row.task_id, status: 'failed' });
          continue;
        }
        const delayMs = Math.min(maxDelayMs, baseDelayMs * (2 ** Math.max(0, attempt - 1)));
        const nextRetryAt = now + delayMs;
        record.status = 'retry_wait';
        record.recoveryState = 'retry_wait';
        record.failureReason = reason;
        record.nextRetryAt = nextRetryAt;
        record.recoveryClaimOwner = null;
        record.recoveryClaimExpiresAt = null;
        record.retryHistory = [...(record.retryHistory ?? []), {
          attempt, decision: 'retry_scheduled', reason, decidedAt: at, nextRetryAt,
          delayMs, toolCalls: record.toolCalls ?? 0
        }].slice(-20);
        record.events = [...(record.events ?? []), {
          type: 'task.retry_scheduled', at, attempt, nextAttempt: attempt + 1, nextRetryAt, delayMs
        }].slice(-200);
        tx.prepare('UPDATE tasks SET status=?, record_json=? WHERE agent_id=? AND task_id=?')
          .run(record.status, serialize(record), row.agent_id, row.task_id);
        scheduled.push({ agentId: row.agent_id, taskId: row.task_id, status: 'retry_wait', nextRetryAt });
      }
      return scheduled;
    });
  }
  async function claimDueTaskRetries(options = {}) {
    const ownerId = options.ownerId;
    if (typeof ownerId !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(ownerId)) {
      throw new AgentStoreError('INVALID_OWNER', 'Retry claim owner ID is invalid');
    }
    const now = options.now ?? clock();
    const limit = options.limit ?? 2;
    const claimMs = options.claimMs ?? 60_000;
    if (!Number.isInteger(limit) || limit < 1 || limit > 20 ||
        !Number.isInteger(claimMs) || claimMs < 1000 || claimMs > 10 * 60_000) {
      throw new AgentStoreError('INVALID_RECOVERY_POLICY', 'Retry claim limit or duration is outside the supported bounds');
    }
    const db = await ready();
    return db.transaction((tx) => {
      const expiredClaims = tx.prepare("SELECT agent_id, task_id, record_json FROM tasks WHERE status='retry_claimed'").all();
      for (const row of expiredClaims) {
        const record = parseJson(row.record_json, 'Task record');
        if ((record.recoveryClaimExpiresAt ?? Infinity) > now) continue;
        record.status = 'retry_wait';
        record.recoveryState = 'retry_wait';
        record.recoveryClaimOwner = null;
        record.recoveryClaimExpiresAt = null;
        record.events = [...(record.events ?? []), {
          type: 'task.retry_claim_expired', at: new Date(now).toISOString()
        }].slice(-200);
        tx.prepare('UPDATE tasks SET status=?, record_json=? WHERE agent_id=? AND task_id=?')
          .run(record.status, serialize(record), row.agent_id, row.task_id);
      }
      const candidates = tx.prepare("SELECT agent_id, task_id, record_json FROM tasks WHERE status='retry_wait' ORDER BY started_at").all();
      const claimed = [];
      for (const row of candidates) {
        if (claimed.length >= limit) break;
        const record = parseJson(row.record_json, 'Task record');
        if (!Number.isFinite(record.nextRetryAt) || record.nextRetryAt > now) continue;
        record.status = 'retry_claimed';
        record.recoveryState = 'retry_claimed';
        record.recoveryClaimOwner = ownerId;
        record.recoveryClaimExpiresAt = now + claimMs;
        record.events = [...(record.events ?? []), {
          type: 'task.retry_claimed', at: new Date(now).toISOString(), ownerId
        }].slice(-200);
        tx.prepare('UPDATE tasks SET status=?, record_json=? WHERE agent_id=? AND task_id=?')
          .run(record.status, serialize(record), row.agent_id, row.task_id);
        claimed.push(record);
      }
      return claimed;
    });
  }
  async function releaseTaskRetryClaim(agentId, taskId, ownerId, reason = 'Retry worker could not start') {
    assertId(agentId, AGENT_ID, 'agent ID'); assertId(taskId, TASK_ID, 'task ID');
    const db = await ready(), now = clock(), at = new Date(now).toISOString();
    return db.transaction((tx) => {
      const row = tx.prepare("SELECT record_json FROM tasks WHERE agent_id=? AND task_id=? AND status='retry_claimed'")
        .get(agentId, taskId);
      if (!row) return false;
      const record = parseJson(row.record_json, 'Task record');
      if (record.recoveryClaimOwner !== ownerId || record.recoveryClaimExpiresAt <= now) return false;
      record.status = 'retry_wait';
      record.recoveryState = 'retry_wait';
      record.recoveryClaimOwner = null;
      record.recoveryClaimExpiresAt = null;
      record.failureReason = String(reason).slice(0, 1000);
      record.events = [...(record.events ?? []), { type: 'task.retry_claim_released', at, reason: record.failureReason }].slice(-200);
      tx.prepare('UPDATE tasks SET status=?, record_json=? WHERE agent_id=? AND task_id=?')
        .run(record.status, serialize(record), agentId, taskId);
      return true;
    });
  }
  async function sendAgentMessage(message) {
    if (!message || typeof message !== 'object' || typeof message.messageId !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(message.messageId)) {
      throw new AgentStoreError('INVALID_MESSAGE', 'Message requires a valid id');
    }
    assertId(message.senderAgentId, AGENT_ID, 'sender agent ID');
    assertId(message.recipientAgentId, AGENT_ID, 'recipient agent ID');
    if (message.taskId !== undefined && message.taskId !== null) assertId(message.taskId, TASK_ID, 'message task ID');
    const payload = serialize(redactSecrets(message.payload ?? null)), db = await ready(), now = clock();
    return db.transaction((tx) => {
      const sender = tx.prepare('SELECT 1 AS registered FROM agent_configs WHERE agent_id=?').get(message.senderAgentId);
      const recipient = tx.prepare('SELECT 1 AS registered FROM agent_configs WHERE agent_id=?').get(message.recipientAgentId);
      if (!sender) throw new AgentStoreError('MESSAGE_SENDER_UNREGISTERED', 'Message sender is not a registered agent');
      if (!recipient) throw new AgentStoreError('MESSAGE_RECIPIENT_UNREGISTERED', 'Message recipient is not a registered agent');
      if (message.taskId) {
        const ownsTask = tx.prepare('SELECT 1 AS owned FROM tasks WHERE agent_id=? AND task_id=?')
          .get(message.senderAgentId, message.taskId);
        if (!ownsTask) throw new AgentStoreError('MESSAGE_TASK_FORBIDDEN', 'A message may reference only a task owned by its sender');
      }
      const previous = tx.prepare('SELECT sender_agent_id, recipient_agent_id, task_id, payload_json FROM agent_messages WHERE message_id=?')
        .get(message.messageId);
      if (previous) {
        if (previous.sender_agent_id !== message.senderAgentId ||
            previous.recipient_agent_id !== message.recipientAgentId ||
            previous.task_id !== (message.taskId ?? null) || previous.payload_json !== payload) {
          throw new AgentStoreError('MESSAGE_ID_CONFLICT', 'Message ID was reused with different content');
        }
        return { accepted: true, duplicate: true };
      }
      tx.prepare('INSERT INTO agent_messages(message_id,sender_agent_id,recipient_agent_id,task_id,payload_json,created_at) VALUES(?,?,?,?,?,?)')
        .run(message.messageId, message.senderAgentId, message.recipientAgentId, message.taskId ?? null, payload, now);
      return { accepted: true, duplicate: false };
    });
  }
  async function receiveAgentMessages(agentId, options = {}) {
    assertId(agentId, AGENT_ID, 'recipient agent ID');
    const limit = options.limit ?? 50;
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new AgentStoreError('INVALID_LIMIT', 'Message limit must be from 1 to 200');
    const db = await ready();
    if (!db.prepare('SELECT 1 AS registered FROM agent_configs WHERE agent_id=?').get(agentId)) {
      throw new AgentStoreError('MESSAGE_RECIPIENT_UNREGISTERED', 'Message recipient is not a registered agent');
    }
    return db.prepare('SELECT message_id AS messageId, sender_agent_id AS senderAgentId, recipient_agent_id AS recipientAgentId, task_id AS taskId, payload_json AS payloadJson, created_at AS createdAt FROM agent_messages WHERE recipient_agent_id=? AND delivered_at IS NULL ORDER BY created_at, message_id LIMIT ?')
      .all(agentId, limit).map((row) => ({ ...row, payload: parseJson(row.payloadJson, 'Agent message'), payloadJson: undefined }));
  }
  async function claimAgentMessages(agentId, ownerId, options = {}) {
    assertId(agentId, AGENT_ID, 'recipient agent ID');
    if (typeof ownerId !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(ownerId)) throw new AgentStoreError('INVALID_OWNER', 'Message claim owner ID is invalid');
    const limit = options.limit ?? 20, leaseMs = options.leaseMs ?? 30_000;
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new AgentStoreError('INVALID_LIMIT', 'Message claim limit must be from 1 to 100');
    if (!Number.isInteger(leaseMs) || leaseMs < 1000 || leaseMs > 10 * 60_000) throw new AgentStoreError('INVALID_LEASE', 'Message claim duration must be 1 second to 10 minutes');
    const db = await ready(), now = clock(), expiresAt = now + leaseMs;
    return db.transaction((tx) => {
      if (!tx.prepare('SELECT 1 AS registered FROM agent_configs WHERE agent_id=?').get(agentId)) {
        throw new AgentStoreError('MESSAGE_RECIPIENT_UNREGISTERED', 'Message recipient is not a registered agent');
      }
      const candidates = tx.prepare(`SELECT m.message_id, m.sender_agent_id, m.recipient_agent_id, m.task_id,
        m.payload_json, m.created_at FROM agent_messages m
        LEFT JOIN agent_message_claims c ON c.message_id=m.message_id
        WHERE m.recipient_agent_id=? AND m.delivered_at IS NULL
          AND (c.message_id IS NULL OR c.expires_at<=?)
        ORDER BY m.created_at, m.message_id LIMIT ?`).all(agentId, now, limit);
      const claim = tx.prepare(`INSERT INTO agent_message_claims(message_id, owner_id, expires_at, attempts)
        VALUES(?, ?, ?, 1)
        ON CONFLICT(message_id) DO UPDATE SET owner_id=excluded.owner_id,
          expires_at=excluded.expires_at, attempts=agent_message_claims.attempts+1`);
      for (const message of candidates) claim.run(message.message_id, ownerId, expiresAt);
      return candidates.map((row) => ({
        messageId: row.message_id, senderAgentId: row.sender_agent_id,
        recipientAgentId: row.recipient_agent_id, taskId: row.task_id,
        payload: parseJson(row.payload_json, 'Agent message'), createdAt: row.created_at,
        ownerId, expiresAt
      }));
    });
  }
  async function renewAgentMessageClaim(agentId, messageId, ownerId, leaseMs = 30_000) {
    assertId(agentId, AGENT_ID, 'recipient agent ID');
    if (!Number.isInteger(leaseMs) || leaseMs < 1000 || leaseMs > 10 * 60_000) throw new AgentStoreError('INVALID_LEASE', 'Message claim duration must be 1 second to 10 minutes');
    const db = await ready(), now = clock();
    return db.transaction((tx) => tx.prepare(`UPDATE agent_message_claims SET expires_at=?
      WHERE message_id=? AND owner_id=? AND expires_at>?
      AND EXISTS (SELECT 1 FROM agent_messages WHERE message_id=? AND recipient_agent_id=? AND delivered_at IS NULL)`)
      .run(now + leaseMs, messageId, ownerId, now, messageId, agentId).changes === 1);
  }
  async function releaseAgentMessageClaim(agentId, messageId, ownerId) {
    assertId(agentId, AGENT_ID, 'recipient agent ID');
    if (typeof ownerId !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(ownerId)) throw new AgentStoreError('INVALID_OWNER', 'Message claim owner ID is invalid');
    const db = await ready();
    return db.transaction((tx) => {
      if (!tx.prepare('SELECT 1 AS registered FROM agent_configs WHERE agent_id=?').get(agentId)) {
        throw new AgentStoreError('MESSAGE_RECIPIENT_UNREGISTERED', 'Message recipient is not a registered agent');
      }
      return tx.prepare(`DELETE FROM agent_message_claims
      WHERE message_id=? AND owner_id=? AND EXISTS (
        SELECT 1 FROM agent_messages WHERE message_id=? AND recipient_agent_id=? AND delivered_at IS NULL
      )`).run(messageId, ownerId, messageId, agentId).changes === 1;
    });
  }
  async function acknowledgeAgentMessage(agentId, messageId, ownerId) {
    assertId(agentId, AGENT_ID, 'recipient agent ID');
    if (typeof ownerId !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(ownerId)) throw new AgentStoreError('INVALID_OWNER', 'Message acknowledgement owner ID is required');
    const db = await ready(), now = clock();
    return db.transaction((tx) => {
      if (!tx.prepare('SELECT 1 AS registered FROM agent_configs WHERE agent_id=?').get(agentId)) {
        throw new AgentStoreError('MESSAGE_RECIPIENT_UNREGISTERED', 'Message recipient is not a registered agent');
      }
      const claim = tx.prepare('SELECT 1 AS valid FROM agent_message_claims WHERE message_id=? AND owner_id=? AND expires_at>?')
        .get(messageId, ownerId, now);
      if (!claim) return false;
      const updated = tx.prepare('UPDATE agent_messages SET delivered_at=? WHERE recipient_agent_id=? AND message_id=? AND delivered_at IS NULL')
        .run(now, agentId, messageId).changes === 1;
      if (updated) tx.prepare('DELETE FROM agent_message_claims WHERE message_id=? AND owner_id=?').run(messageId, ownerId);
      return updated;
    });
  }
  async function listRunnableTasks(options = {}) {
    const limit = options.limit ?? 100;
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw new AgentStoreError('INVALID_LIMIT', 'Runnable task limit must be from 1 to 500');
    const tasks = await listAllTasks({ limit: 1000 });
    const byKey = new Map(tasks.map((task) => [JSON.stringify([task.agentId, task.taskId]), task]));
    return tasks.filter((task) => task.status === 'queued' && (task.dependencies ?? []).every((dependency) => {
      const parent = byKey.get(JSON.stringify([dependency.agentId, dependency.taskId]));
      return parent?.status === 'completed';
    })).slice(0, limit);
  }

  async function ensureTaskArtifactDirectory() {
    await mkdir(taskArtifactsDir, { recursive: true, mode: 0o700 });
    const before = await lstat(taskArtifactsDir);
    if (!before.isDirectory() || before.isSymbolicLink()) {
      throw new AgentStoreError('ARTIFACT_STORE_UNSAFE', 'Task artifact directory must be a real directory, not a symbolic link');
    }
    // Windows does not permit opening directory handles through Node's fs.open
    // flags. Reject links before chmod and verify the same directory identity
    // afterward; POSIX uses an O_NOFOLLOW directory handle to close the race.
    if (process.platform === 'win32') {
      await chmod(taskArtifactsDir, 0o700);
      const verified = await lstat(taskArtifactsDir);
      if (!verified.isDirectory() || verified.isSymbolicLink() ||
          verified.dev !== before.dev ||
          (before.ino !== 0 && verified.ino !== 0 && verified.ino !== before.ino)) {
        throw new AgentStoreError('ARTIFACT_STORE_UNSAFE', 'Task artifact directory changed during validation');
      }
      return;
    }
    let handle;
    try {
      handle = await open(
        taskArtifactsDir,
        fsConstants.O_RDONLY |
          (fsConstants.O_DIRECTORY ?? 0) |
          (fsConstants.O_NOFOLLOW ?? 0)
      );
      const opened = await handle.stat();
      if (!opened.isDirectory() ||
          opened.dev !== before.dev ||
          (before.ino !== 0 && opened.ino !== 0 && opened.ino !== before.ino)) {
        throw new AgentStoreError('ARTIFACT_STORE_UNSAFE', 'Task artifact directory changed during secure open');
      }
      // Change mode on the verified open directory handle. A path swap after
      // open cannot redirect this chmod to a symlink target elsewhere.
      await handle.chmod(0o700);
    } catch (error) {
      if (error instanceof AgentStoreError) throw error;
      throw new AgentStoreError('ARTIFACT_STORE_UNSAFE', 'Task artifact directory could not be opened without following links');
    } finally {
      await handle?.close().catch(() => {});
    }
  }
  function artifactBuffer(content) {
    if (typeof content === 'string') return Buffer.from(content, 'utf8');
    if (Buffer.isBuffer(content) || content instanceof Uint8Array) return Buffer.from(content);
    throw new TypeError('Task artifact content must be a string, Buffer, or Uint8Array');
  }
  function decodeArtifact(row) {
    return {
      artifactId: row.artifact_id,
      ownerAgentId: row.owner_agent_id,
      taskId: row.task_id,
      name: row.name,
      version: row.version,
      kind: row.kind,
      sha256: row.sha256,
      byteLength: row.byte_length,
      mediaType: row.media_type,
      provenance: parseJson(row.provenance_json, 'Artifact provenance'),
      createdAt: row.created_at
    };
  }
  async function writeTaskArtifactBlob(bytes, digest) {
    await ensureTaskArtifactDirectory();
    const target = path.join(taskArtifactsDir, digest + '.blob');
    const noFollow = fsConstants.O_NOFOLLOW ?? 0;
    let handle;
    try {
      handle = await open(target, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | noFollow, 0o600);
      await handle.writeFile(bytes);
      await handle.sync();
    } catch (error) {
      await handle?.close().catch(() => {});
      handle = null;
      if (error?.code === 'EEXIST') {
        const existing = await readTaskArtifactBlob(digest, bytes.length);
        if (!existing.equals(bytes)) throw new AgentStoreError('ARTIFACT_INTEGRITY_ERROR', 'Existing content-addressed artifact does not match its digest');
        return;
      }
      await unlink(target).catch(() => {});
      throw new AgentStoreError('ARTIFACT_WRITE_FAILED', String(error?.message ?? error).slice(0, 300));
    }
    // The file was created with mode 0600. Do not chmod by pathname after
    // closing the handle: a path swap could redirect chmod through a symlink.
    await handle.close();
  }
  async function readTaskArtifactBlob(digest, byteLength) {
    if (typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest)) {
      throw new AgentStoreError('ARTIFACT_INVALID_DIGEST', 'Artifact content address is invalid');
    }
    await ensureTaskArtifactDirectory();
    const target = path.join(taskArtifactsDir, digest + '.blob');
    let handle;
    try {
      handle = await open(target, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size !== byteLength || stat.size > maxTaskArtifactBytes) {
        throw new AgentStoreError('ARTIFACT_INVALID_FILE', 'Artifact blob has an unexpected type or size');
      }
      const bytes = await handle.readFile();
      if (createHash('sha256').update(bytes).digest('hex') !== digest) {
        throw new AgentStoreError('ARTIFACT_INTEGRITY_ERROR', 'Task artifact failed its SHA-256 integrity check');
      }
      return bytes;
    } catch (error) {
      if (error instanceof AgentStoreError) throw error;
      throw new AgentStoreError('ARTIFACT_READ_FAILED', String(error?.message ?? error).slice(0, 300));
    } finally {
      await handle?.close().catch(() => {});
    }
  }
  async function putTaskArtifact(actorAgentId, taskId, name, content, artifactOptions = {}) {
    assertId(actorAgentId, AGENT_ID, 'artifact actor agent ID');
    assertId(taskId, TASK_ID, 'artifact task ID');
    if (typeof name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._ -]{0,127}$/.test(name)) {
      throw new AgentStoreError('INVALID_ARTIFACT_NAME', 'Artifact name must be a bounded safe identifier');
    }
    const kind = artifactOptions.kind ?? 'artifact';
    if (!['artifact', 'context', 'attachment'].includes(kind)) throw new AgentStoreError('INVALID_ARTIFACT_KIND', 'Unsupported task artifact kind');
    const mediaType = artifactOptions.mediaType ?? 'application/octet-stream';
    if (typeof mediaType !== 'string' || !/^[a-z0-9][a-z0-9.+-]{0,63}\/[a-z0-9][a-z0-9.+-]{0,63}$/i.test(mediaType)) {
      throw new AgentStoreError('INVALID_MEDIA_TYPE', 'Artifact media type must be a valid bounded MIME type');
    }
    const bytes = artifactBuffer(content);
    if (bytes.length > maxTaskArtifactBytes) throw new AgentStoreError('ARTIFACT_TOO_LARGE', 'Task artifact exceeds the configured byte limit');
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const provenance = artifactOptions.provenance ?? {};
    let cleanProvenance;
    try {
      if (!provenance || typeof provenance !== 'object' || Array.isArray(provenance)) throw new TypeError('Expected object');
      cleanProvenance = redactSecrets(provenance);
      const provenanceText = JSON.stringify(cleanProvenance);
      if (typeof provenanceText !== 'string' || Buffer.byteLength(provenanceText, 'utf8') > 16 * 1024) {
        throw new TypeError('Provenance exceeds 16 KiB or is not JSON serializable');
      }
    } catch (error) {
      throw new AgentStoreError('INVALID_PROVENANCE', String(error?.message ?? error).slice(0, 200));
    }
    const db = await ready();
    const ownedTask = db.prepare('SELECT 1 AS valid FROM tasks WHERE agent_id=? AND task_id=?').get(actorAgentId, taskId);
    if (!ownedTask) throw new AgentStoreError('TASK_NOT_FOUND', 'Artifact owner task does not exist');
    const provenanceJson = serialize(redactSecrets({
      ...cleanProvenance, ownerAgentId: actorAgentId, taskId,
      createdBy: actorAgentId,
      recordedAt: new Date(clock()).toISOString()
    }));
    await writeTaskArtifactBlob(bytes, sha256);
    const now = clock(), artifactId = randomUUID();
    return db.transaction((tx) => {
      const task = tx.prepare('SELECT 1 AS valid FROM tasks WHERE agent_id=? AND task_id=?').get(actorAgentId, taskId);
      if (!task) throw new AgentStoreError('TASK_NOT_FOUND', 'Artifact owner task does not exist');
      const version = (tx.prepare('SELECT COALESCE(MAX(version), 0) AS version FROM task_artifacts WHERE owner_agent_id=? AND task_id=? AND name=?')
        .get(actorAgentId, taskId, name).version ?? 0) + 1;
      tx.prepare(`INSERT INTO task_artifacts(
        artifact_id, owner_agent_id, task_id, name, version, kind, sha256, byte_length,
        media_type, provenance_json, created_at
      ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(artifactId, actorAgentId, taskId, name, version, kind, sha256, bytes.length, mediaType, provenanceJson, now);
      return decodeArtifact(tx.prepare('SELECT * FROM task_artifacts WHERE artifact_id=?').get(artifactId));
    });
  }
  async function grantTaskContext(actorAgentId, taskId, granteeAgentId) {
    assertId(actorAgentId, AGENT_ID, 'context actor agent ID');
    assertId(taskId, TASK_ID, 'context task ID');
    assertId(granteeAgentId, AGENT_ID, 'context grantee agent ID');
    const db = await ready(), now = clock();
    return db.transaction((tx) => {
      const task = tx.prepare('SELECT 1 AS valid FROM tasks WHERE agent_id=? AND task_id=?').get(actorAgentId, taskId);
      if (!task) throw new AgentStoreError('TASK_NOT_FOUND', 'Context owner task does not exist');
      if (actorAgentId === granteeAgentId) return true;
      tx.prepare(`INSERT INTO task_context_grants(owner_agent_id, task_id, grantee_agent_id, granted_at, granted_by_agent_id)
        VALUES(?, ?, ?, ?, ?)
        ON CONFLICT(owner_agent_id, task_id, grantee_agent_id) DO NOTHING`)
        .run(actorAgentId, taskId, granteeAgentId, now, actorAgentId);
      return true;
    });
  }
  async function revokeTaskContext(actorAgentId, taskId, granteeAgentId) {
    assertId(actorAgentId, AGENT_ID, 'context actor agent ID');
    assertId(taskId, TASK_ID, 'context task ID');
    assertId(granteeAgentId, AGENT_ID, 'context grantee agent ID');
    const db = await ready();
    const owner = await db.prepare('SELECT 1 AS valid FROM tasks WHERE agent_id=? AND task_id=?').get(actorAgentId, taskId);
    if (!owner) throw new AgentStoreError('TASK_NOT_FOUND', 'Context owner task does not exist');
    return db.transaction((tx) => tx.prepare(
      'DELETE FROM task_context_grants WHERE owner_agent_id=? AND task_id=? AND grantee_agent_id=?'
    ).run(actorAgentId, taskId, granteeAgentId).changes === 1);
  }
  function assertTaskContextAccess(tx, requesterAgentId, ownerAgentId, taskId) {
    if (requesterAgentId === ownerAgentId) return;
    const grant = tx.prepare(`SELECT 1 AS allowed FROM task_context_grants
      WHERE owner_agent_id=? AND task_id=? AND grantee_agent_id=?`)
      .get(ownerAgentId, taskId, requesterAgentId);
    if (!grant) throw new AgentStoreError('ARTIFACT_FORBIDDEN', 'Agent has not been granted access to this task context');
  }
  async function listTaskArtifacts(requesterAgentId, ownerAgentId, taskId, listOptions = {}) {
    assertId(requesterAgentId, AGENT_ID, 'requesting agent ID');
    assertId(ownerAgentId, AGENT_ID, 'artifact owner agent ID');
    assertId(taskId, TASK_ID, 'task ID');
    const limit = listOptions.limit ?? 100;
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw new AgentStoreError('INVALID_LIMIT', 'Artifact list limit must be from 1 to 500');
    const db = await ready();
    return db.transaction((tx) => {
      assertTaskContextAccess(tx, requesterAgentId, ownerAgentId, taskId);
      return tx.prepare('SELECT * FROM task_artifacts WHERE owner_agent_id=? AND task_id=? ORDER BY name, version DESC LIMIT ?')
        .all(ownerAgentId, taskId, limit).map(decodeArtifact);
    }, 'DEFERRED');
  }
  async function readTaskArtifact(requesterAgentId, artifactId) {
    assertId(requesterAgentId, AGENT_ID, 'requesting agent ID');
    if (typeof artifactId !== 'string' || !/^[0-9a-f-]{36}$/i.test(artifactId)) {
      throw new AgentStoreError('INVALID_ARTIFACT_ID', 'Artifact ID must be a UUID');
    }
    const db = await ready();
    const row = db.prepare('SELECT * FROM task_artifacts WHERE artifact_id=?').get(artifactId);
    if (!row) return null;
    db.transaction((tx) => assertTaskContextAccess(tx, requesterAgentId, row.owner_agent_id, row.task_id), 'DEFERRED');
    const metadata = decodeArtifact(row);
    const bytes = await readTaskArtifactBlob(metadata.sha256, metadata.byteLength);
    return { ...metadata, content: bytes };
  }
  async function getTaskContext(requesterAgentId, ownerAgentId, taskId, contextOptions = {}) {
    assertId(requesterAgentId, AGENT_ID, 'requesting agent ID');
    assertId(ownerAgentId, AGENT_ID, 'context owner agent ID');
    assertId(taskId, TASK_ID, 'task ID');
    const db = await ready();
    const row = db.prepare('SELECT record_json FROM tasks WHERE agent_id=? AND task_id=?').get(ownerAgentId, taskId);
    if (!row) return null;
    db.transaction((tx) => assertTaskContextAccess(tx, requesterAgentId, ownerAgentId, taskId), 'DEFERRED');
    const task = parseJson(row.record_json, 'Task record');
    const artifacts = await listTaskArtifacts(requesterAgentId, ownerAgentId, taskId, { limit: contextOptions.artifactLimit ?? 100 });
    return {
      ownerAgentId, taskId, status: task.status, assignedRole: task.assignedRole,
      input: task.input, outputPreview: typeof task.output === 'string' ? task.output.slice(0, 4000) : null,
      outputAvailableAsArtifact: artifacts.some((artifact) => artifact.kind === 'artifact'),
      error: task.error ?? null, attempt: task.attempt ?? 1, artifacts
    };
  }
  function decodeDagRun(row) {
    if (!row) return null;
    return {
      dagRunId: row.dag_run_id,
      graphHash: row.graph_hash,
      graph: parseJson(row.graph_json, 'DAG graph'),
      options: parseJson(row.scheduler_options_json ?? '{}', 'DAG scheduler options'),
      status: row.status,
      progress: parseJson(row.progress_json, 'DAG progress'),
      result: row.result_json ? parseJson(row.result_json, 'DAG result') : null,
      error: row.error,
      leaseOwner: row.lease_owner,
      leaseId: row.lease_id,
      fencingToken: row.fencing_token,
      leaseExpiresAt: row.lease_expires_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  }
  async function createDagRun(input) {
    assertId(input?.dagRunId, TASK_ID, 'DAG run ID');
    if (typeof input.graphHash !== 'string' || !/^[a-f0-9]{64}$/.test(input.graphHash)) {
      throw new AgentStoreError('INVALID_DAG', 'DAG graph hash must be a SHA-256 digest');
    }
    if (!Array.isArray(input.graph) || input.graph.length < 1 || input.graph.length > 100 ||
        !Array.isArray(input.tasks) || input.tasks.length !== input.graph.length) {
      throw new AgentStoreError('INVALID_DAG', 'DAG graph and task records must contain 1-100 matching nodes');
    }
    const graphKeys = new Set();
    for (const node of input.graph) {
      assertId(node?.agentId, AGENT_ID, 'DAG node agent ID');
      assertId(node?.taskId, TASK_ID, 'DAG node task ID');
      const key = JSON.stringify([node.agentId, node.taskId]);
      if (graphKeys.has(key)) throw new AgentStoreError('INVALID_DAG', 'DAG graph contains duplicate task identities');
      graphKeys.add(key);
    }
    const taskKeys = new Set();
    for (const task of input.tasks) {
      assertId(task?.agentId, AGENT_ID, 'DAG task agent ID');
      assertId(task?.taskId, TASK_ID, 'DAG task ID');
      const key = JSON.stringify([task.agentId, task.taskId]);
      if (taskKeys.has(key)) throw new AgentStoreError('INVALID_DAG', 'DAG task list contains duplicate identities');
      taskKeys.add(key);
    }
    if (graphKeys.size !== taskKeys.size || [...graphKeys].some((key) => !taskKeys.has(key))) {
      throw new AgentStoreError('INVALID_DAG', 'DAG graph nodes and durable task records must match exactly');
    }
    const graphJson = serialize(input.graph);
    const optionsJson = serialize(input.options ?? {});
    const db = await ready(), now = clock();
    return db.transaction((tx) => {
      const existing = tx.prepare('SELECT * FROM dag_runs WHERE dag_run_id=?').get(input.dagRunId);
      if (existing) {
        if (existing.graph_hash !== input.graphHash || existing.graph_json !== graphJson || (existing.scheduler_options_json ?? '{}') !== optionsJson) {
          throw new AgentStoreError('DAG_RUN_CONFLICT', 'DAG run ID already exists with a different graph');
        }
        return { created: false, run: decodeDagRun(existing) };
      }
      tx.prepare(`INSERT INTO dag_runs(
        dag_run_id, graph_hash, graph_json, status, progress_json, result_json, error,
        lease_owner, lease_id, fencing_token, lease_expires_at, created_at, updated_at, scheduler_options_json
      ) VALUES(?, ?, ?, 'pending', ?, NULL, NULL, NULL, NULL, NULL, NULL, ?, ?, ?)`)
        .run(input.dagRunId, input.graphHash, graphJson, serialize({ completed: [], blocked: [], failed: [] }), now, now, optionsJson);
      for (const taskInput of input.tasks) {
        const task = makeTaskRecord({ ...taskInput, dagRunId: input.dagRunId });
        insertTask(tx, task);
        appendHistoryInTransaction(tx, task.agentId, [{ role: 'user', content: task.input }]);
      }
      const row = tx.prepare('SELECT * FROM dag_runs WHERE dag_run_id=?').get(input.dagRunId);
      return { created: true, run: decodeDagRun(row) };
    });
  }
  async function getDagRun(dagRunId) {
    assertId(dagRunId, TASK_ID, 'DAG run ID');
    const db = await ready();
    return decodeDagRun(db.prepare('SELECT * FROM dag_runs WHERE dag_run_id=?').get(dagRunId));
  }
  async function listDagRuns(options = {}) {
    const limit = options.limit ?? 100;
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw new AgentStoreError('INVALID_LIMIT', 'DAG run limit must be from 1 to 500');
    const db = await ready();
    return db.prepare('SELECT * FROM dag_runs ORDER BY created_at DESC, dag_run_id LIMIT ?')
      .all(limit).map(decodeDagRun);
  }
  async function listRecoverableDagRuns(options = {}) {
    const limit = options.limit ?? 20;
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new AgentStoreError('INVALID_LIMIT', 'DAG recovery limit must be from 1 to 100');
    const db = await ready(), now = options.now ?? clock();
    return db.prepare(`SELECT * FROM dag_runs
      WHERE status IN ('pending', 'running', 'interrupted')
        AND (lease_expires_at IS NULL OR lease_expires_at<=?)
      ORDER BY updated_at, dag_run_id LIMIT ?`).all(now, limit).map(decodeDagRun);
  }
  async function claimDagRunLease(input) {
    assertId(input?.dagRunId, TASK_ID, 'DAG run ID');
    if (typeof input.ownerId !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(input.ownerId)) {
      throw new AgentStoreError('INVALID_OWNER', 'DAG scheduler owner ID is invalid');
    }
    const leaseMs = input.leaseMs ?? 30_000;
    if (!Number.isInteger(leaseMs) || leaseMs < 1000 || leaseMs > 10 * 60_000) {
      throw new AgentStoreError('INVALID_LEASE', 'DAG scheduler lease must be 1 second to 10 minutes');
    }
    const db = await ready(), now = clock();
    return db.transaction((tx) => {
      const row = tx.prepare('SELECT * FROM dag_runs WHERE dag_run_id=?').get(input.dagRunId);
      if (!row) throw new AgentStoreError('DAG_RUN_NOT_FOUND', 'DAG run does not exist');
      if (['completed', 'failed', 'cancelled'].includes(row.status)) {
        return { acquired: false, reason: 'terminal', status: row.status };
      }
      if (row.lease_id && row.lease_expires_at > now) {
        if (row.lease_owner === input.ownerId) {
          return {
            acquired: true, dagRunId: input.dagRunId, ownerId: row.lease_owner,
            leaseId: row.lease_id, fencingToken: row.fencing_token, expiresAt: row.lease_expires_at
          };
        }
        return { acquired: false, reason: 'leased', expiresAt: row.lease_expires_at };
      }
      const previous = tx.prepare('SELECT next_token FROM dag_run_fence_counters WHERE dag_run_id=?').get(input.dagRunId);
      const token = previous?.next_token ?? 1;
      tx.prepare(`INSERT INTO dag_run_fence_counters(dag_run_id, next_token) VALUES(?, ?)
        ON CONFLICT(dag_run_id) DO UPDATE SET next_token=excluded.next_token`).run(input.dagRunId, token + 1);
      const leaseId = randomUUID(), expiresAt = now + leaseMs;
      tx.prepare(`UPDATE dag_runs SET status='running', lease_owner=?, lease_id=?, fencing_token=?,
        lease_expires_at=?, updated_at=? WHERE dag_run_id=?`)
        .run(input.ownerId, leaseId, token, expiresAt, now, input.dagRunId);
      return { acquired: true, dagRunId: input.dagRunId, ownerId: input.ownerId, leaseId, fencingToken: token, expiresAt };
    });
  }
  async function renewDagRunLease(lease, leaseMs = 30_000) {
    if (!Number.isInteger(leaseMs) || leaseMs < 1000 || leaseMs > 10 * 60_000) {
      throw new AgentStoreError('INVALID_LEASE', 'DAG scheduler lease must be 1 second to 10 minutes');
    }
    const db = await ready(), now = clock();
    return db.transaction((tx) => tx.prepare(`UPDATE dag_runs SET lease_expires_at=?, updated_at=?
      WHERE dag_run_id=? AND lease_owner=? AND lease_id=? AND fencing_token=? AND lease_expires_at>?
        AND status IN ('running', 'pending')`)
      .run(now + leaseMs, now, lease.dagRunId, lease.ownerId, lease.leaseId, lease.fencingToken, now).changes === 1);
  }
  async function releaseDagRunLease(lease) {
    const db = await ready(), now = clock();
    return db.transaction((tx) => tx.prepare(`UPDATE dag_runs SET lease_owner=NULL, lease_id=NULL,
      lease_expires_at=NULL, updated_at=? WHERE dag_run_id=? AND lease_owner=? AND lease_id=? AND fencing_token=?`)
      .run(now, lease.dagRunId, lease.ownerId, lease.leaseId, lease.fencingToken).changes === 1);
  }
  async function updateDagRunWithFence(dagRunId, lease, patch) {
    assertId(dagRunId, TASK_ID, 'DAG run ID');
    const db = await ready(), now = clock();
    return db.transaction((tx) => {
      const row = tx.prepare(`SELECT * FROM dag_runs WHERE dag_run_id=? AND lease_owner=? AND lease_id=?
        AND fencing_token=? AND lease_expires_at>?`)
        .get(dagRunId, lease?.ownerId, lease?.leaseId, lease?.fencingToken, now);
      if (!row) throw new AgentStoreError('STALE_DAG_FENCE', 'DAG progress write rejected because scheduler ownership expired or changed');
      const status = Object.hasOwn(patch, 'status') ? patch.status : row.status;
      const progress = Object.hasOwn(patch, 'progress') ? serialize(patch.progress) : row.progress_json;
      const result = Object.hasOwn(patch, 'result') ? (patch.result === null ? null : serialize(patch.result)) : row.result_json;
      const error = Object.hasOwn(patch, 'error') ? patch.error : row.error;
      tx.prepare('UPDATE dag_runs SET status=?, progress_json=?, result_json=?, error=?, updated_at=? WHERE dag_run_id=?')
        .run(status, progress, result, error, now, dagRunId);
      return decodeDagRun(tx.prepare('SELECT * FROM dag_runs WHERE dag_run_id=?').get(dagRunId));
    });
  }
  async function updateTaskWithDagLease(dagRunId, lease, agentId, taskId, patch) {
    assertId(dagRunId, TASK_ID, 'DAG run ID');
    assertId(agentId, AGENT_ID, 'agent ID'); assertId(taskId, TASK_ID, 'task ID');
    const db = await ready(), now = clock();
    return db.transaction((tx) => {
      const dag = tx.prepare(`SELECT 1 AS valid FROM dag_runs WHERE dag_run_id=? AND lease_owner=?
        AND lease_id=? AND fencing_token=? AND lease_expires_at>?`)
        .get(dagRunId, lease?.ownerId, lease?.leaseId, lease?.fencingToken, now);
      if (!dag) throw new AgentStoreError('STALE_DAG_FENCE', 'DAG task update rejected because scheduler ownership expired or changed');
      const activeWorker = tx.prepare('SELECT 1 AS active FROM task_leases WHERE agent_id=? AND task_id=? AND expires_at>?')
        .get(agentId, taskId, now);
      if (activeWorker) throw new AgentStoreError('TASK_LEASE_ACTIVE', 'DAG scheduler cannot change a task while a worker lease is active');
      const row = tx.prepare('SELECT record_json FROM tasks WHERE agent_id=? AND task_id=?').get(agentId, taskId);
      if (!row) throw new AgentStoreError('TASK_NOT_FOUND', 'DAG task does not exist');
      const record = parseJson(row.record_json, 'Task record');
      if (record.dagRunId !== dagRunId) throw new AgentStoreError('DAG_TASK_MISMATCH', 'Task does not belong to the supplied DAG run');
      const keys = ['status', 'output', 'error', 'toolCalls', 'finishedAt', 'heartbeatAt', 'recoveryState', 'failureReason'];
      for (const key of keys) if (Object.hasOwn(patch, key)) record[key] = patch[key];
      if (patch.event) {
        record.events.push(redactSecrets(patch.event));
        if (record.events.length > 200) record.events = record.events.slice(-200);
      }
      record.updatedAt = new Date(now).toISOString();
      tx.prepare('UPDATE tasks SET status=?, record_json=? WHERE agent_id=? AND task_id=?')
        .run(record.status, serialize(record), agentId, taskId);
      return record;
    });
  }
  async function close() {
    if (!readyPromise) return;
    try { await readyPromise; } catch { return; }
    await database?.close();
    database = null;
    readyPromise = null;
  }

  return {
    root, initialize, close, saveAgentConfig, getAgentConfig, listAgents,
    saveMcpServerConfig, getMcpServerConfig, listMcpServerConfigs, deleteMcpServerConfig,
    loadHistory, appendHistory, appendHistoryWithFence, createTask, createTaskWithHistory, updateTask, getTask, listTasks, listAllTasks,
    requestTaskCancellation, claimTaskLease, getTaskLease, renewTaskLease, releaseTaskLease, updateTaskWithFence, recoverExpiredTaskLeases, scheduleRecoverableTasks, claimDueTaskRetries, releaseTaskRetryClaim,
    createDagRun, getDagRun, listDagRuns, listRecoverableDagRuns, claimDagRunLease, renewDagRunLease, releaseDagRunLease, updateDagRunWithFence, updateTaskWithDagLease,
    putTaskArtifact, grantTaskContext, revokeTaskContext, listTaskArtifacts, readTaskArtifact, getTaskContext,
    sendAgentMessage, receiveAgentMessages, claimAgentMessages, renewAgentMessageClaim, releaseAgentMessageClaim, acknowledgeAgentMessage, listRunnableTasks
  };
}
