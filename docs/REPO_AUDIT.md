# Repository and code-donor audit

Audit date: 2026-12-30.

## Target repository

The target repository was public, on main, and empty (GitHub reported size 0 KB) before the bootstrap. It had no source tree, license, build system, tests, or architecture files. A bootstrap README was committed to main; implementation is isolated on phase-0-docs-desktop-poc.

## Selected donor

Donor: https://github.com/joshuazwoody-glitch/Free-Grok-Bot

The donor is a TypeScript/Node backend with a React web client. Its root workspace contains server and web. Server package metadata declares Hono, SQLite, Zod, OpenAI-compatible client code, Composio integration, TypeScript and Node's built-in test runner. The donor package metadata requires Node.js >=22.22.3.

### Reviewed source areas

| Donor path | Reusable capability | Current disposition |
|---|---|---|
| server/src/agent/loop.ts | Per-agent serial queue, cancellation, tool loop, resumable approvals | Candidate for controlled adaptation after policy/persistence contracts align |
| server/src/agent/tools.ts | Computer, browser, shell, memory, scheduling, subagent and app adapters | Candidate inventory; replace flat exposure with registry and policy engine |
| server/src/agent/memory.ts | Conversation compaction and durable memory | Candidate for later integration |
| server/src/model-providers.ts and tests | Provider configuration and fallback key pool | Candidate; preserve provider-specific capability differences |
| server/src/computer.ts | Per-Bot computer ownership, lifecycle and capacity | Candidate after replacing Orgo assumptions |
| server/src/docker-sandbox.ts | Per-Bot workspace naming and Docker Sandboxes shell runner | Useful reference, not GUI desktop runtime |
| server/src/vnc.ts | Viewer relay and VNC protocol | Re-review origin and transport security before reuse |
| server/src/composio.ts | Connected-app discovery and execution | Candidate connector adapter subject to registry and policy gates |

This is a selective source audit, not a claim that every donor file or dependency was exhaustively reviewed or executed.

## Important desktop finding

The donor's own architecture and Docker Sandbox documents explicitly state that Docker Sandboxes currently execute shell commands only. Graphical desktop, screenshots, mouse/keyboard and viewer still use Orgo. A complete local GUI replacement is described as remaining work.

GrokBot therefore builds a dedicated GUI desktop image and lifecycle manager. The donor shell sandbox is not treated as an already-working desktop viewer.

## Tool-system findings

The donor has a useful computer/action inventory and connected-app tools, plus a model loop that executes tool calls. It does not yet provide the full independently governed registry specified for GrokBot. The new design adds stable IDs and versions, input/output schemas, permissions, per-agent assignments, environments, timeout/retry metadata, security classification, health, structured results, idempotency and audit events.

Before broad reuse:
- Reconcile co-located metadata and execution with the new registry.
- A model-visible schema is not authorization; every invocation must re-check policy.
- A shell tool must never fall back to unrestricted host execution.
- Connector credentials stay in the control plane or secret store, not prompts.
- MCP servers and skills are untrusted until reviewed and constrained.

## Licensing

The donor's checked-in LICENSE is MIT, with notice: Copyright (c) 2026 Nick Vasilescu. It also contains THIRD_PARTY_NOTICES.md for third-party material, including Lucide assets.

Apache-2.0 for GrokBot's original material can coexist with properly attributed MIT-licensed components. It does not relicense those components or remove their notice requirements.

No donor source file has been copied into this first desktop POC. For each future import, record source path and revision, preserve MIT copyright and permission notices, preserve relevant third-party notices, identify material modifications, and inventory dependency licenses. Do not copy from other donor repositories without a separate license audit.

## Verification status

- Inspected repository metadata/trees, donor license and notices, package metadata, architecture and Docker Sandbox docs, selected agent/tool/computer/Docker runner sources and selected tests through GitHub.
- Did not run donor installation, CI, tests, live Orgo provisioning, or Docker Sandboxes commands.
- The GrokBot manager tests use a fake Docker runner; they do not prove Docker availability or that the image builds on a particular host. Real Docker build and viewer smoke tests remain host-side gates.
