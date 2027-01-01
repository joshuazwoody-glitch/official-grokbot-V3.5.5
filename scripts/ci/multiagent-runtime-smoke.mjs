import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fork, execFile as execFileCallback } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createDesktopManager } from '../../apps/desktop-manager/src/index.mjs';
import { createGrokBotSystem } from '../../packages/agent-runtime/src/system.mjs';

const execFile = promisify(execFileCallback);
const scriptDirectory = path.dirname(fileURLToPath(import.meta.url));
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'grokbot-multiagent-runtime-'));
const dataDir = path.join(root, 'state');
const managerDataDir = path.join(root, 'desktop-manager');
const token = 'grokbot-multiagent-runtime-ci-token-at-least-48-characters';
const desktops = [];
const pids = new Map();
const workerTasks = new Map();
const workerArtifacts = new Map();
const workerOutputs = new Map();
const crashSignals = [];
let manager;
let server;
let serverListening = false;
let system;

async function dockerJson(args, timeout = 20_000) {
  const result = await execFile('docker', args, {
    encoding: 'utf8', windowsHide: true, shell: false,
    timeout, maxBuffer: 2 * 1024 * 1024
  });
  return result.stdout;
}

function sendChild(child, value) {
  return new Promise((resolve, reject) => {
    child.send(value, (error) => error ? reject(error) : resolve());
  });
}

function dispatchInChild(request, desktopUrl) {
  return new Promise((resolve, reject) => {
    const workerScript = path.join(scriptDirectory, 'multiagent-worker.mjs');
    const env = {
      PATH: process.env.PATH ?? '',
      HOME: process.env.HOME ?? '/tmp',
      TMPDIR: process.env.TMPDIR ?? '/tmp',
      GROKBOT_E2E_DATA_DIR: dataDir,
      GROKBOT_E2E_DESKTOP_URL: desktopUrl,
      GROKBOT_E2E_DESKTOP_TOKEN: token
    };
    const child = fork(workerScript, [], {
      cwd: process.cwd(),
      env,
      stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
      windowsHide: true,
      serialization: 'advanced'
    });
    const role = request.assignedRole;
    pids.set(role, child.pid);
    workerTasks.set(role, request.taskId);
    let settled = false;
    let sideEffectMessage = false;
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(new Error('Specialist child exceeded the 45-second acceptance deadline'));
    }, 45_000);
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      request.signal?.removeEventListener('abort', abort);
      if (error) reject(error);
      else resolve(value);
    };
    const abort = () => {
      child.kill('SIGTERM');
      finish(new Error('Parent cancellation terminated specialist process'));
    };
    if (request.signal?.aborted) abort();
    else request.signal?.addEventListener('abort', abort, { once: true });

    child.on('message', async (message) => {
      if (message?.type === 'tester-side-effect-committed') {
        sideEffectMessage = true;
        crashSignals.push(message);
        return;
      }
      if (message?.type === 'worker-error') {
        finish(new Error('Specialist process reported an error: ' + message.message));
        return;
      }
      if (message?.type !== 'completed') return;
      try {
        assert.equal(message.agentId, request.agentId);
        assert.equal(message.taskId, request.taskId);
        assert.equal(message.role, role);
        const artifact = await system.readTaskArtifact('agent-quinn', message.artifactId);
        assert.ok(artifact, 'Quinn must be able to read the specialist artifact after its explicit grant');
        assert.equal(artifact.sha256, message.artifactSha256);
        const artifactText = artifact.content.toString('utf8');
        workerArtifacts.set(role, message.artifactId);
        workerOutputs.set(role, artifactText);
        finish(null, {
          ...message.result,
          output: String(message.result.output ?? '') +
            '\nAuthorized shared artifact (' + artifact.name + '):\n' + artifactText
        });
        child.disconnect?.();
      } catch (error) {
        finish(error);
      }
    });
    child.once('error', (error) => finish(error));
    child.once('exit', (code, signal) => {
      if (settled) return;
      if (role === 'tester' && code === 73 && sideEffectMessage) {
        finish(new Error('Tester worker intentionally crashed after committing one filesystem side effect (exit 73)'));
      } else {
        finish(new Error('Specialist process exited unexpectedly: role=' + role + ', code=' + code + ', signal=' + signal));
      }
    });
    void sendChild(child, {
      agentId: request.agentId,
      taskId: request.taskId,
      input: request.input,
      parentTask: request.parentTask,
      dependencies: request.dependencies ?? [],
      assignedRole: request.assignedRole,
      attempt: request.attempt,
      maxAttempts: request.maxAttempts
    }).catch((error) => finish(error));
  });
}

