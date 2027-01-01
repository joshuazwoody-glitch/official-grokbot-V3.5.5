import { createHash, randomUUID } from 'node:crypto';

const AGENT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const TASK_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const TERMINAL_FAILURES = new Set([
  'failed', 'cancelled', 'blocked', 'manual_review', 'limit_reached', 'stalled'
]);

function taskKey(agentId, taskId) { return JSON.stringify([agentId, taskId]); }
function hasUncertainSideEffect(task) {
  return (task?.toolCalls ?? 0) > 0 ||
    (task?.events ?? []).some((event) => event?.type === 'tool.execution_committed');
}
function taskSummary(task) {
  return {
    agentId: task.agentId, taskId: task.taskId, status: task.status,
    output: task.output ?? null, error: task.error ?? null
  };
}

export function createDagScheduler(options = {}) {
  const { store, getAgentConfig, runTurn } = options;
  if (!store || typeof store.getTask !== 'function' || typeof store.updateTask !== 'function') {
    throw new TypeError('A persistent agent store is required');
  }
  if (typeof getAgentConfig !== 'function' || typeof runTurn !== 'function') {
    throw new TypeError('Agent configuration and runtime callbacks are required');
  }

  const persistent = [
    'createDagRun', 'getDagRun', 'listRecoverableDagRuns', 'claimDagRunLease',
    'renewDagRunLease', 'releaseDagRunLease', 'updateDagRunWithFence',
    'updateTaskWithDagLease', 'getTaskLease'
  ].every((method) => typeof store[method] === 'function');

  function normalizeGraph(nodes) {
    if (!Array.isArray(nodes) || nodes.length < 1 || nodes.length > 100) {
      throw new TypeError('A DAG must contain between 1 and 100 tasks');
    }
    const graph = new Map();
    for (const node of nodes) {
      if (!node || typeof node !== 'object' || Array.isArray(node) ||
          !AGENT_ID.test(node.agentId ?? '') || !TASK_ID.test(node.taskId ?? '') ||
          typeof node.input !== 'string' || !node.input.trim() ||
          Buffer.byteLength(node.input, 'utf8') > 12 * 1024) {
        throw new TypeError('Each DAG task requires valid agentId, taskId, and non-empty input');
      }
      const key = taskKey(node.agentId, node.taskId);
      if (graph.has(key)) throw new TypeError('DAG task identifiers must be unique');
      const dependencies = node.dependencies ?? [];
      if (!Array.isArray(dependencies) || dependencies.length > 8) {
        throw new TypeError('Each DAG task may have at most eight dependencies');
      }
      const seen = new Set();
      const safeDependencies = dependencies.map((dependency) => {
        if (!dependency || !AGENT_ID.test(dependency.agentId ?? '') ||
            !TASK_ID.test(dependency.taskId ?? '')) {
          throw new TypeError('DAG dependencies require valid agentId and taskId');
        }
        const dependencyKey = taskKey(dependency.agentId, dependency.taskId);
        if (dependencyKey === key || seen.has(dependencyKey)) {
          throw new TypeError('DAG dependency is self-referential or duplicated');
        }
        seen.add(dependencyKey);
        return { agentId: dependency.agentId, taskId: dependency.taskId };
      });
      graph.set(key, {
        agentId: node.agentId,
        taskId: node.taskId,
        input: node.input,
        dependencies: safeDependencies,
        assignedRole: typeof node.assignedRole === 'string' ? node.assignedRole : null
      });
    }

    const indegree = new Map([...graph.keys()].map((key) => [key, 0]));
    const children = new Map([...graph.keys()].map((key) => [key, []]));
    for (const [key, node] of graph) {
      for (const dependency of node.dependencies) {
        const dependencyKey = taskKey(dependency.agentId, dependency.taskId);
        if (graph.has(dependencyKey)) {
          indegree.set(key, indegree.get(key) + 1);
          children.get(dependencyKey).push(key);
        } else {
          // External dependencies are immutable prerequisites and must already be complete.
          // They are revalidated on every resume before the dependent node can run.
          if (!node.externalDependencies) node.externalDependencies = [];
          node.externalDependencies.push(dependency);
        }
      }
    }
    const queue = [...indegree].filter(([, count]) => count === 0).map(([key]) => key);
    let visited = 0;
    for (let cursor = 0; cursor < queue.length; cursor++) {
      const key = queue[cursor];
      visited++;
      for (const child of children.get(key)) {
        const next = indegree.get(child) - 1;
        indegree.set(child, next);
        if (next === 0) queue.push(child);
      }
    }
    if (visited !== graph.size) throw new Error('DAG contains a dependency cycle');
    return [...graph.values()];
  }

  function validateOptions(input = {}) {
    const maxConcurrent = input.maxConcurrent ?? 4;
    const leaseMs = input.leaseMs ?? 30_000;
    const pollIntervalMs = input.pollIntervalMs ?? 250;
    const maxWaitMs = input.maxWaitMs ?? 60_000;
    if (!Number.isInteger(maxConcurrent) || maxConcurrent < 1 || maxConcurrent > 4) {
      throw new TypeError('maxConcurrent must be between 1 and 4');
    }
    if (!Number.isInteger(leaseMs) || leaseMs < 1000 || leaseMs > 10 * 60_000) {
      throw new TypeError('DAG scheduler lease must be between 1000 and 600000ms');
    }
    if (!Number.isInteger(pollIntervalMs) || pollIntervalMs < 50 || pollIntervalMs > 5000) {
      throw new TypeError('pollIntervalMs must be between 50 and 5000ms');
    }
    if (!Number.isInteger(maxWaitMs) || maxWaitMs < 1000 || maxWaitMs > 10 * 60_000) {
      throw new TypeError('maxWaitMs must be between 1000 and 600000ms');
    }
    return { maxConcurrent, leaseMs, pollIntervalMs, maxWaitMs };
  }

  async function validateAgentsAndExternalDependencies(graph, { requireExternalCompleted = true } = {}) {
    const configs = new Map();
    const nodeKeys = new Set(graph.map((node) => taskKey(node.agentId, node.taskId)));
    for (const node of graph) {
      const config = await getAgentConfig(node.agentId);
      if (!config) throw new Error('DAG task references an unregistered agent: ' + node.agentId);
      configs.set(taskKey(node.agentId, node.taskId), config);
      for (const dependency of node.dependencies) {
        if (nodeKeys.has(taskKey(dependency.agentId, dependency.taskId))) continue;
        const external = await store.getTask(dependency.agentId, dependency.taskId);
        if (requireExternalCompleted && (!external || external.status !== 'completed')) {
          throw new Error('External DAG dependency must already be completed: ' + dependency.taskId);
        }
      }
    }
    return configs;
  }

  async function schedule(nodes, scheduleOptions = {}) {
    if (!persistent) {
      const error = new Error('Restart-safe DAG execution requires the SQLite agent store');
      error.code = 'DAG_PERSISTENCE_REQUIRED';
      throw error;
    }
    const graph = normalizeGraph(nodes);
    const configs = await validateAgentsAndExternalDependencies(graph);
    const requestedOptions = validateOptions(scheduleOptions);
    const persistedOptions = {
      maxConcurrent: requestedOptions.maxConcurrent,
      leaseMs: requestedOptions.leaseMs,
      pollIntervalMs: requestedOptions.pollIntervalMs
    };
    const graphHash = createHash('sha256')
      .update(JSON.stringify({ graph, options: persistedOptions }), 'utf8').digest('hex');
    const dagRunId = scheduleOptions.dagRunId ?? randomUUID();
    if (typeof dagRunId !== 'string' || !TASK_ID.test(dagRunId)) {
      throw new TypeError('DAG run ID must be a valid task identifier');
    }
    const tasks = graph.map((node) => ({
      ...node,
      status: 'queued',
      attempt: 1,
      maxAttempts: 1,
      autoRecover: false
    }));
    await store.createDagRun({
      dagRunId,
      graphHash,
      graph,
      options: persistedOptions,
      tasks
    });
    // A duplicate submission with the same DAG ID returns its existing state;
    // the scheduler lease ensures that it cannot start a second copy.
    return resumeDag(dagRunId, { maxWaitMs: requestedOptions.maxWaitMs });
  }

  async function updateProgress(dagRunId, lease, tasks) {
    const completed = [], blocked = [], failed = [], running = [], queued = [];
    for (const task of tasks) {
      const ref = { agentId: task.agentId, taskId: task.taskId };
      if (task.status === 'completed') completed.push(ref);
      else if (task.status === 'blocked') blocked.push(ref);
      else if (TERMINAL_FAILURES.has(task.status)) failed.push(ref);
      else if (task.status === 'running') running.push(ref);
      else if (task.status === 'queued') queued.push(ref);
    }
    return store.updateDagRunWithFence(dagRunId, lease, {
      progress: {
        completed, blocked, failed, running, queued,
        updatedAt: new Date().toISOString()
      }
    });
  }

  async function markTask(dagRunId, lease, node, patch) {
    return store.updateTaskWithDagLease(dagRunId, lease, node.agentId, node.taskId, patch);
  }

  async function reconcileInterruptedTask(dagRunId, lease, node, task) {
    if (hasUncertainSideEffect(task)) {
      return markTask(dagRunId, lease, node, {
        status: 'manual_review',
        recoveryState: 'manual_review',
        failureReason: task.error ?? 'A tool execution may have performed an external side effect before the worker stopped.',
        error: 'DAG task requires manual reconciliation because an external side effect may have occurred.',
        finishedAt: new Date().toISOString(),
        event: { type: 'task.dag_manual_review', at: new Date().toISOString() }
      });
    }
    return markTask(dagRunId, lease, node, {
      status: 'queued',
      recoveryState: 'queued',
      error: null,
      failureReason: null,
      finishedAt: null,
      event: { type: 'task.dag_requeued', at: new Date().toISOString(), reason: 'expired worker lease with no tool execution boundary' }
    });
  }

  async function resumeDag(dagRunId, resumeOptions = {}) {
    if (!persistent) return { ok: false, status: 'unsupported', dagRunId };
    if (typeof dagRunId !== 'string' || !TASK_ID.test(dagRunId)) {
      throw new TypeError('DAG run ID must be a valid task identifier');
    }
    let run = await store.getDagRun(dagRunId);
    if (!run) {
      const error = new Error('DAG run does not exist: ' + dagRunId);
      error.code = 'DAG_RUN_NOT_FOUND';
      throw error;
    }
    if (['completed', 'failed', 'cancelled'].includes(run.status)) {
      return { ok: run.status === 'completed', dagRunId, status: run.status, tasks: run.result?.tasks ?? [] };
    }
    const requested = validateOptions({ ...run.options, maxWaitMs: resumeOptions.maxWaitMs });
    const ownerId = 'dag-' + process.pid + '-' + randomUUID();
    const lease = await store.claimDagRunLease({ dagRunId, ownerId, leaseMs: requested.leaseMs });
    if (!lease.acquired) {
      const latest = await store.getDagRun(dagRunId);
      return {
        ok: false, dagRunId, status: latest?.status ?? 'unknown',
        busy: lease.reason === 'leased', reason: lease.reason ?? null
      };
    }

    const controller = new AbortController();
    let lostLease = false;
    let heartbeatBusy = false;
    const heartbeatTimer = setInterval(async () => {
      if (heartbeatBusy || lostLease) return;
      heartbeatBusy = true;
      try {
        const renewed = await store.renewDagRunLease(lease, requested.leaseMs);
        if (!renewed) {
          lostLease = true;
          controller.abort(new Error('DAG scheduler lease expired or was fenced by another process'));
        }
      } catch {
        lostLease = true;
        controller.abort(new Error('DAG scheduler heartbeat failed'));
      } finally { heartbeatBusy = false; }
    }, Math.max(250, Math.floor(requested.leaseMs / 3)));

    const assertSchedulerLease = async () => {
      if (lostLease || controller.signal.aborted) {
        throw controller.signal.reason ?? new Error('DAG scheduler lease was lost');
      }
      if (!await store.renewDagRunLease(lease, requested.leaseMs)) {
        lostLease = true;
        controller.abort(new Error('DAG scheduler lease expired or was fenced by another process'));
        throw controller.signal.reason;
      }
    };

    const startTime = Date.now();
    let result = null;
    try {
      run = await store.getDagRun(dagRunId);
      const graph = run.graph;
      const currentGraphHash = createHash('sha256')
        .update(JSON.stringify({ graph, options: run.options }), 'utf8').digest('hex');
      if (currentGraphHash !== run.graphHash) {
        const error = new Error('Persisted DAG graph or scheduler options failed integrity verification');
        error.code = 'DAG_GRAPH_INTEGRITY';
        throw error;
      }
      const configs = await validateAgentsAndExternalDependencies(graph, { requireExternalCompleted: false });
      // Reap expired worker leases before deciding whether a running task is still owned.
      await store.recoverExpiredTaskLeases();
      while (true) {
        await assertSchedulerLease();
        const tasks = await Promise.all(graph.map((node) => store.getTask(node.agentId, node.taskId)));
        const taskByKey = new Map(tasks.map((task) => [taskKey(task.agentId, task.taskId), task]));
        let changed = false;

        // A failed, cancelled or ambiguous prerequisite blocks its descendants.
        for (const node of graph) {
          const task = taskByKey.get(taskKey(node.agentId, node.taskId));
          if (!task || task.status !== 'queued') continue;
          const activeLease = await store.getTaskLease(node.agentId, node.taskId);
          if (activeLease?.active) continue;
          const dependencies = await Promise.all(node.dependencies.map((dependency) =>
            store.getTask(dependency.agentId, dependency.taskId)
          ));
          const failedDependency = dependencies.find((dependency) =>
            !dependency || TERMINAL_FAILURES.has(dependency.status) ||
            ['interrupted', 'stalled', 'retry_wait', 'retry_claimed'].includes(dependency.status)
          );
          if (failedDependency) {
            const dependencyName = failedDependency?.taskId ?? 'missing prerequisite';
            await markTask(dagRunId, lease, node, {
              status: 'blocked',
              error: 'Dependency did not complete: ' + dependencyName + ' (' + (failedDependency?.status ?? 'missing') + ')',
              finishedAt: new Date().toISOString(),
              event: { type: 'task.dependency_blocked', dependencyTaskId: dependencyName }
            });
            changed = true;
          }
        }

        const refreshed = await Promise.all(graph.map((node) => store.getTask(node.agentId, node.taskId)));
        const stateByKey = new Map(refreshed.map((task) => [taskKey(task.agentId, task.taskId), task]));

        // Recover workers that died while the scheduler itself was unavailable.
        for (const node of graph) {
          const task = stateByKey.get(taskKey(node.agentId, node.taskId));
          if (!task || !['running', 'interrupted', 'stalled'].includes(task.status)) continue;
          const workerLease = await store.getTaskLease(node.agentId, node.taskId);
          if (workerLease?.active) continue;
          if (task.status === 'running') {
            await store.recoverExpiredTaskLeases();
            const latest = await store.getTask(node.agentId, node.taskId);
            if (latest?.status === 'running') {
              await markTask(dagRunId, lease, node, {
                status: 'interrupted',
                error: 'Worker stopped without an active lease.',
                event: { type: 'task.dag_worker_interrupted', at: new Date().toISOString() }
              });
              changed = true;
              continue;
            }
            if (!latest || !['interrupted', 'stalled'].includes(latest.status)) continue;
            if (hasUncertainSideEffect(latest)) {
              await reconcileInterruptedTask(dagRunId, lease, node, latest);
            } else {
              await reconcileInterruptedTask(dagRunId, lease, node, latest);
            }
            changed = true;
          } else {
            await reconcileInterruptedTask(dagRunId, lease, node, task);
            changed = true;
          }
        }

        const currentTasks = await Promise.all(graph.map((node) => store.getTask(node.agentId, node.taskId)));
        const states = new Map(currentTasks.map((task) => [taskKey(task.agentId, task.taskId), task]));
        await updateProgress(dagRunId, lease, currentTasks);

        const terminalFailure = currentTasks.some((task) =>
          task && TERMINAL_FAILURES.has(task.status)
        );
        const activeWorkerIds = new Set();
        for (const task of currentTasks) {
          if (!task || !['queued', 'running', 'interrupted', 'stalled'].includes(task.status)) continue;
          const workerLease = await store.getTaskLease(task.agentId, task.taskId);
          if (workerLease?.active) activeWorkerIds.add(taskKey(task.agentId, task.taskId));
        }
        if (currentTasks.every((task) => task?.status === 'completed')) {
          result = { tasks: currentTasks.map(taskSummary) };
          await store.updateDagRunWithFence(dagRunId, lease, {
            status: 'completed', progress: {
              completed: result.tasks.map(({ agentId, taskId }) => ({ agentId, taskId })),
              blocked: [], failed: [], running: [], queued: [],
              updatedAt: new Date().toISOString()
            }, result, error: null
          });
          return { ok: true, dagRunId, status: 'completed', ...result };
        }
        if (terminalFailure && activeWorkerIds.size === 0) {
          result = { tasks: currentTasks.map(taskSummary) };
          await store.updateDagRunWithFence(dagRunId, lease, {
            status: 'failed', result,
            error: 'One or more DAG tasks failed, were cancelled, or require manual review.'
          });
          return { ok: false, dagRunId, status: 'failed', ...result };
        }

        const ready = [];
        for (const node of graph) {
          const task = states.get(taskKey(node.agentId, node.taskId));
          if (!task || task.status !== 'queued') continue;
          const dependencies = await Promise.all(node.dependencies.map((dependency) =>
            store.getTask(dependency.agentId, dependency.taskId)
          ));
          if (dependencies.every((dependency) => dependency?.status === 'completed')) {
            ready.push(node);
          }
          if (ready.length >= requested.maxConcurrent) break;
        }

        if (ready.length) {
          await Promise.all(ready.map(async (node) => {
            await assertSchedulerLease();
            try {
              await runTurn({
                agentId: node.agentId,
                taskId: node.taskId,
                input: node.input,
                dependencies: node.dependencies,
                assignedRole: node.assignedRole ?? configs.get(taskKey(node.agentId, node.taskId))?.role,
                attempt: 1,
                maxAttempts: 1,
                autoRecover: false,
                agentConfig: configs.get(taskKey(node.agentId, node.taskId)),
                signal: controller.signal
              });
            } catch (error) {
              const latest = await store.getTask(node.agentId, node.taskId).catch(() => null);
              if (latest?.status === 'queued') {
                const workerLease = await store.getTaskLease(node.agentId, node.taskId);
                if (!workerLease?.active) {
                  await markTask(dagRunId, lease, node, {
                    status: 'failed',
                    error: String(error?.message ?? error).slice(0, 1000),
                    finishedAt: new Date().toISOString(),
                    event: { type: 'task.dag_worker_failed', at: new Date().toISOString() }
                  });
                }
              }
            }
          }));
          continue;
        }

        const running = currentTasks.some((task) => task?.status === 'running') || activeWorkerIds.size > 0;
        if (!running && !changed && activeWorkerIds.size === 0) {
          result = { tasks: currentTasks.map(taskSummary) };
          await store.updateDagRunWithFence(dagRunId, lease, {
            status: 'failed', result, error: 'DAG scheduler found unresolved tasks with no runnable dependency path.'
          });
          return { ok: false, dagRunId, status: 'failed', ...result };
        }
        if (Date.now() - startTime >= requested.maxWaitMs) {
          result = { tasks: currentTasks.map(taskSummary) };
          await store.updateDagRunWithFence(dagRunId, lease, {
            status: 'running', result, error: null
          });
          return { ok: false, dagRunId, status: 'running', busy: true, ...result };
        }
        await new Promise((resolve) => setTimeout(resolve, requested.pollIntervalMs));
      }
    } catch (error) {
      if (!lostLease) {
        await store.updateDagRunWithFence(dagRunId, lease, {
          status: 'interrupted',
          error: String(error?.message ?? error).slice(0, 1000)
        }).catch(() => null);
      }
      throw error;
    } finally {
      clearInterval(heartbeatTimer);
      await store.releaseDagRunLease(lease).catch(() => false);
    }
  }

  async function resumePending(resumeOptions = {}) {
    if (!persistent) return { resumed: [], supported: false };
    const limit = resumeOptions.limit ?? 4;
    if (!Number.isInteger(limit) || limit < 1 || limit > 20) throw new TypeError('DAG resume limit must be between 1 and 20');
    const runs = await store.listRecoverableDagRuns({ limit });
    const resumed = [];
    for (const run of runs) {
      try {
        const result = await resumeDag(run.dagRunId, resumeOptions);
        resumed.push({
          dagRunId: run.dagRunId, status: result.status,
          busy: result.busy === true, ok: result.ok === true
        });
      } catch (error) {
        resumed.push({
          dagRunId: run.dagRunId, status: 'interrupted', busy: false, ok: false,
          error: String(error?.message ?? error).slice(0, 500)
        });
      }
    }
    return { resumed, supported: true };
  }

  return { schedule, resumeDag, resumePending };
}
