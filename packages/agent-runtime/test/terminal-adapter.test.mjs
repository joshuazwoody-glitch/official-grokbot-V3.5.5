import test from 'node:test';
import assert from 'node:assert/strict';
import { createToolRegistry } from '../../tool-system/src/registry.mjs';
import { createTerminalRegistryAdapter } from '../src/terminal-adapter.mjs';

const TOKEN = 'terminal-adapter-test-token-at-least-32-characters';
const COMMAND_ID = '10000000-0000-4000-8000-000000000001';

function setup(options = {}) {
  const calls = [];
  const desktops = [];
  const registry = createToolRegistry();
  const desktopAdapter = {
    ensureDesktop: async (agentId) => {
      desktops.push(agentId);
      return { id: 'desktop-' + agentId, agentId, status: 'running' };
    }
  };
  const adapter = createTerminalRegistryAdapter({
    registry, desktopAdapter, token: TOKEN,
    randomUUID: () => COMMAND_ID,
    fetchImpl: async (url, init = {}) => {
      calls.push({
        url: String(url), method: init.method,
        agent: init.headers?.['x-grokbot-agent'],
        token: init.headers?.authorization,
        body: init.body ? JSON.parse(init.body) : null
      });
      const body = calls.at(-1).body;
      const result = body.operation === 'start'
        ? { ok: true, commandId: body.commandId, status: 'queued' }
        : body.operation === 'poll'
          ? { ok: true, commandId: body.commandId, status: 'completed', stdout: 'done', stderr: '', exitCode: 0 }
          : { ok: true, commandId: body.commandId, status: 'cancellation_requested' };
      return new Response(JSON.stringify(result), { status: 200, headers: { 'content-type': 'application/json' } });
    },
    ...options
  });
  return { adapter, registry, calls, desktops };
}

test('terminal tools are default-deny and require the separate terminal execution opt-in', () => {
  const { adapter, registry } = setup();
  adapter.assignAgent('agent-none');
  adapter.assignAgent('agent-dev', { allowTerminalExecution: true });
  assert.deepEqual(registry.discover('agent-none').map((tool) => tool.id), []);
  assert.deepEqual(registry.discover('agent-dev').map((tool) => tool.id).sort(), [
    'terminal.cancel', 'terminal.poll', 'terminal.start'
  ]);
});

test('start, poll and cancel route only through the agent-owned desktop with bounded inputs', async () => {
  const { adapter, registry, calls, desktops } = setup();
  adapter.assignAgent('agent-dev', { allowTerminalExecution: true });
  const started = await registry.invoke({
    toolId: 'terminal.start', version: '1.0.0', agentId: 'agent-dev',
    input: { command: 'npm test', cwd: 'apps/api', timeoutMs: 30000, maxOutputBytes: 8192 }
  });
  assert.equal(started.ok, true);
  assert.equal(started.data.commandId, COMMAND_ID);
  assert.deepEqual(calls[0].body, {
    operation: 'start', commandId: COMMAND_ID, command: 'npm test',
    cwd: 'apps/api', timeoutMs: 30000, maxOutputBytes: 8192
  });

  const polled = await registry.invoke({
    toolId: 'terminal.poll', version: '1.0.0', agentId: 'agent-dev',
    input: { commandId: COMMAND_ID }
  });
  assert.equal(polled.data.stdout, 'done');
  const cancelled = await registry.invoke({
    toolId: 'terminal.cancel', version: '1.0.0', agentId: 'agent-dev',
    input: { commandId: COMMAND_ID }
  });
  assert.equal(cancelled.data.status, 'cancellation_requested');
  assert.equal(calls.length, 3);
  assert.ok(calls.every((call) => call.url.endsWith('/desktops/desktop-agent-dev/terminal')));
  assert.ok(calls.every((call) => call.agent === 'agent-dev'));
  assert.ok(calls.every((call) => call.token === 'Bearer ' + TOKEN));
  assert.deepEqual(desktops, ['agent-dev', 'agent-dev', 'agent-dev']);
});

test('unassigned commands and unsafe workspace paths are rejected before manager requests', async () => {
  const { adapter, registry, calls } = setup();
  adapter.assignAgent('agent-dev');
  const denied = await registry.invoke({
    toolId: 'terminal.start', version: '1.0.0', agentId: 'agent-dev',
    input: { command: 'id' }
  });
  assert.equal(denied.ok, false);
  assert.equal(denied.error.code, 'TOOL_UNAUTHORIZED');
  adapter.assignAgent('agent-other', { allowTerminalExecution: true });
  const traversal = await registry.invoke({
    toolId: 'terminal.start', version: '1.0.0', agentId: 'agent-other',
    input: { command: 'cat /etc/passwd', cwd: '../outside' }
  });
  assert.equal(traversal.ok, false);
  const dotSegment = await registry.invoke({
    toolId: 'terminal.start', version: '1.0.0', agentId: 'agent-other',
    input: { command: 'pwd', cwd: 'subdir/./nested' }
  });
  assert.equal(dotSegment.ok, false);
  assert.equal(calls.length, 0);
});

test('invalid command sizes and timeouts are rejected before desktop execution', async () => {
  const { adapter, registry, calls, desktops } = setup();
  adapter.assignAgent('agent-dev', { allowTerminalExecution: true });
  const tooLong = await registry.invoke({
    toolId: 'terminal.start', version: '1.0.0', agentId: 'agent-dev',
    input: { command: 'x'.repeat(8193) }
  });
  const badTimeout = await registry.invoke({
    toolId: 'terminal.start', version: '1.0.0', agentId: 'agent-dev',
    input: { command: 'sleep 5', timeoutMs: 999999 }
  });
  assert.equal(tooLong.ok, false);
  assert.equal(badTimeout.ok, false);
  assert.equal(calls.length, 0);
  assert.equal(desktops.length, 0);
});

test('manager URLs must be loopback-only', () => {
  const registry = createToolRegistry();
  const desktopAdapter = { ensureDesktop: async () => ({ id: 'desktop', agentId: 'agent-a' }) };
  assert.throws(() => createTerminalRegistryAdapter({
    registry, desktopAdapter, token: TOKEN, managerUrl: 'http://192.0.2.10:8890'
  }), /loopback/);
});
