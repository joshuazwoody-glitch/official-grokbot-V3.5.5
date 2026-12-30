import { createHash, randomUUID } from 'node:crypto';

export const PERMISSION_LEVELS = Object.freeze({
  'read-only': 0,
  'normal-execution': 1,
  'external-communication': 2,
  'sensitive-operation': 3,
  'administrative-operation': 4
});

const ENVIRONMENTS = new Set(['control-plane', 'desktop', 'worker', 'connector', 'mcp']);
const RETRY_POLICIES = new Set(['never', 'safe-idempotent', 'idempotency-key-required']);
const CLASSIFICATIONS = new Set(['public', 'internal', 'sensitive', 'restricted']);
const CATEGORIES = new Set(['computer', 'browser', 'development', 'filesystem', 'web-research', 'integration', 'productivity', 'ai', 'custom']);
const HEALTH_STATES = new Set(['healthy', 'degraded', 'unhealthy']);
const SCHEMA_KEYS = new Set([
  'type', 'properties', 'required', 'additionalProperties', 'items',
  'enum', 'minLength', 'maxLength', 'minimum', 'maximum',
  'minItems', 'maxItems', 'description'
]);

export class ToolError extends Error {
  constructor(code, message, options = {}) {
    super(message);
    this.name = 'ToolError';
    this.code = code;
    this.retryable = options.retryable === true;
  }
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function jsonBytes(value) {
  const json = JSON.stringify(value);
  if (json === undefined) throw new ToolError('INVALID_JSON', 'Value cannot be represented as JSON');
  return Buffer.byteLength(json, 'utf8');
}

function digest(value) {
  try {
    return createHash('sha256').update(JSON.stringify(value)).digest('hex');
  } catch {
    return 'unavailable';
  }
}

function assertSchema(schema, path) {
  if (!isObject(schema) || typeof schema.type !== 'string') {
    throw new TypeError(path + ' must be a JSON Schema object with a type');
  }
  for (const key of Object.keys(schema)) {
    if (!SCHEMA_KEYS.has(key)) throw new TypeError(path + ' uses unsupported JSON Schema keyword: ' + key);
  }
  const types = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null']);
  if (!types.has(schema.type)) throw new TypeError(path + ' has unsupported schema type: ' + schema.type);
  if (schema.type === 'object') {
    if (schema.properties !== undefined && !isObject(schema.properties)) {
      throw new TypeError(path + '.properties must be an object');
    }
    if (schema.required !== undefined &&
        (!Array.isArray(schema.required) || schema.required.some((x) => typeof x !== 'string'))) {
      throw new TypeError(path + '.required must be an array of strings');
    }
    if (schema.additionalProperties !== undefined && typeof schema.additionalProperties !== 'boolean') {
      throw new TypeError(path + '.additionalProperties must be boolean');
    }
    for (const [key, child] of Object.entries(schema.properties ?? {})) {
      assertSchema(child, path + '.properties.' + key);
    }
  }
  if (schema.type === 'array' && schema.items !== undefined) assertSchema(schema.items, path + '.items');
  for (const key of ['minLength', 'maxLength', 'minimum', 'maximum', 'minItems', 'maxItems']) {
    if (schema[key] !== undefined && (typeof schema[key] !== 'number' || !Number.isFinite(schema[key]))) {
      throw new TypeError(path + '.' + key + ' must be a finite number');
    }
  }
  if (schema.enum !== undefined && !Array.isArray(schema.enum)) {
    throw new TypeError(path + '.enum must be an array');
  }
}

export function validateJsonSchema(schema, value, path = '$') {
  const errors = [];
  const type = schema.type;
  let validType = true;

  if (type === 'object') validType = isObject(value);
  else if (type === 'array') validType = Array.isArray(value);
  else if (type === 'string') validType = typeof value === 'string';
  else if (type === 'number') validType = typeof value === 'number' && Number.isFinite(value);
  else if (type === 'integer') validType = Number.isSafeInteger(value);
  else if (type === 'boolean') validType = typeof value === 'boolean';
  else if (type === 'null') validType = value === null;

  if (!validType) return [path + ' must be ' + type];

  if (schema.enum && !schema.enum.some((item) => JSON.stringify(item) === JSON.stringify(value))) {
    errors.push(path + ' must match one of the permitted values');
  }
  if (type === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) errors.push(path + ' is too short');
    if (schema.maxLength !== undefined && value.length > schema.maxLength) errors.push(path + ' is too long');
  }
  if (type === 'number' || type === 'integer') {
    if (schema.minimum !== undefined && value < schema.minimum) errors.push(path + ' is below the minimum');
    if (schema.maximum !== undefined && value > schema.maximum) errors.push(path + ' is above the maximum');
  }
  if (type === 'array') {
    if (schema.minItems !== undefined && value.length < schema.minItems) errors.push(path + ' has too few items');
    if (schema.maxItems !== undefined && value.length > schema.maxItems) errors.push(path + ' has too many items');
    if (schema.items) value.forEach((item, index) => errors.push(...validateJsonSchema(schema.items, item, path + '[' + index + ']')));
  }
  if (type === 'object') {
    for (const required of schema.required ?? []) {
      if (!Object.prototype.hasOwnProperty.call(value, required)) errors.push(path + '.' + required + ' is required');
    }
    for (const [key, item] of Object.entries(value)) {
      if (Object.prototype.hasOwnProperty.call(schema.properties ?? {}, key)) {
        errors.push(...validateJsonSchema(schema.properties[key], item, path + '.' + key));
      } else if (schema.additionalProperties === false) {
        errors.push(path + '.' + key + ' is not allowed');
      }
    }
  }
  return errors;
}

