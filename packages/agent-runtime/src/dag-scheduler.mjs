const AGENT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const TASK_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const TERMINAL_FAILURES = new Set(['failed', 'cancelled', 'stalled', 'interrupted', 'limit_reached']);

function taskKey(agentId, taskId) { return JSON.stringify([agentId, taskId]); }

export function createDagScheduler(options = {}) {
  const { store, getAgentConfig, runTurn } = options;
  if (!store || typeof store.createTask !== 'function' || typeof store.getTask !== 'function' ||
      typeof store.updateTask !== 'function') throw new TypeError('A persistent task store is required');
  if (typeof getAgentConfig !== 'function' || typeof runTurn !== 'function') {
    throw new TypeError('Agent configuration and runtime callbacks are required');
  }

  async function schedule(nodes, scheduleOptions = {}) {
    if (!Array.isArray(nodes) || nodes.length < 1 || nodes.length > 100) {
      throw new TypeError('A DAG must contain between 1 and 100 tasks');
    }
    const maxConcurrent = scheduleOptions.maxConcurrent ?? 4;
    if (!Number.isInteger(maxConcurrent) || maxConcurrent < 1 || maxConcurrent > 4) {
      throw new TypeError('maxConcurrent must be between 1 and 4');
    }
    const graph = new Map();
    for (const node of nodes) {
      if (!node || typeof node !== 'object' || Array.isArray(node) ||
          !AGENT_ID.test(node.agentId ?? '') || !TASK_ID.test(node.taskId ?? '') ||
          typeof node.input !== 'string' || !node.input.trim() || Buffer.byteLength(node.input, 'utf8') > 12 * 1024) {
        throw new TypeError('Each DAG task requires valid agentId, taskId, and non-empty input');
      }
      const key = taskKey(node.agentId, node.taskId);
      if (graph.has(key)) throw new TypeError('DAG task identifiers must be unique');
      const dependencies = node.dependencies ?? [];
      if (!Array.isArray(dependencies) || dependencies.length > 8) throw new TypeError('Each DAG task may have at most eight dependencies');
      const seen = new Set();
      for (const dependency of dependencies) {
        if (!dependency || !AGENT_ID.test(dependency.agentId ?? '') || !TASK_ID.test(dependency.taskId ?? '')) {
          throw new TypeError('DAG dependencies require valid agentId and taskId');
        }
        const dependencyKey = taskKey(dependency.agentId, dependency.taskId);
        if (dependencyKey === key || seen.has(dependencyKey)) throw new TypeError('DAG dependency is self-referential or duplicated');
        seen.add(dependencyKey);
      }
      graph.set(key, { ...node, dependencies: dependencies.map((item) => ({ agentId: item.agentId, taskId: item.taskId })) });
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
          const external = await store.getTask(dependency.agentId, dependency.taskId);
          if (!external || external.status !== 'completed') {
            throw new Error('External DAG dependency must already be completed: ' + dependency.taskId);
          }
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

    const configs = new Map();
    for (const [key, node] of graph) {
      const config = await getAgentConfig(node.agentId);
      if (!config) throw new Error('DAG task references an unregistered agent: ' + node.agentId);
      configs.set(key, config);
    }

    for (const [key, node] of graph) {
      const config = configs.get(key);
      const task = {
        agentId: node.agentId, taskId: node.taskId, input: node.input, status: 'queued',
        dependencies: node.dependencies, assignedRole: node.assignedRole ?? config.role ?? null,
        attempt: 1, maxAttempts: 1, autoRecover: false
      };
      if (typeof store.createTaskWithHistory === 'function') {
        await store.createTaskWithHistory(task, node.agentId, [{ role: 'user', content: node.input }]);
      } else {
        await store.createTask(task);
        await store.appendHistory?.(node.agentId, [{ role: 'user', content: node.input }]);
      }
    }

    const pending = new Set(graph.keys());
    const results = new Map();
    while (pending.size) {
      let progressed = false;
      for (const key of [...pending]) {
        const node = graph.get(key);
        const dependencies = await Promise.all(node.dependencies.map((dependency) =>
          store.getTask(dependency.agentId, dependency.taskId)
        ));
        const failedDependency = dependencies.find((record) => record && TERMINAL_FAILURES.has(record.status));
        if (failedDependency) {
          const error = 'Dependency did not complete: ' + failedDependency.taskId + ' (' + failedDependency.status + ')';
          await store.updateTask(node.agentId, node.taskId, {
            status: 'failed', error, finishedAt: new Date().toISOString(),
            event: { type: 'task.dependency_failed', dependencyTaskId: failedDependency.taskId }
          });
          results.set(key, { agentId: node.agentId, taskId: node.taskId, status: 'failed', error });
          pending.delete(key);
          progressed = true;
        }
      }
      const ready = [];
      for (const key of pending) {
        const node = graph.get(key);
        const records = await Promise.all(node.dependencies.map((dependency) =>
          store.getTask(dependency.agentId, dependency.taskId)
        ));
        if (records.every((record) => record?.status === 'completed')) ready.push(key);
        if (ready.length >= maxConcurrent) break;
      }
      if (ready.length) {
        progressed = true;
        const completed = await Promise.all(ready.map(async (key) => {
          const node = graph.get(key);
          try {
            const result = await runTurn({
              agentId: node.agentId, taskId: node.taskId, input: node.input,
              dependencies: node.dependencies, assignedRole: node.assignedRole ?? configs.get(key).role,
              attempt: 1, maxAttempts: 1, agentConfig: configs.get(key)
            });
            return { key, result, error: null };
          } catch (error) {
            return { key, result: null, error };
          }
        }));
        for (const item of completed) {
          const node = graph.get(item.key);
          const record = await store.getTask(node.agentId, node.taskId);
          const status = item.result?.status ?? record?.status ?? 'failed';
          if (status !== 'completed' && record?.status !== 'failed') {
            await store.updateTask(node.agentId, node.taskId, {
              status: 'failed', error: String(item.error?.message ?? item.result?.error ?? 'DAG task failed').slice(0, 1000),
              finishedAt: new Date().toISOString()
            });
          }
          results.set(item.key, {
            agentId: node.agentId, taskId: node.taskId,
            status: status === 'completed' ? 'completed' : 'failed',
            output: item.result?.output ?? record?.output ?? null,
            error: item.error ? String(item.error.message ?? item.error) : record?.error ?? null
          });
          pending.delete(item.key);
        }
      }
      if (!progressed) throw new Error('DAG scheduler made no progress; unresolved dependency state remains');
    }
    return {
      ok: [...results.values()].every((item) => item.status === 'completed'),
      tasks: [...results.values()]
    };
  }

  return { schedule };
}
