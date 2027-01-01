import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createGrokBotSystem } from '../src/system.mjs';
import { createFileAgentStore } from '../src/agent-store.mjs';

const TOKEN = 'system-composition-token-longer-than-thirty-two-characters';

async function fakeDesktopManager(t) {
  const calls = [];
  const workspace = new Map();
  const desktop = {
    id: '10000000-0000-4000-8000-000000000001',
    agentId: 'agent-system',
    status: 'running'
  };
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    let body = null;
    if (chunks.length) {
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {}
    }
    calls.push({
      method: req.method,
      url: req.url,
      agent: req.headers['x-grokbot-agent'],
      auth: req.headers.authorization,
      body
    });
    if (req.method === 'GET' && req.url === '/desktops') {
      return json(res, 200, { desktops: [desktop] });
    }
    if (req.method === 'GET' && req.url.endsWith('/screenshot')) {
      const png = Buffer.from('89504e470d0a1a0a00000000000000010000000100000001', 'hex');
      res.writeHead(200, { 'content-type': 'image/png', 'content-length': png.length });
      return res.end(png);
    }
    if (req.method === 'POST' && req.url.endsWith('/files')) {
      if (body?.operation === 'write') {
        workspace.set(desktop.agentId + ':' + body.path, body.content);
        return json(res, 200, { ok: true, path: body.path, bytes: Buffer.byteLength(body.content, 'utf8') });
      }
      if (body?.operation === 'read') {
        const content = workspace.get(desktop.agentId + ':' + body.path) ?? '';
        return json(res, 200, {
          ok: true, path: body.path, encoding: 'base64',
          content: Buffer.from(content, 'utf8').toString('base64'),
          bytes: Buffer.byteLength(content, 'utf8')
        });
      }
      if (body?.operation === 'search') {
        const matches = [];
        for (const [key, value] of workspace) {
          if (key.startsWith(desktop.agentId + ':') && value.toLowerCase().includes(String(body.query).toLowerCase())) {
            matches.push({ path: key.slice(desktop.agentId.length + 1), line: 1, excerpt: value.slice(0, 200) });
          }
        }
        return json(res, 200, { ok: true, path: body.path, query: body.query, results: matches, filesScanned: workspace.size, truncated: false });
      }
      return json(res, 200, { ok: true, path: body?.path ?? '.' });
    }
    return json(res, 404, { error: 'not found' });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => {
    server.closeAllConnections();
    server.close(resolve);
  }));
  return { url: 'http://127.0.0.1:' + server.address().port, calls, workspace };
}
function json(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
  res.end(body);
}

test('composes agent loop, registry, desktop adapter, task store and artifact/audit store', async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'grokbot-system-test-'));
  const desktop = await fakeDesktopManager(t);
  const requests = [];
  const model = {
    respond: async (request) => {
      requests.push(request);
      if (requests.length === 1) {
        assert.ok(request.tools.some((tool) => tool.name.startsWith('grokbot_desktop_screenshot_')));
        return {
          output: [{
            type: 'function_call',
            call_id: 'screenshot-call',
            name: request.tools.find((tool) => tool.name.startsWith('grokbot_desktop_screenshot_')).name,
            arguments: '{}'
          }]
        };
      }
      const output = request.input.find((item) => item.type === 'function_call_output');
      assert.ok(Array.isArray(output.output));
      assert.equal(output.output[1].type, 'input_image');
      assert.match(output.output[1].image_url, /^data:image\/png;base64,/);
      return {
        output: [{
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'I inspected the desktop screenshot.' }]
        }]
      };
    }
  };
  const system = createGrokBotSystem({
    dataDir,
    desktopManagerUrl: desktop.url,
    desktopManagerToken: TOKEN,
    model,
    systemPrompt: 'You are a careful desktop agent.'
  });
  t.after(async () => {
    await system.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  });

  const agent = await system.registerAgent('agent-system', {
    name: 'Bob',
    allowDesktopControl: false
  });
  assert.ok(agent.discoveredTools.some((tool) => tool.id === 'desktop.screenshot'));
  assert.ok(!agent.discoveredTools.some((tool) => tool.id === 'desktop.click'));

  const result = await system.runTurn({
    agentId: 'agent-system',
    taskId: 'task-system-1',
    input: 'Look at my screen and tell me what is visible.'
  });
  assert.equal(result.status, 'completed');
  assert.equal(result.output, 'I inspected the desktop screenshot.');
  assert.equal(result.toolCalls, 1);
  assert.ok(desktop.calls.every((call) => call.agent === 'agent-system'));
  assert.ok(desktop.calls.every((call) => call.auth === 'Bearer ' + TOKEN));

  const task = await system.getTask('agent-system', 'task-system-1');
  assert.equal(task.status, 'completed');
  assert.equal(task.toolCalls, 1);
  const stored = await system.listToolResults('agent-system', { taskId: 'task-system-1' });
  assert.equal(stored.length, 1);
  assert.equal(stored[0].ok, true);
  assert.deepEqual(system.discoverTools('agent-system').map((tool) => tool.id).sort(), [
    'browser.inspect', 'browser.screenshot', 'browser.tabs', 'desktop.screenshot'
  ]);
});

