# Development status

Last updated: 2027-01-01.

## Verified repository checkpoint

- Repository: `joshuazwoody-glitch/official-grokbot-V3.5.5`
- Branch: `phase-0-docs-desktop-poc`
- Current branch HEAD at documentation update: `c4dd26f0e2735baef7f069e802a48505ef822ddb`
- Latest completed full CI: [53186331976](https://github.com/joshuazwoody-glitch/official-grokbot-V3.5.5/actions/runs/53186331976) — SUCCESS on Linux and Windows, exact Node.js 22.22.3 on both, Docker image build, live noVNC/Playwright CDP smoke, real two-container isolation/recovery and dependency audit (zero vulnerabilities at moderate threshold).
- PR #1: open, draft, unmerged. Keep it that way absent explicit owner authorization.

## Current verification checkpoint — 2027-01-01

- Branch HEAD: `99c1e81819cae2e0d2104aa7148b0363f3062ae9`.
- Full workflow [53186331976](https://github.com/joshuazwoody-glitch/official-grokbot-V3.5.5/actions/runs/53186331976): SUCCESS.
- Linux and Windows software suites: PASS.
- Exact Node.js 22.22.3 unit/system jobs on Ubuntu and Windows: PASS.
- Dependency audit: `npm audit --audit-level=moderate` returned `found 0 vulnerabilities`.
- Docker image build, live X11/noVNC smoke, and real two-container isolation/recovery smoke: PASS.
- MCP supervisor suite includes a real stdio child-process environment test: declared secret refs are passed, parent-only secrets are not inherited, and undeclared resolver keys are rejected.
- Backup regression coverage includes hard-link rejection, file mode integrity checks, physical-path containment for symlinked parent directories, and nested new backup/restore destination paths.
- PR #1 remains open, draft, and unmerged.

## Implemented foundations

- Apache-2.0 project bootstrap, donor/license audit and architecture/security/roadmap records. No donor source files have been copied.
- Docker Debian/XFCE/Xvfb/Chromium/x11vnc/noVNC image and authenticated loopback desktop manager with per-agent container, network and persistent home volume.
- Versioned universal tool registry with schema validation, agent assignments/scopes, permission tiers, approval binding, timeouts, cancellation, input/output bounds, retry policy, audit/result hooks and reliability metrics.
- File-backed tool execution/audit store with JSONL persistence, redaction, task-linked queries, result artifacts, integrity hashes and agent-scoped access.
- Agent runtime, transactional SQLite-backed agent store (default), legacy JSON import with SHA-256 manifests/conflict preservation, explicit file-store fallback, role profiles, bounded coordinator-to-specialist delegation, durable worker leases/fencing/heartbeats, cross-process cancellation, conservative side-effect retry boundaries, leased durable agent messaging, and dependency-aware DAG scheduling.
- Desktop screenshot/input tools, Playwright browser tools, per-agent filesystem tools and an opt-in isolated terminal adapter routed through the central registry.
- MCP supervisor and registry bridge with authorization proof and approval integration. Stdio launch requires explicit trusted-host acknowledgement, absolute executable path, fixed args, a canonical realpath cwd allowlist, and a narrow child environment. A real Linux/Windows child-process test proves explicit secret-ref delivery and parent-secret non-inheritance. Live external server credentials/OAuth provider acceptance remains separate.
- Multi-provider router for OpenAI, Anthropic, Google/Gemini, xAI, OpenRouter, Groq, Cerebras, NVIDIA NIM, Mistral and Ollama. Model capabilities are explicitly configured; keys come from environment variables; Ollama is keyless by default. Protocol tests use stubs and do not prove live vendor credentials or availability.
- Same-origin runtime-host dashboard with authenticated API integration for agent management, chat, providers/models, tasks, tools, MCP, approvals, workspace operations and desktop viewer links.
- Windows batch launchers and PowerShell install/start/stop/status/update scripts.

## Latest CI verification

Run [53056437990](https://github.com/joshuazwoody-glitch/official-grokbot-V3.5.5/actions/runs/53056437990) completed successfully on implementation commit `3a12e70957ca9ef23afc10441a983f32785d0b05`.

- Linux: all software test groups passed; Docker image built; X11/noVNC and real Chromium Playwright smoke passed; real two-container isolation/recovery passed.
- Windows: PowerShell/launcher checks, dependency installation and complete software suites passed.
- Node.js 22.22.3: exact-minimum agent-runtime unit and system tests passed on Ubuntu and Windows.
- Dependency audit: npm audit --audit-level=moderate passed with zero reported vulnerabilities.

This is automated GitHub-hosted CI evidence. It is not proof of operation on the user's Windows 11/Docker Desktop host.

## Security work added 2027-01-01

- Artifact storage rejects symlinked directories before permission changes. POSIX uses a verified no-follow directory handle; Windows uses pre/post path identity checks because Node.js does not expose the same directory-handle open path there.
- Removed post-close pathname chmod of artifact blobs. Tool audit/result storage now rejects symlinked paths and hard-linked log/result files after no-follow open and file-identity checks.
- MCP stdio working-directory authorization resolves candidate and allowlist roots to canonical real paths, rejecting symlink escape paths.
- Persisted desktop records are accepted only when Docker resource names, image, ports, UUIDs and uniqueness match manager-generated values.
- Durable messages require registered senders and recipients, sender ownership of referenced tasks, include task identity in duplicate checks and redact secret-like payload fields.
- Offline backup/restore rejects symlinked and hard-linked source entries and live SQLite journal sidecars; hashes every file; checks SQLite integrity/foreign keys and referenced shared-artifact blobs; verifies file modes; and enforces physical-path containment through symlinked parents.
- The live two-container CI acceptance verifies per-agent networks/volumes, no host bind mounts, privilege/resource settings, cross-agent workspace denial, and persistent home recovery after killing and restarting a real Docker container.
- Full latest-source CI passed in [53143033722](https://github.com/joshuazwoody-glitch/official-grokbot-V3.5.5/actions/runs/53143033722), including Linux/Windows suites, exact minimum Node.js jobs, Docker/noVNC/Playwright, two-container acceptance, and npm audit.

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
- Offline backup/restore is now implemented and CI-tested for agents, tasks, histories, durable messages, DAGs, shared artifacts and tool-result artifacts. Power-loss fault injection and actual Windows 11 host acceptance remain outstanding.

## Stage 3 — reliable multi-agent orchestration (in progress)
- Implemented: SQLite worker leases, monotonic fencing tokens, automatic runtime claim/renew/release, fenced writes, persisted tool side-effect boundaries, durable cross-process cancellation, expired-lease recovery, leased message delivery/acknowledgement, and DAG scheduling with cycle detection and dependency failure propagation.
- Implemented and CI-tested: two-process same-task claim exclusion, shared worker-capacity limits, runtime lease competition, cancellation via an independent SQLite connection, deterministic lease expiry/reassignment, stale-fence rejection, durable message deduplication/claim recovery, DAG order/cycle/failure handling.
- Remaining: reconciliation for arbitrary external side effects; operational retention and quotas. The separate real multi-agent Docker acceptance now proves coordinator delegation to three specialist processes/desktops, dependency handling, durable messages, owner-authorized artifacts, final assembly, and manual-review recovery after a side-effecting worker crash using deterministic local model fixtures.

### Agent collaboration
- Durable DAG scheduling, leases and safe bounded retries are implemented and CI-tested.
- Structured at-least-once worker messaging carries stable message IDs for handler-level idempotency.
- Shared artifacts are versioned, integrity-checked and owner-authorized.
- A real multi-process coordinator/specialist acceptance across Docker desktops now passes with deterministic local model fixtures; live vendor-provider-driven acceptance remains outstanding.

### Security and host acceptance
- Remaining: disk quotas, CDP/noVNC viewer authentication, retention controls and stronger isolation before hostile/shared-host use. Egress is now proxy-enforced and covered by real-Docker CI.
- Two-container isolation/recovery and browser automation smoke pass Linux CI; full dashboard user-flow browser E2E remains outstanding.
- Actual Windows 11/Docker Desktop clean install/start/stop/update, interactive viewer/takeover, port-conflict handling and recovery have NOT been run on the user's host. GitHub Windows CI is not host acceptance.
- Docker named home volumes have a separate manager-owned backup/restore API with archive verification and real Docker acceptance. Environment-only keys and external secret stores remain outside both backup paths.

## Verification discipline

Do not describe a feature as complete solely because it is documented or mocked. Keep automated CI, live provider tests, browser E2E and target Windows-host acceptance separate. The current desktop container is a trusted-local development prototype, not a hardened hostile-code or public multi-tenant boundary.

## Current Stage 3 boundary

Message delivery is at-least-once, not mathematically exactly-once across arbitrary external side effects. The delivery API passes a stable message ID as an idempotency key and acknowledges only while holding the current claim. Handlers must use that key when their work can cause an external side effect.

Expired worker leases are reconciled automatically. Tasks with no recorded tool-execution boundary may enter bounded exponential backoff under atomic retry claims; tasks with uncertain external side effects enter manual review. Arbitrary third-party side effects cannot be made exactly-once by the task database alone.

DAG definitions, options, progress and scheduler leases persist in SQLite. Startup and periodic recovery sweeps resume unfinished runs, and fencing prevents stale schedulers from committing newer progress.

## Docker named-volume backup acceptance — 2027-01-01

- Implementation is in the desktop manager and built-in volume helper. Authenticated endpoints list backup sets, snapshot one agent or all registered agents, and restore one or all agents into new volumes/networks/containers.
- The manager quiesces selected desktops for consistent backup, uses a short-lived isolated helper, hashes each archive and publishes an atomic verified backup set. Restore checks manifest compatibility and SHA-256 before any resource creation; it never overwrites an existing registered desktop.
- Real Docker tests pass for an individual snapshot, full-set snapshot, deleting/restoring one desktop, full restore into a second clean manager, content and UID/GID/mode/size checks, and rollback after simulated interruption.
- Archive hardening rejects traversal, arbitrary symlinks, hard links, unrecognized sockets/special files, duplicate paths and tampering. Three named Chromium singleton symlinks and exact GnuPG/dirmngr socket paths are treated as ephemeral runtime metadata and are never followed or recreated.
- [Workflow 53186331976](https://github.com/joshuazwoody-glitch/official-grokbot-V3.5.5/actions/runs/53186331976) passed all five jobs, including Docker build, noVNC, multi-container smoke, volume archive security, Windows suites, exact Node.js 22.22.3 matrix and dependency audit.

## NOCA compatibility assessment

- Source commit reviewed: NVIDIA/NOCA `3e901c089916543881f0ca2b10014e2e4ef0be1e`.
- Decision: do not embed NOCA's autonomous agent/task harness as a GrokBot backend; it would own a separate SQLite task lifecycle, planner/executors/assessor, provider router and approvals.
- A future controller-only backend is possible only with separate isolated Computer/Browser/Terminal services and target per GrokBot agent. Shared NOCA Browser/Terminal service instances are not multi-agent isolated by bearer token.
- No NOCA adapter or feature flag is implemented. GrokBot's Docker backend remains the standard independent backend. See [NOCA backend evaluation](decisions/NOCA_BACKEND_EVALUATION.md).


## Final Windows testing handoff checkpoint — 2027-01-01

Windows checklist added in commit: `4892ed3562925987171b64d819091c57dd8422fa`.
Windows operator runbook: [WINDOWS_TESTING_CHECKLIST.md](../WINDOWS_TESTING_CHECKLIST.md) (from docs) / [WINDOWS_TESTING_CHECKLIST.md](WINDOWS_TESTING_CHECKLIST.md) (from repository root).
PR #1 remains OPEN, DRAFT, and UNMERGED.

Latest source and Windows installer commit `5ed291ccab795172cde8370ae66fc56bd0c502dc` passed full workflow [53206737297](https://github.com/joshuazwoody-glitch/official-grokbot-V3.5.5/actions/runs/53206737297), rerun attempt 2, all five jobs. The first attempt exposed one intermittent cross-process cancellation unit-test failure; the failed Linux job was rerun and passed all software, Docker build, noVNC, multi-container, multi-agent and volume-archive steps. Windows and both exact Node.js 22.22.3 suites plus dependency audit passed.

### Evidence boundaries

- **Implemented:** documented source features and runtime paths are present in the branch; see the feature-specific sections above and the source code.
- **Automated-test verified:** only the test groups and exact workflow runs listed in TEST_RESULTS are claimed.
- **Real-Docker CI verified:** Linux GitHub Actions built the image and ran desktop/noVNC smoke, two-container isolation/recovery, multi-agent crash-recovery acceptance, and Docker volume archive security acceptance.
- **Physical-Windows verified:** NOT YET. Windows GitHub-hosted runner tests do not equal Docker Desktop and interactive UI testing on the target laptop.
- **Not implemented / not accepted:** authenticated per-desktop viewer gateway with WebSocket Origin/session controls; manager-only CDP with no host-published debugging port; Chromium sandbox enablement; full dashboard browser-flow E2E; live vendor credentials (the real multi-process coordinator/specialist Docker acceptance passes with deterministic fixtures); arbitrary external-side-effect exactly-once reconciliation; complete memory/marketplace subsystem; automated uninstall.
- **Security boundary:** keep this build loopback-only and single-user. The current noVNC/CDP path does not have a per-viewer authenticated gateway, Chromium currently uses `--no-sandbox`, and Docker containers share the host kernel. Do not expose services/viewers to LAN or internet or use the build for hostile/untrusted workloads.

The Windows checklist's first recommended sequence is install → start → status → create one agent → configure one model → text conversation → create one desktop → viewer → stop/start → status. Back up important data before restore/update experiments. The offline application-data backup and Docker named-volume backup are separate; environment-only provider secrets are excluded.


## Final verified repository checkpoint — 2027-01-01

- Final source/documentation baseline before this record: `8397183edb4d7c8f291927363466cda015bc95e0`.
- Full GitHub Actions workflow [53203391651](https://github.com/joshuazwoody-glitch/official-grokbot-V3.5.5/actions/runs/53203391651): **SUCCESS**, all five jobs passed on that exact commit.
- This run includes the Chromium wildcard-CDP-Origin removal and regression assertion. Playwright connected successfully through CDP without the wildcard exception.
- Linux CI passed desktop manager, tool registry, agent unit/system, runtime host, MCP supervisor/control server, Docker image build, noVNC/X11/Playwright smoke, real two-container isolation/recovery, real multi-agent coordinator/specialist crash-recovery, and Docker named-volume archive security.
- Windows CI passed PowerShell/launcher validation, dependency installation, desktop manager, tool registry, agent unit/system, runtime host, MCP supervisor and MCP control server tests.
- Exact Node.js 22.22.3 unit/system suites passed on Ubuntu and Windows. Dependency audit passed.
- Real-Docker egress acceptance covers internal-only per-agent networks, default-deny outbound access, IPv4/IPv6 direct-route and metadata bypass rejection, private-address rejection, cross-agent proxy denial, fail-closed proxy-stop behavior and allowlisted HTTPS/port enforcement.
- Real multi-agent acceptance uses three specialist processes/desktops, dependencies, durable messages, owner-authorized artifacts and final assembly; crash recovery moves the side-effecting task to manual review without replay. It uses deterministic fixtures, not live vendor LLM credentials.
- Physical Windows 11/Docker Desktop acceptance remains NOT RUN.

The Windows operator checklist is [WINDOWS_TESTING_CHECKLIST.md](../WINDOWS_TESTING_CHECKLIST.md) (this docs folder) or [WINDOWS_TESTING_CHECKLIST.md](WINDOWS_TESTING_CHECKLIST.md) from the repository root. PR #1 remains OPEN, DRAFT and UNMERGED.


## Latest verified installer checkpoint — 2027-01-01

- Commit: `5ed291ccab795172cde8370ae66fc56bd0c502dc`.
- Workflow [53206737297](https://github.com/joshuazwoody-glitch/official-grokbot-V3.5.5/actions/runs/53206737297), rerun attempt 2: SUCCESS, all five jobs.
- Linux: desktop manager, tools, agent unit/system, runtime host, MCP, Docker image build, desktop/noVNC Playwright smoke, two-container isolation/recovery, multi-agent crash recovery and volume archive security passed.
- Windows: PowerShell syntax/launcher/preflight static checks and software suites passed. Minimum Node.js 22.22.3 passed on Ubuntu and Windows; dependency audit passed.
- Installer preflight checks Windows build, disk space, HTTPS connectivity, WSL status/version, firmware virtualization reporting and default-port conflicts. It requests UAC for WSL installation when needed, then requires a rerun after any reboot. Docker Desktop/Linux Engine verification is explicit.
- These are CI results. Physical Windows 11/Docker Desktop testing remains NOT RUN.
