import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createToolRegistry } from '../../tool-system/src/registry.mjs';
import { createFileToolStore } from '../../tool-system/src/file-store.mjs';
import { createMcpSupervisor, createSdkMcpConnectorFactory, validateMcpServerConfig } from '../../mcp-client/src/supervisor.mjs';
import { createMcpRegistryBridge, createRegistryMcpAuthorizer } from '../../mcp-client/src/registry-bridge.mjs';
import { createDesktopRegistryAdapter } from './desktop-adapter.mjs';
import { createPlaywrightBrowserAdapter } from './browser-adapter.mjs';
import { createFilesystemRegistryAdapter } from './filesystem-adapter.mjs';
import { createTerminalRegistryAdapter } from './terminal-adapter.mjs';
import { createAgentRuntime } from './runtime.mjs';
import { createFileAgentStore } from './agent-store.mjs';
import { createSqliteAgentStore } from './sqlite-agent-store.mjs';
import { createResponsesApiModel } from './responses-model.mjs';
import { createProviderManagerModel } from './provider-manager.mjs';
import { createApprovalBroker } from './approval-broker.mjs';
import { createAgentOrchestrator } from './orchestrator.mjs';
import { createDagScheduler } from './dag-scheduler.mjs';
import { getAgentRole, resolveRoleCapabilities, assertRoleToolAllowed, AGENT_ROLES } from './agent-roles.mjs';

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
  const agentStoreOptions = { dataDir: path.join(dataDir, 'agents'), ...(options.agentStoreOptions ?? {}) };
  if (options.agentStoreBackend !== undefined && !['sqlite', 'file'].includes(options.agentStoreBackend)) {
    throw new TypeError('agentStoreBackend must be sqlite or file');
  }
  const agentStore = options.agentStore ?? (options.agentStoreBackend === 'file'
    ? createFileAgentStore(agentStoreOptions)
    : createSqliteAgentStore({ ...agentStoreOptions, databasePath: options.agentStoreOptions?.databasePath }));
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
  const browserAdapter = options.browserAdapter ?? createPlaywrightBrowserAdapter({
    registry,
    desktopAdapter,
    managerUrl: options.desktopManagerUrl ?? process.env.GROKBOT_DESKTOP_MANAGER_URL ?? 'http://127.0.0.1:8890',
    token: options.desktopManagerToken ?? process.env.GROKBOT_DESKTOP_TOKEN,
    fetchImpl: options.desktopFetch,
    allowedHosts: options.allowedBrowserHosts ?? [],
    resolveHost: options.resolveBrowserHost,
    chromium: options.chromium
  });
  const filesystemAdapter = options.filesystemAdapter ?? createFilesystemRegistryAdapter({
    registry,
    desktopAdapter,
    managerUrl: options.desktopManagerUrl ?? process.env.GROKBOT_DESKTOP_MANAGER_URL ?? 'http://127.0.0.1:8890',
    token: options.desktopManagerToken ?? process.env.GROKBOT_DESKTOP_TOKEN,
    fetchImpl: options.desktopFetch
  });

  const terminalAdapter = options.terminalAdapter ?? createTerminalRegistryAdapter({
    registry,
    desktopAdapter,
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

  const legacyModel = options.modelApiKey ? createResponsesApiModel({
    baseUrl: options.modelBaseUrl ?? 'https://api.x.ai/v1',
    apiKey: options.modelApiKey,
    model: options.modelName ?? 'grok-4.1-fast',
    fetchImpl: options.modelFetch,
    timeoutMs: options.modelTimeoutMs
  }) : null;
  const providerConfig = options.providers ?? (() => {
    const raw = process.env.GROKBOT_PROVIDER_CONFIG ?? '';
    if (!raw) return {};
    let value;
    try { value = JSON.parse(raw); }
    catch (error) { throw new Error('GROKBOT_PROVIDER_CONFIG is invalid JSON: ' + error.message); }
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new TypeError('GROKBOT_PROVIDER_CONFIG must contain an object keyed by provider ID');
    }
    return value;
  })();
  const defaultModel = options.defaultModel ?? process.env.GROKBOT_DEFAULT_MODEL ?? null;
  const fallbackModels = options.fallbackModels ?? String(process.env.GROKBOT_FALLBACK_MODELS ?? '')
    .split(',').map((item) => item.trim()).filter(Boolean);
  const providerEnabled = Object.keys(providerConfig).length > 0 || !!defaultModel || fallbackModels.length > 0;
  const providerManager = options.providerManager ?? (!options.model && providerEnabled
    ? createProviderManagerModel({
        providers: providerConfig,
        defaultModel,
        fallbackModels,
        fetchImpl: options.providerFetch,
        timeoutMs: options.providerTimeoutMs,
        onUsage: async (usage) => {
          if (usage.agentId && usage.taskId) {
            await agentStore.updateTask(usage.agentId, usage.taskId, {
              event: { type: 'model.usage', ...usage, at: new Date().toISOString() }
            });
          }
          try { await options.onModelUsage?.(usage); } catch {}
        }
      })
    : null);
  const model = options.model ?? providerManager ?? legacyModel;

  const baseSystemPrompt = options.systemPrompt ?? '';
  const runtime = createAgentRuntime({
    registry,
    model: model ?? {
      respond: async () => {
        throw new Error('No model provider configured. Set GROKBOT_MODEL_API_KEY or supply a model adapter.');
      }
    },
    store: agentStore,
    systemPrompt: ({ request }) => {
      const rolePrompt = getAgentRole(request.agentConfig?.role ?? 'custom').systemPrompt;
      return [baseSystemPrompt, rolePrompt].filter(Boolean).join('\n\n');
    },
    maxSteps: options.maxSteps,
    maxToolCalls: options.maxToolCalls,
    taskLeaseMs: options.taskLeaseMs,
    taskHeartbeatIntervalMs: options.taskHeartbeatIntervalMs,
    taskMaxAttempts: options.taskMaxAttempts,
    onEvent: options.onRuntimeEvent
  });

  const orchestratorAdapter = createAgentOrchestrator({
    registry,
    store: agentStore,
    getAgentConfig: (agentId) => agentStore.getAgentConfig(agentId),
    runTurn: (request) => runTurn(request),
    dispatchSpecialist: options.dispatchSpecialist
  });
  const dagScheduler = createDagScheduler({
    store: agentStore,
    getAgentConfig: (agentId) => agentStore.getAgentConfig(agentId),
    runTurn: (request) => runTurn(request)
  });
  const taskRecoveryIntervalMs = options.taskRecoveryIntervalMs ?? 5000;
  const taskRetryBaseDelayMs = options.taskRetryBaseDelayMs ?? 5000;
  const taskRetryMaxDelayMs = options.taskRetryMaxDelayMs ?? 60_000;
  const taskRecoveryConcurrency = options.taskRecoveryConcurrency ?? 2;
  if (!Number.isInteger(taskRecoveryIntervalMs) || taskRecoveryIntervalMs < 250 || taskRecoveryIntervalMs > 60_000) {
    throw new TypeError('taskRecoveryIntervalMs must be between 250 and 60000');
  }
  if (!Number.isInteger(taskRetryBaseDelayMs) || taskRetryBaseDelayMs < 100 || taskRetryBaseDelayMs > 10 * 60_000 ||
      !Number.isInteger(taskRetryMaxDelayMs) || taskRetryMaxDelayMs < taskRetryBaseDelayMs || taskRetryMaxDelayMs > 60 * 60_000) {
    throw new TypeError('Task retry backoff must be bounded between 100ms and 1 hour');
  }
  if (!Number.isInteger(taskRecoveryConcurrency) || taskRecoveryConcurrency < 1 || taskRecoveryConcurrency > 4) {
    throw new TypeError('taskRecoveryConcurrency must be between 1 and 4');
  }
  let recoveryTimer = null;
  let recoverySweepPromise = null;
  function startRecoveryLoop() {
    if (recoveryTimer) return;
    recoveryTimer = setInterval(() => {
      if (recoverySweepPromise) return;
      recoverySweepPromise = Promise.all([
        orchestratorAdapter.reconcileStalledTasks({
          baseDelayMs: taskRetryBaseDelayMs,
          maxDelayMs: taskRetryMaxDelayMs,
          maxConcurrent: taskRecoveryConcurrency
        }),
        dagScheduler.resumePending({ limit: 4, maxWaitMs: 1000 })
      ]).catch(() => null).finally(() => { recoverySweepPromise = null; });
    }, taskRecoveryIntervalMs);
    recoveryTimer.unref?.();
  }

  async function registerAgent(agentId, config = {}) {
    assertAgentId(agentId);
    if (!config || typeof config !== 'object' || Array.isArray(config)) {
      throw new TypeError('Agent configuration must be an object');
    }
    const previousConfig = await agentStore.getAgentConfig(agentId);
    if (providerManager && config.model !== undefined) providerManager.resolveModel(config.model);
    const role = config.role ?? previousConfig?.role ?? 'custom';
    const capabilities = resolveRoleCapabilities(role, config, previousConfig);
    const toolAssignments = config.toolAssignments ?? previousConfig?.toolAssignments ?? [];
    if (!Array.isArray(toolAssignments)) throw new TypeError('toolAssignments must be an array');
    for (const assignment of toolAssignments) {
      if (!assignment || typeof assignment.toolId !== 'string' ||
          !Array.isArray(assignment.scopes ?? []) ||
          (assignment.scopes ?? []).some((scope) => typeof scope !== 'string')) {
        throw new TypeError('Each tool assignment requires toolId and a string scopes array');
      }
      assertRoleToolAllowed(role, assignment.toolId);
    }
    const safeConfig = await agentStore.saveAgentConfig(agentId, {
      name: config.name ?? previousConfig?.name ?? agentId,
      role,
      model: config.model ?? previousConfig?.model ?? options.modelName ?? null,
      ...capabilities,
      toolAssignments,
      metadata: config.metadata ?? previousConfig?.metadata ?? {}
    });
    const nextAssignments = new Map(safeConfig.toolAssignments.map((item) => [item.toolId, item]));
    for (const previous of previousConfig?.toolAssignments ?? []) {
      const next = nextAssignments.get(previous.toolId);
      if (!next || JSON.stringify(next) !== JSON.stringify(previous)) {
        registry.revokeAgentTool(agentId, previous.toolId);
      }
    }
    if (previousConfig?.allowDesktopControl === true && safeConfig.allowDesktopControl !== true) {
      for (const toolId of ['desktop.click', 'desktop.double-click', 'desktop.move', 'desktop.type', 'desktop.key', 'desktop.scroll']) {
        registry.revokeAgentTool(agentId, toolId);
      }
    }
    if (previousConfig?.allowBrowserControl === true && safeConfig.allowBrowserControl !== true) {
      for (const toolId of ['browser.navigate', 'browser.click', 'browser.fill', 'browser.scroll', 'browser.tab.select', 'browser.tab.new', 'browser.tab.close']) {
        registry.revokeAgentTool(agentId, toolId);
      }
    }
    if (previousConfig?.allowBrowserNavigation === true && safeConfig.allowBrowserNavigation !== true) {
      registry.revokeAgentTool(agentId, 'browser.navigate');
    }
    if (previousConfig?.allowTerminalExecution === true && safeConfig.allowTerminalExecution !== true) {
      for (const id of ['terminal.start', 'terminal.poll', 'terminal.cancel']) {
        registry.revokeAgentTool(agentId, id);
      }
    }
    if (previousConfig?.allowDelegation === true && safeConfig.allowDelegation !== true) {
      registry.revokeAgentTool(agentId, 'agent.delegate');
    }
    const desktopTools = desktopAdapter.assignAgent(agentId, {
      allowDesktopControl: safeConfig.allowDesktopControl
    });
    const browserTools = await browserAdapter.assignAgent(agentId, {
      allowBrowserControl: safeConfig.allowBrowserControl,
      allowBrowserNavigation: safeConfig.allowBrowserNavigation
    });
    if (previousConfig?.allowFilesystemAccess === true &&
        safeConfig.allowFilesystemAccess !== true && safeConfig.allowFilesystemWrite !== true) {
      for (const id of ['filesystem.list', 'filesystem.stat', 'filesystem.read', 'filesystem.search']) {
        registry.revokeAgentTool(agentId, id);
      }
    }
    if (previousConfig?.allowFilesystemWrite === true && safeConfig.allowFilesystemWrite !== true) {
      for (const id of ['filesystem.write', 'filesystem.mkdir', 'filesystem.delete']) {
        registry.revokeAgentTool(agentId, id);
      }
    }
    const filesystemTools = filesystemAdapter.assignAgent(agentId, {
      allowFilesystemAccess: safeConfig.allowFilesystemAccess,
      allowFilesystemWrite: safeConfig.allowFilesystemWrite
    });
    const terminalTools = terminalAdapter.assignAgent(agentId, {
      allowTerminalExecution: safeConfig.allowTerminalExecution
    });
    const delegationTools = orchestratorAdapter.assignAgent(agentId, {
      role: safeConfig.role,
      allowDelegation: safeConfig.allowDelegation
    });
    for (const assignment of safeConfig.toolAssignments) {
      registry.assignAgentTool(agentId, assignment.toolId, {
        scopes: assignment.scopes ?? [],
        maxPermissionLevel: assignment.maxPermissionLevel ?? 'read-only'
      });
    }
    return {
      agentId,
      config: safeConfig,
      assignedTools: [...desktopTools, ...browserTools, ...filesystemTools, ...terminalTools, ...delegationTools],
      discoveredTools: registry.discover(agentId).map((tool) => ({
        id: tool.id, version: tool.version, name: tool.name, permission: tool.permissions.level
      }))
    };
  }

  async function connectMcpServer(config) {
    const safeConfig = validateMcpServerConfig(config, {
      allowedRemoteHosts: options.allowedMcpRemoteHosts ?? []
    });
    const installed = supervisor.addServer(safeConfig);
    try {
      await agentStore.saveMcpServerConfig(safeConfig);
    } catch (error) {
      await supervisor.removeServer(safeConfig.id);
      throw error;
    }
    const results = [];
    for (const agentId of Object.keys(safeConfig.agentAccess ?? {})) {
      results.push(await mcpBridge.connectAndSync(safeConfig.id, agentId));
    }
    return { installed, agents: results };
  }

  async function assignTool(agentId, assignment) {
    assertAgentId(agentId);
    const config = await agentStore.getAgentConfig(agentId);
    if (!config) throw new Error('Agent is not registered');
    const next = {
      toolId: assignment?.toolId,
      scopes: assignment?.scopes ?? [],
      maxPermissionLevel: assignment?.maxPermissionLevel ?? 'read-only'
    };
    if (typeof next.toolId !== 'string' || !Array.isArray(next.scopes) ||
        next.scopes.some((scope) => typeof scope !== 'string')) {
      throw new TypeError('Tool assignment requires a toolId and scopes array');
    }
    assertRoleToolAllowed(config.role ?? 'custom', next.toolId);
    if (next.toolId === 'agent.delegate' && config.allowDelegation !== true) {
      throw new Error('Agent delegation is not enabled for this coordinator');
    }
    const assignments = [...(config.toolAssignments ?? []).filter((item) => item.toolId !== next.toolId), next];
    await agentStore.saveAgentConfig(agentId, { ...config, toolAssignments: assignments });
    return registry.assignAgentTool(agentId, next.toolId, {
      scopes: next.scopes,
      maxPermissionLevel: next.maxPermissionLevel
    });
  }

  async function revokeTool(agentId, toolId) {
    assertAgentId(agentId);
    const config = await agentStore.getAgentConfig(agentId);
    if (!config) throw new Error('Agent is not registered');
    if (toolId === 'desktop.screenshot') {
      throw new Error('The baseline desktop screenshot tool is required by the current computer-use runtime');
    }
    const desktopControlIds = ['desktop.click', 'desktop.type', 'desktop.key'];
    if (desktopControlIds.includes(toolId)) {
      const assignments = (config.toolAssignments ?? []).filter((item) => !desktopControlIds.includes(item.toolId));
      await agentStore.saveAgentConfig(agentId, { ...config, allowDesktopControl: false, toolAssignments: assignments });
      for (const id of desktopControlIds) registry.revokeAgentTool(agentId, id);
      return true;
    }
    const browserControlIds = ['browser.navigate', 'browser.click', 'browser.fill', 'browser.scroll', 'browser.tab.select', 'browser.tab.new', 'browser.tab.close'];
    if (browserControlIds.includes(toolId)) {
      await agentStore.saveAgentConfig(agentId, {
        ...config, allowBrowserControl: false, allowBrowserNavigation: false
      });
      for (const id of browserControlIds) registry.revokeAgentTool(agentId, id);
      return true;
    }
    const filesystemWriteIds = ['filesystem.write', 'filesystem.mkdir', 'filesystem.delete'];
    if (filesystemWriteIds.includes(toolId)) {
      await agentStore.saveAgentConfig(agentId, { ...config, allowFilesystemWrite: false });
      for (const id of filesystemWriteIds) registry.revokeAgentTool(agentId, id);
      return true;
    }
    const filesystemReadIds = ['filesystem.list', 'filesystem.stat', 'filesystem.read', 'filesystem.search'];
    if (filesystemReadIds.includes(toolId)) {
      await agentStore.saveAgentConfig(agentId, {
        ...config, allowFilesystemAccess: false, allowFilesystemWrite: false
      });
      for (const id of [...filesystemReadIds, ...filesystemWriteIds]) registry.revokeAgentTool(agentId, id);
      return true;
    }
    if (toolId === 'agent.delegate') {
      if (config.role !== 'coordinator') throw new Error('Only a coordinator may hold the delegation capability');
      await agentStore.saveAgentConfig(agentId, { ...config, allowDelegation: false });
      registry.revokeAgentTool(agentId, 'agent.delegate');
      return true;
    }
    const terminalToolIds = ['terminal.start', 'terminal.poll', 'terminal.cancel'];
    if (terminalToolIds.includes(toolId)) {
      await agentStore.saveAgentConfig(agentId, { ...config, allowTerminalExecution: false });
      for (const id of terminalToolIds) registry.revokeAgentTool(agentId, id);
      return true;
    }
    const assignments = (config.toolAssignments ?? []).filter((item) => item.toolId !== toolId);
    await agentStore.saveAgentConfig(agentId, { ...config, toolAssignments: assignments });
    return registry.revokeAgentTool(agentId, toolId);
  }

  let initializePromise;
  async function initialize() {
    if (initializePromise) return initializePromise;
    const attempt = (async () => {
      await agentStore.initialize?.();
      const restoredAgents = [];
      const restoredServers = [];
      const failures = [];
      for (const { agentId, config } of await agentStore.listAgents()) {
        try {
          // Re-validate persisted role and capability flags before assigning
          // any tools. Startup must never trust a modified config file.
          const role = config.role ?? 'custom';
          if (providerManager && config.model) providerManager.resolveModel(config.model);
          const capabilities = resolveRoleCapabilities(role, config, config);
          desktopAdapter.assignAgent(agentId, { allowDesktopControl: capabilities.allowDesktopControl });
          await browserAdapter.assignAgent(agentId, {
            allowBrowserControl: capabilities.allowBrowserControl,
            allowBrowserNavigation: capabilities.allowBrowserNavigation
          });
          filesystemAdapter.assignAgent(agentId, {
            allowFilesystemAccess: capabilities.allowFilesystemAccess,
            allowFilesystemWrite: capabilities.allowFilesystemWrite
          });
          terminalAdapter.assignAgent(agentId, { allowTerminalExecution: capabilities.allowTerminalExecution });
          orchestratorAdapter.assignAgent(agentId, {
            role, allowDelegation: capabilities.allowDelegation
          });
          for (const assignment of config.toolAssignments ?? []) {
            if (!assignment || typeof assignment.toolId !== 'string' ||
                !Array.isArray(assignment.scopes ?? []) ||
                (assignment.scopes ?? []).some((scope) => typeof scope !== 'string')) {
              throw new TypeError('Persisted tool assignment is invalid');
            }
            assertRoleToolAllowed(role, assignment.toolId);
            if (assignment.toolId === 'agent.delegate') {
              if (role !== 'coordinator' || config.allowDelegation !== true) {
                throw new Error('Persisted delegation grant does not match the coordinator role');
              }
              continue; // orchestratorAdapter already restored this centrally granted tool
            }
            registry.assignAgentTool(agentId, assignment.toolId, {
              scopes: assignment.scopes ?? [],
              maxPermissionLevel: assignment.maxPermissionLevel ?? 'read-only'
            });
          }
          restoredAgents.push(agentId);
        } catch (error) {
          failures.push({ agentId, stage: 'agent-restore', error: String(error?.message ?? error).slice(0, 500) });
        }
      }
      for (const config of await agentStore.listMcpServerConfigs()) {
        try {
          if (!supervisor.listServers().some((server) => server.id === config.id)) {
            supervisor.addServer(config);
          }
          const agents = [];
          for (const agentId of Object.keys(config.agentAccess ?? {})) {
            try {
              agents.push(await mcpBridge.connectAndSync(config.id, agentId));
            } catch (error) {
              failures.push({ serverId: config.id, agentId, stage: 'mcp-connect', error: String(error?.message ?? error).slice(0, 500) });
            }
          }
          restoredServers.push({ serverId: config.id, agents });
        } catch (error) {
          failures.push({ serverId: config.id, stage: 'mcp-restore', error: String(error?.message ?? error).slice(0, 500) });
        }
      }
      const taskRecovery = await orchestratorAdapter.reconcileStalledTasks({
        baseDelayMs: taskRetryBaseDelayMs,
        maxDelayMs: taskRetryMaxDelayMs,
        maxConcurrent: taskRecoveryConcurrency
      });
      const dagRecovery = await dagScheduler.resumePending({ limit: 4, maxWaitMs: 1000 });
      startRecoveryLoop();
      return { restoredAgents, restoredServers, failures, taskRecovery, dagRecovery };
    })();
    initializePromise = attempt.catch((error) => {
      // Store initialization and task reconciliation are retryable after an
      // operator repairs legacy data or a transient startup dependency.
      initializePromise = undefined;
      throw error;
    });
    return initializePromise;
  }

  async function reconnectMcpServer(serverId, agentId) {
    assertAgentId(agentId);
    const config = await agentStore.getMcpServerConfig(serverId);
    if (!config || !Object.hasOwn(config.agentAccess ?? {}, agentId)) {
      throw new Error('MCP server is not assigned to this agent');
    }
    return mcpBridge.connectAndSync(serverId, agentId);
  }

  async function removeMcpServer(serverId) {
    const config = await agentStore.getMcpServerConfig(serverId);
    if (!config) return false;
    for (const agentId of Object.keys(config.agentAccess ?? {})) {
      const prefix = 'mcp.' + serverId + '.';
      for (const tool of registry.discover(agentId).filter((item) => item.id.startsWith(prefix))) {
        registry.revokeAgentTool(agentId, tool.id);
        registry.setEnabled(tool.id, tool.version, false);
      }
    }
    await supervisor.removeServer(serverId);
    return agentStore.deleteMcpServerConfig(serverId);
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
    if (recoveryTimer) clearInterval(recoveryTimer);
    recoveryTimer = null;
    await recoverySweepPromise?.catch(() => null);
    approvalBroker.rejectAll();
    await browserAdapter.close();
    for (const server of supervisor.listServers()) {
      for (const connection of server.connections ?? []) {
        await supervisor.disconnect(server.id, connection.agentId);
      }
    }
    await agentStore.close?.();
  }

  return {
    registerAgent,
    assignTool,
    revokeTool,
    initialize,
    runTurn,
    connectMcpServer,
    reconnectMcpServer,
    removeMcpServer,
    listAgents: () => agentStore.listAgents(),
    listTasks: (agentId) => agentStore.listTasks(agentId),
    listAllTasks: (taskOptions) => agentStore.listAllTasks(taskOptions),
    delegateTask: (coordinatorAgentId, input, delegateOptions) =>
      orchestratorAdapter.delegateFromUser(coordinatorAgentId, input, delegateOptions),
    startDelegationTask: (coordinatorAgentId, input, delegateOptions) =>
      orchestratorAdapter.startDelegationFromUser(coordinatorAgentId, input, delegateOptions),
    scheduleDag: (nodes, scheduleOptions) => dagScheduler.schedule(nodes, scheduleOptions),
    resumeDag: (dagRunId, resumeOptions) => dagScheduler.resumeDag(dagRunId, resumeOptions),
    resumePendingDagRuns: (resumeOptions) => dagScheduler.resumePending(resumeOptions),
    listDagRuns: (runOptions) => agentStore.listDagRuns?.(runOptions) ?? Promise.resolve([]),
    resumeDag: (dagRunId, resumeOptions) => dagScheduler.resumeDag(dagRunId, resumeOptions),
    resumePendingDagRuns: (resumeOptions) => dagScheduler.resumePending(resumeOptions),
    listDagRuns: (runOptions) => agentStore.listDagRuns?.(runOptions) ?? Promise.resolve([]),
    cancelDelegation: (coordinatorAgentId, workerTaskId) =>
      orchestratorAdapter.cancel(coordinatorAgentId, workerTaskId),
    cancelTask: async (agentId, taskId, reason) => {
      assertAgentId(agentId);
      if (typeof taskId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(taskId)) throw new TypeError('Invalid task ID');
      if (typeof agentStore.requestTaskCancellation !== 'function') throw new Error('Durable cross-process cancellation requires the SQLite agent store');
      return agentStore.requestTaskCancellation(agentId, taskId, reason);
    },
    sendAgentMessage: async (message) => {
      if (typeof agentStore.sendAgentMessage !== 'function') throw new Error('Durable messaging requires the SQLite agent store');
      assertAgentId(message?.senderAgentId);
      assertAgentId(message?.recipientAgentId);
      if (!await agentStore.getAgentConfig(message.senderAgentId)) throw new Error('Message sender must be a registered agent');
      if (!await agentStore.getAgentConfig(message.recipientAgentId)) throw new Error('Message recipient must be a registered agent');
      return agentStore.sendAgentMessage(message);
    },
    receiveAgentMessages: (agentId, messageOptions) => {
      assertAgentId(agentId);
      if (typeof agentStore.receiveAgentMessages !== 'function') throw new Error('Durable messaging requires the SQLite agent store');
      return agentStore.receiveAgentMessages(agentId, messageOptions);
    },
    claimAgentMessages: (agentId, ownerId, messageOptions) => {
      assertAgentId(agentId);
      if (typeof agentStore.claimAgentMessages !== 'function') throw new Error('Leased durable messaging requires the SQLite agent store');
      return agentStore.claimAgentMessages(agentId, ownerId, messageOptions);
    },
    releaseAgentMessageClaim: (agentId, messageId, ownerId) => {
      assertAgentId(agentId);
      if (typeof agentStore.releaseAgentMessageClaim !== 'function') throw new Error('Leased durable messaging requires the SQLite agent store');
      return agentStore.releaseAgentMessageClaim(agentId, messageId, ownerId);
    },
    acknowledgeAgentMessage: (agentId, messageId, ownerId) => {
      assertAgentId(agentId);
      if (typeof agentStore.acknowledgeAgentMessage !== 'function') throw new Error('Leased durable messaging requires the SQLite agent store');
      return agentStore.acknowledgeAgentMessage(agentId, messageId, ownerId);
    },
    deliverAgentMessages: async (agentId, handler, messageOptions = {}) => {
      assertAgentId(agentId);
      if (typeof handler !== 'function') throw new TypeError('Message handler must be a function');
      if (typeof agentStore.claimAgentMessages !== 'function') throw new Error('Leased durable messaging requires the SQLite agent store');
      const ownerId = messageOptions.ownerId ?? ('p' + process.pid + '-' + randomUUID());
      const leaseMs = messageOptions.leaseMs ?? 30_000;
      const limit = messageOptions.limit ?? 20;
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new TypeError('Message delivery limit must be between 1 and 100');
      const delivered = [];
      const failures = [];
      for (let index = 0; index < limit; index++) {
        const batch = await agentStore.claimAgentMessages(agentId, ownerId, { limit: 1, leaseMs });
        if (!batch.length) break;
        const message = batch[0];
        let heartbeatTimer;
        let heartbeatFailed = false;
        let heartbeatBusy = false;
        heartbeatTimer = setInterval(async () => {
          if (heartbeatBusy || heartbeatFailed) return;
          heartbeatBusy = true;
          try {
            heartbeatFailed = !await agentStore.renewAgentMessageClaim(agentId, message.messageId, ownerId, leaseMs);
          } catch { heartbeatFailed = true; }
          finally { heartbeatBusy = false; }
        }, Math.max(10, Math.floor(leaseMs / 3)));
        try {
          await handler(message, { idempotencyKey: message.messageId });
          if (heartbeatFailed) throw new Error('Message delivery claim was lost before acknowledgement');
          if (!await agentStore.acknowledgeAgentMessage(agentId, message.messageId, ownerId)) {
            throw new Error('Message acknowledgement rejected because the delivery claim expired or changed owner');
          }
          delivered.push(message.messageId);
        } catch (error) {
          await agentStore.releaseAgentMessageClaim(agentId, message.messageId, ownerId).catch(() => false);
          failures.push({ messageId: message.messageId, error: String(error?.message ?? error).slice(0, 500) });
          break;
        } finally {
          clearInterval(heartbeatTimer);
        }
      }
      return { delivered, failures };
    },
    reconcileStalledTasks: (reconcileOptions) =>
      orchestratorAdapter.reconcileStalledTasks(reconcileOptions),
    recoverInterruptedTasks: (recoveryOptions) =>
      orchestratorAdapter.recoverInterruptedTasks(recoveryOptions),
    listAgentRoles: () => Object.entries(AGENT_ROLES).map(([id, value]) => ({
      id, description: value.description, capabilities: value.capabilities
    })),
    listProviders: () => providerManager?.listProviders() ?? [],
    healthCheckProvider: (providerId, signal) => {
      if (!providerManager) throw new Error('Provider manager is not enabled');
      return providerManager.healthCheck(providerId, signal);
    },
    resolveProviderModel: (modelRef) => {
      if (!providerManager) throw new Error('Provider manager is not enabled');
      return providerManager.resolveModel(modelRef);
    },
    getTask: (agentId, taskId) => agentStore.getTask(agentId, taskId),
    getAgentConfig: (agentId) => agentStore.getAgentConfig(agentId),
    discoverTools: (agentId) => registry.discover(agentId),
    invokeTool: async (agentId, toolId, input, toolOptions = {}) => {
      assertAgentId(agentId);
      if (typeof toolId !== 'string' || !toolId || toolId.length > 256) {
        throw new TypeError('A valid tool ID is required');
      }
      if (!input || typeof input !== 'object' || Array.isArray(input)) {
        throw new TypeError('Tool input must be a JSON object');
      }
      const descriptor = registry.discover(agentId).find((item) => item.id === toolId);
      if (!descriptor) {
        const error = new Error('Tool is not assigned to this agent');
        error.status = 403;
        throw error;
      }
      const taskId = toolOptions.taskId ?? randomUUID();
      if (typeof taskId !== 'string' || taskId.length > 128) throw new TypeError('Invalid task ID');
      return registry.invoke({
        toolId: descriptor.id,
        version: descriptor.version,
        agentId,
        taskId,
        input,
        signal: toolOptions.signal
      });
    },
    ensureDesktop: (agentId, signal) => desktopAdapter.ensureDesktop(agentId, signal),
    browserAdapter,
    filesystemAdapter,
    terminalAdapter,
    orchestratorAdapter,
    listMcpServers: () => supervisor.listServers(),
    mcpHealth: (serverId, agentId) => supervisor.health(serverId, agentId),
    listApprovals: () => approvalBroker.listPending(),
    resolveApproval: (approvalId, decision) => approvalBroker.resolveApproval(approvalId, decision),
    listToolResults: (agentId, listOptions) => fileToolStore.listResults(agentId, listOptions),
    getToolResult: (agentId, traceId) => fileToolStore.getResult(agentId, traceId),
    readToolArtifact: (agentId, traceId) => fileToolStore.readArtifact(agentId, traceId),
    putTaskArtifact: (actorAgentId, taskId, name, content, artifactOptions) => {
      assertAgentId(actorAgentId);
      if (typeof agentStore.putTaskArtifact !== 'function') throw new Error('Shared task artifacts require the SQLite agent store');
      return agentStore.putTaskArtifact(actorAgentId, taskId, name, content, artifactOptions);
    },
    putTaskContext: (actorAgentId, taskId, name, content, provenance) => {
      assertAgentId(actorAgentId);
      if (typeof agentStore.putTaskArtifact !== 'function') throw new Error('Shared task context requires the SQLite agent store');
      return agentStore.putTaskArtifact(actorAgentId, taskId, name, content, {
        kind: 'context', mediaType: 'text/plain', provenance
      });
    },
    grantTaskContext: async (actorAgentId, taskId, granteeAgentId) => {
      assertAgentId(actorAgentId); assertAgentId(granteeAgentId);
      if (!await agentStore.getAgentConfig(actorAgentId) || !await agentStore.getAgentConfig(granteeAgentId)) {
        throw new Error('Both context owner and grantee must be registered agents');
      }
      if (typeof agentStore.grantTaskContext !== 'function') throw new Error('Shared task context requires the SQLite agent store');
      return agentStore.grantTaskContext(actorAgentId, taskId, granteeAgentId);
    },
    revokeTaskContext: (actorAgentId, taskId, granteeAgentId) => {
      assertAgentId(actorAgentId);
      if (typeof agentStore.revokeTaskContext !== 'function') throw new Error('Shared task context requires the SQLite agent store');
      return agentStore.revokeTaskContext(actorAgentId, taskId, granteeAgentId);
    },
    listTaskArtifacts: (requesterAgentId, ownerAgentId, taskId, listOptions) => {
      if (typeof agentStore.listTaskArtifacts !== 'function') throw new Error('Shared task artifacts require the SQLite agent store');
      return agentStore.listTaskArtifacts(requesterAgentId, ownerAgentId, taskId, listOptions);
    },
    readTaskArtifact: (requesterAgentId, artifactId) => {
      if (typeof agentStore.readTaskArtifact !== 'function') throw new Error('Shared task artifacts require the SQLite agent store');
      return agentStore.readTaskArtifact(requesterAgentId, artifactId);
    },
    getTaskContext: (requesterAgentId, ownerAgentId, taskId, contextOptions) => {
      if (typeof agentStore.getTaskContext !== 'function') throw new Error('Shared task context requires the SQLite agent store');
      return agentStore.getTaskContext(requesterAgentId, ownerAgentId, taskId, contextOptions);
    },
    registry,
    supervisor,
    desktopAdapter,
    agentStore,
    fileToolStore,
    approvalBroker,
    close
  };
}