test('agent config, conversation and task history survive a system restart', async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'grokbot-system-restart-'));
  const desktop = await fakeDesktopManager(t);
  const model = {
    respond: async () => ({
      output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'persisted answer' }] }]
    })
  };
  const first = createGrokBotSystem({
    dataDir, desktopManagerUrl: desktop.url, desktopManagerToken: TOKEN, model
  });
  await first.registerAgent('agent-system', { name: 'Quinn' });
  await first.runTurn({ agentId: 'agent-system', taskId: 'task-restart-1', input: 'Remember this turn.' });
  await first.close();

  const second = createGrokBotSystem({
    dataDir, desktopManagerUrl: desktop.url, desktopManagerToken: TOKEN, model
  });
  t.after(async () => {
    await second.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  });
  const restoreReport = await second.initialize();
  assert.deepEqual(restoreReport.restoredAgents, ['agent-system']);
  const config = await second.getAgentConfig('agent-system');
  assert.ok(second.discoverTools('agent-system').some((tool) => tool.id === 'desktop.screenshot'));
  assert.ok(second.discoverTools('agent-system').some((tool) => tool.id === 'browser.inspect'));
  assert.equal(config.name, 'Quinn');
  const history = await second.agentStore.loadHistory('agent-system');
  assert.ok(history.some((item) => item.content === 'Remember this turn.'));
  assert.ok(history.some((item) => item.content?.[0]?.text === 'persisted answer'));
  assert.equal((await second.getTask('agent-system', 'task-restart-1')).status, 'completed');
});

async function within(label, promise, timeoutMs = 15000) {
  let timer;
  try {
    return await Promise.race([
      Promise.resolve(promise),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(label + ' timed out after ' + timeoutMs + 'ms')), timeoutMs);
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
}

test('filesystem tools run through the agent runtime inside the agent-owned desktop workspace', async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'grokbot-system-filesystem-'));
  const desktop = await fakeDesktopManager(t);
  const requests = [];
  const model = {
    respond: async (request) => {
      requests.push(request);
      if (requests.length === 1) {
        const writeTool = request.tools.find((tool) => tool.name.startsWith('grokbot_filesystem_write_'));
        assert.ok(writeTool, 'assigned filesystem.write tool should be exposed to the agent');
        return {
          output: [{
            type: 'function_call',
            call_id: 'filesystem-write-1',
            name: writeTool.name,
            arguments: JSON.stringify({
              path: 'src/main.mjs',
              content: 'export const value = 42;'
            })
          }]
        };
      }
      const output = request.input.find((item) => item.type === 'function_call_output');
      assert.ok(output);
      assert.match(String(output.output), /"bytes":24/);
      return {
        output: [{
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'Wrote src/main.mjs successfully.' }]
        }]
      };
    }
  };
  const system = createGrokBotSystem({
    dataDir,
    desktopManagerUrl: desktop.url,
    desktopManagerToken: TOKEN,
    model
  });
  t.after(async () => {
    await system.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  });

  await within('register filesystem agent', system.registerAgent('agent-system', {
    name: 'Workspace builder',
    allowFilesystemAccess: true,
    allowFilesystemWrite: true
  }));
  const toolIds = system.discoverTools('agent-system').map((tool) => tool.id);
  assert.ok(toolIds.includes('filesystem.read'));
  assert.ok(toolIds.includes('filesystem.search'));
  assert.ok(toolIds.includes('filesystem.write'));
  assert.ok(toolIds.includes('filesystem.delete'), 'delete is available only behind the approval gate');

  const result = await within('filesystem agent turn', system.runTurn({
    agentId: 'agent-system',
    taskId: 'task-filesystem-write',
    input: 'Create src/main.mjs exporting value 42.'
  }));
  assert.equal(result.status, 'completed');
  assert.equal(result.toolCalls, 1);
  assert.equal(desktop.workspace.get('agent-system:src/main.mjs'), 'export const value = 42;');
  const fileCall = desktop.calls.find((call) => call.url.endsWith('/files'));
  assert.ok(fileCall);
  assert.equal(fileCall.agent, 'agent-system');
  assert.equal(fileCall.auth, 'Bearer ' + TOKEN);
  assert.deepEqual(fileCall.body, {
    operation: 'write',
    path: 'src/main.mjs',
    content: 'export const value = 42;'
  });

  const read = await within('filesystem read operation', system.registry.invoke({
    toolId: 'filesystem.read', version: '1.0.0', agentId: 'agent-system',
    input: { path: 'src/main.mjs' }
  }));
  assert.equal(read.ok, true);
  assert.equal(read.data.content, 'export const value = 42;');
  const search = await within('filesystem search operation', system.registry.invoke({
    toolId: 'filesystem.search', version: '1.0.0', agentId: 'agent-system',
    input: { path: 'src', query: 'value = 42' }
  }));
  assert.equal(search.ok, true);
  assert.equal(search.data.results[0].path, 'src/main.mjs');
});

