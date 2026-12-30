import test from 'node:test';
import assert from 'node:assert/strict';
import { createToolRegistry, ToolError } from '../src/registry.mjs';

const echoDescriptor = {
  id: 'core.echo',
  name: 'Echo',
  description: 'Return a message unchanged',
  version: '1.0.0',
  inputSchema: {
    type: 'object',
    properties: { message: { type: 'string', minLength: 1, maxLength: 100 } },
    required: ['message'],
    additionalProperties: false
  },
  outputSchema: { type: 'object', properties: { message: { type: 'string' } }, required: ['message'], additionalProperties: false },
  permissions: { level: 'read-only', scopes: ['task:read'] },
  supportedAgents: ['*'],
  execution: { environment: 'control-plane', timeoutMs: 1000, maxInputBytes: 1024, maxOutputBytes: 1024, maxConcurrent: 2, retryPolicy: 'never', maxRetries: 0 },
  security: { classification: 'internal', requiresApproval: false, redactFields: [] }
};

function setup(extra = {}) {
  const registry = createToolRegistry(extra);
  registry.register({ descriptor: echoDescriptor, execute: async (input) => ({ message: input.message }) });
  registry.setAgentPolicy('agent-a', {
    toolIds: ['core.echo'],
    scopes: ['task:read'],
    maxPermissionLevel: 'read-only'
  });
  registry.setAgentPolicy('agent-b', {
    toolIds: [],
    scopes: [],
    maxPermissionLevel: 'read-only'
  });
  return registry;
}

test('agents dynamically discover only explicitly assigned healthy tools', () => {
  const registry = setup();
  assert.equal(registry.discover('agent-a').length, 1);
  assert.equal(registry.discover('agent-b').length, 0);
  assert.equal(registry.discover('unknown-agent').length, 0);
  registry.setHealth('core.echo', '1.0.0', 'unhealthy');
  assert.equal(registry.discover('agent-a').length, 0);
});

test('valid tool invocation returns a structured result and reliability metrics', async () => {
  const audit = [];
  const stored = [];
  const registry = setup({
    onAudit: async (event) => audit.push(event),
    onResult: async (result) => stored.push(result)
  });
  const result = await registry.invoke({
    toolId: 'core.echo', version: '1.0.0',
    agentId: 'agent-a', taskId: 'task-1',
    input: { message: 'hello' }
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.data, { message: 'hello' });
  assert.equal(result.metadata.attempts, 1);
  assert.equal(audit.length, 1);
  assert.equal(audit[0].taskId, 'task-1');
  assert.equal(stored.length, 1);
  assert.equal(registry.reliability('core.echo', '1.0.0').successes, 1);
});

test('invalid inputs are rejected before execution', async () => {
  let called = false;
  const registry = createToolRegistry();
  registry.register({ descriptor: echoDescriptor, execute: async () => { called = true; return { message: 'x' }; } });
  registry.setAgentPolicy('agent-a', { toolIds: ['core.echo'], scopes: ['task:read'], maxPermissionLevel: 'read-only' });
  const result = await registry.invoke({
    toolId: 'core.echo', version: '1.0.0', agentId: 'agent-a',
    input: { message: 5 }
  });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'INVALID_INPUT');
  assert.equal(called, false);
});

test('unassigned agents cannot invoke a tool even when they know its ID', async () => {
  const registry = setup();
  const result = await registry.invoke({
    toolId: 'core.echo', version: '1.0.0', agentId: 'agent-b',
    input: { message: 'do not run' }
  });
  assert.equal(result.error.code, 'TOOL_UNAUTHORIZED');
});

