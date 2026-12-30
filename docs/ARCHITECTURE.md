# Architecture

## System shape

User / Dashboard
  -> Local API and Authentication
  -> Task Orchestrator (Quinn -> Bob and specialists)
  -> Model Router (provider and capability registry)
  -> Tool Registry and Policy / Approval Engine
       -> Built-in adapters
       -> MCP client supervisor
       -> Connector adapters (OAuth/API)
       -> Skill and extension runtime
  -> Audit, Event Store and Memory
  -> Desktop Manager (narrow host-side Docker controller)
       -> Desktop A: own volume, network, browser profile, loopback viewer
       -> Desktop B: own volume, network, browser profile, loopback viewer

## Core services

- API/auth: dashboard API, sessions, CSRF/origin controls, validation and rate limits.
- Orchestrator: Quinn creates bounded parent/child tasks. Bob and specialists receive scoped context and per-agent tool assignments. Persist state transitions.
- Model router: provider adapters share a request/response envelope. Capabilities include vision, tool calling, structured output, context length and embeddings; do not assume equivalence.
- Tool registry: versioned descriptors, discovery, assignment, validation, policy, execution, result normalization, reliability metrics and audit.
- MCP supervisor: manages local stdio and remote Streamable HTTP connections; discovers tools/resources/prompts; stores secret references, not credentials in prompts.
- Desktop manager: owns Docker lifecycle and maps opaque desktop IDs to resources. It never exposes general Docker command execution.
- Memory/artifacts: compact summaries and scoped artifact references.
- Dashboard: agents, desktops, tools, MCP, assignments, health, approvals, execution history, providers and memory.

## Tool execution pipeline

1. Resolve stable ID and version.
2. Reject unknown, disabled or unhealthy tools.
3. Validate input and byte limits.
4. Authenticate caller and resolve agent/task ownership.
5. Authorize permission, scopes, resource ownership and agent assignment.
6. Apply approval policy for consequential operations.
7. Select environment and secret references.
8. Execute with deadline, cancellation, concurrency and output limits.
9. Validate and normalize output.
10. Persist result reference, trace, metrics and audit event.
11. Return structured result or typed actionable error.

Re-check policy at execution time. Retry only declared safe/idempotent operations. Do not blindly retry sending messages, purchases, form submissions, deletion or external changes.

## Desktop POC boundary

The first manager supports create/list/inspect/start/stop/delete for a Docker-managed XFCE desktop. Every desktop receives a distinct home volume and bridge network. It includes Xvfb, Chromium, x11vnc and noVNC. The manager binds to loopback and protects management routes with a bearer token.

It is not yet connected to agent prompting or the universal tool engine. Future tool adapters must resolve a desktop through an authenticated agent-to-desktop mapping, never from arbitrary container IDs supplied by a model. Viewer access is loopback-only and has no separate per-viewer authentication proxy yet.

## Persistence

SQLite initially, with migrations and transactions: agents/ownership/tool assignments; tool descriptors and health; MCP config and secret references; tasks and edges; execution spans, cancellation and approvals; audit events and results; artifacts; desktop identities; memory and skills.

Large screenshots, documents, downloads and raw outputs stay outside prompt history. Store summaries plus permission-checked artifact references.

## Evolution

Begin with one local control plane and per-agent desktop containers. Higher-risk workloads may later use Docker Sandboxes or KVM microVMs; those backends have distinct guarantees.