test('MCP execution is composed through the registry and sensitive calls wait for human approval', async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'grokbot-system-mcp-'));
  let approveRequest;
  let serverCalls = 0;
  const fakeClient = {
    connect: async () => {},
    close: async () => {},
    listTools: async () => ({
      tools: [{
        name: 'erase_record',
        description: 'Delete a test record',
        inputSchema: {
          type: 'object',
          properties: { recordId: { type: 'string' } },
          required: ['recordId'],
          additionalProperties: false
        }
      }]
    }),
    listResources: async () => ({ resources: [] }),
    listResourceTemplates: async () => ({ resourceTemplates: [] }),
    listPrompts: async () => ({ prompts: [] }),
    callTool: async ({ name, arguments: args }) => {
      serverCalls++;
      return { content: [{ type: 'text', text: name + ':' + args.recordId }] };
    }
  };
  const system = createGrokBotSystem({
    dataDir,
    desktopManagerToken: TOKEN,
    model: {
      respond: async (request) => request.input.some((item) => item.type === 'function_call_output')
        ? { output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'The approved MCP action completed.' }] }] }
        : {
            output: [{
              type: 'function_call',
              call_id: 'mcp-erase-1',
              name: request.tools.find((tool) => tool.name.startsWith('grokbot_mcp_')).name,
              arguments: '{"recordId":"record-42"}'
            }]
          }
    },
    allowedMcpRemoteHosts: ['mcp.example.test'],
    mcpConnectorFactory: async () => ({ client: fakeClient, connected: true }),
    onApprovalPending: async (entry) => { approveRequest = entry; }
  });
  await system.registerAgent('agent-system', { name: 'Bob' });
  await system.connectMcpServer({
    id: 'records-server',
    name: 'Records server',
    transport: 'streamable-http',
    remote: { url: 'https://mcp.example.test/mcp', auth: { mode: 'none' } },
    agentAccess: {
      'agent-system': {
        tools: ['erase_record'],
        resources: [],
        prompts: [],
        resourceTemplates: [],
        toolPolicies: {
          erase_record: {
            level: 'sensitive-operation',
            scopes: ['records:erase'],
            requiresApproval: true
          }
        }
      }
    }
  });
  t.after(async () => {
    await system.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  });

  const running = system.runTurn({
    agentId: 'agent-system',
    taskId: 'task-mcp-approval',
    input: 'Delete record 42.'
  });
  for (let i = 0; i < 50 && !approveRequest; i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok(approveRequest);
  assert.equal(approveRequest.toolId.startsWith('mcp.records-server.'), true);
  assert.equal(serverCalls, 0);
  const approval = system.listApprovals()[0];
  assert.ok(approval);
  system.resolveApproval(approval.approvalId, 'approve');

  const result = await running;
  assert.equal(result.status, 'completed');
  assert.equal(serverCalls, 1);

  await assert.rejects(
    () => system.supervisor.invokeTool('records-server', 'agent-system', 'erase_record', { recordId: 'record-evil' }),
    { code: 'MCP_TOOL_UNAUTHORIZED' }
  );
  assert.equal(serverCalls, 1);
});

test('restores persisted MCP server config and its assigned tools on restart', async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'grokbot-system-mcp-restore-'));
  let connects = 0;
  const makeFactory = async () => {
    const client = {
      connect: async () => {},
      close: async () => {},
      listTools: async () => ({
        tools: [{
          name: 'read_status',
          description: 'Read service status',
          inputSchema: { type: 'object', properties: {}, additionalProperties: false }
        }]
      }),
      listResources: async () => ({ resources: [] }),
      listResourceTemplates: async () => ({ resourceTemplates: [] }),
      listPrompts: async () => ({ prompts: [] }),
      callTool: async () => ({ content: [{ type: 'text', text: 'ready' }] })
    };
    connects++;
    return { client, connected: true };
  };
  const common = {
    dataDir,
    desktopManagerToken: TOKEN,
    allowedMcpRemoteHosts: ['mcp.example.test'],
    mcpConnectorFactory: makeFactory,
    model: { respond: async () => ({ output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] }] }) }
  };
  const first = createGrokBotSystem(common);
  await first.registerAgent('agent-system', { name: 'Bob' });
  await first.connectMcpServer({
    id: 'records-server',
    name: 'Records server',
    transport: 'streamable-http',
    remote: {
      url: 'https://mcp.example.test/mcp',
      auth: { mode: 'bearer-secret', secretRef: 'vault:mcp/records' }
    },
    agentAccess: {
      'agent-system': {
        tools: ['read_status'],
        resources: [],
        prompts: [],
        resourceTemplates: [],
        toolPolicies: { read_status: { level: 'read-only', scopes: ['records:read'], requiresApproval: false } }
      }
    }
  });
  await first.close();
  const callsBeforeRestart = connects;

  const second = createGrokBotSystem(common);
  t.after(async () => {
    await second.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  });
  const report = await second.initialize();
  assert.deepEqual(report.restoredAgents, ['agent-system']);
  assert.equal(report.restoredServers.length, 1);
  assert.equal(connects, callsBeforeRestart + 1);
  assert.ok(second.listMcpServers().some((server) => server.id === 'records-server'));
  assert.ok(second.discoverTools('agent-system').some((tool) => tool.name.includes('read_status')));
  assert.equal(second.mcpHealth('records-server', 'agent-system').status, 'connected');
});

