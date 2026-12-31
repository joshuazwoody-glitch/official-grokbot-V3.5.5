# Roadmap

| Phase | Scope | Exit criteria |
|---|---|---|
| 0 — Audit and architecture | Target/donor audit, license, stack, architecture, threat model, universal tools/MCP, decisions, tests | Documents agree; every imported file has license record |
| 1 — Desktop POC | Docker GUI image, per-agent volume/network, loopback noVNC, lifecycle manager, tests | Image builds; real create/view/stop/restart/delete works; persistence and two-desktop isolation proven |
| 2 — Tool registry | Descriptor schema, discovery, assignments, validation, executor, audit | Discover/call/invalid input/permission denial/output validation/traces pass |
| 3 — MCP/connectors | Official SDK, stdio and Streamable HTTP, discovery, credentials and health | Transport-specific tests pass |
| 4 — Desktop tools | Screenshot, click, type, key, Playwright, per-agent filesystem, isolated terminal | Agent tools remain agent-scoped; command and filesystem limits pass in the container smoke test |
| 5 — Agent runtime | Role-specific capability profiles, one-level coordinator delegation, specialist turns, task metadata, budgets/retries/cancel/recovery | Role-specific tools, coordinator-to-specialist model turn, durable parent/child records and safe retry policy pass; general DAG and artifact exchange still open |
| 6 — Provider routing | Ten provider IDs, OpenAI-compatible chat + Anthropic Messages protocols, model metadata, per-agent model selection, health, streaming, usage and safe fallback | Test routes all provider IDs; local Ollama is keyless; tool/vision/context gates and transient-only compatible fallback pass |
| 7 — Dashboard | Same-origin UI for agents, viewer, chat, workspaces, tasks, providers, Tools, MCP, approvals and diagnostics | Static/CSP and authenticated API route tests; workspace commands use registry grants; full workflow and browser E2E still required |
| 8 — Memory and marketplace | Memory, artifacts, skill lifecycle, extension review | Provenance, isolation and rollback pass |
| 9 — Security/reliability | Threat review, input tests, dependency checks, rate limits and backups | Security checklist and regression suite pass |
| 10 — Windows packaging | One-click install/start/stop, version, diagnostics, update/rollback | Clean Windows smoke test passes |

## Current verified slice (2026-12-31)\n\nThe runtime now supports explicit coordinator and specialist roles and one-level bounded delegation through the central registry. Parent/child task records, dependency references to completed direct children, heartbeats, bounded event history, coordinator-scoped cancel and startup stale-task reconciliation are implemented and covered by unit, system-integration and runtime-host tests. The current policy deliberately does not retry after a worker has executed a tool. This is not yet a general-purpose DAG scheduler or shared-artifact/messaging system. Latest complete CI: [52986463525](https://github.com/joshuazwoody-glitch/official-grokbot-V3.5.5/actions/runs/52986463525) on `d7be520e8509ef0f96da31bc0ad1c2b59078fce5`.\n\n## Provider integration candidate (2026-12-31)\n\nA provider-manager implementation is now in the feature branch candidate. It supports OpenAI-compatible routing for OpenAI, Google, xAI, OpenRouter, Groq, Cerebras, NVIDIA NIM, Mistral and Ollama, plus the Anthropic Messages API. Models require explicit capabilities and context metadata. Ollama does not require a key and defaults to loopback HTTP. Provider tests and runtime-host integration are awaiting CI; do not treat this phase as accepted until the CI smoke completes.\n\n## Dashboard candidate (2026-12-31)\n\nThe runtime host now serves a same-origin dashboard shell and static JavaScript/CSS under a strict Content Security Policy. The UI calls authenticated host APIs for agents, chat turns, provider model selection and health, task history, tool grants, MCP lifecycle/health, approvals, and opens the actual loopback noVNC viewer URL. Workspace filesystem and terminal controls use `POST /agents/{agentId}/tools/{toolId}/invoke`, which resolves the requested descriptor from the agent's discovered tools and invokes it through the central registry. The host does not expose arbitrary shell or filesystem endpoints. The dashboard candidate remains CI-pending and has not been browser E2E tested yet.\n\n## Autonomous development rules

- Work in bounded, reviewable commits on a feature branch.
- Build one demonstrable vertical slice at a time; continue unrelated work if blocked.
- Keep providers optional; do not introduce required paid APIs.
- Do not claim features complete based only on documents or mocks.
- Never import external code before license, dependency and security review.
- Do not widen filesystem, network or secret permissions to make demos pass.
- Before escalation, write a self-contained help request and continue non-blocked tasks.