const managerToken = token;
try {
  manager = await createDesktopManager({
    dataDir: managerDataDir,
    token: managerToken,
    image: process.env.GROKBOT_DESKTOP_IMAGE ?? 'grokbot-desktop:dev',
    viewerPortStart: 26000,
    viewerPortEnd: 26012
  });
  server = http.createServer((request, response) => { void manager.handle(request, response); });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  serverListening = true;
  const desktopUrl = 'http://127.0.0.1:' + server.address().port;

  let parentModelTurn = 0;
  const delegateCalls = [];
  const model = {
    async respond(request) {
      assert.equal(request.agentId, 'agent-quinn', "only Quinn's coordinator process uses the parent model adapter");
      parentModelTurn++;
      const delegateTool = request.tools.find((tool) => tool.name.includes('agent_delegate'));
      assert.ok(delegateTool, 'Quinn must receive the centrally authorized delegation tool');
      const tasks = [
        {
          role: 'researcher',
          targetAgentId: 'agent-researcher',
          task: 'Inspect the assigned workspace and report a concise inventory.',
          dependsOn: []
        },
        {
          role: 'developer',
          targetAgentId: 'agent-developer',
          task: 'Implement the parser validation note using your own isolated workspace.',
          dependsOn: [{ agentId: 'agent-researcher', taskId: workerTasks.get('researcher') }]
        },
        {
          role: 'tester',
          targetAgentId: 'agent-tester',
          task: 'Create one acceptance marker, then simulate an unexpected worker crash.',
          dependsOn: [{ agentId: 'agent-developer', taskId: workerTasks.get('developer') }]
        }
      ];
      if (parentModelTurn <= 3) {
        const next = tasks[parentModelTurn - 1];
        assert.ok(next.dependsOn.every((dependency) => dependency.taskId),
          'a dependent specialist may start only after its predecessor completed');
        delegateCalls.push(next);
        return {
          output: [{
            type: 'function_call',
            call_id: 'quinn-delegate-' + parentModelTurn,
            name: delegateTool.name,
            arguments: JSON.stringify(next)
          }]
        };
      }
      assert.equal(parentModelTurn, 4, 'Quinn must complete after the three delegated specialist results');
      return {
        output: [{
          type: 'message',
          role: 'assistant',
          content: [{
            type: 'output_text',
            text: 'Quinn assembled the researcher inventory and developer parser report. The tester worker crashed after its single recorded filesystem side effect; its task was retained for manual review and was not replayed.'
          }]
        }]
      };
    }
  };

  system = createGrokBotSystem({
    dataDir,
    desktopManagerUrl: desktopUrl,
    desktopManagerToken: token,
    model,
    taskLeaseMs: 1000,
    taskHeartbeatIntervalMs: 200,
    taskRecoveryIntervalMs: 60_000,
    taskMaxAttempts: 2,
    dispatchSpecialist: (request) => dispatchInChild(request, desktopUrl)
  });
  await system.initialize();
  await system.registerAgent('agent-quinn', {
    role: 'coordinator', name: 'Quinn'
  });
  await system.registerAgent('agent-researcher', {
    role: 'researcher', name: 'Research Specialist'
  });
  await system.registerAgent('agent-developer', {
    role: 'developer', name: 'Developer Specialist'
  });
  await system.registerAgent('agent-tester', {
    role: 'tester', name: 'Test Specialist'
  });

  const result = await system.runTurn({
    agentId: 'agent-quinn',
    taskId: 'quinn-multiagent-runtime-e2e',
    input: 'Inspect the workspace, implement a parser validation deliverable, test it with an isolated specialist, recover safely from a worker crash, and assemble the verified results.'
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.status, 'completed');
  assert.match(result.output, /Quinn assembled the researcher inventory and developer parser report/);
  assert.match(result.output, /crashed after its single recorded filesystem side effect/);
  assert.equal(parentModelTurn, 4);
  assert.equal(delegateCalls.length, 3);
  assert.deepEqual(delegateCalls.map((item) => item.role), ['researcher', 'developer', 'tester']);
  assert.equal(new Set([...pids.values()]).size, 3, 'each specialist must run in its own OS process');
  assert.ok([...pids.values()].every((pid) => Number.isInteger(pid) && pid !== process.pid));

  const parent = await system.getTask('agent-quinn', 'quinn-multiagent-runtime-e2e');
  assert.equal(parent.status, 'completed');
  assert.equal(parent.toolCalls, 3);
  const completedDelegations = parent.events.filter((event) => event.type === 'delegation.completed');
  const failedDelegations = parent.events.filter((event) => event.type === 'delegation.failed');
  assert.equal(completedDelegations.length, 2);
  assert.equal(failedDelegations.length, 1);
  assert.deepEqual(completedDelegations.map((event) => event.role).sort(), ['developer', 'researcher']);
  assert.equal(failedDelegations[0].role, 'tester');
  assert.equal(failedDelegations[0].toolCalls, 1);

  const researchTaskId = workerTasks.get('researcher');
  const developerTaskId = workerTasks.get('developer');
  const testerTaskId = workerTasks.get('tester');
  assert.ok(researchTaskId && developerTaskId && testerTaskId);
  const researchTask = await system.getTask('agent-researcher', researchTaskId);
  const developerTask = await system.getTask('agent-developer', developerTaskId);
  const testerBeforeRecovery = await system.getTask('agent-tester', testerTaskId);
  assert.equal(researchTask.status, 'completed');
  assert.equal(developerTask.status, 'completed');
  assert.deepEqual(developerTask.dependencies, [{ agentId: 'agent-researcher', taskId: researchTaskId }]);
  assert.deepEqual(testerBeforeRecovery.dependencies, [{ agentId: 'agent-developer', taskId: developerTaskId }]);
  assert.equal(testerBeforeRecovery.toolCalls, 1);
  assert.ok(testerBeforeRecovery.events.some((event) => event.type === 'tool.execution_committed'));
  assert.equal(crashSignals.length, 1);
  assert.equal(crashSignals[0].taskId, testerTaskId);

  const devArtifactId = workerArtifacts.get('developer');
  const researchArtifactId = workerArtifacts.get('researcher');
  assert.ok(devArtifactId && researchArtifactId);
  const devArtifact = await system.readTaskArtifact('agent-quinn', devArtifactId);
  const researchArtifact = await system.readTaskArtifact('agent-quinn', researchArtifactId);
  assert.match(devArtifact.content.toString('utf8'), /parser input validation/);
  assert.match(researchArtifact.content.toString('utf8'), /workspace inventory inspected/);
  await assert.rejects(
    () => system.readTaskArtifact('agent-researcher', devArtifactId),
    (error) => error?.code === 'ARTIFACT_FORBIDDEN'
  );

  const deliveredPayloads = [];
  const delivered = await system.deliverAgentMessages('agent-quinn', async (message) => {
    deliveredPayloads.push(message);
    assert.equal(message.recipientAgentId, 'agent-quinn');
    const shared = await system.readTaskArtifact('agent-quinn', message.payload.artifactId);
    assert.ok(shared);
    assert.equal(shared.sha256, message.payload.sha256);
  }, { limit: 10 });
  assert.equal(delivered.failures.length, 0, JSON.stringify(delivered.failures));
  assert.equal(delivered.delivered.length, 2);
  assert.equal(deliveredPayloads.length, 2);
  assert.deepEqual(deliveredPayloads.map((message) => message.payload.role).sort(), ['developer', 'researcher']);

  for (const role of ['researcher', 'developer', 'tester']) {
    const agentId = 'agent-' + role;
    const desktop = manager.getDesktops().find((item) => item.agentId === agentId);
    assert.ok(desktop, 'each specialist must own a separate Docker desktop');
    assert.equal(desktop.status, 'running');
    desktops.push(desktop);
  }
  assert.equal(new Set(desktops.map((desktop) => desktop.container)).size, 3);
  assert.equal(new Set(desktops.map((desktop) => desktop.network)).size, 3);
  assert.equal(new Set(desktops.map((desktop) => desktop.volume)).size, 3);

  const developerDesktop = desktops.find((desktop) => desktop.agentId === 'agent-developer');
  const testerDesktop = desktops.find((desktop) => desktop.agentId === 'agent-tester');
  const developerFile = await dockerJson([
    'container', 'exec', developerDesktop.container, '/bin/cat',
    '/home/grokbot/workspace/developer-report.md'
  ]);
  assert.match(developerFile, /DEVELOPER_DELIVERABLE: parser input validation/);
  const testerFile = await dockerJson([
    'container', 'exec', testerDesktop.container, '/bin/cat',
    '/home/grokbot/workspace/crash-side-effect.txt'
  ]);
  assert.equal(testerFile.trim(), 'CRASH_TEST_SIDE_EFFECT: persisted once before worker termination.');

  // Wait for the dead worker's actual 1s lease to expire, then move the
  // stale task through the production recovery sweep. A side-effect boundary
  // and autoRecover:false must lead to manual review rather than a retry.
  await new Promise((resolve) => setTimeout(resolve, 1200));
  const recovery = await system.reconcileStalledTasks({
    now: Date.now() + 31_000,
    staleAfterMs: 30_000
  });
  void recovery;
  const testerAfterRecovery = await system.getTask('agent-tester', testerTaskId);
  assert.equal(testerAfterRecovery.status, 'manual_review');
  assert.equal(testerAfterRecovery.toolCalls, 1);
  assert.equal(testerAfterRecovery.recoveryState, 'manual_review');
  assert.ok(testerAfterRecovery.retryHistory?.some((entry) => entry.decision === 'manual_review'));
  assert.ok(!testerAfterRecovery.retryHistory?.some((entry) => entry.decision === 'retry_scheduled'));
  const parentAfterRecovery = await system.getTask('agent-quinn', 'quinn-multiagent-runtime-e2e');
  assert.equal(parentAfterRecovery.status, 'completed');

  console.log(
    'Real multi-agent acceptance passed: Quinn delegated to three separate specialist processes and Docker desktops; ' +
    'researcher/developer dependencies, durable messages, owner-authorized artifacts, and final assembly verified; ' +
    'tester crashed after one recorded side effect and recovery placed it in manual_review without replay. ' +
    'Model responses were deterministic local test fixtures, not live-provider calls.'
  );
} finally {
  await system?.close().catch(() => {});
  if (serverListening && manager) {
    for (const desktop of [...manager.getDesktops()].reverse()) {
      try {
        await fetch('http://127.0.0.1:' + server.address().port + '/desktops/' + desktop.id, {
          method: 'DELETE',
          headers: {
            authorization: 'Bearer ' + token,
            'x-grokbot-agent': desktop.agentId
          },
          signal: AbortSignal.timeout(10_000)
        });
      } catch {}
    }
    await new Promise((resolve) => server.close(resolve));
  }
  await manager?.close().catch(() => {});
  await fs.rm(root, { recursive: true, force: true });
}