test('disabling desktop control revokes previously granted click/type/key tools', async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'grokbot-system-revoke-'));
  const desktop = await fakeDesktopManager(t);
  const system = createGrokBotSystem({
    dataDir,
    desktopManagerUrl: desktop.url,
    desktopManagerToken: TOKEN,
    model: { respond: async () => ({ output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] }] }) }
  });
  t.after(async () => {
    await system.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  });
  await system.registerAgent('agent-system', { allowDesktopControl: true });
  assert.ok(system.discoverTools('agent-system').some((tool) => tool.id === 'desktop.click'));
  await system.registerAgent('agent-system', { allowDesktopControl: false });
  const tools = system.discoverTools('agent-system').map((tool) => tool.id);
  assert.deepEqual(tools.sort(), ['browser.inspect', 'browser.screenshot', 'browser.tabs', 'desktop.screenshot']);
});

test('browser control grants are opt-in and revoked when an agent is downgraded', async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'grokbot-system-browser-policy-'));
  const desktop = await fakeDesktopManager(t);
  const system = createGrokBotSystem({
    dataDir,
    desktopManagerUrl: desktop.url,
    desktopManagerToken: TOKEN,
    model: { respond: async () => ({ output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] }] }) },
    allowedBrowserHosts: ['docs.example.test'],
    resolveBrowserHost: async () => [{ address: '93.184.216.34', family: 4 }]
  });
  t.after(async () => {
    await system.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  });

  await system.registerAgent('agent-system', { allowBrowserControl: true });
  const enabled = system.discoverTools('agent-system').map((tool) => tool.id);
  assert.ok(enabled.includes('browser.navigate'));
  assert.ok(enabled.includes('browser.click'));
  assert.ok(enabled.includes('browser.fill'));
  assert.ok(enabled.includes('browser.scroll'));

  await system.registerAgent('agent-system', { allowBrowserControl: false });
  const disabled = system.discoverTools('agent-system').map((tool) => tool.id);
  assert.ok(disabled.includes('browser.inspect'));
  assert.ok(!disabled.includes('browser.navigate'));
  assert.ok(!disabled.includes('browser.click'));
  assert.ok(!disabled.includes('browser.fill'));
  assert.ok(!disabled.includes('browser.scroll'));
});

test('revoking one browser control tool disables all mutating browser tools but keeps read access', async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'grokbot-system-browser-revoke-'));
  const desktop = await fakeDesktopManager(t);
  const system = createGrokBotSystem({
    dataDir,
    desktopManagerUrl: desktop.url,
    desktopManagerToken: TOKEN,
    model: { respond: async () => ({ output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] }] }) }
  });
  t.after(async () => {
    await system.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  });
  await system.registerAgent('agent-system', { allowBrowserControl: true });
  assert.ok(system.discoverTools('agent-system').some((tool) => tool.id === 'browser.navigate'));
  await system.revokeTool('agent-system', 'browser.click');
  const ids = system.discoverTools('agent-system').map((tool) => tool.id);
  assert.ok(ids.includes('browser.inspect'));
  assert.ok(ids.includes('browser.tabs'));
  assert.ok(ids.includes('browser.screenshot'));
  assert.ok(!ids.includes('browser.navigate'));
  assert.ok(!ids.includes('browser.click'));
  assert.ok(!ids.includes('browser.fill'));
  assert.ok(!ids.includes('browser.scroll'));
});


test('terminal execution is opt-in, revocable and restored from persistent agent configuration', async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'grokbot-system-terminal-'));
  const desktop = await fakeDesktopManager(t);
  const system = createGrokBotSystem({
    dataDir, desktopManagerUrl: desktop.url, desktopManagerToken: TOKEN
  });
  t.after(async () => {
    await system.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  });

  const baseline = await system.registerAgent('agent-system', { name: 'Developer' });
  assert.ok(!baseline.discoveredTools.some((tool) => tool.id.startsWith('terminal.')));

  const enabled = await system.registerAgent('agent-system', { allowTerminalExecution: true });
  assert.deepEqual(
    enabled.discoveredTools.filter((tool) => tool.id.startsWith('terminal.')).map((tool) => tool.id).sort(),
    ['terminal.cancel', 'terminal.poll', 'terminal.start']
  );
  assert.equal((await system.getAgentConfig('agent-system')).allowTerminalExecution, true);

  assert.equal(await system.revokeTool('agent-system', 'terminal.start'), true);
  assert.ok(!system.discoverTools('agent-system').some((tool) => tool.id.startsWith('terminal.')));
  assert.equal((await system.getAgentConfig('agent-system')).allowTerminalExecution, false);

  const enabledAgain = await system.registerAgent('agent-system', { allowTerminalExecution: true });
  assert.ok(enabledAgain.discoveredTools.some((tool) => tool.id === 'terminal.start'));
  const disabled = await system.registerAgent('agent-system', { allowTerminalExecution: false });
  assert.ok(!disabled.discoveredTools.some((tool) => tool.id.startsWith('terminal.')));
  assert.equal((await system.getAgentConfig('agent-system')).allowTerminalExecution, false);

  await system.registerAgent('agent-system', { allowTerminalExecution: true });
  await system.close();
  const restored = createGrokBotSystem({
    dataDir, desktopManagerUrl: desktop.url, desktopManagerToken: TOKEN
  });
  const report = await restored.initialize();
  assert.deepEqual(report.restoredAgents, ['agent-system']);
  assert.deepEqual(
    restored.discoverTools('agent-system').filter((tool) => tool.id.startsWith('terminal.')).map((tool) => tool.id).sort(),
    ['terminal.cancel', 'terminal.poll', 'terminal.start']
  );
  await restored.close();
});