function normalizeDescriptor(input) {
  if (!isObject(input)) throw new TypeError('Tool descriptor must be an object');
  const descriptor = structuredClone(input);
  if (typeof descriptor.id !== 'string' || !/^[a-z][a-z0-9._-]{1,127}$/.test(descriptor.id)) {
    throw new TypeError('Tool id must be a stable namespaced identifier');
  }
  if (typeof descriptor.name !== 'string' || !descriptor.name.trim()) throw new TypeError('Tool name is required');
  if (typeof descriptor.description !== 'string' || !descriptor.description.trim()) throw new TypeError('Tool description is required');
  if (typeof descriptor.version !== 'string' || !/^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/.test(descriptor.version)) {
    throw new TypeError('Tool version must be semantic version syntax');
  }
  assertSchema(descriptor.inputSchema, descriptor.id + '.inputSchema');
  assertSchema(descriptor.outputSchema, descriptor.id + '.outputSchema');

  descriptor.permissions ??= {};
  const level = descriptor.permissions.level ?? 'read-only';
  if (!Object.prototype.hasOwnProperty.call(PERMISSION_LEVELS, level)) {
    throw new TypeError('Unknown permission level: ' + level);
  }
  descriptor.permissions = {
    level,
    scopes: Array.isArray(descriptor.permissions.scopes) ? descriptor.permissions.scopes : []
  };
  if (descriptor.permissions.scopes.some((scope) => typeof scope !== 'string')) {
    throw new TypeError('Permission scopes must be strings');
  }

  descriptor.supportedAgents ??= ['*'];
  if (!Array.isArray(descriptor.supportedAgents) || descriptor.supportedAgents.length === 0 ||
      descriptor.supportedAgents.some((x) => typeof x !== 'string')) {
    throw new TypeError('supportedAgents must be a non-empty string array');
  }

  descriptor.execution ??= {};
  const execution = descriptor.execution;
  execution.environment ??= 'control-plane';
  execution.timeoutMs ??= 30_000;
  execution.maxInputBytes ??= 64 * 1024;
  execution.maxOutputBytes ??= 256 * 1024;
  execution.maxConcurrent ??= 1;
  execution.retryPolicy ??= 'never';
  execution.maxRetries ??= 0;
  if (!ENVIRONMENTS.has(execution.environment)) throw new TypeError('Unsupported execution environment');
  if (!Number.isInteger(execution.timeoutMs) || execution.timeoutMs < 1 || execution.timeoutMs > 300_000) {
    throw new TypeError('timeoutMs must be between 1 and 300000');
  }
  for (const key of ['maxInputBytes', 'maxOutputBytes', 'maxConcurrent']) {
    if (!Number.isInteger(execution[key]) || execution[key] < 1) throw new TypeError(key + ' must be a positive integer');
  }
  if (!RETRY_POLICIES.has(execution.retryPolicy)) throw new TypeError('Unknown retry policy');
  if (!Number.isInteger(execution.maxRetries) || execution.maxRetries < 0 || execution.maxRetries > 3) {
    throw new TypeError('maxRetries must be between 0 and 3');
  }
  if (execution.retryPolicy === 'never' && execution.maxRetries !== 0) {
    throw new TypeError('Retry policy never requires maxRetries=0');
  }

  descriptor.security ??= {};
  descriptor.security.classification ??= 'internal';
  descriptor.security.requiresApproval ??= false;
  descriptor.security.redactFields ??= [];
  if (!CLASSIFICATIONS.has(descriptor.security.classification)) throw new TypeError('Unknown security classification');
  if (typeof descriptor.security.requiresApproval !== 'boolean') throw new TypeError('requiresApproval must be boolean');
  if (!Array.isArray(descriptor.security.redactFields) ||
      descriptor.security.redactFields.some((x) => typeof x !== 'string')) {
    throw new TypeError('security.redactFields must be a string array');
  }

  descriptor.category ??= 'custom';
  if (!CATEGORIES.has(descriptor.category)) throw new TypeError('Unknown tool category');
  descriptor.documentation ??= '';
  descriptor.health ??= 'healthy';
  descriptor.enabled ??= true;
  if (!HEALTH_STATES.has(descriptor.health)) throw new TypeError('Unknown health state');
  if (typeof descriptor.enabled !== 'boolean') throw new TypeError('enabled must be boolean');
  return descriptor;
}

