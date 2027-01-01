# Roadmap

| Phase | Scope | Current state | Remaining acceptance |
|---|---|---|---|
| 0 — Audit and architecture | Target/donor audit, licensing, stack, architecture, threat model and decisions | Documented; no donor source copied | Keep records synchronized with implementation |
| 1 — Desktop POC | Docker GUI image, per-agent volume/network, loopback noVNC and lifecycle manager | Image build and single-container noVNC smoke pass in Linux CI | Prove two-desktop isolation, persistence/recovery and interactive viewing on the target Windows 11/Docker host |
| 2 — Tool registry | Descriptor schema, discovery, assignments, validation, executor, audit and artifacts | Implemented foundation; automated tests pass | Durable database-backed catalog and multi-process coordination |
| 3 — MCP/connectors | SDK, stdio and Streamable HTTP, discovery, credentials and health | Supervisor and registry bridge implemented; automated supervisor tests pass | Verify live transport lifecycle and add secure credential/OAuth storage and connector adapters |
| 4 — Desktop tools | Screenshot, click, type, key, Playwright, per-agent filesystem and isolated terminal | Implemented; covered by Linux CI container smoke and software suites | Expand filesystem adversarial tests, disk quotas and network egress enforcement |
| 5 — Agent runtime | Role profiles, delegated workers, durable task lifecycle, cancellation, messages and DAG execution | SQLite coordination is integrated into runtime; leased messaging and dependency-aware DAG scheduler are implemented and CI-tested | Automated restart retry policy, full process-crash integration coverage, shared artifact/context policy and more complete scheduler recovery |
| 6 — Provider routing | Ten provider IDs, OpenAI-compatible and Anthropic protocols, model metadata, selection, health, streaming, usage and fallback | Automated provider/router and host tests pass in the latest full CI | Validate real credentials/model availability separately; add further providers only with tested adapters |
| 7 — Dashboard | Same-origin UI for agents, viewer, chat, workspaces, tasks, providers, tools, MCP, approvals and diagnostics | Connected UI and authenticated host routes are in the CI-tested branch | Browser end-to-end testing and live Windows viewer/takeover validation |
| 8 — Memory and marketplace | Provenance-aware memory, artifacts, skills and extension review | Not implemented as a complete subsystem | Build after durable persistence and authorization foundations |
| 9 — Security/reliability | Threat review, input tests, dependency checks, rate limits, backups and operational recovery | Baseline controls plus artifact-directory symlink and pathname-chmod hardening committed; latest CI pending | Complete repository-wide audit, egress controls, quotas, stronger isolation, retention, backup/restore and broader adversarial tests |
| 10 — Windows packaging | One-click install/start/stop, status, update and diagnostics | Launchers and PowerShell checks pass Windows CI | Run clean install, live Docker, desktop viewer, recovery and update tests on the target Windows 11 host |

## Verified checkpoint — 2027-01-01

Branch: `phase-0-docs-desktop-poc`

Current implementation HEAD at documentation update: `2f483de7786cc26c84fc32c91ce902ce2964464c`.

Latest completed full CI: [53079167073](https://github.com/joshuazwoody-glitch/official-grokbot-V3.5.5/actions/runs/53079167073) — **SUCCESS** on Linux and Windows, exact Node.js 22.22.3 jobs on both platforms, Docker image build and live X11/noVNC smoke. That run covered runtime lease integration and the DAG scheduler at commit `4823eb9`. Current-head workflow [53079866761](https://github.com/joshuazwoody-glitch/official-grokbot-V3.5.5/actions/runs/53079866761) passed its Linux/Windows software suites and exact-minimum Node.js jobs; its Docker/noVNC portion was still running at this documentation checkpoint.

This CI does not prove interactive operation on the user's Windows 11 computer, live cloud-provider credentials, two-desktop isolation on that host, or browser E2E.

## Stage 3 — durable orchestration integration

The SQLite coordination foundation is now connected to runtime execution:

- Runtime workers claim durable SQLite leases before task execution, renew them with heartbeats, and use fencing checks for task/history writes and final result commits.
- Runtime checks lease ownership before model and tool work. A durable tool-execution boundary is recorded before entering a tool executor, so a crash after that point is conservatively treated as potentially side-effecting and is not automatically replayed.
- Cross-process cancellation writes a durable cancelled state; active workers observe it through heartbeat polling and abort their runtime signal.
- Startup reconciliation expires old leases and moves running tasks to `interrupted`. Reassignment receives a higher fencing token.
- Agent messages have persistent enqueue, exclusive expiring delivery claims, renewal, release, acknowledgements and a system delivery handler. Delivery is at-least-once; handlers receive the message ID as an idempotency key. External side effects still require handler-level idempotency.
- The DAG scheduler validates dependency graphs and cycles before persistence, executes ready tasks with bounded parallelism, and propagates failed prerequisites to descendants.

Automatic retry after a process crash is not yet a general autonomous policy: expired tasks are recovered as interrupted and may be explicitly reclaimed; coordinator fallback retries remain conservative and only retry before a tool-execution boundary. Shared artifact/context permissions and full process-crash/restart integration coverage remain outstanding.

## Provider and dashboard boundary

Provider routing covers OpenAI, Anthropic, Google/Gemini, xAI, OpenRouter, Groq, Cerebras, NVIDIA NIM, Mistral and Ollama with explicit per-model capability metadata. Protocol tests use stub HTTP responses: they verify mapping and policy, not vendor credentials, billing or live model availability.

The dashboard is served by the same-origin runtime host and calls authenticated APIs. Its static/CSP, host and system integration paths are covered by CI, but a full browser E2E workflow and target-host live viewer validation remain outstanding.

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