test('specialist roles receive distinct capabilities, role instructions and restored coordinator delegation', async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'grokbot-system-roles-'));
  const desktop = await fakeDesktopManager(t);
  const prompts = [];
  const model = {
    respond: async (request) => {
      prompts.push(request.instructions);
      return {
        output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'role-aware response' }] }]
      };
    }
  };
  const first = createGrokBotSystem({
    dataDir, desktopManagerUrl: desktop.url, desktopManagerToken: TOKEN,
    model, systemPrompt: 'Project-wide safety instructions.'
  });
  t.after(async () => {
    await first.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  });

  const coordinator = await first.registerAgent('agent-quinn', { role: 'coordinator', name: 'Quinn' });
  const developer = await first.registerAgent('agent-developer', { role: 'developer' });
  const researcher = await first.registerAgent('agent-researcher', { role: 'researcher' });
  const planner = await first.registerAgent('agent-planner', { role: 'planner' });

  const coordinatorIds = coordinator.discoveredTools.map((tool) => tool.id);
  assert.ok(coordinatorIds.includes('agent.delegate'));
  assert.ok(!coordinatorIds.some((id) => id.startsWith('terminal.')));
  assert.ok(!coordinatorIds.some((id) => id.startsWith('filesystem.')));

  const developerIds = developer.discoveredTools.map((tool) => tool.id);
  assert.ok(developerIds.includes('terminal.start'));
  assert.ok(developerIds.includes('filesystem.write'));
  assert.ok(!developerIds.includes('agent.delegate'));
  assert.ok(!developerIds.includes('browser.navigate'));

  assert.equal(await first.revokeTool('agent-developer', 'terminal.start'), true);
  const narrowedDeveloper = await first.registerAgent('agent-developer', { role: 'developer' });
  assert.ok(!narrowedDeveloper.discoveredTools.some((tool) => tool.id.startsWith('terminal.')));
  assert.equal((await first.getAgentConfig('agent-developer')).allowTerminalExecution, false);

  const researcherIds = researcher.discoveredTools.map((tool) => tool.id);
  assert.ok(researcherIds.includes('browser.navigate'));
  assert.ok(researcherIds.includes('filesystem.read'));
  assert.ok(!researcherIds.includes('terminal.start'));
  assert.ok(!researcherIds.includes('filesystem.write'));
  assert.ok(!researcherIds.includes('browser.click'));

  const plannerIds = planner.discoveredTools.map((tool) => tool.id);
  assert.ok(!plannerIds.some((id) => id.startsWith('terminal.')));
  assert.ok(!plannerIds.some((id) => id.startsWith('filesystem.')));
  assert.ok(!plannerIds.includes('agent.delegate'));
  assert.ok(!plannerIds.includes('browser.navigate'));

  const turn = await first.runTurn({
    agentId: 'agent-researcher', taskId: 'role-prompt-task', input: 'Research the assigned topic.'
  });
  assert.equal(turn.status, 'completed');
  assert.ok(prompts.some((prompt) =>
    prompt.includes('Project-wide safety instructions.') &&
    prompt.includes('research specialist') &&
    prompt.includes('administrator-allowlisted public websites')
  ));

  await first.close();
  const restored = createGrokBotSystem({
    dataDir, desktopManagerUrl: desktop.url, desktopManagerToken: TOKEN, model
  });
  const report = await restored.initialize();
  assert.deepEqual(report.restoredAgents.slice().sort(), [
    'agent-developer', 'agent-planner', 'agent-quinn', 'agent-researcher'
  ]);
  assert.ok(restored.discoverTools('agent-quinn').some((tool) => tool.id === 'agent.delegate'));
  assert.ok(restored.discoverTools('agent-researcher').some((tool) => tool.id === 'browser.navigate'));
  assert.ok(!restored.discoverTools('agent-developer').some((tool) => tool.id.startsWith('terminal.')));
  await restored.close();
});


