import { randomUUID } from 'node:crypto';
import { chmod, mkdir, open, readFile, readdir, rename } from 'node:fs/promises';
import path from 'node:path';

const AGENT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const TASK_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const MCP_SERVER_ID = /^[a-z][a-z0-9-]{1,62}$/;
const SECRET_FIELD = /(api.?key|token|secret|password|credential|authorization)/i;

function isSecretField(key) {
  const normalized = String(key).toLowerCase().replace(/[^a-z0-9]/g, '');
  if (normalized.endsWith('secretref')) return false;
  return SECRET_FIELD.test(key);
}

export class AgentStoreError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'AgentStoreError';
    this.code = code;
  }
}

function assertId(value, pattern, label) {
  if (typeof value !== 'string' || !pattern.test(value)) throw new AgentStoreError('INVALID_ID', 'Invalid ' + label);
}

function redactSecrets(value) {
  if (Array.isArray(value)) return value.map(redactSecrets);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      out[key] = isSecretField(key) ? '[REDACTED]' : redactSecrets(item);
    }
    return out;
  }
  return value;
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
      const replaced = content.map((part) =>
        part?.type === 'input_image' ? { type: 'input_text', text: '[older screenshot omitted from persisted history]' } : part
      );
      out[i] = item.type === 'function_call_output' ? { ...item, output: replaced } : { ...item, content: replaced };
    }
  }
  return out;
}

