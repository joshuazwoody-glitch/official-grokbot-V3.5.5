import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import {
  createMcpSupervisor, McpError, validateMcpServerConfig, resolveAllowedWorkingDirectory,
  createSdkMcpConnectorFactory
} from '../src/supervisor.mjs';

function createFakeFactory() {
  const calls = [];
  const factory = async ({ config, agentId }) => {
    calls.push({ config, agentId });
    const client = {
      connect: async () => {},
      close: async () => {},
      listTools: async () => ({
        tools: [
          { name: 'read_status', description: 'Read service status', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
          { name: 'delete_record', description: 'Delete a record', inputSchema: { type: 'object', properties: {}, additionalProperties: false } }
        ]
      }),
      listResources: async () => ({ resources: [{ uri: 'demo://status', name: 'status' }] }),
      listResourceTemplates: async () => ({ resourceTemplates: [{ uriTemplate: 'demo://records/{id}', name: 'record' }] }),
      listPrompts: async () => ({ prompts: [{ name: 'summarize', description: 'Summarize data' }] }),
      callTool: async ({ name, arguments: args }) => ({ content: [{ type: 'text', text: name + ':' + JSON.stringify(args) }] }),
      readResource: async ({ uri }) => ({ contents: [{ uri, text: 'ok' }] }),
      getPrompt: async ({ name, arguments: args }) => ({ messages: [{ role: 'user', content: { type: 'text', text: name + ':' + JSON.stringify(args) } }] })
    };
    return { client, connected: true };
  };
  return { factory, calls };
}

function config(overrides = {}) {
  return {
    id: 'demo-server',
    name: 'Demo server',
    transport: 'streamable-http',
    remote: { url: 'https://mcp.example.test/mcp', auth: { mode: 'none' } },
    agentAccess: {
      'agent-a': {
        tools: ['read_status'],
        resources: ['demo://status'],
        prompts: ['summarize'],
        resourceTemplates: ['demo://records/{id}']
      }
    },
    ...overrides
  };
}

test('validates remote MCP URLs and exact hostname allowlists', () => {
  assert.throws(() => validateMcpServerConfig(config(), { allowedRemoteHosts: [] }), /not in the administrator allowlist/);
  assert.throws(() => validateMcpServerConfig(config({ remote: { url: 'http://mcp.example.test/mcp' } }), { allowedRemoteHosts: ['mcp.example.test'] }), /must use HTTPS/);
  assert.throws(() => validateMcpServerConfig(config({ remote: { url: 'https://user:pass@mcp.example.test/mcp' } }), { allowedRemoteHosts: ['mcp.example.test'] }), /credentials/);
  assert.throws(() => validateMcpServerConfig(config({ remote: { url: 'https://203.0.113.1/mcp' } }), { allowedRemoteHosts: ['203.0.113.1'] }), /IP literals/);
  assert.doesNotThrow(() => validateMcpServerConfig(config(), { allowedRemoteHosts: ['mcp.example.test'] }));
});

test('refuses host-launched stdio servers unless explicitly trusted', () => {
  const base = {
    id: 'local-server', name: 'Local server', transport: 'stdio',
    stdio: { command: '/usr/bin/node', args: ['/opt/mcp/server.mjs'] },
    agentAccess: { 'agent-a': { tools: [], resources: [], prompts: [], resourceTemplates: [] } }
  };
  assert.throws(() => validateMcpServerConfig(base), /acknowledgement/);
  assert.throws(() => validateMcpServerConfig({
    ...base, stdio: { ...base.stdio, command: 'node', trustAcknowledged: true, executionBoundary: 'trusted-host' }
  }), /absolute/);
  assert.doesNotThrow(() => validateMcpServerConfig({
    ...base, stdio: { ...base.stdio, cwd: '/opt/mcp', trustAcknowledged: true, executionBoundary: 'trusted-host' }
  }));
});

test('registers a server and connects only an explicitly assigned agent', async () => {
  const fake = createFakeFactory();
  const supervisor = createMcpSupervisor({ connectorFactory: fake.factory, allowedRemoteHosts: ['mcp.example.test'], authorizeTool: async () => true });
  supervisor.addServer(config());
  await assert.rejects(() => supervisor.connect('demo-server', 'agent-b'), { code: 'MCP_AGENT_UNAUTHORIZED' });
  const health = await supervisor.connect('demo-server', 'agent-a');
  assert.equal(health.status, 'connected');
  assert.deepEqual(fake.calls.map((call) => call.agentId), ['agent-a']);
});

test('discovers only the tools, resources, prompts and templates assigned to an agent', async () => {
  const fake = createFakeFactory();
  const supervisor = createMcpSupervisor({ connectorFactory: fake.factory, allowedRemoteHosts: ['mcp.example.test'] });
  supervisor.addServer(config({
    agentAccess: {
      'agent-a': { tools: ['read_status'], resources: ['demo://status'], prompts: ['summarize'], resourceTemplates: ['demo://records/{id}'] },
      'agent-b': { tools: ['delete_record'], resources: [], prompts: [], resourceTemplates: [] }
    }
  }));
  await supervisor.connect('demo-server', 'agent-a');
  await supervisor.connect('demo-server', 'agent-b');
  const a = supervisor.discover('demo-server', 'agent-a');
  const b = supervisor.discover('demo-server', 'agent-b');
  assert.deepEqual(a.tools.map((tool) => tool.name), ['read_status']);
  assert.deepEqual(b.tools.map((tool) => tool.name), ['delete_record']);
  assert.deepEqual(a.resources.map((resource) => resource.uri), ['demo://status']);
  assert.deepEqual(a.prompts.map((prompt) => prompt.name), ['summarize']);
  assert.equal(a.resourceTemplates.length, 1);
});

test('blocks tool/resource/prompt operations outside the agent allowlist', async () => {
  const { factory } = createFakeFactory();
  const supervisor = createMcpSupervisor({ connectorFactory: factory, allowedRemoteHosts: ['mcp.example.test'], authorizeTool: async () => true });
  supervisor.addServer(config());
  await supervisor.connect('demo-server', 'agent-a');
  await assert.rejects(() => supervisor.invokeTool('demo-server', 'agent-a', 'delete_record', {}), { code: 'MCP_TOOL_UNAUTHORIZED' });
  await assert.rejects(() => supervisor.readResource('demo-server', 'agent-a', 'demo://private'), { code: 'MCP_RESOURCE_UNAUTHORIZED' });
  await assert.rejects(() => supervisor.getPrompt('demo-server', 'agent-a', 'admin'), { code: 'MCP_PROMPT_UNAUTHORIZED' });
});

test('calls MCP tools and returns structured call metadata without logging arguments', async () => {
  const audit = [];
  const { factory } = createFakeFactory();
  const supervisor = createMcpSupervisor({ connectorFactory: factory, allowedRemoteHosts: ['mcp.example.test'], authorizeTool: async () => true, onAudit: async (event) => audit.push(event) });
  supervisor.addServer(config());
  await supervisor.connect('demo-server', 'agent-a');
  const result = await supervisor.invokeTool('demo-server', 'agent-a', 'read_status', { secret: 'do-not-log' });
  assert.equal(result.ok, true);
  assert.match(result.result.content[0].text, /read_status/);
  assert.equal(audit.at(-1).kind, 'mcp-tool-call');
  assert.equal(JSON.stringify(audit).includes('do-not-log'), false);
});

test('reads resources and resolves prompts only when explicitly assigned', async () => {
  const { factory } = createFakeFactory();
  const supervisor = createMcpSupervisor({ connectorFactory: factory, allowedRemoteHosts: ['mcp.example.test'] });
  supervisor.addServer(config());
  await supervisor.connect('demo-server', 'agent-a');
  assert.equal((await supervisor.readResource('demo-server', 'agent-a', 'demo://status')).contents[0].text, 'ok');
  assert.equal((await supervisor.getPrompt('demo-server', 'agent-a', 'summarize', { subject: 'today' })).messages.length, 1);
});

test('bounds discovered and returned data; disconnects server sessions on removal', async () => {
  let closeCount = 0;
  const { factory } = createFakeFactory();
  const wrappedFactory = async (args) => {
    const connector = await factory(args);
    const original = connector.client.close;
    connector.client.close = async () => { closeCount++; await original(); };
    connector.client.listTools = async () => ({ tools: [{ name: 'huge', description: 'x'.repeat(10_000), inputSchema: { type: 'object' } }] });
    return connector;
  };
  const supervisor = createMcpSupervisor({ connectorFactory: wrappedFactory, allowedRemoteHosts: ['mcp.example.test'], authorizeTool: async () => true });
  supervisor.addServer(config({ maxOutputBytes: 2048 }));
  await assert.rejects(() => supervisor.connect('demo-server', 'agent-a'), { code: 'MCP_CONNECT_FAILED' });
  await supervisor.removeServer('demo-server');
  assert.equal(closeCount, 1);
});

test('supports reconnect, health, enable/disable, and removal', async () => {
  const { factory } = createFakeFactory();
  const supervisor = createMcpSupervisor({ connectorFactory: factory, allowedRemoteHosts: ['mcp.example.test'] });
  supervisor.addServer(config());
  await supervisor.connect('demo-server', 'agent-a');
  assert.equal(supervisor.health('demo-server', 'agent-a').status, 'connected');
  await supervisor.reconnect('demo-server', 'agent-a');
  assert.equal(supervisor.health('demo-server', 'agent-a').status, 'connected');
  await supervisor.setEnabled('demo-server', false);
  assert.equal(supervisor.health('demo-server', 'agent-a').status, 'disconnected');
  assert.equal(await supervisor.removeServer('demo-server'), true);
  assert.equal(supervisor.listServers().length, 0);
});

test('fails closed when audit persistence is unavailable', async () => {
  const { factory } = createFakeFactory();
  const supervisor = createMcpSupervisor({
    connectorFactory: factory,
    allowedRemoteHosts: ['mcp.example.test'],
    onAudit: async () => { throw new Error('database is offline'); }
  });
  supervisor.addServer(config());
  await assert.rejects(() => supervisor.connect('demo-server', 'agent-a'), { code: 'MCP_CONNECT_FAILED' });
});

test('MCP tool invocation requires the central permission/approval callback', async () => {
  const { factory } = createFakeFactory();
  const supervisor = createMcpSupervisor({ connectorFactory: factory, allowedRemoteHosts: ['mcp.example.test'] });
  supervisor.addServer(config());
  await supervisor.connect('demo-server', 'agent-a');
  await assert.rejects(
    () => supervisor.invokeTool('demo-server', 'agent-a', 'read_status', {}),
    { code: 'MCP_POLICY_NOT_CONFIGURED' }
  );
});

test('MCP tools default to sensitive and approval-required unless explicitly classified', async () => {
  const { factory } = createFakeFactory();
  const supervisor = createMcpSupervisor({
    connectorFactory: factory, allowedRemoteHosts: ['mcp.example.test'],
    authorizeTool: async () => true
  });
  supervisor.addServer(config());
  await supervisor.connect('demo-server', 'agent-a');
  const discovered = supervisor.discover('demo-server', 'agent-a');
  assert.equal(discovered.tools[0].policy.level, 'sensitive-operation');
  assert.equal(discovered.tools[0].policy.requiresApproval, true);
});

test('local loopback HTTP MCP servers require explicit trust acknowledgement', () => {
  const localConfig = config({
    remote: { url: 'http://127.0.0.1:8080/mcp', auth: { mode: 'none' } }
  });
  assert.throws(() => validateMcpServerConfig(localConfig), /trust acknowledgement/);
  assert.doesNotThrow(() => validateMcpServerConfig({
    ...localConfig,
    remote: { ...localConfig.remote, trustAcknowledged: true }
  }));
});

test('remote MCP URLs reject query strings so credentials cannot be smuggled in URLs', () => {
  const queryConfig = config({
    remote: { url: 'https://mcp.example.test/mcp?access_token=secret' }
  });
  assert.throws(() => validateMcpServerConfig(queryConfig, { allowedRemoteHosts: ['mcp.example.test'] }), /query strings/);
});


test('does not query resources or prompts when a server only advertises tools capability', async () => {
  const { factory } = createFakeFactory();
  const wrappedFactory = async (args) => {
    const connector = await factory(args);
    connector.client.getServerCapabilities = () => ({ tools: {} });
    connector.client.listResources = async () => { throw new Error('resources capability was not advertised'); };
    connector.client.listResourceTemplates = async () => { throw new Error('resources capability was not advertised'); };
    connector.client.listPrompts = async () => { throw new Error('prompts capability was not advertised'); };
    return connector;
  };
  const supervisor = createMcpSupervisor({
    connectorFactory: wrappedFactory,
    allowedRemoteHosts: ['mcp.example.test'],
    authorizeTool: async () => true
  });
  supervisor.addServer(config());
  await supervisor.connect('demo-server', 'agent-a');
  const discovered = supervisor.discover('demo-server', 'agent-a');
  assert.deepEqual(discovered.tools.map((tool) => tool.name), ['read_status']);
  assert.deepEqual(discovered.resources, []);
  assert.deepEqual(discovered.resourceTemplates, []);
  assert.deepEqual(discovered.prompts, []);
});

test('uses the official SDK client and Streamable HTTP handler for a real protocol tool call', async () => {
  const server = new McpServer({ name: 'grokbot-sdk-test', version: '1.0.0' });
  server.registerTool(
    'echo',
    {
      description: 'Echo a message back to the test client',
      inputSchema: z.object({ message: z.string().min(1) })
    },
    async ({ message }) => ({ content: [{ type: 'text', text: 'echo:' + message }] })
  );

  const handler = createMcpHandler(() => server);
  const connectorFactory = async () => {
    const client = new Client(
      { name: 'grokbot-integration-test', version: '1.0.0' },
      { versionNegotiation: { mode: 'auto' } }
    );
    const transport = new StreamableHTTPClientTransport(
      new URL('http://test.local/mcp'),
      { fetch: (url, init) => handler.fetch(new Request(url, init)) }
    );
    return {
      client,
      transport,
      close: async () => {
        await client.close();
        await handler.close();
      }
    };
  };

  const authorizationRequests = [];
  const supervisor = createMcpSupervisor({
    connectorFactory,
    authorizeTool: async (request) => {
      authorizationRequests.push(request);
      return { allowed: true };
    }
  });
  supervisor.addServer({
    id: 'sdk-server',
    name: 'Official SDK in-process server',
    transport: 'streamable-http',
    remote: {
      url: 'http://127.0.0.1:19876/mcp',
      trustAcknowledged: true,
      auth: { mode: 'none' }
    },
    agentAccess: {
      'agent-sdk': {
        tools: ['echo'],
        resources: [],
        prompts: [],
        resourceTemplates: [],
        toolPolicies: {
          echo: { level: 'read-only', scopes: ['echo:read'], requiresApproval: false }
        }
      }
    }
  });

  try {
    const health = await supervisor.connect('sdk-server', 'agent-sdk');
    assert.equal(health.status, 'connected');
    const discovered = supervisor.discover('sdk-server', 'agent-sdk');
    assert.deepEqual(discovered.tools.map((tool) => tool.name), ['echo']);
    assert.deepEqual(discovered.resources, []);
    assert.deepEqual(discovered.prompts, []);

    const result = await supervisor.invokeTool('sdk-server', 'agent-sdk', 'echo', { message: 'protocol test' });
    assert.equal(result.ok, true);
    assert.equal(result.result.content[0].text, 'echo:protocol test');
    assert.equal(authorizationRequests.length, 1);
    assert.equal(authorizationRequests[0].toolId, 'mcp.sdk-server.echo');
    assert.equal(authorizationRequests[0].permissionLevel, 'read-only');
    assert.equal(authorizationRequests[0].requiresApproval, false);
  } finally {
    await supervisor.removeServer('sdk-server');
  }
});


test('stdio working-directory allowlists resolve symlinks before authorizing paths', async (t) => {
  const parent = await fs.mkdtemp(path.join(os.tmpdir(), 'grokbot-mcp-cwd-'));
  const approvedRoot = path.join(parent, 'approved');
  const outsideRoot = path.join(parent, 'outside');
  await fs.mkdir(approvedRoot);
  await fs.mkdir(outsideRoot);
  const inside = path.join(approvedRoot, 'inside');
  await fs.mkdir(inside);
  const escape = path.join(approvedRoot, 'escape');
  try {
    await fs.symlink(outsideRoot, escape, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    await fs.rm(parent, { recursive: true, force: true });
    if (['EPERM', 'EACCES', 'ENOTSUP', 'ENOSYS'].includes(error?.code)) {
      t.skip('symlink creation is not available on this runner');
      return;
    }
    throw error;
  }
  t.after(async () => { await fs.rm(parent, { recursive: true, force: true }); });

  assert.equal(await resolveAllowedWorkingDirectory(inside, [approvedRoot]), await fs.realpath(inside));
  await assert.rejects(
    () => resolveAllowedWorkingDirectory(escape, [approvedRoot]),
    { code: 'MCP_STDIO_CWD_DENIED' }
  );
  await assert.rejects(
    () => resolveAllowedWorkingDirectory(outsideRoot, [approvedRoot]),
    { code: 'MCP_STDIO_CWD_DENIED' }
  );
  await assert.rejects(
    () => resolveAllowedWorkingDirectory(inside, []),
    { code: 'MCP_STDIO_CWD_DENIED' }
  );
});


test('stdio child receives only approved platform variables and explicitly referenced secrets', async (t) => {
  const parent = await fs.mkdtemp(path.join(os.tmpdir(), 'grokbot-mcp-env-isolation-'));
  const parentOnlyName = 'GROKBOT_PARENT_ONLY_SECRET';
  const allowedName = 'GROKBOT_MCP_ALLOWED_SECRET';
  const originalParentValue = process.env[parentOnlyName];
  process.env[parentOnlyName] = 'parent-process-secret-must-not-leak';
  let connector;
  t.after(async () => {
    await connector?.close().catch(() => {});
    if (originalParentValue === undefined) delete process.env[parentOnlyName];
    else process.env[parentOnlyName] = originalParentValue;
    await fs.rm(parent, { recursive: true, force: true });
  });

  // Resolve module URLs from the test repo so the child can import the SDK
  // even though it runs with cwd set to a separate approved temporary folder.
  const serverModule = import.meta.resolve('@modelcontextprotocol/server');
  const stdioModule = import.meta.resolve('@modelcontextprotocol/server/stdio');
  const zodModule = import.meta.resolve('zod/v4');
  const childSource = [
    'import { McpServer } from ' + JSON.stringify(serverModule) + ';',
    'import { StdioServerTransport } from ' + JSON.stringify(stdioModule) + ';',
    'import * as z from ' + JSON.stringify(zodModule) + ';',
    'const server = new McpServer({ name: "grokbot-env-isolation", version: "1.0.0" });',
    'server.registerTool("inspect_env", { inputSchema: z.object({}) }, async () => ({',
    '  content: [{ type: "text", text: JSON.stringify({',
    '    approvedSecret: process.env.GROKBOT_MCP_ALLOWED_SECRET ?? null,',
    '    parentOnlySecret: process.env.GROKBOT_PARENT_ONLY_SECRET ?? null,',
    '    pathPresent: typeof process.env.PATH === "string" && process.env.PATH.length > 0',
    '  }) }]',
    '}));',
    'await server.connect(new StdioServerTransport());'
  ].join('\n');

  const config = validateMcpServerConfig({
    id: 'env-isolation',
    name: 'Environment isolation test',
    transport: 'stdio',
    stdio: {
      command: process.execPath,
      args: ['--input-type=module', '-e', childSource],
      cwd: parent,
      trustAcknowledged: true,
      executionBoundary: 'trusted-host',
      environmentRefs: { [allowedName]: 'vault:agent-a:allowed' }
    },
    agentAccess: {
      'agent-a': { tools: ['inspect_env'], resources: [], prompts: [], resourceTemplates: [] }
    }
  });

  let resolverInput;
  const factory = createSdkMcpConnectorFactory({
    allowedWorkingDirectories: [parent],
    resolveEnvironment: async (input) => {
      resolverInput = input;
      return { [allowedName]: 'explicitly-authorized-secret' };
    }
  });
  connector = await factory({ config, agentId: 'agent-a', resolveSecret: async () => undefined });
  const toolResult = await connector.client.callTool({ name: 'inspect_env', arguments: {} });
  const observed = JSON.parse(toolResult.content[0].text);
  assert.deepEqual(resolverInput, {
    serverId: 'env-isolation',
    agentId: 'agent-a',
    environmentRefs: { [allowedName]: 'vault:agent-a:allowed' }
  });
  assert.equal(observed.approvedSecret, 'explicitly-authorized-secret');
  assert.equal(observed.parentOnlySecret, null,
    'arbitrary secrets in the GrokBot parent process must not be inherited by the MCP child');
  assert.equal(observed.pathPresent, true,
    'the child must still receive its narrow platform environment required to launch');
  await connector.close();
  connector = null;

  const unsafeFactory = createSdkMcpConnectorFactory({
    allowedWorkingDirectories: [parent],
    resolveEnvironment: async () => ({
      [allowedName]: 'explicitly-authorized-secret',
      GROKBOT_UNDECLARED_SECRET: 'must-be-rejected'
    })
  });
  await assert.rejects(
    () => unsafeFactory({ config, agentId: 'agent-a', resolveSecret: async () => undefined }),
    { code: 'MCP_STDIO_ENV_DENIED' }
  );
});
