import { randomUUID } from 'node:crypto';

const SPECIALIST_ROLES = Object.freeze(['planner', 'developer', 'researcher', 'browser-operator', 'tester', 'debugger']);
const AGENT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const TASK_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const MAX_TASK_BYTES = 12 * 1024;
const MAX_DEPENDENCIES = 8;
const MAX_FALLBACKS = 2;
const MAX_CHILD_TASKS = 4;
const MAX_PER_COORDINATOR = 2;
const MAX_PER_WORKER = 1;
const MAX_GLOBAL_ACTIVE = 4;

const toolDescriptor = {
  id: 'agent.delegate',
  name: 'Delegate specialist task',
  description: 'Assign a bounded subtask to a registered specialist agent. Specialists cannot delegate further. Dependencies must refer to completed tasks previously delegated by this parent task. Returns a structured task ID, role, status and result.',
  version: '1.0.0',
  category: 'ai',
  inputSchema: {
    type: 'object',
    properties: {
      role: { type: 'string', enum: SPECIALIST_ROLES },
      targetAgentId: { type: 'string', minLength: 1, maxLength: 64 },
      task: { type: 'string', minLength: 1, maxLength: MAX_TASK_BYTES },
      dependsOn: {
        type: 'array', maxItems: MAX_DEPENDENCIES,
        items: {
          type: 'object',
          properties: {
            agentId: { type: 'string', minLength: 1, maxLength: 64 },
            taskId: { type: 'string', minLength: 1, maxLength: 128 }
          },
          required: ['agentId', 'taskId'], additionalProperties: false
        }
      },
      fallbackAgentIds: {
        type: 'array', maxItems: MAX_FALLBACKS,
        items: { type: 'string', minLength: 1, maxLength: 64 }
      },
      maxAttempts: { type: 'integer', minimum: 1, maximum: 2 }
    },
    required: ['role', 'targetAgentId', 'task'],
    additionalProperties: false
  },
  outputSchema: { type: 'object' },
  permissions: { level: 'normal-execution', scopes: ['agents:delegate'] },
  supportedAgents: ['*'],
  execution: {
    environment: 'worker', timeoutMs: 240000,
    maxInputBytes: 20 * 1024, maxOutputBytes: 96 * 1024,
    maxConcurrent: MAX_GLOBAL_ACTIVE, retryPolicy: 'never', maxRetries: 0
  },
  security: { classification: 'internal', requiresApproval: false, redactFields: ['task'] },
  documentation: 'Coordinator-only, one-level specialist delegation. Child execution remains behind the normal agent runtime and central tool registry.'
};

function countActive(map, key) { return map.get(key) ?? 0; }
function changeCount(map, key, delta) {
  const next = countActive(map, key) + delta;
  if (next <= 0) map.delete(key);
  else map.set(key, next);
}
function validateDependencies(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_DEPENDENCIES) throw new TypeError('dependsOn must contain no more than eight task references');
  const seen = new Set();
  return value.map((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry) ||
        !AGENT_ID.test(entry.agentId ?? '') || !TASK_ID.test(entry.taskId ?? '')) {
      throw new TypeError('Each dependency requires a valid agentId and taskId');
    }
    const key = entry.agentId + ':' + entry.taskId;
    if (seen.has(key)) throw new TypeError('A task dependency cannot be repeated');
    seen.add(key);
    return { agentId: entry.agentId, taskId: entry.taskId };
  });
}