test('coordinator tool call runs a real specialist turn through the shared runtime and durable task graph', async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'grokbot-system-delegation-'));
  const desktop = await fakeDesktopManager(t);
  const calls = [];
  const model = {
    respond: async (request) => {
      calls.push(request.agentId);
      if (request.agentId === 'agent-quinn' && calls.filter((id) => id === 'agent-quinn').length === 1) {
        const delegateTool = request.tools.find((tool) => tool.name.includes('agent_delegate'));
        assert.ok(delegateTool, 'coordinator must receive the delegation tool');
        return {
          output: [{
            type: 'function_call', call_id: 'delegate-1', name: delegateTool.name,
            arguments: JSON.stringify({
              role: 'developer', targetAgentId: 'agent-developer',
              task: 'Implement a small pure JavaScript parser and run its tests.'
            })
          }]
        };
      }
      if (request.agentId === 'agent-developer') {
        assert.ok(request.instructions.includes('software developer'));
        assert.ok(request.tools.some((tool) => tool.name.includes('terminal_start')));
        return {
          output: [{
            type: 'message', role: 'assistant',
            content: [{ type: 'output_text', text: 'Parser implemented and tests passed.' }]
          }]
        };
      }
      return {
        output: [{
          type: 'message', role: 'assistant',
          content: [{ type: 'output_text', text: 'Specialist work completed and verified.' }]
        }]
      };
    }
  };
  const system = createGrokBotSystem({
    dataDir, desktopManagerUrl: desktop.url, desktopManagerToken: TOKEN, model
  });
  t.after(async () => {
    await system.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  });

  await system.registerAgent('agent-quinn', { role: 'coordinator', name: 'Quinn' });
  await system.registerAgent('agent-developer', { role: 'developer', name: 'Developer' });
  const result = await system.runTurn({
    agentId: 'agent-quinn', taskId: 'coordinator-root-task',
    input: 'Implement the parser using a developer specialist.'
  });
  assert.equal(result.status, 'completed');
  assert.equal(result.output, 'Specialist work completed and verified.');
  assert.deepEqual(calls, ['agent-quinn', 'agent-developer', 'agent-quinn']);

  const parent = await system.getTask('agent-quinn', 'coordinator-root-task');
  assert.equal(parent.status, 'completed');
  const completed = parent.events.find((event) => event.type === 'delegation.completed');
  assert.ok(completed);
  assert.equal(completed.role, 'developer');
  const child = await system.getTask('agent-developer', completed.workerTaskId);
  assert.equal(child.status, 'completed');
  assert.deepEqual(child.parentTask, { agentId: 'agent-quinn', taskId: 'coordinator-root-task' });
  assert.equal(child.assignedRole, 'developer');
  assert.ok(!system.discoverTools('agent-developer').some((tool) => tool.id === 'agent.delegate'));
});


test('startup rejects persisted specialist tool grants that exceed the assigned role', async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'grokbot-system-invalid-role-grant-'));
  const desktop = await fakeDesktopManager(t);
  const first = createGrokBotSystem({
    dataDir, agentStoreBackend: 'file', desktopManagerUrl: desktop.url, desktopManagerToken: TOKEN
  });
  await first.registerAgent('agent-researcher', { role: 'researcher' });
  await first.close();

  const store = createFileAgentStore({ dataDir: path.join(dataDir, 'agents') });
  const config = await store.getAgentConfig('agent-researcher');
  await store.saveAgentConfig('agent-researcher', {
    ...config,
    allowTerminalExecution: true,
    toolAssignments: [{
      toolId: 'terminal.start',
      scopes: ['terminal:execute'],
      maxPermissionLevel: 'normal-execution'
    }]
  });

  const restored = createGrokBotSystem({
    dataDir, desktopManagerUrl: desktop.url, desktopManagerToken: TOKEN
  });
  const report = await restored.initialize();
  assert.ok(report.failures.some((item) =>
    item.agentId === 'agent-researcher' && item.stage === 'agent-restore' &&
    /does not permit enabling allowTerminalExecution|not permitted/.test(item.error)
  ), JSON.stringify(report.failures));
  assert.ok(!restored.discoverTools('agent-researcher').some((tool) => tool.id === 'terminal.start'));
  await restored.close();
  await fs.rm(dataDir, { recursive: true, force: true });
});


test('configured local provider powers a per-agent turn without a paid API key', async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'grokbot-system-ollama-'));
  const desktop = await fakeDesktopManager(t);
  const seen = [];
  const system = createGrokBotSystem({
    dataDir, desktopManagerUrl: desktop.url, desktopManagerToken: TOKEN,
    defaultModel: 'ollama/qwen3:8b',
    providers: {
      ollama: { models: [{
        id: 'qwen3:8b', contextWindow: 32768,
        capabilities: { tools: true, vision: false, streaming: false }
      }] }
    },
    providerFetch: async (url, init) => {
      seen.push({ url: String(url), init });
      if (init.method === 'GET') {
        return new Response(JSON.stringify({ models: [{ name: 'qwen3:8b' }] }), { headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({
        choices: [{ message: { content: 'local Ollama response' } }],
        usage: { prompt_tokens: 11, completion_tokens: 5 }
      }), { headers: { 'content-type': 'application/json' } });
    }
  });
  t.after(async () => {
    await system.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  });
  const created = await system.registerAgent('agent-local-provider', {
    role: 'developer', model: 'ollama/qwen3:8b'
  });
  assert.equal(created.config.model, 'ollama/qwen3:8b');
  assert.equal(system.listProviders().find((item) => item.id === 'ollama').configured, true);
  assert.equal((await system.healthCheckProvider('ollama')).status, 'healthy');
  const result = await system.runTurn({
    agentId: 'agent-local-provider', taskId: 'ollama-provider-task', input: 'Say hello.'
  });
  assert.equal(result.status, 'completed');
  assert.equal(result.output, 'local Ollama response');
  assert.equal(seen[0].url, 'http://127.0.0.1:11434/api/tags');
  assert.equal(seen[1].url, 'http://127.0.0.1:11434/v1/chat/completions');
  assert.equal(seen[1].init.headers.authorization, undefined);
  const task = await system.getTask('agent-local-provider', 'ollama-provider-task');
  assert.ok(task.events.some((event) => event.type === 'model.usage'));
});


