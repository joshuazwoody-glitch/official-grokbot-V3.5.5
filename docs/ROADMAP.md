# Roadmap

| Phase | Scope | Current state | Remaining acceptance |
|---|---|---|---|
| 0 — Audit and architecture | Target/donor audit, licensing, stack, architecture, threat model and decisions | Documented; no donor source copied | Keep records synchronized with implementation |
| 1 — Desktop POC | Docker GUI image, per-agent volume/network, loopback noVNC and lifecycle manager | Image build, X11/noVNC/Playwright browser smoke, and live two-container manager isolation/recovery pass in Linux CI | Validate interactive viewing/takeover and lifecycle on the target Windows 11/Docker Desktop host |
| 2 — Tool registry | Descriptor schema, discovery, assignments, validation, executor, audit and artifacts | Implemented foundation; automated tests pass | Durable database-backed catalog and multi-process coordination |
| 3 — MCP/connectors | SDK, stdio and Streamable HTTP, discovery, credentials and health | Supervisor and registry bridge implemented; automated supervisor tests pass | Verify live transport lifecycle and add secure credential/OAuth storage and connector adapters |
| 4 — Desktop tools | Screenshot, click, type, key, Playwright, per-agent filesystem and isolated terminal | Implemented; covered by Linux CI container smoke and software suites | Expand filesystem adversarial tests, disk quotas and network egress enforcement |
| 5 — Agent runtime | Role profiles, delegated workers, durable task lifecycle, cancellation, messages, retries, shared context and DAG execution | SQLite leases/fencing, safe retry classification, restart-safe DAGs, durable messaging and owner-authorized versioned artifacts are integrated and CI-tested | Live provider-backed acceptance; external side-effect reconciliation (deterministic-fixture coordinator/specialist multi-process Docker acceptance passes) |
| 6 — Provider routing | Ten provider IDs, OpenAI-compatible and Anthropic protocols, model metadata, selection, health, streaming, usage and fallback | Automated provider/router and host tests pass in the latest full CI | Validate real credentials/model availability separately; add further providers only with tested adapters |
| 7 — Dashboard | Same-origin UI for agents, viewer, chat, workspaces, tasks, providers, tools, MCP, approvals and diagnostics | Authenticated host routes and live Chromium Playwright CDP smoke are CI-tested | Full dashboard user-flow browser E2E and live Windows viewer/takeover validation |
| 8 — Memory and marketplace | Provenance-aware memory, artifacts, skills and extension review | Not implemented as a complete subsystem | Build after durable persistence and authorization foundations |
| 9 — Security/reliability | Threat review, input tests, dependency checks, backups and operational recovery | Symlink/hard-link, MCP cwd, persisted Docker identity and message authorization fixes; offline data backup plus verified Docker home-volume backup/restore; npm audit and real Docker isolation/backup acceptance pass | Disk quotas, retention, stronger isolation and Windows-host acceptance |
| 10 — Windows packaging | One-click install/start/stop, status, update and diagnostics | Launchers and PowerShell checks pass Windows CI | Run clean install, live Docker, desktop viewer, recovery and update tests on the target Windows 11 host |

## Verified checkpoint — 2027-01-01

Branch: `phase-0-docs-desktop-poc`

Current accepted implementation HEAD: `99c1e81819cae2e0d2104aa7148b0363f3062ae9`.