export function createAgentOrchestrator(options = {}) {
  const { registry, store, getAgentConfig, runTurn } = options;
  // Production defaults to the existing in-process runtime. Tests and hosts may
  // inject a process boundary while retaining the same durable task/lease model.
  const dispatchSpecialist = options.dispatchSpecialist ?? runTurn;
  const createId = options.randomUUID ?? randomUUID;
  if (!registry || typeof registry.register !== 'function' || typeof registry.assignAgentTool !== 'function') {
    throw new TypeError('A central tool registry is required');
  }
  if (!store || typeof store.getTask !== 'function' || typeof store.updateTask !== 'function') {
    throw new TypeError('Persistent agent task store is required');
  }
  if (typeof getAgentConfig !== 'function' || typeof runTurn !== 'function' || typeof dispatchSpecialist !== 'function') {
    throw new TypeError('Agent configuration and runtime callbacks are required');
  }

  const activeCoordinators = new Map();
  const activeWorkers = new Map();
  const activeTasks = new Map();
  const activeParentReservations = new Map();
  const parentDelegations = new Map();
  let globalActive = 0;
  let registered = false;

  async function emitParent(coordinatorAgentId, parentTaskId, event) {
    await store.updateTask(coordinatorAgentId, parentTaskId, {
      heartbeatAt: new Date().toISOString(),
      event: { ...event, at: new Date().toISOString() }
    });
  }

  async function validateCandidate(coordinatorAgentId, candidateId, role) {
    if (typeof candidateId !== 'string' || !AGENT_ID.test(candidateId) || candidateId === coordinatorAgentId) {
      throw new TypeError('Delegation target must be a different registered agent');
    }
    const config = await getAgentConfig(candidateId);
    if (!config) throw new Error('Delegation target is not registered: ' + candidateId);
    if (!SPECIALIST_ROLES.includes(config.role) || config.role !== role) {
      throw new Error('Delegation target must have the requested specialist role: ' + role);
    }
    return config;
  }

  async function assertDependenciesComplete(parentTask, dependencies) {
    const linked = new Set((parentTask.events ?? [])
      .filter((event) => event?.type === 'delegation.completed')
      .map((event) => event.workerAgentId + ':' + event.workerTaskId));
    for (const dependency of dependencies) {
      const key = dependency.agentId + ':' + dependency.taskId;
      if (!linked.has(key)) throw new Error('Dependencies must reference a completed child task of the current parent task');
      const record = await store.getTask(dependency.agentId, dependency.taskId);
      if (!record || record.status !== 'completed') throw new Error('A dependent task is not completed: ' + dependency.taskId);
    }
  }

  async function invoke(coordinatorAgentId, parentTaskId, input, signal) {
    if (typeof coordinatorAgentId !== 'string' || !AGENT_ID.test(coordinatorAgentId) ||
        typeof parentTaskId !== 'string' || !TASK_ID.test(parentTaskId)) {
      throw new TypeError('Delegation requires a valid coordinator and parent task');
    }
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('Delegation input must be an object');
    if (!SPECIALIST_ROLES.includes(input.role)) throw new TypeError('A specialist role is required');
    if (typeof input.task !== 'string' || !input.task.trim() || Buffer.byteLength(input.task, 'utf8') > MAX_TASK_BYTES) {
      throw new TypeError('Delegated task must contain 1-12288 UTF-8 bytes');
    }
    const coordinator = await getAgentConfig(coordinatorAgentId);
    if (!coordinator || coordinator.role !== 'coordinator' || coordinator.allowDelegation !== true) {
      throw new Error('Only an enabled coordinator agent may delegate work');
    }
    const parentTask = await store.getTask(coordinatorAgentId, parentTaskId);
    if (!parentTask || parentTask.status !== 'running' || parentTask.parentTask) {
      throw new Error('Delegation parent must be an active top-level coordinator task');
    }

    const dependencies = validateDependencies(input.dependsOn);
    await assertDependenciesComplete(parentTask, dependencies);
    const childCount = (parentTask.events ?? []).filter((event) => event?.type === 'delegation.started').length;
    if (childCount >= MAX_CHILD_TASKS) throw new Error('Parent task reached its four-child delegation budget');
    if (countActive(activeCoordinators, coordinatorAgentId) >= MAX_PER_COORDINATOR) {
      throw new Error('Coordinator already has two active specialist tasks');
    }
    if (globalActive >= MAX_GLOBAL_ACTIVE) throw new Error('The orchestration system reached its active task limit');

    const candidates = [input.targetAgentId, ...(input.fallbackAgentIds ?? [])];
    if (candidates.some((value) => typeof value !== 'string' || !AGENT_ID.test(value)) ||
        new Set(candidates).size !== candidates.length || candidates.length > MAX_FALLBACKS + 1) {
      throw new TypeError('Fallback targets must be up to two distinct valid agent IDs');
    }
    const candidateConfigs = [];
    for (const candidate of candidates) candidateConfigs.push(await validateCandidate(coordinatorAgentId, candidate, input.role));
    const maxAttempts = input.maxAttempts ?? Math.min(2, candidates.length);
    if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 2 || maxAttempts > candidates.length) {
      throw new TypeError('maxAttempts must be 1-2 and cannot exceed the target/fallback count');
    }
    if (signal?.aborted) throw new Error('Delegation cancelled before specialist started');

    // Re-read the parent after candidate validation (which awaits) and reserve
    // its child budget synchronously before writing or starting a worker.
    const parentKey = coordinatorAgentId + ':' + parentTaskId;
    const latestParent = await store.getTask(coordinatorAgentId, parentTaskId);
    if (!latestParent || latestParent.status !== 'running' || latestParent.parentTask) {
      throw new Error('Delegation parent is no longer active');
    }
    const persistedChildCount = (latestParent.events ?? []).filter((event) => event?.type === 'delegation.started').length;
    if (persistedChildCount + countActive(activeParentReservations, parentKey) >= MAX_CHILD_TASKS) {
      throw new Error('Parent task reached its four-child delegation budget');
    }
    changeCount(activeParentReservations, parentKey, 1);
    try {
      await emitParent(coordinatorAgentId, parentTaskId, {
        type: 'delegation.started', role: input.role, targetAgentId: input.targetAgentId, dependsOn: dependencies
      });

      let lastFailure = null;
      let attemptsUsed = 0;
      for (let index = 0; index < maxAttempts; index++) {
        if (countActive(activeCoordinators, coordinatorAgentId) >= MAX_PER_COORDINATOR || globalActive >= MAX_GLOBAL_ACTIVE) {
          const message = countActive(activeCoordinators, coordinatorAgentId) >= MAX_PER_COORDINATOR
            ? 'Coordinator already has two active specialist tasks'
            : 'The orchestration system reached its active task limit';
          lastFailure = { status: 'busy', agentId: coordinatorAgentId, message };
          await emitParent(coordinatorAgentId, parentTaskId, {
            type: 'delegation.failed', role: input.role, status: 'busy', message
          });
          break;
        }
        const workerAgentId = candidates[index];
        if (countActive(activeWorkers, workerAgentId) >= MAX_PER_WORKER) {
          lastFailure = { status: 'busy', agentId: workerAgentId, message: 'Specialist already has an active task' };
          continue;
        }
        const workerTaskId = createId();
        if (typeof workerTaskId !== 'string' || !TASK_ID.test(workerTaskId)) throw new Error('Task ID generator returned an invalid ID');
        const controller = new AbortController();
        const cancelFromParent = () => controller.abort(signal?.reason ?? new Error('Parent task cancelled'));
        if (signal?.aborted) cancelFromParent();
        else signal?.addEventListener('abort', cancelFromParent, { once: true });
        activeTasks.set(workerTaskId, { coordinatorAgentId, parentTaskId, workerAgentId, controller });
        changeCount(activeCoordinators, coordinatorAgentId, 1);
        changeCount(activeWorkers, workerAgentId, 1);
        globalActive++;
        attemptsUsed++;

        let result = null;
        let failure = null;
        try {
          // Persist exactly one child-start event while inside the cleanup
          // scope so a storage failure cannot leak in-memory concurrency slots.
          await emitParent(coordinatorAgentId, parentTaskId, {
            type: 'delegation.worker.started',
            role: input.role,
            workerAgentId,
            workerTaskId,
            attempt: index + 1,
            dependencies
          });
          result = await dispatchSpecialist({
            agentId: workerAgentId, taskId: workerTaskId, input: input.task,
            signal: controller.signal,
            parentTask: { agentId: coordinatorAgentId, taskId: parentTaskId },
            dependencies, assignedRole: input.role, attempt: index + 1, maxAttempts,
            agentConfig: candidateConfigs[index], autoRecover: false
          });
          if (!result?.ok || result.status !== 'completed') {
            failure = {
              status: result?.status ?? 'failed',
              message: 'Specialist task did not complete successfully',
              toolCalls: result?.toolCalls ?? 0
            };
          }
        } catch (error) {
          const taskRecord = await store.getTask(workerAgentId, workerTaskId);
          failure = {
            status: taskRecord?.status ?? 'failed',
            message: String(error?.message ?? error).slice(0, 500),
            toolCalls: taskRecord?.toolCalls ?? 0
          };
        } finally {
          signal?.removeEventListener('abort', cancelFromParent);
          activeTasks.delete(workerTaskId);
          changeCount(activeCoordinators, coordinatorAgentId, -1);
          changeCount(activeWorkers, workerAgentId, -1);
          globalActive--;
        }

        if (!failure) {
          await emitParent(coordinatorAgentId, parentTaskId, {
            type: 'delegation.completed', role: input.role, workerAgentId, workerTaskId,
            attempt: index + 1, outputPreview: String(result.output ?? '').slice(0, 4000),
            toolCalls: result.toolCalls ?? 0
          });
          return {
            ok: true, status: 'completed', role: input.role, workerAgentId, workerTaskId,
            parentAgentId: coordinatorAgentId, parentTaskId, attempt: index + 1, dependencies,
            toolCalls: result.toolCalls ?? 0, output: String(result.output ?? '').slice(0, 12000)
          };
        }

        lastFailure = { ...failure, workerAgentId, workerTaskId };
        await emitParent(coordinatorAgentId, parentTaskId, {
          type: 'delegation.failed', role: input.role, workerAgentId, workerTaskId,
          attempt: index + 1, status: failure.status, message: failure.message, toolCalls: failure.toolCalls
        });
        // Never replay a task after it has executed a tool or could have performed a side effect.
        if (failure.toolCalls > 0 || ['cancelled', 'limit_reached', 'stalled'].includes(failure.status)) break;
        if (!['failed', 'interrupted'].includes(failure.status)) break;
      }

      return {
        ok: false, status: lastFailure?.status ?? 'failed', role: input.role,
        failedAgentId: lastFailure?.workerTaskId ? lastFailure.workerAgentId : (lastFailure?.agentId ?? null),
        failedTaskId: lastFailure?.workerTaskId ?? null,
        parentAgentId: coordinatorAgentId, parentTaskId,
        error: lastFailure?.message ?? 'No eligible specialist was available',
        attempts: attemptsUsed
      };
    } finally {
      changeCount(activeParentReservations, parentKey, -1);
    }
  }

  function register() {
    if (registered) return;
    registry.register({ descriptor: toolDescriptor, execute: (args, context) =>
      invoke(context.agentId, context.taskId, args, context.signal) });
    registered = true;
  }

  function assignAgent(agentId, config = {}) {
    if (typeof agentId !== 'string' || !AGENT_ID.test(agentId)) throw new TypeError('Invalid agent ID');
    register();
    if (config.role !== 'coordinator' || config.allowDelegation !== true) return [];
    return [registry.assignAgentTool(agentId, 'agent.delegate', {
      scopes: ['agents:delegate'], maxPermissionLevel: 'normal-execution'
    })];
  }

  async function delegateFromUser(coordinatorAgentId, input, delegateOptions = {}) {
    if (typeof coordinatorAgentId !== 'string' || !AGENT_ID.test(coordinatorAgentId)) throw new TypeError('Invalid coordinator agent ID');
    const coordinator = await getAgentConfig(coordinatorAgentId);
    if (!coordinator || coordinator.role !== 'coordinator' || coordinator.allowDelegation !== true) {
      throw new Error('Only an enabled coordinator agent may delegate work');
    }
    if (!registry.discover(coordinatorAgentId).some((tool) => tool.id === 'agent.delegate')) {
      throw new Error('The central authorization registry has not granted agent.delegate to this coordinator');
    }
    const parentTaskId = createId();
    const startedAt = new Date().toISOString();
    await store.createTask({
      agentId: coordinatorAgentId, taskId: parentTaskId,
      input: 'Manual delegation: ' + String(input?.task ?? '').slice(0, 4000),
      status: 'running', startedAt, assignedRole: 'coordinator', maxAttempts: 1
    });
    try {
      const result = await invoke(coordinatorAgentId, parentTaskId, input, delegateOptions.signal);
      await store.updateTask(coordinatorAgentId, parentTaskId, {
        status: result.ok ? 'completed' : 'failed', output: JSON.stringify(result).slice(0, 12000),
        error: result.ok ? null : result.error, finishedAt: new Date().toISOString()
      });
      return { ...result, parentTaskId };
    } catch (error) {
      await store.updateTask(coordinatorAgentId, parentTaskId, {
        status: 'failed', error: String(error?.message ?? error).slice(0, 1000),
        finishedAt: new Date().toISOString()
      });
      throw error;
    }
  }

  async function startDelegationFromUser(coordinatorAgentId, input, delegateOptions = {}) {
    if (typeof coordinatorAgentId !== 'string' || !AGENT_ID.test(coordinatorAgentId)) {
      throw new TypeError('Invalid coordinator agent ID');
    }
    const coordinator = await getAgentConfig(coordinatorAgentId);
    if (!coordinator || coordinator.role !== 'coordinator' || coordinator.allowDelegation !== true) {
      throw new Error('Only an enabled coordinator agent may delegate work');
    }
    if (!registry.discover(coordinatorAgentId).some((tool) => tool.id === 'agent.delegate')) {
      throw new Error('The central authorization registry has not granted agent.delegate to this coordinator');
    }
    const parentTaskId = createId();
    if (typeof parentTaskId !== 'string' || !TASK_ID.test(parentTaskId)) {
      throw new Error('Task ID generator returned an invalid ID');
    }
    const startedAt = new Date().toISOString();
    await store.createTask({
      agentId: coordinatorAgentId, taskId: parentTaskId,
      input: 'Manual delegation: ' + String(input?.task ?? '').slice(0, 4000),
      status: 'running', startedAt, assignedRole: 'coordinator'
    });
    const controller = new AbortController();
    const abortFromCaller = () => controller.abort(delegateOptions.signal?.reason ?? new Error('Delegation cancelled by caller'));
    if (delegateOptions.signal?.aborted) abortFromCaller();
    else delegateOptions.signal?.addEventListener('abort', abortFromCaller, { once: true });
    parentDelegations.set(parentTaskId, { coordinatorAgentId, controller });
    const completion = (async () => {
      try {
        const result = await invoke(coordinatorAgentId, parentTaskId, input, controller.signal);
        const status = result.ok ? 'completed' : result.status === 'cancelled' ? 'cancelled' : 'failed';
        await store.updateTask(coordinatorAgentId, parentTaskId, {
          status,
          output: JSON.stringify(result).slice(0, 12000),
          error: result.ok ? null : result.error,
          finishedAt: new Date().toISOString()
        });
      } catch (error) {
        await store.updateTask(coordinatorAgentId, parentTaskId, {
          status: controller.signal.aborted ? 'cancelled' : 'failed',
          error: String(error?.message ?? error).slice(0, 1000),
          finishedAt: new Date().toISOString()
        });
      } finally {
        delegateOptions.signal?.removeEventListener('abort', abortFromCaller);
        parentDelegations.delete(parentTaskId);
      }
    })();
    completion.catch(() => {});
    return {
      ok: true, status: 'running', role: input?.role ?? null,
      parentAgentId: coordinatorAgentId, parentTaskId
    };
  }

  function cancel(coordinatorAgentId, workerTaskId) {
    const parent = parentDelegations.get(workerTaskId);
    if (parent) {
      if (parent.coordinatorAgentId !== coordinatorAgentId) return false;
      parent.controller.abort(new Error('Delegation cancelled by the user'));
      return true;
    }
    const task = activeTasks.get(workerTaskId);
    if (!task || task.coordinatorAgentId !== coordinatorAgentId) return false;
    task.controller.abort(new Error('Delegation cancelled by the user'));
    return true;
  }

  async function recoverInterruptedTasks(recoveryOptions = {}) {
    if (typeof store.scheduleRecoverableTasks !== 'function' ||
        typeof store.claimDueTaskRetries !== 'function' ||
        typeof store.releaseTaskRetryClaim !== 'function') {
      return { recoveredLeases: [], scheduled: [], claimed: [], outcomes: [], supported: false };
    }
    const now = recoveryOptions.now ?? Date.now();
    const recoveredLeases = typeof store.recoverExpiredTaskLeases === 'function'
      ? await store.recoverExpiredTaskLeases({ now }) : [];
    const scheduled = await store.scheduleRecoverableTasks({
      now,
      baseDelayMs: recoveryOptions.baseDelayMs ?? 5000,
      maxDelayMs: recoveryOptions.maxDelayMs ?? 60_000
    });
    const maxConcurrent = recoveryOptions.maxConcurrent ?? 2;
    if (!Number.isInteger(maxConcurrent) || maxConcurrent < 1 || maxConcurrent > 4) {
      throw new TypeError('Recovery concurrency must be between 1 and 4');
    }
    const ownerId = 'recovery-' + process.pid + '-' + randomUUID();
    const claims = await store.claimDueTaskRetries({
      ownerId, now, limit: maxConcurrent, claimMs: recoveryOptions.claimMs ?? 60_000
    });
    const outcomes = await Promise.all(claims.map(async (task) => {
      let config;
      try {
        config = await getAgentConfig(task.agentId);
        if (!config) throw new Error('Task agent is not registered; retry remains queued for operator review');
        const result = await runTurn({
          agentId: task.agentId,
          taskId: task.taskId,
          input: task.input,
          recoveryOwnerId: ownerId,
          attempt: (task.attempt ?? 1) + 1,
          maxAttempts: task.maxAttempts ?? 2,
          parentTask: task.parentTask ?? null,
          dependencies: task.dependencies ?? [],
          assignedRole: task.assignedRole ?? config.role ?? null,
          agentConfig: config
        });
        return {
          agentId: task.agentId, taskId: task.taskId,
          status: result?.status ?? 'unknown', ok: result?.ok === true
        };
      } catch (error) {
        const reason = String(error?.message ?? error).slice(0, 1000);
        await store.releaseTaskRetryClaim(task.agentId, task.taskId, ownerId, reason).catch(() => false);
        const latest = await store.getTask(task.agentId, task.taskId).catch(() => null);
        return {
          agentId: task.agentId, taskId: task.taskId,
          status: latest?.status ?? 'retry_wait', ok: false, error: reason
        };
      }
    }));
    return {
      recoveredLeases, scheduled, claimed: claims.map(({ agentId, taskId, attempt }) => ({ agentId, taskId, attempt })),
      outcomes, supported: true
    };
  }

  async function reconcileStalledTasks(reconcileOptions = {}) {
    const staleAfterMs = reconcileOptions.staleAfterMs ?? 10 * 60 * 1000;
    if (!Number.isInteger(staleAfterMs) || staleAfterMs < 30_000 || staleAfterMs > 24 * 60 * 60 * 1000) {
      throw new TypeError('staleAfterMs must be from 30 seconds to 24 hours');
    }
    if (typeof store.listAllTasks !== 'function') return { stalled: [], recovery: { supported: false } };
    const now = reconcileOptions.now ?? Date.now();
    const stalled = [];
    for (const task of await store.listAllTasks()) {
      if (task.status !== 'running') continue;
      const active = [...activeTasks.values()].some((entry) =>
        entry.workerAgentId === task.agentId && entry.workerTaskId === task.taskId
      );
      if (active) continue;
      const lastSeen = Date.parse(task.heartbeatAt ?? task.updatedAt ?? task.startedAt);
      if (!Number.isFinite(lastSeen) || now - lastSeen < staleAfterMs) continue;
      const finishedAt = new Date(now).toISOString();
      await store.updateTask(task.agentId, task.taskId, {
        status: 'stalled',
        error: 'Task heartbeat expired; task requires recovery classification.',
        failureReason: 'Task heartbeat expired; task requires recovery classification.',
        finishedAt,
        heartbeatAt: finishedAt,
        event: { type: 'task.stalled', at: finishedAt }
      });
      stalled.push({ agentId: task.agentId, taskId: task.taskId });
    }
    const recovery = await recoverInterruptedTasks(reconcileOptions);
    return { stalled, recovery };
  }

  return { register, assignAgent, invoke, delegateFromUser, startDelegationFromUser, cancel, reconcileStalledTasks, recoverInterruptedTasks };
}
