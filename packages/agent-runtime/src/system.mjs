import path from 'node:path';
import { createToolRegistry } from '../../tool-system/src/registry.mjs';
import { createFileToolStore } from '../../tool-system/src/file-store.mjs';
import { createMcpSupervisor, createSdkMcpConnectorFactory } from '../../mcp-client/src/supervisor.mjs';
import { createMcpRegistryBridge, createRegistryMcpAuthorizer } from '../../mcp-client/src/registry-bridge.mjs';
import { createDesktopRegistryAdapter } from './desktop-adapter.mjs';
import { createAgentRuntime } from './runtime.mjs';
import { createFileAgentStore } from './agent-store.mjs';
import { createResponsesApiModel } from './responses-model.mjs';
import { createApprovalBroker } from './approval-broker.mjs';

const AGENT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

function assertAgentId(agentId) {
  if (typeof agentId !== 'string' || !AGENT_ID.test(agentId)) {
    throw new TypeError('Invalid agent ID');
  }
}

export function createGrokBotSystem(options = {}) {
  const dataDir = path.resolve(options.dataDir ?? './data/grokbot');
  const fileToolStore = options.toolStore ?? createFileToolStore({
    dataDir: path.join(dataDir, 'tool-executions'),
    ...(options.fileToolStoreOptions ?? {})
  });
  const agentStore = options.agentStore ?? createFileAgentStore({
    dataDir: path.join(dataDir, 'agents'),
    ...(options.agentStoreOptions ?? {})
  });
  const approvalBroker = options.approvalBroker ?? createApprovalBroker({
    timeoutMs: options.approvalTimeoutMs,
    onPending: options.onApprovalPending
  });

  const registry = options.registry ?? createToolRegistry({
    requestApproval: approvalBroker.requestApproval,
    onAudit: fileToolStore.onAudit,
    onResult: fileToolStore.onResult
  });

  const desktopAdapter = createDesktopRegistryAdapter({
    registry,
    managerUrl: options.desktopManagerUrl ?? process.env.GROKBOT_DESKTOP_MANAGER_URL ?? 'http://127.0.0.1:8890',
    token: options.desktopManagerToken ?? process.env.GROKBOT_DESKTOP_TOKEN,
    fetchImpl: options.desktopFetch
  });

  const connectorFactory = options.mcpConnectorFactory ?? createSdkMcpConnectorFactory({
    resolveEnvironment: options.resolveMcpEnvironment,
    resolveOAuthProvider: options.resolveOAuthProvider,
    allowedWorkingDirectories: options.allowedMcpWorkingDirectories ?? []
  });
  const supervisor = options.mcpSupervisor ?? createMcpSupervisor({
    connectorFactory,
    allowedRemoteHosts: options.allowedMcpRemoteHosts ?? [],
    resolveSecret: options.resolveSecret,
    resolveEnvironment: options.resolveMcpEnvironment,
    authorizeTool: createRegistryMcpAuthorizer(registry),
    onAudit: async (event) => fileToolStore.onAudit({
      ...event,
      agentId: event.agentId ?? 'mcp-system',
      taskId: event.taskId ?? null
    })
  });
  const mcpBridge = createMcpRegistryBridge({ registry, supervisor });

  let model = options.model ?? null;
  if (!model && options.modelApiKey) {
    model = createResponsesApiModel({
      baseUrl: options.modelBaseUrl ?? 'https://api.x.ai/v1',
      apiKey: options.modelApiKey,
      model: options.modelName ?? 'grok-4.1-fast',
      fetchImpl: options.modelFetch,
      timeoutMs: options.modelTimeoutMs
    });
  }

  const runtime = createAgentRuntime({
    registry,
    model: model ?? {
      respond: async () => {
        throw new Error('No model provider configured. Set GROKBOT_MODEL_API_KEY or supply a model adapter.');
      }
    },
    store: agentStore,
    systemPrompt: options.systemPrompt ?? '',
    maxSteps: options.maxSteps,
    maxToolCalls: options.maxToolCalls,
    onEvent: options.onRuntimeEvent
  });

  async function registerAgent(agentId, config = {}) {
    assertAgentId(agentId);
    if (!config || typeof config !== 'object' || Array.isArray(config)) {
      throw new TypeError('Agent configuration must be an object');
    }
    const safeConfig = await agentStore.saveAgentConfig(agentId, {
      name: config.name ?? agentId,
      model: config.model ?? options.modelName ?? null,
      allowDesktopControl: config.allowDesktopControl === true,
      metadata: config.metadata ?? {}
    });
    const desktopTools = desktopAdapter.assignAgent(agentId, {
      allowDesktopControl: safeConfig.allowDesktopControl
    });
    return {
      agentId,
      config: safeConfig,
      assignedTools: desktopTools,
      discoveredTools: registry.discover(agentId).map((tool) => ({
        id: tool.id, version: tool.version, name: tool.name, permission: tool.permissions.level
      }))
    };
  }

  async function connectMcpServer(config) {
    const installed = supervisor.addServer(config);
    const results = [];
    for (const agentId of Object.keys(config.agentAccess ?? {})) {
      results.push(await mcpBridge.connectAndSync(config.id, agentId));
    }
    return { installed, agents: results };
  }

  async function runTurn(request) {
    assertAgentId(request?.agentId);
    const agentConfig = await agentStore.getAgentConfig(request.agentId);
    if (!agentConfig) throw new Error('Agent is not registered');
    return runtime.runTurn({
      ...request,
      model: request.model ?? agentConfig.model ?? undefined,
      agentConfig
    });
  }

  async function close() {
    approvalBroker.rejectAll();
    for (const server of supervisor.listServers()) {
      for (const connection of server.connections ?? []) {
        await supervisor.disconnect(server.id, connection.agentId);
      }
    }
  }

  return {
    registerAgent,
    runTurn,
    connectMcpServer,
    listAgents: () => agentStore.listAgents(),
    listTasks: (agentId) => agentStore.listTasks(agentId),
    getTask: (agentId, taskId) => agentStore.getTask(agentId, taskId),
    getAgentConfig: (agentId) => agentStore.getAgentConfig(agentId),
    discoverTools: (agentId) => registry.discover(agentId),
    ensureDesktop: (agentId, signal) => desktopAdapter.ensureDesktop(agentId, signal),
    listMcpServers: () => supervisor.listServers(),
    mcpHealth: (serverId, agentId) => supervisor.health(serverId, agentId),
    listApprovals: () => approvalBroker.listPending(),
    resolveApproval: (approvalId, decision) => approvalBroker.resolveApproval(approvalId, decision),
    listToolResults: (agentId, listOptions) => fileToolStore.listResults(agentId, listOptions),
    getToolResult: (agentId, traceId) => fileToolStore.getResult(agentId, traceId),
    readToolArtifact: (agentId, traceId) => fileToolStore.readArtifact(agentId, traceId),
    registry,
    supervisor,
    desktopAdapter,
    agentStore,
    fileToolStore,
    approvalBroker,
    close
  };
}
