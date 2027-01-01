# Development status

Last updated: 2027-01-01.

## Verified repository checkpoint

- Repository: `joshuazwoody-glitch/official-grokbot-V3.5.5`
- Branch: `phase-0-docs-desktop-poc`
- Current branch HEAD at documentation update: `2f483de7786cc26c84fc32c91ce902ce2964464c`
- Latest completed full CI: [53079167073](https://github.com/joshuazwoody-glitch/official-grokbot-V3.5.5/actions/runs/53079167073) — success on Linux and Windows, exact Node.js 22.22.3 on both, Docker build and live noVNC smoke. Current-head run [53079866761](https://github.com/joshuazwoody-glitch/official-grokbot-V3.5.5/actions/runs/53079866761) passed the software suites and exact-minimum Node jobs; Docker/noVNC was still in progress at this update.
- PR #1: open, draft, unmerged. Keep it that way absent explicit owner authorization.

## Implemented foundations

- Apache-2.0 project bootstrap, donor/license audit and architecture/security/roadmap records. No donor source files have been copied.
- Docker Debian/XFCE/Xvfb/Chromium/x11vnc/noVNC image and authenticated loopback desktop manager with per-agent container, network and persistent home volume.
- Versioned universal tool registry with schema validation, agent assignments/scopes, permission tiers, approval binding, timeouts, cancellation, input/output bounds, retry policy, audit/result hooks and reliability metrics.
- File-backed tool execution/audit store with JSONL persistence, redaction, task-linked queries, result artifacts, integrity hashes and agent-scoped access.
- Agent runtime, transactional SQLite-backed agent store (default), legacy JSON import with SHA-256 manifests/conflict preservation, explicit file-store fallback, role profiles, bounded coordinator-to-specialist delegation, durable worker leases/fencing/heartbeats, cross-process cancellation, conservative side-effect retry boundaries, leased durable agent messaging, and dependency-aware DAG scheduling.
- Desktop screenshot/input tools, Playwright browser tools, per-agent filesystem tools and an opt-in isolated terminal adapter routed through the central registry.
- MCP supervisor and registry bridge with authorization proof and approval integration. Live transport and credential-vault acceptance remains separate.
- Multi-provider router for OpenAI, Anthropic, Google/Gemini, xAI, OpenRouter, Groq, Cerebras, NVIDIA NIM, Mistral and Ollama. Model capabilities are explicitly configured; keys come from environment variables; Ollama is keyless by default. Protocol tests use stubs and do not prove live vendor credentials or availability.
- Same-origin runtime-host dashboard with authenticated API integration for agent management, chat, providers/models, tasks, tools, MCP, approvals, workspace operations and desktop viewer links.
- Windows batch launchers and PowerShell install/start/stop/status/update scripts.

## Latest CI verification

Run [53056437990](https://github.com/joshuazwoody-glitch/official-grokbot-V3.5.5/actions/runs/53056437990) completed successfully on implementation commit `3a12e70957ca9ef23afc10441a983f32785d0b05`.

- Linux: all six software test groups passed, including SQLite migration, legacy import, recovery, parity, and cross-process concurrency tests; Docker desktop image built; live X11/noVNC smoke passed.
- Windows: PowerShell/launcher checks, dependency installation and all six software test groups passed, including SQLite agent-store tests and cross-process concurrency.
- Node.js 22.22.3: exact-minimum agent-runtime unit and system tests passed on Ubuntu and Windows.

This is automated GitHub-hosted CI evidence. It is not proof of interactive operation on the user's Windows 11 computer.

## Security work added 2027-01-01

- Fixed artifact-directory permission changes through pre-existing symlinks; POSIX uses a verified no-follow directory handle, while Windows uses pre/post identity checks because Node.js does not support the same directory-handle open operation.
- Removed post-close pathname-based artifact chmod, which could follow a path swapped to a symlink after the original file handle closed.
- Added regression coverage for a symlinked artifact directory and preservation of its external target.
- Initial CI exposed a Windows incompatibility in the POSIX directory-handle path (117/118 agent-runtime unit tests passed; the shared artifact test failed). The Windows-compatible correction and pathname-chmod removal are committed; latest-source CI remains pending.

## Remaining work

### Stage 1 database infrastructure
- Implemented a dependency-free `node:sqlite` adapter with secure local file creation, foreign-key enforcement, WAL/FULL-sync settings, bounded busy timeout, synchronous transactions, ordered checksum-verified migrations, and rollback behavior.
- Full Stage 1 CI passed in runs `53001521679` and `53002843480`, including exact Node.js 22.22.3 verification on Linux and Windows.

### Stage 2 SQLite agent store — accepted
- SQLite-backed agent store is the default system backend behind the existing asynchronous interface; file-backed store remains an explicit fallback.
- Legacy agent config, conversation history, MCP config, and task records are imported independently with SHA-256 manifests. Original JSON sources are not rewritten or deleted. Changed sources, pre-existing keys, and previously imported rows that go missing are recorded as conflicts and fail initialization closed.
- Task updates/events, history appends, and initial task-plus-history creation are transactional. Migration callbacks reject async functions before invocation and reject unexpected thenables with rollback.
- Recovery tests cover interrupted partial import, restart, duplicate import, source conflicts, repaired-source system initialization retry, and symlinked legacy directory rejection.
- Concurrency tests cover independent SQLite connections and three separate processes writing 60 history records without loss.
- Full Linux and Windows CI plus exact Node.js 22.22.3 unit/system jobs passed in [run 53056437990](https://github.com/joshuazwoody-glitch/official-grokbot-V3.5.5/actions/runs/53056437990). Linux Docker image and live noVNC smoke passed.
- Operational backup/restore, power-loss fault injection, and actual Windows 11 host acceptance remain outstanding; do not claim those are tested.

## Stage 3 — reliable multi-agent orchestration (in progress)
- Implemented: SQLite worker leases, monotonic fencing tokens, automatic runtime claim/renew/release, fenced writes, persisted tool side-effect boundaries, durable cross-process cancellation, expired-lease recovery, leased message delivery/acknowledgement, and DAG scheduling with cycle detection and dependency failure propagation.
- Implemented and CI-tested: two-process same-task claim exclusion, shared worker-capacity limits, runtime lease competition, cancellation via an independent SQLite connection, deterministic lease expiry/reassignment, stale-fence rejection, durable message deduplication/claim recovery, DAG order/cycle/failure handling.
- Remaining: full child-process crash-and-restart integration test, automatic retry/resume policy after process death, richer shared context/artifact authorization, durable dependency graph recovery across scheduler restarts, and full end-to-end tests for every multi-process race.

### Agent collaboration
- General DAG scheduling and durable leases.
- Structured worker-to-coordinator messaging.
- Approved, integrity-checked artifact exchange.
- Durable memory and restart-safe scheduler recovery.

### Security and host acceptance
- Filesystem adversarial tests, disk quotas and terminal network egress enforcement.
- CDP authentication boundary and stronger isolation before untrusted/shared-host browsing.
- Browser E2E and two-desktop isolation/recovery.
- Live clean install and interactive desktop/agent validation on Windows 11 with Docker Desktop.

## Verification discipline

Do not describe a feature as complete solely because it is documented or mocked. Keep automated CI, live provider tests, browser E2E and target Windows-host acceptance separate. The current desktop container is a trusted-local development prototype, not a hardened hostile-code or public multi-tenant boundary.

## Current Stage 3 boundary

Message delivery is at-least-once, not mathematically exactly-once across arbitrary external side effects. The delivery API passes a stable message ID as an idempotency key and acknowledges only while holding the current claim. Handlers must use that key when their work can cause an external side effect.

Expired running tasks are recovered as interrupted and receive a higher fencing token when reclaimed. The system does not yet autonomously restart every interrupted task or guarantee exactly-once replay of external tool effects. Tool execution boundaries are persisted before executor entry to prevent unsafe automatic replay after an uncertain crash.

DAG scheduling is implemented through `scheduleDag`; it validates cycles before creating tasks, runs dependency-ready nodes with bounded concurrency, and fails descendants whose prerequisites fail. A fully running, restartable background DAG controller and persisted scheduler cursor remain future work.