function redactInput(value, fieldNames) {
  if (Array.isArray(value)) return value.map((item) => redactInput(item, fieldNames));
  if (!isObject(value)) return value;
  const result = {};
  for (const [key, item] of Object.entries(value)) {
    result[key] = fieldNames.includes(key) ? '[REDACTED]' : redactInput(item, fieldNames);
  }
  return result;
}

function publicError(error) {
  if (error instanceof ToolError) return { code: error.code, message: error.message, retryable: error.retryable };
  return {
    code: 'TOOL_EXECUTION_FAILED',
    message: String(error?.message ?? 'Tool execution failed').slice(0, 1000),
    retryable: error?.retryable === true
  };
}

function errorResult(base, error, attempts, finishedAt) {
  return {
    ...base,
    ok: false,
    error: publicError(error),
    metadata: { ...base.metadata, attempts, finishedAt, durationMs: Date.parse(finishedAt) - Date.parse(base.metadata.startedAt) }
  };
}

async function runWithDeadline(execute, input, context, timeoutMs, externalSignal) {
  const controller = new AbortController();
  let timedOut = false;
  const onExternalAbort = () => controller.abort(new ToolError('TOOL_CANCELLED', 'Tool execution was cancelled'));
  if (externalSignal?.aborted) onExternalAbort();
  else externalSignal?.addEventListener('abort', onExternalAbort, { once: true });

  if (controller.signal.aborted) {
    externalSignal?.removeEventListener('abort', onExternalAbort);
    throw new ToolError('TOOL_CANCELLED', 'Tool execution was cancelled before it started');
  }

  const abortPromise = new Promise((resolve, reject) => {
    if (controller.signal.aborted) reject(controller.signal.reason);
    else controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true });
  });
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new ToolError('TOOL_TIMEOUT', 'Tool exceeded its execution deadline'));
  }, timeoutMs);

  try {
    const operation = Promise.resolve().then(() => execute(structuredClone(input), {
      ...context,
      signal: controller.signal
    }));
    return await Promise.race([operation, abortPromise]);
  } catch (error) {
    if (timedOut) throw new ToolError('TOOL_TIMEOUT', 'Tool exceeded its execution deadline');
    if (externalSignal?.aborted) throw new ToolError('TOOL_CANCELLED', 'Tool execution was cancelled');
    throw error;
  } finally {
    clearTimeout(timer);
    externalSignal?.removeEventListener('abort', onExternalAbort);
  }
}

