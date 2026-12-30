import test from 'node:test';
import assert from 'node:assert/strict';
import { createToolRegistry } from '../../tool-system/src/registry.mjs';
import { createMcpSupervisor } from '../src/supervisor.mjs';
import { createMcpRegistryBridge, createRegistryMcpAuthorizer } from '../src/registry-bridge.mjs';

function config() {
  return {
    id: 'runtime-server',
    name: 'Runtime test server',
    transport: 'streamable-http',
    remote: { url: 'https://mcp.example.test/mcp', auth: { mode: 'none' } },
    agentAccess: {
      'agent-runtime': {
        tools: ['read_status', 'erase'],
        resources: [],
        prompts: [],
        resourceTemplates: [],
        toolPolicies: {
          read_status: { level: 'read-only', scopes: ['mcp:read'], requiresApproval: false },
          erase: { level: 'sensitive-operation', scopes: ['mcp:delete'], requiresApproval: true }
        }
      }
    }
  };
}

function fakeFactory() {
  let calls = 0;
  const client = {
    connect: async () => {},
    close: async () => {},
    listTools: async () => ({
      tools: [
        { name: 'read_status', description: 'Read a status value', inputSchema: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'], additionalProperties: false } },
        { name: 'erase', description: 'Erase a record', inputSchema: { type: 'object', properties: { recordId: { type: 'string' } }, required: ['recordId'], additionalProperties: false } }
      ]
    }),
    listResources: async () => ({ resources: [] }),
    listResourceTemplates: async () => ({ resourceTemplates: [] }),
    listPrompts: async () => ({ prompts: [] }),
    callTool: async ({name,arguments:args}) => {
      calls++;
      return { content: [{ type: 'text', text: name + ':' + JSON.stringify(args) }] };
    }
  };
  return { client, connected: true, getCalls: () => calls };
}

test('MCP tool calls flow through registry discovery, schema validation, assignment and authorization proof', async () => {
  const approvalRequests = [];
  const registry = createToolRegistry({
    requestApproval: async (request) => {
      approvalRequests.push(request);
      return { approved: true, inputDigest: request.inputDigest };
    }
  });
  const fake = fakeFactory();
  const supervisor = createMcpSupervisor({
    connectorFactory: async () => fake,
    allowedRemoteHosts: ['mcp.example.test'],
    authorizeTool: createRegistryMcpAuthorizer(registry)
  });
  supervisor.addServer(config());
  const bridge = createMcpRegistryBridge({ registry, supervisor });
  const synced = await bridge.connectAndSync('runtime-server', 'agent-runtime');

  assert.equal(synced.registered.length, 2);
  const tools = registry.discover('agent-runtime');
  assert.equal(tools.length, 2);
  const read = tools.find((tool) => tool.name.includes('read_status'));
  const erase = tools.find((tool) => tool.name.includes('erase'));

  const result = await registry.invoke({
    toolId: read.id,
    version: read.version,
    agentId: 'agent-runtime',
    taskId: 'task-mcp-1',
    input: { key: 'uptime' }
  });
  assert.equal(result.ok, true);
  assert.equal(result.data.content[0].text, 'read_status:{"key":"uptime"}');
  assert.equal(fake.getCalls(), 1);
  assert.equal(approvalRequests.length, 0);

  const sensitive = await registry.invoke({
    toolId: erase.id,
    version: erase.version,
    agentId: 'agent-runtime',
    taskId: 'task-mcp-2',
    input: { recordId: 'record-1' }
  });
  assert.equal(sensitive.ok, true);
  assert.equal(fake.getCalls(), 2);
  assert.equal(approvalRequests.length, 1);
  assert.equal(approvalRequests[0].toolId, erase.id);
});

test('direct MCP invocation without a registry-issued context is denied', async () => {
  const registry = createToolRegistry();
  const fake = fakeFactory();
  const supervisor = createMcpSupervisor({
    connectorFactory: async () => fake,
    allowedRemoteHosts: ['mcp.example.test'],
    authorizeTool: createRegistryMcpAuthorizer(registry)
  });
  supervisor.addServer(config());
  await supervisor.connect('runtime-server', 'agent-runtime');
  await assert.rejects(
    () => supervisor.invokeTool('runtime-server', 'agent-runtime', 'read_status', { key: 'uptime' }),
    { code: 'MCP_TOOL_UNAUTHORIZED' }
  );
  assert.equal(fake.getCalls(), 0);
});

test('MCP server schemas using unsupported composition keywords are not exposed to agents', async () => {
  const registry = createToolRegistry();
  const fake = fakeFactory();
  fake.client.listTools = async () => ({
    tools: [
      { name: 'safe', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
      { name: 'complex', inputSchema: { type: 'object', anyOf: [{ type: 'object' }, { type: 'null' }] } }
    ]
  });
  const supervisor = createMcpSupervisor({
    connectorFactory: async () => fake,
    allowedRemoteHosts: ['mcp.example.test'],
    authorizeTool: createRegistryMcpAuthorizer(registry)
  });
  supervisor.addServer({
    ...config(),
    agentAccess: { 'agent-runtime': { tools: ['safe', 'complex'], resources: [], prompts: [], resourceTemplates: [] } }
  });
  const bridge = createMcpRegistryBridge({ registry, supervisor });
  const synced = await bridge.connectAndSync('runtime-server', 'agent-runtime');
  assert.equal(synced.registered.length, 1);
  assert.equal(synced.unsupported.length, 1);
  assert.equal(registry.discover('agent-runtime').length, 1);
});
