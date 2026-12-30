import { randomUUID } from 'node:crypto';

function publicRequest(entry) {
  return {
    approvalId: entry.approvalId,
    agentId: entry.agentId,
    taskId: entry.taskId,
    toolId: entry.toolId,
    version: entry.version,
    inputDigest: entry.inputDigest,
    inputForReview: entry.inputForReview,
    createdAt: entry.createdAt,
    expiresAt: entry.expiresAt,
    status: 'pending'
  };
}

export function createApprovalBroker(options = {}) {
  const timeoutMs = options.timeoutMs ?? 5 * 60_000;
  const onPending = options.onPending ?? (async () => {});
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 30 * 60_000) {
    throw new TypeError('Approval timeout must be between 1 second and 30 minutes');
  }
  const pending = new Map();

  function requestApproval(request) {
    const approvalId = randomUUID();
    const createdAt = new Date().toISOString();
    const entry = {
      approvalId,
      agentId: request.agentId,
      taskId: request.taskId ?? null,
      toolId: request.toolId,
      version: request.version,
      inputDigest: request.inputDigest,
      inputForReview: request.inputForReview,
      createdAt,
      expiresAt: new Date(Date.now() + timeoutMs).toISOString(),
      resolve: null,
      timer: null
    };
    const promise = new Promise((resolve) => { entry.resolve = resolve; });
    entry.timer = setTimeout(() => settle(approvalId, false), timeoutMs);
    pending.set(approvalId, entry);
    Promise.resolve(onPending(publicRequest(entry))).catch(() => {});
    return promise;
  }

  function settle(approvalId, approved) {
    const entry = pending.get(approvalId);
    if (!entry) return null;
    pending.delete(approvalId);
    clearTimeout(entry.timer);
    const result = {
      approved: approved === true,
      inputDigest: entry.inputDigest
    };
    entry.resolve(result);
    return { ...publicRequest(entry), status: approved ? 'approved' : 'denied' };
  }

  function resolveApproval(approvalId, decision) {
    if (decision !== 'approve' && decision !== 'deny') {
      throw new TypeError('Approval decision must be approve or deny');
    }
    return settle(approvalId, decision === 'approve');
  }

  function listPending() {
    return [...pending.values()]
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map(publicRequest);
  }

  function rejectAll() {
    for (const id of [...pending.keys()]) settle(id, false);
  }

  return { requestApproval, resolveApproval, listPending, rejectAll };
}