export function createToolRegistry(options = {}) {
  const tools = new Map();
  const agentPolicies = new Map();
  const active = new Map();
  const metrics = new Map();
  const authorizationContexts = new WeakMap();
  const requestApproval = options.requestApproval;
  const onAudit = options.onAudit ?? (async () => {});
  const onResult = options.onResult ?? (async () => {});

  function keyFor(id, version) {
    return id + '@' + version;
  }

  function register({ descriptor: rawDescriptor, execute }) {
    if (typeof execute !== 'function') throw new TypeError('Tool executor must be a function');
    const descriptor = normalizeDescriptor(rawDescriptor);
    const key = keyFor(descriptor.id, descriptor.version);
    if (tools.has(key)) throw new Error('Tool version is already registered: ' + key);
    tools.set(key, { descriptor, execute });
    metrics.set(key, { calls: 0, successes: 0, failures: 0, timeouts: 0, cancellations: 0, totalDurationMs: 0, recentDurations: [] });
    return structuredClone(descriptor);
  }

  function rebuildPolicy(policy) {
    const toolIds = new Set(policy.baseToolIds);
    const scopes = new Set(policy.baseScopes);
    let maxPermissionLevel = policy.baseMaxPermissionLevel;
    for (const [toolId, grant] of policy.grants) {
      toolIds.add(toolId);
      for (const scope of grant.scopes) scopes.add(scope);
      if (PERMISSION_LEVELS[grant.maxPermissionLevel] > PERMISSION_LEVELS[maxPermissionLevel]) {
        maxPermissionLevel = grant.maxPermissionLevel;
      }
    }
    policy.toolIds = toolIds;
    policy.scopes = scopes;
    policy.maxPermissionLevel = maxPermissionLevel;
  }

  function setAgentPolicy(agentId, policy) {
    if (typeof agentId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/.test(agentId)) {
      throw new TypeError('Invalid agent ID');
    }
    if (!isObject(policy) || !Array.isArray(policy.toolIds) || !Array.isArray(policy.scopes)) {
      throw new TypeError('Agent policy requires explicit toolIds and scopes arrays');
    }
    const maxPermissionLevel = policy.maxPermissionLevel ?? 'read-only';
    if (!Object.hasOwn(PERMISSION_LEVELS, maxPermissionLevel)) {
      throw new TypeError('Unknown maximum permission level');
    }
    if (policy.toolIds.some((x) => typeof x !== 'string') || policy.scopes.some((x) => typeof x !== 'string')) {
      throw new TypeError('Agent policy IDs and scopes must be strings');
    }
    const next = {
      baseToolIds: new Set(policy.toolIds),
      baseScopes: new Set(policy.scopes),
      baseMaxPermissionLevel: maxPermissionLevel,
      grants: new Map(),
      deniedTools: new Set(),
      toolIds: new Set(),
      scopes: new Set(),
      maxPermissionLevel
    };
    rebuildPolicy(next);
    agentPolicies.set(agentId, next);
  }

  function assignAgentTool(agentId, toolId, options = {}) {
    if (typeof agentId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/.test(agentId)) {
      throw new TypeError('Invalid agent ID');
    }
    if (typeof toolId !== 'string' || !toolId.trim()) throw new TypeError('Tool ID is required');
    const scopes = options.scopes ?? [];
    const maxPermissionLevel = options.maxPermissionLevel ?? 'read-only';
    if (!Array.isArray(scopes) || scopes.some((scope) => typeof scope !== 'string')) {
      throw new TypeError('Agent tool scopes must be a string array');
    }
    if (!Object.hasOwn(PERMISSION_LEVELS, maxPermissionLevel)) throw new TypeError('Unknown maximum permission level');
    let policy = agentPolicies.get(agentId);
    if (!policy) {
      policy = {
        baseToolIds: new Set(), baseScopes: new Set(), baseMaxPermissionLevel: 'read-only',
        grants: new Map(), deniedTools: new Set(), toolIds: new Set(), scopes: new Set(),
        maxPermissionLevel: 'read-only'
      };
      agentPolicies.set(agentId, policy);
    }
    policy.deniedTools.delete(toolId);
    policy.grants.set(toolId, { scopes: new Set(scopes), maxPermissionLevel });
    rebuildPolicy(policy);
    return {
      agentId,
      toolIds: [...policy.toolIds],
      scopes: [...policy.scopes],
      maxPermissionLevel: policy.maxPermissionLevel
    };
  }

  function revokeAgentTool(agentId, toolId) {
    const policy = agentPolicies.get(agentId);
    if (!policy) return false;
    policy.grants.delete(toolId);
    policy.baseToolIds.delete(toolId);
    policy.deniedTools.add(toolId);
    rebuildPolicy(policy);
    return true;
  }

  function verifyAuthorizationContext(context, expected = {}) {
    if (!context || (typeof context !== 'object' && typeof context !== 'function')) return false;
    const issued = authorizationContexts.get(context);
    if (!issued) return false;
    return Object.entries(expected).every(([key, value]) => issued[key] === value);
  }

  function setEnabled(id, version, enabled) {
    const tool = tools.get(keyFor(id, version));
    if (!tool) throw new ToolError('TOOL_NOT_FOUND', 'Tool is not registered');
    if (typeof enabled !== 'boolean') throw new TypeError('enabled must be a boolean');
    tool.descriptor.enabled = enabled;
  }

  function setHealth(id, version, health) {
    if (!HEALTH_STATES.has(health)) throw new TypeError('Unknown health state');
    const tool = tools.get(keyFor(id, version));
    if (!tool) throw new ToolError('TOOL_NOT_FOUND', 'Tool is not registered');
    tool.descriptor.health = health;
  }

  function assignmentFor(policy, descriptor, key) {
    if (policy.deniedTools.has(descriptor.id) || policy.deniedTools.has(key)) return null;
    const grant = policy.grants.get(descriptor.id) ?? policy.grants.get(key);
    const baseAssigned = policy.baseToolIds.has('*') ||
      policy.baseToolIds.has(descriptor.id) || policy.baseToolIds.has(key);
    if (!grant && !baseAssigned) return null;
    const scopes = new Set(policy.baseScopes);
    if (grant) for (const scope of grant.scopes) scopes.add(scope);
    return {
      maxPermissionLevel: grant?.maxPermissionLevel ?? policy.baseMaxPermissionLevel,
      scopes
    };
  }

  function discover(agentId) {
    const policy = agentPolicies.get(agentId);
    if (!policy) return [];
    const found = [];
    for (const [key, tool] of tools) {
      const d = tool.descriptor;
      const assignment = assignmentFor(policy, d, key);
      const supported = d.supportedAgents.includes('*') || d.supportedAgents.includes(agentId);
      const enoughPermission = assignment &&
        PERMISSION_LEVELS[d.permissions.level] <= PERMISSION_LEVELS[assignment.maxPermissionLevel];
      const scopes = assignment && d.permissions.scopes.every((scope) => assignment.scopes.has(scope));
      if (assignment && supported && enoughPermission && scopes && d.enabled && d.health !== 'unhealthy') {
        found.push({ ...structuredClone(d), reliability: structuredClone(metrics.get(key)) });
      }
    }
    return found;
  }

  function authorize(agentId, descriptor) {
    const policy = agentPolicies.get(agentId);
    const key = keyFor(descriptor.id, descriptor.version);
    if (!policy) throw new ToolError('TOOL_UNAUTHORIZED', 'Agent has no tool policy');
    const assignment = assignmentFor(policy, descriptor, key);
    if (!assignment) throw new ToolError('TOOL_UNAUTHORIZED', 'Tool is not assigned to this agent');
    if (!descriptor.supportedAgents.includes('*') && !descriptor.supportedAgents.includes(agentId)) {
      throw new ToolError('TOOL_UNAUTHORIZED', 'Tool does not support this agent');
    }
    if (PERMISSION_LEVELS[descriptor.permissions.level] > PERMISSION_LEVELS[assignment.maxPermissionLevel]) {
      throw new ToolError('PERMISSION_DENIED', 'Agent permission level is too low for this tool');
    }
    const missing = descriptor.permissions.scopes.filter((scope) => !assignment.scopes.has(scope));
    if (missing.length) throw new ToolError('PERMISSION_DENIED', 'Missing required tool scopes: ' + missing.join(', '));
  }

  async function invoke(request) {
    const traceId = randomUUID();
    const startedMs = Date.now();
    const startedAt = new Date(startedMs).toISOString();
    const toolId = request?.toolId ?? '';
    const version = request?.version ?? '';
    const inputDigest = digest(request?.input);
    const base = {
      toolId,
      toolVersion: version,
      traceId,
      agentId: request?.agentId ?? null,
      taskId: request?.taskId ?? null,
      metadata: { startedAt, inputDigest, environment: null }
    };
    let tool;
    let attempts = 0;
    let result;
    let activeAcquired = false;

    try {
      if (!isObject(request)) throw new ToolError('INVALID_REQUEST', 'Tool invocation request must be an object');
      tool = tools.get(keyFor(toolId, version));
      if (!tool) throw new ToolError('TOOL_NOT_FOUND', 'Requested tool version is not registered');
      const d = tool.descriptor;
      base.metadata.environment = d.execution.environment;

      if (d.health === 'unhealthy') throw new ToolError('TOOL_UNHEALTHY', 'Tool is marked unhealthy');
      if (!d.enabled) throw new ToolError('TOOL_DISABLED', 'Tool is disabled');
      const size = jsonBytes(request.input);
      if (size > d.execution.maxInputBytes) throw new ToolError('INPUT_TOO_LARGE', 'Tool input exceeds the configured byte limit');
      const inputErrors = validateJsonSchema(d.inputSchema, request.input);
      if (inputErrors.length) throw new ToolError('INVALID_INPUT', inputErrors.join('; '));
      authorize(request.agentId, d);

      const approvalNeeded =
        d.security.requiresApproval ||
        d.security.classification === 'sensitive' ||
        d.security.classification === 'restricted' ||
        PERMISSION_LEVELS[d.permissions.level] >= PERMISSION_LEVELS['external-communication'];
      if (approvalNeeded) {
        if (typeof requestApproval !== 'function') {
          throw new ToolError('TOOL_APPROVAL_REQUIRED', 'This tool requires human approval');
        }
        const decision = await requestApproval({
          agentId: request.agentId,
          taskId: request.taskId ?? null,
          toolId: d.id,
          version: d.version,
          inputDigest,
          inputForReview: redactInput(request.input, d.security.redactFields)
        });
        if (decision?.approved !== true || decision.inputDigest !== inputDigest) {
          throw new ToolError('TOOL_APPROVAL_DENIED', 'Approval was denied, expired, or did not match the exact tool arguments');
        }
      }

      const current = active.get(keyFor(d.id, d.version)) ?? 0;
      if (current >= d.execution.maxConcurrent) throw new ToolError('TOOL_BUSY', 'Tool has reached its concurrency limit');
      active.set(keyFor(d.id, d.version), current + 1);
      activeAcquired = true;

      let data;
      const maxAttempts = d.execution.retryPolicy === 'never' ? 1 : d.execution.maxRetries + 1;
      if (d.execution.retryPolicy === 'idempotency-key-required' &&
          (typeof request.idempotencyKey !== 'string' || request.idempotencyKey.length < 8 || request.idempotencyKey.length > 200)) {
        throw new ToolError('IDEMPOTENCY_KEY_REQUIRED', 'This tool requires a bounded idempotency key');
      }
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        attempts = attempt;
        try {
          const authorizationContext = Object.freeze({ type: 'grokbot-registry-authorization' });
          authorizationContexts.set(authorizationContext, {
            agentId: request.agentId,
            taskId: request.taskId ?? null,
            toolId: d.id,
            toolVersion: d.version,
            inputDigest
          });
          data = await runWithDeadline(tool.execute, request.input, {
            agentId: request.agentId,
            taskId: request.taskId ?? null,
            traceId,
            idempotencyKey: request.idempotencyKey ?? null,
            authorizationContext
          }, d.execution.timeoutMs, request.signal);
          break;
        } catch (error) {
          const canRetry =
            d.execution.retryPolicy !== 'never' &&
            error?.retryable === true &&
            attempt < maxAttempts &&
            !request.signal?.aborted;
          if (!canRetry) throw error;
        }
      }

      const outputErrors = validateJsonSchema(d.outputSchema, data);
      if (outputErrors.length) throw new ToolError('INVALID_TOOL_OUTPUT', outputErrors.join('; '));
      const outputBytes = jsonBytes(data);
      if (outputBytes > d.execution.maxOutputBytes) throw new ToolError('OUTPUT_TOO_LARGE', 'Tool output exceeds the configured byte limit');
      const finishedAt = new Date().toISOString();
      result = {
        ...base,
        ok: true,
        data,
        metadata: {
          ...base.metadata,
          attempts,
          outputBytes,
          finishedAt,
          durationMs: Date.now() - startedMs
        }
      };
    } catch (error) {
      const finishedAt = new Date().toISOString();
      result = errorResult(base, error, attempts, finishedAt);
    } finally {
      if (tool && activeAcquired) {
        const key = keyFor(tool.descriptor.id, tool.descriptor.version);
        active.set(key, Math.max(0, (active.get(key) ?? 1) - 1));
      }
    }

    const metric = tool ? metrics.get(keyFor(tool.descriptor.id, tool.descriptor.version)) : null;
    if (metric) {
      metric.calls++;
      metric.totalDurationMs += result.metadata.durationMs;
      metric.recentDurations.push(result.metadata.durationMs);
      if (metric.recentDurations.length > 100) metric.recentDurations.shift();
      if (result.ok) metric.successes++;
      else {
        metric.failures++;
        if (result.error.code === 'TOOL_TIMEOUT') metric.timeouts++;
        if (result.error.code === 'TOOL_CANCELLED') metric.cancellations++;
      }
    }

    const auditEvent = {
      traceId,
      toolId,
      version,
      agentId: request?.agentId ?? null,
      taskId: request?.taskId ?? null,
      inputDigest,
      ok: result.ok,
      errorCode: result.error?.code ?? null,
      attempts,
      startedAt,
      finishedAt: result.metadata.finishedAt,
      durationMs: result.metadata.durationMs
    };
    try {
      await onAudit(auditEvent);
    } catch {
      result = {
        ...result,
        ok: false,
        data: undefined,
        error: {
          code: 'AUDIT_WRITE_FAILED',
          message: 'The operation result could not be recorded in the audit store; reconcile its side effects before retrying',
          retryable: false,
          sideEffectMayHaveOccurred: result.ok
        }
      };
    }
    try {
      await onResult(structuredClone(result));
    } catch {
      if (result.ok) {
        result = {
          ...result,
          ok: false,
          data: undefined,
          error: {
            code: 'RESULT_PERSISTENCE_FAILED',
            message: 'The operation ran but its result could not be persisted; reconcile before retrying',
            retryable: false,
            sideEffectMayHaveOccurred: true
          }
        };
      }
    }
    return result;
  }

  function reliability(id, version) {
    const value = metrics.get(keyFor(id, version));
    if (!value) return null;
    const snapshot = structuredClone(value);
    const sorted = [...snapshot.recentDurations].sort((a, b) => a - b);
    const percentile = (p) => sorted.length ? sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)] : null;
    snapshot.p50DurationMs = percentile(0.50);
    snapshot.p95DurationMs = percentile(0.95);
    return snapshot;
  }

  return {
    register,
    setAgentPolicy,
    assignAgentTool,
    revokeAgentTool,
    verifyAuthorizationContext,
    setEnabled,
    setHealth,
    discover,
    invoke,
    reliability
  };
}
