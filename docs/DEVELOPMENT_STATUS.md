# Development status

Last updated: 2026-12-31.

## Completed

- Confirmed target repository was empty before bootstrap; added a repository README on main and isolated implementation on `phase-0-docs-desktop-poc`.
- Audited Free-Grok-Bot license, third-party notices, package metadata, architecture, Docker Sandbox boundary, and selected agent/tool/computer sources.
- Added Apache-2.0 license for original GrokBot material and documented MIT notice preservation for any donor code; no donor source files have been copied yet.
- Added Phase 0 architecture, stack, roadmap, security, universal tool, MCP, repository audit, acceptance, decision, blocker, status, test and next-step documentation.
- Added the Debian/XFCE/Xvfb/Chromium/x11vnc/noVNC desktop image.
- Added an authenticated loopback desktop manager with per-agent container/network/home volume, create/list/start/stop/restart/delete, persistent metadata, bounded container resources, strict Origin allowlist, agent-scoped PNG screenshot, fixed click/double-click/move/type/key/scroll actions, and per-action screenshot feedback.
- Added CORS support for the dashboard's agent identity header and a CI smoke script that starts the image with the POC's restrictions and verifies X11, x11vnc, noVNC HTTP, loopback publishing, and the unprivileged UID.
- Added a dependency-light universal tool registry package with versioned descriptors, a bounded JSON Schema validator, category metadata, agent assignment/scopes, permission tiers, sensitive-operation approval binding, timeouts, cooperative cancellation, output/input limits, safe retry policies, idempotency keys, concurrency limits, structured errors, audit/result hooks, and reliability percentiles.
- Added registry and manager acceptance tests.
- Added a file-backed tool execution store: serialized audit/result JSONL writes, task-linked result queries, default sensitive-key redaction, large result artifacts, SHA-256 integrity checks, and agent-scoped artifact access.
- Added the actual Responses API agent loop, persistent agent/task/history store, runtime composition, and authenticated loopback runtime host. Model calls are translated to provider-safe function names and executed only through the central registry.
- Added a registry-bound MCP supervisor bridge, so MCP tool execution requires a registry-issued authorization proof and sensitive MCP calls pause for human approval.
- Added per-desktop Chromium CDP on host loopback and Playwright tools for tab listing, DOM inspection, screenshots, administrator-allowlisted navigation, unique accessible-locator clicks and field fills. Mutating browser actions require approval and return fresh DOM/screenshot evidence.
- Added the opt-in isolated terminal developer adapter: per-agent start/poll/cancel tools through central authorization, command deadlines, process-group cancellation, output/input caps, resource limits, bounded job history, and Git/Node/Python/native build tooling inside the desktop image.
- Added specialist role profiles (coordinator, planner, developer, researcher, browser operator, tester, debugger and custom) with distinct instructions and default capability ceilings. Roles can be narrowed but not expanded beyond their profile; persisted roles and tool grants are revalidated before startup restores tools.
- Added a one-level coordinator delegation tool using the normal agent runtime and central tool registry. It creates durable parent/child task records, records heartbeats and bounded event histories, enforces per-coordinator/worker/global concurrency budgets, validates direct-child dependencies, supports owner-scoped cancellation, and marks stale tasks during startup reconciliation. A failed worker is reassigned only if it failed before executing any tool, avoiding automatic replay of side effects.
- Added authenticated runtime-host endpoints for role discovery, global task listing, stalled-task reconciliation, direct coordinator delegation and cancellation. A coordinator model-turn integration test exercises real tool-call dispatch to a developer specialist through the shared runtime.

## Verified in GitHub Actions

Run [52788142987](https://github.com/joshuazwoody-glitch/official-grokbot-V3.5.5/actions/runs/52788142987), commit `1ccbdd8995a4fe6fddba4f0441b81799f56d69c7`, completed successfully on Node.js v22.24.0 and an Ubuntu Docker runner:
- Desktop manager tests: 10 passed, 0 failed.
- Universal tool registry tests: 15 passed, 0 failed.
- Docker image build: passed.
- Docker container/noVNC smoke: passed; X11 responded, x11vnc process was running, noVNC page served, published port bound to 127.0.0.1, and desktop UID was 10001.

## In progress

- Expand model-provider routing, configuration, health checks, per-agent model selection and safe fallback policies.
- Build the real dashboard on top of the authenticated runtime-host APIs.
- Run the desktop manager on a real Windows/Docker host and connect with a browser to the noVNC viewer.
- Verify two-desktop isolation, persistent home files, stop/start, manager restart and independent delete on the target host.

## Not yet implemented

- Full database-backed tool catalog, SQLite transaction model, multi-process coordination, log rotation/retention, marketplace, and dashboard Tools/MCP screens. The current JSONL store is a single-process local adapter.
- MCP client supervisor and live stdio/Streamable HTTP integrations.
- OAuth/connector credential vault and individual connector adapters.
- Clipboard/window tools, dashboard UI, provider expansion and Windows packaging remain unfinished. Terminal execution code and tests are committed on the feature branch, but completion is conditional on the current candidate's full CI run. Terminal network egress is not allowlisted and the workspace does not yet have a hard disk quota.
- Full general-purpose task DAG scheduling, worker-to-worker messaging, approved artifact exchange, durable scheduler/lease service, intelligent retries after side effects, durable agent memory, provider routing beyond the initial adapter, dashboard, and Windows packaging/updater.

## Verification rule

GitHub Actions results verify the tests and Linux image/smoke environment stated above. They do not establish interactive Windows viewer behavior or multi-desktop host persistence. Do not claim features complete without their specific acceptance evidence.

## Latest complete verification

Run [52986463525](https://github.com/joshuazwoody-glitch/official-grokbot-V3.5.5/actions/runs/52986463525), commit `d7be520e8509ef0f96da31bc0ad1c2b59078fce5`, completed successfully. The six software test groups, Docker image build, and desktop/noVNC/terminal smoke all passed. This candidate also includes role-specific permission profiles, live coordinator-to-specialist delegation, persisted parent/child task metadata, and authenticated host task/role endpoints.

Earlier verification also includes run [52818373561](https://github.com/joshuazwoody-glitch/official-grokbot-V3.5.5/actions/runs/52818373561), commit 905154c1fc3180b5d8610ccb1cb70e77074fd987, completed successfully. Desktop manager, tool registry, agent-runtime unit tests, system integration tests, runtime host, MCP supervisor, Docker image build and expanded desktop/browser smoke all passed. The system integration test verifies a model tool call writes a file to the agent-owned workspace, then reads and searches it through the authorized registry.

The follow-up search-hardening revision cb67008fd52cbfc314353ab44307d6fb3eb41272 caps workspace search at 100 directories, 500 files, 50 matches, depth 5 and 300 entries per directory, and adds an in-container search smoke. Its CI verification is pending.