export function createFileAgentStore(options = {}) {
  const root = path.resolve(options.dataDir ?? './data/agents');
  const agentsDir = path.join(root, 'agents');
  const tasksDir = path.join(root, 'tasks');
  const mcpDir = path.join(root, 'mcp-servers');
  const maxHistoryMessages = options.maxHistoryMessages ?? 500;
  const maxRecordBytes = options.maxRecordBytes ?? 12 * 1024 * 1024;
  const queues = new Map();

  async function ensure() {
    await mkdir(agentsDir, { recursive: true, mode: 0o700 });
    await mkdir(tasksDir, { recursive: true, mode: 0o700 });
    await mkdir(mcpDir, { recursive: true, mode: 0o700 });
    await chmod(root, 0o700);
    await chmod(agentsDir, 0o700);
    await chmod(tasksDir, 0o700);
    await chmod(mcpDir, 0o700);
  }

  function agentPath(agentId, file) {
    assertId(agentId, AGENT_ID, 'agent ID');
    return path.join(agentsDir, agentId + '.' + file + '.json');
  }

  function taskPath(agentId, taskId) {
    assertId(agentId, AGENT_ID, 'agent ID');
    assertId(taskId, TASK_ID, 'task ID');
    const dir = path.join(tasksDir, agentId);
    return path.join(dir, taskId + '.json');
  }

  async function readJson(target, fallback = null) {
    try { return JSON.parse(await readFile(target, 'utf8')); }
    catch (error) {
      if (error?.code === 'ENOENT') return fallback;
      throw new AgentStoreError('STORE_READ_FAILED', String(error?.message ?? error).slice(0, 500));
    }
  }

  async function atomicWrite(target, value) {
    const json = JSON.stringify(value);
    if (Buffer.byteLength(json, 'utf8') > maxRecordBytes) {
      throw new AgentStoreError('STORE_RECORD_TOO_LARGE', 'Agent store record exceeds configured size limit');
    }
    await ensure();
    await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    const temp = target + '.' + randomUUID() + '.tmp';
    const handle = await open(temp, 'wx', 0o600);
    try {
      await handle.writeFile(json, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temp, target);
    await chmod(target, 0o600);
  }

  async function serialized(key, work) {
    const previous = queues.get(key) ?? Promise.resolve();
    const operation = previous.then(work);
    queues.set(key, operation.catch(() => {}));
    return operation;
  }

  function containsRedaction(value) {
    if (value === '[REDACTED]') return true;
    if (Array.isArray(value)) return value.some(containsRedaction);
    if (value && typeof value === 'object') return Object.values(value).some(containsRedaction);
    return false;
  }

  async function saveAgentConfig(agentId, config) {
    assertId(agentId, AGENT_ID, 'agent ID');
    if (!config || typeof config !== 'object' || Array.isArray(config)) throw new TypeError('Agent config must be an object');
    const safe = redactSecrets(config);
    if (containsRedaction(safe)) {
      throw new AgentStoreError('SECRET_IN_CONFIG', 'Agent configuration cannot contain credentials; store secret references only');
    }
    await serialized(agentPath(agentId, 'config'), () => atomicWrite(agentPath(agentId, 'config'), {
      agentId, config: safe, updatedAt: new Date().toISOString()
    }));
    return safe;
  }

  async function getAgentConfig(agentId) {
    assertId(agentId, AGENT_ID, 'agent ID');
    const record = await readJson(agentPath(agentId, 'config'));
    return record?.config ?? null;
  }

  async function listAgents() {
    await ensure();
    const files = await readdir(agentsDir);
    const ids = files.filter((name) => name.endsWith('.config.json')).map((name) => name.slice(0, -'.config.json'.length));
    const agents = [];
    for (const agentId of ids) {
      const config = await getAgentConfig(agentId);
      if (config) agents.push({ agentId, config });
    }
    return agents;
  }

  function mcpConfigPath(serverId) {
    assertId(serverId, MCP_SERVER_ID, 'MCP server ID');
    return path.join(mcpDir, serverId + '.json');
  }

  async function saveMcpServerConfig(config) {
    if (!config || typeof config !== 'object' || Array.isArray(config)) {
      throw new TypeError('MCP server configuration must be an object');
    }
    const target = mcpConfigPath(config.id);
    const safe = redactSecrets(config);
    if (containsRedaction(safe)) {
      throw new AgentStoreError('SECRET_IN_CONFIG', 'MCP configuration must store credential references, never credential values');
    }
    await serialized(target, () => atomicWrite(target, {
      serverId: config.id,
      config: safe,
      updatedAt: new Date().toISOString()
    }));
    return safe;
  }

  async function getMcpServerConfig(serverId) {
    const record = await readJson(mcpConfigPath(serverId));
    return record?.config ?? null;
  }

  async function listMcpServerConfigs() {
    await ensure();
    const files = await readdir(mcpDir);
    const configs = [];
    for (const name of files.filter((value) => value.endsWith('.json'))) {
      const record = await readJson(path.join(mcpDir, name));
      if (record?.config) configs.push(record.config);
    }
    return configs;
  }

  async function deleteMcpServerConfig(serverId) {
    const target = mcpConfigPath(serverId);
    const { unlink } = await import('node:fs/promises');
    try {
      await unlink(target);
      return true;
    } catch (error) {
      if (error?.code === 'ENOENT') return false;
      throw error;
    }
  }

  async function loadHistory(agentId) {
    assertId(agentId, AGENT_ID, 'agent ID');
    const record = await readJson(agentPath(agentId, 'history'), { items: [] });
    if (!Array.isArray(record.items)) throw new AgentStoreError('STORE_CORRUPT', 'Agent history must be an array');
    return record.items;
  }

  async function appendHistory(agentId, items) {
    assertId(agentId, AGENT_ID, 'agent ID');
    if (!Array.isArray(items)) throw new TypeError('History append must be an array');
    return serialized(agentPath(agentId, 'history'), async () => {
      const existing = await loadHistory(agentId);
      const next = pruneOldImages([...existing, ...items]).slice(-maxHistoryMessages);
      await atomicWrite(agentPath(agentId, 'history'), { items: next, updatedAt: new Date().toISOString() });
      return next.length;
    });
  }

  async function createTask(task) {
    const target = taskPath(task.agentId, task.taskId);
    await ensure();
    const dir = path.dirname(target);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    assertId(task.agentId, AGENT_ID, 'agent ID');
    assertId(task.taskId, TASK_ID, 'task ID');
    const startedAt = task.startedAt ?? new Date().toISOString();
    let parentTask = null;
    if (task.parentTask !== undefined && task.parentTask !== null) {
      assertId(task.parentTask.agentId, AGENT_ID, 'parent agent ID');
      assertId(task.parentTask.taskId, TASK_ID, 'parent task ID');
      parentTask = { agentId: task.parentTask.agentId, taskId: task.parentTask.taskId };
    }
    const dependencies = task.dependencies ?? [];
    if (!Array.isArray(dependencies) || dependencies.length > 8) {
      throw new AgentStoreError('INVALID_DEPENDENCIES', 'Tasks may have no more than eight dependencies');
    }
    const seenDependencies = new Set();
    const safeDependencies = dependencies.map((entry) => {
      assertId(entry?.agentId, AGENT_ID, 'dependency agent ID');
      assertId(entry?.taskId, TASK_ID, 'dependency task ID');
      const key = entry.agentId + ':' + entry.taskId;
      if (seenDependencies.has(key)) throw new AgentStoreError('INVALID_DEPENDENCIES', 'A task dependency cannot be repeated');
      seenDependencies.add(key);
      return { agentId: entry.agentId, taskId: entry.taskId };
    });
    const attempt = task.attempt ?? 1;
    const maxAttempts = task.maxAttempts ?? 1;
    if (!Number.isInteger(attempt) || attempt < 1 || attempt > 2 ||
        !Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 2 || attempt > maxAttempts) {
      throw new AgentStoreError('INVALID_ATTEMPT', 'Task attempts must be bounded to 1-2');
    }
    const record = {
      agentId: task.agentId,
      taskId: task.taskId,
      input: String(task.input ?? '').slice(0, 20_000),
      status: task.status ?? 'running',
      toolCalls: 0,
      startedAt,
      heartbeatAt: task.heartbeatAt ?? startedAt,
      assignedRole: typeof task.assignedRole === 'string' ? task.assignedRole : null,
      parentTask,
      dependencies: safeDependencies,
      attempt,
      maxAttempts,
      autoRecover: task.autoRecover !== false,
      events: []
    };
    try {
      const handle = await open(target, 'wx', 0o600);
      try { await handle.writeFile(JSON.stringify(record), 'utf8'); await handle.sync(); }
      finally { await handle.close(); }
    } catch (error) {
      if (error?.code === 'EEXIST') throw new AgentStoreError('TASK_EXISTS', 'Task ID already exists for this agent');
      throw error;
    }
    return record;
  }

  async function updateTask(agentId, taskId, patch) {
    const target = taskPath(agentId, taskId);
    return serialized(target, async () => {
      const record = await readJson(target);
      if (!record) throw new AgentStoreError('TASK_NOT_FOUND', 'Task does not exist');
      for (const key of ['status', 'output', 'error', 'toolCalls', 'finishedAt', 'heartbeatAt']) {
        if (Object.hasOwn(patch, key)) record[key] = patch[key];
      }
      if (patch.event) {
        record.events.push(redactSecrets(patch.event));
        if (record.events.length > 200) record.events = record.events.slice(-200);
      }
      record.updatedAt = new Date().toISOString();
      await atomicWrite(target, record);
      return record;
    });
  }

  async function getTask(agentId, taskId) {
    return readJson(taskPath(agentId, taskId));
  }

  async function listTasks(agentId) {
    assertId(agentId, AGENT_ID, 'agent ID');
    const dir = path.join(tasksDir, agentId);
    let files = [];
    try { files = await readdir(dir); } catch (error) { if (error?.code !== 'ENOENT') throw error; }
    const rows = [];
    for (const file of files.filter((name) => name.endsWith('.json'))) {
      const record = await readJson(path.join(dir, file));
      if (record) rows.push(record);
    }
    return rows.sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)));
  }

  async function listAllTasks(options = {}) {
    const limit = options.limit ?? 200;
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000) {
      throw new AgentStoreError('INVALID_LIMIT', 'Task listing limit must be from 1 to 1000');
    }
    await ensure();
    let agents = [];
    try { agents = await readdir(tasksDir, { withFileTypes: true }); }
    catch (error) { if (error?.code !== 'ENOENT') throw error; }
    const rows = [];
    for (const entry of agents) {
      if (!entry.isDirectory() || !AGENT_ID.test(entry.name)) continue;
      rows.push(...await listTasks(entry.name));
    }
    return rows.sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt))).slice(0, limit);
  }

  return { root, saveAgentConfig, getAgentConfig, listAgents, saveMcpServerConfig, getMcpServerConfig, listMcpServerConfigs, deleteMcpServerConfig, loadHistory, appendHistory, createTask, updateTask, getTask, listTasks, listAllTasks };
}