test('dashboard-triggered filesystem operations use the central registry and the requesting agent workspace', async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'grokbot-dashboard-invoke-'));
  const desktop = await fakeDesktopManager(t);
  const system = createGrokBotSystem({
    dataDir, desktopManagerUrl: desktop.url, desktopManagerToken: TOKEN
  });
  t.after(async () => {
    await system.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  });

  await system.registerAgent('agent-system', { role: 'developer' });
  const write = await system.invokeTool('agent-system', 'filesystem.write', {
    path: 'src/dashboard-created.mjs', content: 'export const dashboard = true;'
  }, { taskId: 'dashboard-write-task' });
  assert.equal(write.ok, true);
  const read = await system.invokeTool('agent-system', 'filesystem.read', {
    path: 'src/dashboard-created.mjs'
  }, { taskId: 'dashboard-read-task' });
  assert.equal(read.ok, true);
  assert.equal(read.data.content, 'export const dashboard = true;');
  assert.ok(desktop.calls.every((call) => call.agent === 'agent-system'));
  assert.ok(desktop.calls.every((call) => call.auth === 'Bearer ' + TOKEN));

  await assert.rejects(() => system.invokeTool('agent-system', 'browser.navigate', {
    url: 'https://example.com'
  }), /not assigned/);
});

test('system initialization can retry after a legacy JSON import error is repaired', async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'grokbot-system-init-retry-'));
  const legacyDir = path.join(dataDir, 'agents', 'agents');
  await fs.mkdir(legacyDir, { recursive: true });
  const legacyConfig = path.join(legacyDir, 'agent-retry.config.json');
  await fs.writeFile(legacyConfig, '{invalid-json');
  const desktop = await fakeDesktopManager(t);
  const system = createGrokBotSystem({
    dataDir,
    desktopManagerUrl: desktop.url,
    desktopManagerToken: TOKEN,
    model: { respond: async () => ({ output: [] }) }
  });
  t.after(async () => {
    await system.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  });

  await assert.rejects(() => system.initialize(), { code: 'LEGACY_INVALID_JSON' });
  await fs.writeFile(legacyConfig, JSON.stringify({
    agentId: 'agent-retry',
    config: { name: 'Recovered agent', role: 'custom', allowDesktopControl: false },
    updatedAt: '2026-12-31T00:00:00.000Z'
  }));
  const report = await system.initialize();
  assert.deepEqual(report.restoredAgents, ['agent-retry']);
  assert.equal((await system.getAgentConfig('agent-retry')).name, 'Recovered agent');
});


test('system delivers durable agent messages with idempotency keys and acknowledgement', async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'grokbot-system-message-delivery-'));
  const system = createGrokBotSystem({ dataDir, desktopManagerToken: TOKEN });
  t.after(async () => {
    await system.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  });
  await system.registerAgent('agent-sender', { role: 'developer' });
  await system.registerAgent('agent-recipient', { role: 'developer' });
  await system.agentStore.createTask({ agentId: 'agent-sender', taskId: 'task-message', input: 'message task' });
  const message = {
    messageId: 'system-message-1', senderAgentId: 'agent-sender',
    recipientAgentId: 'agent-recipient', taskId: 'task-message',
    payload: { kind: 'task.update', value: 'ready' }
  };
  assert.deepEqual(await system.sendAgentMessage(message), { accepted: true, duplicate: false });
  assert.deepEqual(await system.sendAgentMessage(message), { accepted: true, duplicate: true });
  const handled = [];
  const report = await system.deliverAgentMessages('agent-recipient', async (item, context) => {
    handled.push({ id: item.messageId, idempotencyKey: context.idempotencyKey, payload: item.payload });
  });
  assert.deepEqual(report, { delivered: ['system-message-1'], failures: [] });
  assert.deepEqual(handled, [{
    id: 'system-message-1', idempotencyKey: 'system-message-1',
    payload: { kind: 'task.update', value: 'ready' }
  }]);
  assert.deepEqual(await system.deliverAgentMessages('agent-recipient', async () => {
    throw new Error('acknowledged messages must not be replayed');
  }), { delivered: [], failures: [] });
});