test('sensitive external tools require approval bound to the exact input digest', async () => {
  let review;
  const registry = createToolRegistry({
    requestApproval: async (request) => {
      review = request;
      assert.equal(request.inputForReview.password, '[REDACTED]');
      return { approved: true, inputDigest: request.inputDigest };
    }
  });
  const descriptor = {
    ...echoDescriptor,
    id: 'app.send-message',
    name: 'Send message',
    permissions: { level: 'external-communication', scopes: ['messages:send'] },
    security: { classification: 'sensitive', requiresApproval: true, redactFields: ['password'] },
    inputSchema: {
      type: 'object',
      properties: { message: { type: 'string' }, password: { type: 'string' } },
      required: ['message', 'password'], additionalProperties: false
    }
  };
  registry.register({ descriptor, execute: async (input) => ({ message: input.message }) });
  registry.setAgentPolicy('agent-a', {
    toolIds: ['app.send-message'], scopes: ['messages:send'],
    maxPermissionLevel: 'external-communication'
  });
  const input = { message: 'hi', password: 'not-for-audit' };
  const result = await registry.invoke({ toolId: descriptor.id, version: descriptor.version, agentId: 'agent-a', input });
  assert.equal(result.ok, true);
  assert.equal(review.inputDigest, result.metadata.inputDigest);
});

test('approval is denied when it does not bind to the exact arguments', async () => {
  const registry = createToolRegistry({ requestApproval: async () => ({ approved: true, inputDigest: 'wrong-digest' }) });
  const descriptor = {
    ...echoDescriptor,
    id: 'app.publish',
    name: 'Publish',
    permissions: { level: 'external-communication', scopes: ['publish'] }
  };
  registry.register({ descriptor, execute: async () => ({ message: 'published' }) });
  registry.setAgentPolicy('agent-a', {
    toolIds: ['app.publish'], scopes: ['publish'],
    maxPermissionLevel: 'external-communication'
  });
  const result = await registry.invoke({
    toolId: 'app.publish', version: '1.0.0', agentId: 'agent-a',
    input: { message: 'hello' }
  });
  assert.equal(result.error.code, 'TOOL_APPROVAL_DENIED');
});

test('tool deadlines abort a running executor and return a timeout error', async () => {
  const registry = createToolRegistry();
  const descriptor = {
    ...echoDescriptor,
    id: 'core.long',
    name: 'Long task',
    execution: { ...echoDescriptor.execution, timeoutMs: 20 }
  };
  registry.register({
    descriptor,
    execute: async (_input, context) => new Promise((resolve, reject) => {
      context.signal.addEventListener('abort', () => reject(context.signal.reason), { once: true });
    })
  });
  registry.setAgentPolicy('agent-a', { toolIds: ['core.long'], scopes: ['task:read'], maxPermissionLevel: 'read-only' });
  const result = await registry.invoke({ toolId: 'core.long', version: '1.0.0', agentId: 'agent-a', input: { message: 'wait' } });
  assert.equal(result.error.code, 'TOOL_TIMEOUT');
});

test('caller cancellation is propagated to the executor', async () => {
  const registry = createToolRegistry();
  const descriptor = { ...echoDescriptor, id: 'core.cancel' };
  registry.register({
    descriptor,
    execute: async (_input, context) => new Promise((resolve, reject) => {
      context.signal.addEventListener('abort', () => reject(context.signal.reason), { once: true });
    })
  });
  registry.setAgentPolicy('agent-a', { toolIds: ['core.cancel'], scopes: ['task:read'], maxPermissionLevel: 'read-only' });
  const controller = new AbortController();
  const invocation = registry.invoke({
    toolId: 'core.cancel', version: '1.0.0', agentId: 'agent-a',
    input: { message: 'cancel me' }, signal: controller.signal
  });
  setTimeout(() => controller.abort(), 10);
  const result = await invocation;
  assert.equal(result.error.code, 'TOOL_CANCELLED');
});

