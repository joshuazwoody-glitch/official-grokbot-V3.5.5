# Universal tool system

The desktop manager is one adapter. The general registry, MCP supervisor, marketplace and agent planning layer are later roadmap work.

## Registry descriptor

Every installed tool has a stable namespaced ID and immutable versioned descriptor, including a category from the supported tool taxonomy:
- ID, name, description, version, docs and provenance.
- Input and output JSON Schemas.
- Permission level, detailed scopes and security classification.
- Supported agent IDs or capability tags.
- Execution environment: control plane, desktop, worker, connector or MCP.
- Timeout, max input/output bytes, concurrency limit and retry class.
- Health state, last success/failure, error rate and latency percentiles.
- Enabled/disabled state and compatibility.

Only enabled descriptors authorized for the current agent/task are exposed to its model. Discovery is dynamic; invocation always re-checks authorization. The first registry package is dependency-light and supports a deliberately bounded JSON Schema subset; additional keywords and standards conformance must be added and tested before adapters require them.

## Categories

Adapters are grouped as computer, browser, development, filesystem, web research, API/connectors, productivity, AI/model and custom tools. Each action is an independently scoped descriptor, not a category-wide permission.

## Execution pipeline

1. Resolve ID/version; reject unknown, disabled or unhealthy tools.
2. Validate input and byte limits.
3. Authenticate caller and resolve agent/task ownership.
4. Authorize permission level, scopes, resource ID and agent assignment.
5. Apply approval policy; consequential external side effects pause for exact-action human review.
6. Select environment and secret references.
7. Execute with deadline, cancellation, concurrency and output bounds.
8. Validate output; normalize typed ToolError.
9. Persist compact result and optional protected artifact, metrics and audit event.
10. Return structured result or actionable error.

Retry classes: never, safe-idempotent, and idempotency-key-required. No generic retry for unknown side effects. Cancellation is cooperative: each executor must honor the supplied AbortSignal, or use a worker/process boundary that can be terminated.

## Result envelope

Include ok, toolId, toolVersion, traceId, startedAt, finishedAt, durationMs, data or typed error, and optional artifact/source references. Large outputs are stored as protected artifacts by the file-store adapter before returning a bounded result record; record bytes and digest.

## Chaining and agent tool intelligence

Choose route based on required capability, authorization, reliability and task budget. Switch between Playwright, desktop GUI, direct APIs, connectors, terminal and filesystem operations. Multi-step chains are persisted task DAGs; each node has parent, input/output refs, attempts, approval/cancellation and audit trace. Verify artifact existence/metadata before claiming success.

## Permissions

Per-tool and per-agent assignments default-deny. Permission tiers: read-only, normal execution, external communication, sensitive operation and administrative operation. Approval depends on risk, not just category. The model cannot approve its own action.

## Reliability and health

Track call volume, success, typed failures, timeout/cancel, p50/p95 duration and last health check. Health affects discovery but never overrides permissions.

## Marketplace and skills

Manifest declares ID/version, origin, publisher, license, hashes, platform, permissions, tools, dependencies and update policy. Installation is explicit. Review provenance, signatures/hashes, licenses and requested permissions; sandbox execution; pin versions; support disable/uninstall/rollback. MCP and skill formats are not trust guarantees.

## Current implementation boundary

The registry remains in-memory for descriptor/executor registration, and now has a file-backed persistence adapter for audit events, task-linked results, and large-result artifacts. The adapter uses bounded JSONL logs and per-trace JSON artifacts with SHA-256 integrity checks, serialized writes, default sensitive-field redaction, and agent-scoped reads. It does not yet include a database-backed catalog, SQLite transactions, multi-process/distributed coordination, log rotation/retention, MCP dashboard, OAuth vault, marketplace, or registry dashboard integration. Its tests use local executor functions; they do not claim any external integration is live.

## Acceptance suite

Test discovery, success, malformed input, unauthorized denial, structured errors, long-running monitoring/cancel, MCP discovery, multi-tool sequence, task-linked result persistence, approval for sensitive actions and cross-agent isolation. Test each connector individually and publish its capability matrix; MCP support does not imply every third-party integration.


## Isolated terminal/developer adapter

The agent runtime includes an opt-in terminal adapter registered through the universal authorization registry. `terminal.start` starts a shell job, `terminal.poll` retrieves bounded output/status, and `terminal.cancel` requests process-group termination. The desktop manager dispatches only the fixed `grokbot-terminal` helper inside the requesting agent's existing container; it does not expose a Docker exec API or accept caller-selected Docker arguments.

The per-agent persistent workspace is `/home/grokbot/workspace`. The container image supplies Git, Node.js 22/npm, Python 3, and native build tools. The shell environment is intentionally minimal and contains no host secrets or Git/SSH credentials. Public clone/build/test workflows are supported; authenticated private repository cloning is not wired yet.

Commands have explicit limits and run in the agent's own non-root desktop with a read-only root filesystem, per-agent home volume, and the container CPU/memory/PID limits. The tool assignment is separate from filesystem and browser grants. Terminal execution remains a trusted-local capability, not a hostile-code or multi-tenant security boundary; network egress filtering and a stronger storage quota are still open work.
