# Roadmap

| Phase | Scope | Exit criteria |
|---|---|---|
| 0 — Audit and architecture | Target/donor audit, license, stack, architecture, threat model, universal tools/MCP, decisions, tests | Documents agree; every imported file has license record |
| 1 — Desktop POC | Docker GUI image, per-agent volume/network, loopback noVNC, lifecycle manager, tests | Image builds; real create/view/stop/restart/delete works; persistence and two-desktop isolation proven |
| 2 — Tool registry | Descriptor schema, discovery, assignments, validation, executor, audit | Discover/call/invalid input/permission denial/output validation/traces pass |
| 3 — MCP/connectors | Official SDK, stdio and Streamable HTTP, discovery, credentials and health | Transport-specific tests pass |
| 4 — Desktop tools | Screenshot, click, type, key, Playwright, per-agent filesystem, isolated terminal | Agent tools remain agent-scoped; command and filesystem limits pass in the container smoke test |
| 5 — Agent runtime | Adapt donor loop, Quinn/Bob, specialists, task DAG, budgets/retries/cancel | Multi-tool task produces artifact and audit trace |
| 6 — Provider routing | Provider adapters, model capabilities, per-agent models, compatible fallback | Fallback respects capability requirements |
| 7 — Dashboard | Agents, viewer, Tools, MCP, assignments, health, approvals and history | Authenticated API and E2E tests pass |
| 8 — Memory and marketplace | Memory, artifacts, skill lifecycle, extension review | Provenance, isolation and rollback pass |
| 9 — Security/reliability | Threat review, input tests, dependency checks, rate limits and backups | Security checklist and regression suite pass |
| 10 — Windows packaging | One-click install/start/stop, version, diagnostics, update/rollback | Clean Windows smoke test passes |

## Autonomous development rules

- Work in bounded, reviewable commits on a feature branch.
- Build one demonstrable vertical slice at a time; continue unrelated work if blocked.
- Keep providers optional; do not introduce required paid APIs.
- Do not claim features complete based only on documents or mocks.
- Never import external code before license, dependency and security review.
- Do not widen filesystem, network or secret permissions to make demos pass.
- Before escalation, write a self-contained help request and continue non-blocked tasks.
