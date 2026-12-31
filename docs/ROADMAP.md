# Roadmap

| Phase | Scope | Current state | Remaining acceptance |
|---|---|---|---|
| 0 — Audit and architecture | Target/donor audit, licensing, stack, architecture, threat model and decisions | Documented; no donor source copied | Keep records synchronized with implementation |
| 1 — Desktop POC | Docker GUI image, per-agent volume/network, loopback noVNC and lifecycle manager | Image build and single-container noVNC smoke pass in Linux CI | Prove two-desktop isolation, persistence/recovery and interactive viewing on the target Windows 11/Docker host |
| 2 — Tool registry | Descriptor schema, discovery, assignments, validation, executor, audit and artifacts | Implemented foundation; automated tests pass | Durable database-backed catalog and multi-process coordination |
| 3 — MCP/connectors | SDK, stdio and Streamable HTTP, discovery, credentials and health | Supervisor and registry bridge implemented; automated supervisor tests pass | Verify live transport lifecycle and add secure credential/OAuth storage and connector adapters |
| 4 — Desktop tools | Screenshot, click, type, key, Playwright, per-agent filesystem and isolated terminal | Implemented; covered by Linux CI container smoke and software suites | Expand filesystem adversarial tests, disk quotas and network egress enforcement |
| 5 — Agent runtime | Role profiles, bounded delegation, task lifecycle, dependencies, cancellation and recovery | Stage 2 persistence accepted; Stage 3 orchestration reliability is next | Atomic concurrency reservations, durable leases/recovery, structured worker messaging, shared context and DAG scheduling |
| 6 — Provider routing | Ten provider IDs, OpenAI-compatible and Anthropic protocols, model metadata, selection, health, streaming, usage and fallback | Automated provider/router and host tests pass in the latest full CI | Validate real credentials/model availability separately; add further providers only with tested adapters |
| 7 — Dashboard | Same-origin UI for agents, viewer, chat, workspaces, tasks, providers, tools, MCP, approvals and diagnostics | Connected UI and authenticated host routes are in the CI-tested branch | Browser end-to-end testing and live Windows viewer/takeover validation |
| 8 — Memory and marketplace | Provenance-aware memory, artifacts, skills and extension review | Not implemented as a complete subsystem | Build after durable persistence and authorization foundations |
| 9 — Security/reliability | Threat review, input tests, dependency checks, rate limits, backups and operational recovery | Baseline controls and regression tests exist | Egress controls, quotas, stronger isolation, retention, backup/restore and broader adversarial tests |
| 10 — Windows packaging | One-click install/start/stop, status, update and diagnostics | Launchers and PowerShell checks pass Windows CI | Run clean install, live Docker, desktop viewer, recovery and update tests on the target Windows 11 host |

## Verified checkpoint — 2026-12-31

Branch: `phase-0-docs-desktop-poc`

Latest verified implementation commit: `3a12e70957ca9ef23afc10441a983f32785d0b05`

Latest full CI: [53056437990](https://github.com/joshuazwoody-glitch/official-grokbot-V3.5.5/actions/runs/53056437990) — **SUCCESS** on Linux and Windows, plus exact Node.js 22.22.3 jobs on both platforms. Linux passed all software suites, Docker image build and live X11/noVNC smoke. Windows passed PowerShell/launcher validation and all software suites.

This CI does not prove interactive operation on the user's Windows 11 computer, live cloud-provider credentials, two-desktop isolation on that host, or browser E2E.

## Agent runtime boundary

The coordinator currently delegates one level to bounded specialists through the central registry. Parent/child task records, direct-child dependency checks, heartbeats, bounded event history, coordinator-scoped cancellation, concurrency budgets and startup stale-task reconciliation are implemented. The system is not yet a general DAG scheduler and does not yet provide general worker-to-worker messaging or approved shared artifact exchange. Automatic reassignment is intentionally restricted to failures before a worker executes a tool.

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
