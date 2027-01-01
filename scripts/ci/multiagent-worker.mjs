import { createGrokBotSystem } from '../../packages/agent-runtime/src/system.mjs';

function send(message) {
  if (typeof process.send !== 'function') return Promise.resolve();
  return new Promise((resolve, reject) => {
    process.send(message, (error) => error ? reject(error) : resolve());
  });
}

function functionCall(callId, tool, args) {
  if (!tool) throw new Error('Required specialist filesystem tool was not assigned');
  return {
    output: [{
      type: 'function_call',
      call_id: callId,
      name: tool.name,
      arguments: JSON.stringify(args)
    }]
  };
}

function message(text) {
  return { output: [{
    type: 'message',
    role: 'assistant',
    content: [{ type: 'output_text', text }]
  }] };
}

function createWorkerModel(role, taskId) {
  let turn = 0;
  return {
    async respond(request) {
      turn++;
      if (role === 'researcher') {
        if (turn === 1) {
          const tool = request.tools.find((item) => item.name.includes('filesystem_list'));
          return functionCall('research-list-' + taskId, tool, { path: '.' });
        }
        return message('Research specialist inspected its isolated workspace and recorded the directory inventory.');
      }
      if (role === 'developer') {
        if (turn === 1) {
          const tool = request.tools.find((item) => item.name.includes('filesystem_write'));
          return functionCall('developer-write-' + taskId, tool, {
            path: 'developer-report.md',
            content: 'DEVELOPER_DELIVERABLE: parser input validation and bounded tokenization implemented.'
          });
        }
        return message('Developer specialist wrote the parser implementation report in its own Docker workspace.');
      }
      if (role === 'tester') {
        if (turn === 1) {
          const tool = request.tools.find((item) => item.name.includes('filesystem_write'));
          return functionCall('tester-write-' + taskId, tool, {
            path: 'crash-side-effect.txt',
            content: 'CRASH_TEST_SIDE_EFFECT: persisted once before worker termination.'
          });
        }
        await send({
          type: 'tester-side-effect-committed',
          taskId,
          pid: process.pid,
          description: 'filesystem write completed; next model turn intentionally terminates the worker'
        });
        process.exit(73);
      }
      throw new Error('Unexpected specialist role: ' + role);
    }
  };
}

async function main(request) {
  const dataDir = process.env.GROKBOT_E2E_DATA_DIR;
  const desktopManagerUrl = process.env.GROKBOT_E2E_DESKTOP_URL;
  const desktopManagerToken = process.env.GROKBOT_E2E_DESKTOP_TOKEN;
  if (!dataDir || !desktopManagerUrl || !desktopManagerToken) {
    throw new Error('Worker bootstrap is missing its explicitly passed test configuration');
  }
  const role = request.assignedRole;
  if (!['researcher', 'developer', 'tester'].includes(role)) {
    throw new Error('Unexpected specialist role');
  }
  const system = createGrokBotSystem({
    dataDir,
    desktopManagerUrl,
    desktopManagerToken,
    model: createWorkerModel(role, request.taskId),
    taskLeaseMs: 1000,
    taskHeartbeatIntervalMs: 200,
    taskRecoveryIntervalMs: 60_000
  });
  await system.initialize();
  const result = await system.runTurn({
    agentId: request.agentId,
    taskId: request.taskId,
    input: request.input,
    parentTask: request.parentTask,
    dependencies: request.dependencies ?? [],
    assignedRole: role,
    attempt: request.attempt ?? 1,
    maxAttempts: request.maxAttempts ?? 1,
    autoRecover: false
  });
  if (!result.ok || result.status !== 'completed') {
    throw new Error('Specialist runtime did not complete: ' + result.status);
  }

  const report = role === 'researcher'
    ? 'RESEARCH_DELIVERABLE: workspace inventory inspected; specialist used its read-only filesystem capability.'
    : 'DEVELOPER_DELIVERABLE: parser input validation and bounded tokenization implemented.';
  const artifact = await system.putTaskArtifact(
    request.agentId, request.taskId, role + '-report.md', Buffer.from(report, 'utf8'),
    {
      mediaType: 'text/markdown',
      provenance: { role, runtimePid: process.pid, source: 'real-specialist-runtime' }
    }
  );
  await system.grantTaskContext(request.agentId, request.taskId, 'agent-quinn');
  const messageId = 'worker-' + request.taskId;
  await system.sendAgentMessage({
    messageId,
    senderAgentId: request.agentId,
    recipientAgentId: 'agent-quinn',
    taskId: request.taskId,
    payload: {
      kind: 'specialist.completed',
      role,
      taskId: request.taskId,
      artifactId: artifact.artifactId,
      sha256: artifact.sha256
    }
  });
  await system.close();
  await send({
    type: 'completed',
    role,
    agentId: request.agentId,
    taskId: request.taskId,
    pid: process.pid,
    result: { ok: true, status: result.status, output: result.output, toolCalls: result.toolCalls },
    artifactId: artifact.artifactId,
    artifactSha256: artifact.sha256,
    messageId
  });
  process.disconnect?.();
}

process.once('message', (request) => {
  void main(request).catch(async (error) => {
    try {
      await send({
        type: 'worker-error',
        message: String(error?.stack ?? error).slice(0, 2000),
        pid: process.pid,
        taskId: request?.taskId ?? null
      });
    } catch {}
    process.exitCode = 1;
    process.disconnect?.();
  });
});