Latest completed full CI: [53186331976](https://github.com/joshuazwoody-glitch/official-grokbot-V3.5.5/actions/runs/53186331976) — **SUCCESS** on commit `99c1e81819cae2e0d2104aa7148b0363f3062ae9`. All five jobs passed. Linux/Windows software suites, exact Node.js 22.22.3 jobs on both platforms, dependency audit, Docker image build, live noVNC/Playwright smoke, real two-container isolation/recovery, and real named-volume archive/backup/restore acceptance passed.

The Docker acceptance covers individual and complete volume snapshots, delete-and-restore of an individual agent, full restore into a second clean manager, restored data and UID/GID/mode/size checks, archive tampering/path/link defenses and interrupted restore rollback. This is GitHub-hosted CI evidence. It does not prove operation on the user's physical Windows 11/Docker Desktop host, live cloud-provider credentials, or a complete model-driven coordinator/specialist workflow.

## Stage 3 — durable orchestration integration

The SQLite coordination foundation is now connected to runtime execution:

- Runtime workers claim durable SQLite leases before task execution, renew them with heartbeats, and use fencing checks for task/history writes and final result commits.
- Runtime checks lease ownership before model and tool work. A durable tool-execution boundary is recorded before entering a tool executor, so a crash after that point is conservatively treated as potentially side-effecting and is not automatically replayed.
- Cross-process cancellation writes a durable cancelled state; active workers observe it through heartbeat polling and abort their runtime signal.
- Startup reconciliation expires old leases and moves running tasks to `interrupted`. Reassignment receives a higher fencing token.
- Agent messages have persistent enqueue, exclusive expiring delivery claims, renewal, release, acknowledgements and a system delivery handler. Delivery is at-least-once; handlers receive the message ID as an idempotency key. External side effects still require handler-level idempotency.
- The DAG scheduler validates dependency graphs and cycles before persistence, executes ready tasks with bounded parallelism, and propagates failed prerequisites to descendants.

Expired worker leases are reconciled automatically. Tasks with no recorded tool-execution boundary can enter bounded exponential backoff under atomic recovery claims; tasks with uncertain external side effects enter manual review. Delegated and DAG-owned tasks remain under their owning scheduler. DAG definitions, progress and fenced scheduler leases persist across restarts. Shared artifacts are content-addressed, versioned and owner-authorized. The real coordinator-to-specialist workflow across independent processes and Docker desktops passes with deterministic local model fixtures; live provider-driven behavior remains untested.

## Provider and dashboard boundary

Provider routing covers OpenAI, Anthropic, Google/Gemini, xAI, OpenRouter, Groq, Cerebras, NVIDIA NIM, Mistral and Ollama with explicit per-model capability metadata. Protocol tests use stub HTTP responses: they verify mapping and policy, not vendor credentials, billing or live model availability.

The dashboard is served by the same-origin runtime host and calls authenticated APIs. Live Chromium Playwright CDP smoke is covered by CI, but it does not exercise every dashboard user flow. Target Windows-host viewer/takeover validation remains outstanding.

## Stage 1 — SQLite database infrastructure

Implemented and verified the dependency-free Node built-in `node:sqlite` adapter. Commit `f0ddf642c2cfa38dc7b942b18f35fa48e94c86d9` passed full Linux and Windows CI in [run 53001521679](https://github.com/joshuazwoody-glitch/official-grokbot-V3.5.5/actions/runs/53001521679), including all software suites, Linux Docker image build, and live X11/noVNC smoke. The follow-up review fix for pre-invocation async callback rejection and exact Node.js 22.22.3 verification is in commit `bfaff2c3cc8124d5d840b4f2dd84c99e6030b164`; full Linux and Windows CI, including both exact-minimum Node.js jobs, passed in [run 53002843480](https://github.com/joshuazwoody-glitch/official-grokbot-V3.5.5/actions/runs/53002843480). The SQLite-backed agent store is now implemented as the default system backend; the original JSON store remains available as an explicit fallback.

## Stage 2 — SQLite agent store (accepted)

Implementation commit `3a12e70957ca9ef23afc10441a983f32785d0b05` passed [full CI run 53056437990](https://github.com/joshuazwoody-glitch/official-grokbot-V3.5.5/actions/runs/53056437990). The SQLite store is the default system backend behind the existing asynchronous contract; the JSON file store remains an explicit fallback. All four legacy JSON record types import one file per transaction, with SHA-256 manifests and untouched source files. Conflicts are preserved and fail startup closed. Task updates/events, history appends, and initial task-plus-history creation are transactional.

Acceptance evidence includes file/SQLite contract parity, empty/reopen, partial-import retry, duplicate import, changed-source conflict preservation, detection of a missing row behind an existing import manifest, symlinked legacy-directory rejection, async migration callback rejection before invocation, migration rollback/thenable rejection, retrying system initialization after repaired legacy JSON, independent-connection concurrency, and three separate writer processes preserving all 60 history entries. Linux and Windows full suites passed; exact Node.js 22.22.3 unit/system checks passed on both; Linux Docker build and live X11/noVNC smoke passed.

Stage 2 is accepted for the current local single-machine SQLite deployment. Backup/restore tooling, power-loss fault injection, and target Windows 11 host acceptance remain separate operational work. Do not interpret this as proof of a distributed multi-host database.

## Autonomous development rules

- Work in bounded, reviewable commits on this feature branch.
- Build one demonstrable vertical slice at a time; continue independent work if blocked.
- Keep providers optional; do not introduce required paid APIs.
- Do not claim features complete based only on documents, mocks or static UI.
- Never import external code before license, dependency and security review.
- Do not widen filesystem, network or secret permissions to make demos pass.
- Keep PR #1 a draft unless the owner explicitly authorizes otherwise.

## Stage 3 implementation commits

- `ac92569`, `e7e8658`: runtime lease claiming, heartbeat renewal and fencing enforcement.
- `8fff58e`, `ba8d3a4`: competing runtime and cross-process cancellation tests.
- `a32778e`, `a8b056e`, `f72bbd0`: dependency-aware DAG scheduler, system integration and ordering/cycle/failure tests.
- `a3394b0`, `4823eb9`: keep active heartbeats alive and retry transient SQLite WAL startup locks.
- `1d6bcaa`, `86eac34`: durable pre-tool side-effect boundary and expired-lease startup recovery.
- `2b2458b`, `8373866`, `d919706`, `9c1de48`, `7d49e1c`, `bb82bf6`: leased message delivery, system delivery API, deterministic lease/claim tests and regression fixes.

PR #1 remains open, draft and unmerged.

## Security and operations checkpoint — 2027-01-01

Security fixes verified in the current branch include canonical realpath enforcement for MCP stdio working directories; symlink and hard-link rejection in tool audit/result storage; artifact-directory link hardening; validation of restored desktop resource identities; registered sender/recipient and sender-owned task authorization for durable messages; and offline backup integrity checks. The backup utility validates SQLite integrity/foreign keys and referenced artifact blobs, and refuses SQLite databases with live WAL/SHM/journal sidecars.

The Linux integration test creates two manager-owned Docker desktops and confirms per-agent network/volume separation, no host bind mounts, restricted privileges/resources, cross-agent filesystem denial, container kill/restart and persistent home data. A Playwright smoke drives real Chromium through the loopback CDP relay. These results do not make Docker a hostile-code boundary: containers share the host kernel, Chromium uses no-sandbox, CDP/noVNC have no per-viewer authentication proxy, and terminal/browser egress still needs a destination-pinning proxy. Filesystem backup does not include Docker named home volumes or externally managed secrets.

PR #1 remains open, draft and unmerged.


## Backup security follow-up — 2027-01-01

- Backup source and manifest files reject hard links, in addition to symlinks and special files.
- File verification and clean restore compare path, size, SHA-256 and recorded mode bits. POSIX mode checks have explicit tampering regression coverage; Windows ACLs are platform-specific.
- Backup and restore destination containment is based on resolved physical parent directories, including symlinked ancestors and new nested parent directories.
- Tests cover hard-link escape attempts, modified permissions, symlinked-parent containment, and nested backup/restore destinations.
- Current full CI [53149000427](https://github.com/joshuazwoody-glitch/official-grokbot-V3.5.5/actions/runs/53149000427) passed on Linux/Windows and includes live Docker/noVNC/two-container smoke and a real MCP child environment-isolation test.


## NVIDIA NOCA compatibility decision — 2027-01-01

Source review pinned to NVIDIA/NOCA `main` commit `3e901c089916543881f0ca2b10014e2e4ef0be1e` is recorded in [NOCA_BACKEND_EVALUATION.md](decisions/NOCA_BACKEND_EVALUATION.md). Do not ship an adapter for the autonomous NOCA task runtime: it would create a second task owner, state store, provider router and approval workflow. A controller-only backend remains a conditional future option, but only with an isolated target/controller process bundle per GrokBot agent. No adapter or feature flag is implemented. GrokBot's Docker backend remains independent.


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