test('safe idempotent tools retry only retryable failures', async () => {
  const registry = createToolRegistry();
  const descriptor = {
    ...echoDescriptor,
    id: 'core.retry',
    execution: { ...echoDescriptor.execution, retryPolicy: 'safe-idempotent', maxRetries: 2 }
  };
  let calls = 0;
  registry.register({
    descriptor,
    execute: async (input) => {
      calls++;
      if (calls === 1) throw new ToolError('TEMPORARY_FAILURE', 'temporary issue', { retryable: true });
      return { message: input.message };
    }
  });
  registry.setAgentPolicy('agent-a', { toolIds: ['core.retry'], scopes: ['task:read'], maxPermissionLevel: 'read-only' });
  const result = await registry.invoke({ toolId: 'core.retry', version: '1.0.0', agentId: 'agent-a', input: { message: 'retry' } });
  assert.equal(result.ok, true);
  assert.equal(result.metadata.attempts, 2);
  assert.equal(calls, 2);
});

test('idempotency-key-required tools reject missing keys and receive supplied keys', async () => {
  const registry = createToolRegistry();
  const descriptor = {
    ...echoDescriptor,
    id: 'db.upsert',
    execution: { ...echoDescriptor.execution, retryPolicy: 'idempotency-key-required', maxRetries: 1 }
  };
  let seenKey;
  registry.register({
    descriptor,
    execute: async (input, context) => {
      seenKey = context.idempotencyKey;
      return { message: input.message };
    }
  });
  registry.setAgentPolicy('agent-a', { toolIds: ['db.upsert'], scopes: ['task:read'], maxPermissionLevel: 'read-only' });
  const missing = await registry.invoke({ toolId: 'db.upsert', version: '1.0.0', agentId: 'agent-a', input: { message: 'x' } });
  assert.equal(missing.error.code, 'IDEMPOTENCY_KEY_REQUIRED');
  const valid = await registry.invoke({
    toolId: 'db.upsert', version: '1.0.0', agentId: 'agent-a',
    idempotencyKey: 'request-key-0001', input: { message: 'x' }
  });
  assert.equal(valid.ok, true);
  assert.equal(seenKey, 'request-key-0001');
});

test('tool execution errors are returned as structured error envelopes', async () => {
  const registry = createToolRegistry();
  registry.register({
    descriptor: echoDescriptor,
    execute: async () => { throw new ToolError('UPSTREAM_UNAVAILABLE', 'provider is offline'); }
  });
  registry.setAgentPolicy('agent-a', { toolIds: ['core.echo'], scopes: ['task:read'], maxPermissionLevel: 'read-only' });
  const result = await registry.invoke({ toolId: 'core.echo', version: '1.0.0', agentId: 'agent-a', input: { message: 'x' } });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'UPSTREAM_UNAVAILABLE');
});

test('a rejected concurrent call cannot release another invocation active slot', async () => {
  const registry = createToolRegistry();
  const descriptor = {
    ...echoDescriptor,
    id: 'core.serial',
    execution: { ...echoDescriptor.execution, maxConcurrent: 1, timeoutMs: 2000 }
  };
  let release;
  let signalStarted;
  const started = new Promise((resolve) => { signalStarted = resolve; });
  registry.register({
    descriptor,
    execute: async (input) => {
      signalStarted();
      return new Promise((resolve) => { release = () => resolve({ message: input.message }); });
    }
  });
  registry.setAgentPolicy('agent-a', { toolIds: ['core.serial'], scopes: ['task:read'], maxPermissionLevel: 'read-only' });

  const request = { toolId: 'core.serial', version: '1.0.0', agentId: 'agent-a', input: { message: 'first' } };
  const first = registry.invoke(request);
  await started;
  const second = await registry.invoke({ ...request, input: { message: 'second' } });
  assert.equal(second.error.code, 'TOOL_BUSY');

  const third = await registry.invoke({ ...request, input: { message: 'third' } });
  assert.equal(third.error.code, 'TOOL_BUSY');
  release();
  assert.equal((await first).ok, true);
});