test('safe interrupted model-only work automatically retries after a complete system restart', async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'grokbot-system-auto-retry-'));
  let now = 700_000;
  let modelCalls = 0;
  const model = {
    respond: async () => {
      modelCalls++;
      return {
        output: [{
          type: 'message', role: 'assistant',
          content: [{ type: 'output_text', text: 'Recovered without replaying external actions.' }]
        }]
      };
    }
  };
  const first = createGrokBotSystem({
    dataDir, desktopManagerToken: TOKEN, model,
    agentStoreOptions: { clock: () => now }
  });
  await first.registerAgent('agent-recovery', { name: 'Recovery worker' });
  await first.agentStore.createTaskWithHistory({
    agentId: 'agent-recovery', taskId: 'safe-crash-task',
    input: 'Finish this model-only task', status: 'failed', attempt: 1,
    maxAttempts: 2, autoRecover: true
  }, 'agent-recovery', [{ role: 'user', content: 'Finish this model-only task' }]);
  await first.agentStore.updateTask('agent-recovery', 'safe-crash-task', {
    status: 'failed', error: 'Simulated worker process exit before any tool call'
  });
  await first.close();

  const restarted = createGrokBotSystem({
    dataDir, desktopManagerToken: TOKEN, model,
    agentStoreOptions: { clock: () => now },
    taskRecoveryIntervalMs: 250,
    taskRetryBaseDelayMs: 100,
    taskRetryMaxDelayMs: 1000
  });
  t.after(async () => {
    await restarted.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  });
  const report = await restarted.initialize();
  assert.equal(report.taskRecovery.recovery.scheduled[0].status, 'retry_wait');
  assert.equal((await restarted.getTask('agent-recovery', 'safe-crash-task')).status, 'retry_wait');
  now += 100;

  let task = await restarted.getTask('agent-recovery', 'safe-crash-task');
  for (let attempt = 0; attempt < 300 && task.status !== 'completed'; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    task = await restarted.getTask('agent-recovery', 'safe-crash-task');
  }
  assert.equal(task.status, 'completed');
  assert.equal(task.attempt, 2);
  assert.equal(task.recoveryState, 'completed');
  assert.ok(task.retryHistory.some((entry) => entry.decision === 'retry_scheduled'));
  assert.equal(modelCalls, 1);
  const history = await restarted.agentStore.loadHistory('agent-recovery');
  assert.equal(history.filter((item) => item.role === 'user' && item.content === 'Finish this model-only task').length, 1);
  assert.ok(history.some((item) => item.content?.[0]?.text === 'Recovered without replaying external actions.'));
});


test('system exposes durable DAG scheduling and returns persisted results after restart', async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'grokbot-system-dag-'));
  let modelCalls = 0;
  const model = {
    respond: async (request) => {
      modelCalls++;
      return {
        output: [{
          type: 'message', role: 'assistant',
          content: [{ type: 'output_text', text: 'DAG node completed.' }]
        }]
      };
    }
  };
  const first = createGrokBotSystem({
    dataDir, desktopManagerToken: TOKEN, model,
    taskRecoveryIntervalMs: 500
  });
  await first.registerAgent('dag-agent-a', { role: 'developer' });
  await first.registerAgent('dag-agent-b', { role: 'developer' });
  const dag = [
    { agentId: 'dag-agent-a', taskId: 'system-dag-root', input: 'root work' },
    { agentId: 'dag-agent-b', taskId: 'system-dag-child', input: 'child work', dependencies: [
      { agentId: 'dag-agent-a', taskId: 'system-dag-root' }
    ] }
  ];
  const result = await first.scheduleDag(dag, { dagRunId: 'system-persistent-dag' });
  assert.equal(result.status, 'completed');
  assert.equal(result.ok, true);
  assert.equal(modelCalls, 2);
  const saved = await first.listDagRuns();
  assert.equal(saved.length, 1);
  assert.equal(saved[0].status, 'completed');
  await first.close();

  const restarted = createGrokBotSystem({
    dataDir, desktopManagerToken: TOKEN, model,
    taskRecoveryIntervalMs: 500
  });
  t.after(async () => {
    await restarted.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  });
  const report = await restarted.initialize();
  assert.deepEqual(report.restoredAgents, ['dag-agent-a', 'dag-agent-b']);
  const resumed = await restarted.resumeDag('system-persistent-dag');
  assert.equal(resumed.status, 'completed');
  assert.equal(modelCalls, 2);
  assert.equal((await restarted.getTask('dag-agent-b', 'system-dag-child')).status, 'completed');
});


test('system exposes owner-authorized shared task context and large artifact references', async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'grokbot-system-shared-context-'));
  const system = createGrokBotSystem({ dataDir, desktopManagerToken: TOKEN });
  t.after(async () => {
    await system.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  });
  await system.registerAgent('context-owner', { role: 'developer' });
  await system.registerAgent('context-reader', { role: 'developer' });
  await system.agentStore.createTask({
    agentId: 'context-owner', taskId: 'shared-task', input: 'Generate an artifact'
  });
  const artifact = await system.putTaskArtifact(
    'context-owner', 'shared-task', 'large-output.json',
    JSON.stringify({ output: 'x'.repeat(100_000) }),
    { mediaType: 'application/json', provenance: { source: 'model.response' } }
  );
  assert.equal(artifact.version, 1);
  assert.ok(artifact.byteLength > 100_000);
  await assert.rejects(
    () => system.getTaskContext('context-reader', 'context-owner', 'shared-task'),
    { code: 'ARTIFACT_FORBIDDEN' }
  );
  await system.grantTaskContext('context-owner', 'shared-task', 'context-reader');
  const context = await system.getTaskContext('context-reader', 'context-owner', 'shared-task');
  assert.equal(context.artifacts[0].artifactId, artifact.artifactId);
  const read = await system.readTaskArtifact('context-reader', artifact.artifactId);
  assert.equal(read.content.toString('utf8'), JSON.stringify({ output: 'x'.repeat(100_000) }));
  await system.revokeTaskContext('context-owner', 'shared-task', 'context-reader');
  await assert.rejects(
    () => system.readTaskArtifact('context-reader', artifact.artifactId),
    { code: 'ARTIFACT_FORBIDDEN' }
  );
});