test('sensitive and restricted classifications require explicit approval even for read-level tools', async () => {
  let approvalCalls = 0;
  const registry = createToolRegistry({
    requestApproval: async (request) => {
      approvalCalls++;
      return { approved: true, inputDigest: request.inputDigest };
    }
  });
  const descriptor = {
    ...echoDescriptor,
    id: 'data.read-sensitive',
    security: { classification: 'restricted', requiresApproval: false, redactFields: [] }
  };
  registry.register({ descriptor, execute: async (input) => ({ message: input.message }) });
  registry.setAgentPolicy('agent-a', { toolIds: [descriptor.id], scopes: ['task:read'], maxPermissionLevel: 'read-only' });
  const result = await registry.invoke({
    toolId: descriptor.id, version: '1.0.0', agentId: 'agent-a',
    input: { message: 'protected data' }
  });
  assert.equal(result.ok, true);
  assert.equal(approvalCalls, 1);
});

test('pre-cancelled executions are rejected before the executor runs', async () => {
  let called = false;
  const registry = createToolRegistry();
  const descriptor = { ...echoDescriptor, id: 'core.pre-cancelled' };
  registry.register({
    descriptor,
    execute: async (input) => { called = true; return { message: input.message }; }
  });
  registry.setAgentPolicy('agent-a', { toolIds: [descriptor.id], scopes: ['task:read'], maxPermissionLevel: 'read-only' });
  const controller = new AbortController();
  controller.abort();
  const result = await registry.invoke({
    toolId: descriptor.id, version: '1.0.0', agentId: 'agent-a',
    input: { message: 'do not run' }, signal: controller.signal
  });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'TOOL_CANCELLED');
  assert.equal(called, false);
});

test('tool categories default to custom and reliability reports latency percentiles', async () => {
  const registry = setup();
  const discovered = registry.discover('agent-a');
  assert.equal(discovered[0].category, 'custom');
  await registry.invoke({
    toolId: 'core.echo', version: '1.0.0', agentId: 'agent-a',
    input: { message: 'measure' }
  });
  const metrics = registry.reliability('core.echo', '1.0.0');
  assert.equal(typeof metrics.p50DurationMs, 'number');
  assert.equal(typeof metrics.p95DurationMs, 'number');
});

test('tool grants can be replaced and revoked without leaving elevated permissions active', async () => {
  const registry = createToolRegistry();
  const read = { ...echoDescriptor, id: 'core.read' };
  const admin = {
    ...echoDescriptor,
    id: 'admin.erase',
    permissions: { level: 'sensitive-operation', scopes: ['records:erase'] },
    security: { classification: 'sensitive', requiresApproval: false, redactFields: [] }
  };
  registry.register({ descriptor: read, execute: async (input) => ({ message: input.message }) });
  registry.register({ descriptor: admin, execute: async (input) => ({ message: input.message }) });
  registry.assignAgentTool('agent-a', 'core.read', { scopes: ['task:read'], maxPermissionLevel: 'read-only' });
  registry.assignAgentTool('agent-a', 'admin.erase', { scopes: ['records:erase'], maxPermissionLevel: 'administrative-operation' });
  assert.equal(registry.discover('agent-a').length, 2);

  registry.assignAgentTool('agent-a', 'admin.erase', { scopes: ['records:erase'], maxPermissionLevel: 'read-only' });
  assert.deepEqual(registry.discover('agent-a').map((tool) => tool.id), ['core.read']);
  const denied = await registry.invoke({
    toolId: 'admin.erase', version: '1.0.0', agentId: 'agent-a', input: { message: 'x' }
  });
  assert.equal(denied.error.code, 'PERMISSION_DENIED');

  registry.revokeAgentTool('agent-a', 'admin.erase');
  const noGrant = await registry.invoke({
    toolId: 'admin.erase', version: '1.0.0', agentId: 'agent-a', input: { message: 'x' }
  });
  assert.equal(noGrant.error.code, 'TOOL_UNAUTHORIZED');
});
