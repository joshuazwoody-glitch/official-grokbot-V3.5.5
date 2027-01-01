# OpenMausBot technical comparison and GrokBot adoption audit

Audit date: 2027-01-01
OpenMausBot: https://github.com/milind-soni/OpenMausBot
Pinned OpenMausBot commit: 3549bf6b400cdb0df4717849948396e7151e28f5
GrokBot: https://github.com/joshuazwoody-glitch/official-grokbot-V3.5.5
Audited GrokBot branch/commit: phase-0-docs-desktop-poc / e6d12b2f67ee607ca5a3265972fd9c0e2b006206

This is a source-level architecture audit, not a claim that every OpenMausBot feature or security control has been independently penetration-tested. Source observations are pinned to the commit above. No OpenMausBot source has been copied into GrokBot.

## Executive decision

OpenMausBot is a substantial, mature reference implementation and should become a first-class design reference for GrokBot. It is not a replacement for GrokBot's runtime architecture.

The most valuable transfer is architectural: OpenMausBot has a more complete harness/driver boundary, extensive event streaming, richer approval UX, a developed computer/viewer relay, a deliberately bounded MCP control plane, a polished chat/roster experience, and production packaging. GrokBot has a different and important strength: isolated per-agent Docker desktops, an egress enforcement proxy, durable SQLite task leases/fencing/recovery, artifact ownership, and multi-agent crash-recovery work. Those must not be replaced by OpenMausBot's local-process model.

Recommended direction: preserve GrokBot's durable scheduler, tool registry, Docker security boundary and network isolation; borrow interface patterns and product workflows selectively; implement a manager-authorized viewer gateway and a stable provider/driver SPI before adding more features.

## Pinned-source facts

- OpenMausBot's default branch was at commit 3549bf6b400cdb0df4717849948396e7151e28f5 when inspected. Its recursive Git tree contained 14,933 entries.
- Its root package is TypeScript/React/Electron, version 0.1.228, Node engine >=24, pnpm workspace. It has separate server, desktop, companion, relay, phone protocol, docs and SDK areas.
- Its README describes bots backed by local agent CLIs (notably Claude/Codex, with other engines), per-bot model/personality/computer/app connections, and a messaging-style roster.
- GrokBot's audited tree is much smaller (132 entries at the audited commit), Node >=22.22.3, npm workspaces, and contains the runtime host/dashboard, desktop manager, tool system, MCP client, agent runtime, Docker desktop and CI scripts.
- GrokBot CI run 53196525095 was verified completed/success on exactly e6d12b2f67ee607ca5a3265972fd9c0e2b006206. All five reported jobs passed: dependency vulnerability audit, desktop-manager tests, Windows runtime tests, and Node 22.22.3 compatibility on Ubuntu and Windows. This is a successful baseline workflow, not acceptance of the unfinished viewer/CDP/Chromium sandbox backlog.
- PR #1 remains open, draft and unmerged. This audit does not merge or retarget it.

## A. Architecture comparison

| Area | OpenMausBot source architecture | GrokBot source architecture | Assessment |
|---|---|---|---|
| Harness/coordinator | One local harness server owns agent processes, sessions, transcripts, event delivery, tools, approvals and app state. Rich server modules and explicit request-auth boundary. | Runtime host composes agent runtime, SQLite store, central tool registry, approval broker, orchestrator and DAG scheduler. | OpenMausBot is broader and more mature as an application harness. GrokBot's persistent lease/fencing design is a stronger foundation for recoverable multi-agent jobs. Keep GrokBot's scheduler; improve harness lifecycle and event interfaces. |
| Driver interface | server/contracts.ts defines provider/driver contracts; server/drivers/acp/core.ts shares a JSON-RPC-over-stdio ACP engine while AcpSupport supplies per-CLI capabilities, hooks, catalogs and approval behavior. ACP and OpenAI-compatible custom engines reduce integration friction. | provider-manager.mjs has built-in API protocol/provider definitions for OpenAI, Anthropic, Google, xAI, OpenRouter, Groq, Cerebras, NVIDIA, Mistral and Ollama; Responses API and runtime are separate. | OpenMausBot's driver SPI is the clearest design reference. GrokBot has provider abstraction but not equivalent broad CLI/ACP compatibility. Add an adapter contract without changing persisted task semantics. |
| Event streaming | Typed runtime events, live chat stream, replay/resume, event cursors and companion relay. | Runtime persists task records/events in SQLite; host exposes task and agent APIs. No comparable complete browser-facing replayable event-stream UX was identified in the audited dashboard. | Significant product/operability gap. Adopt sequence/cursor-based event delivery and reconnect semantics, with SQLite as source of truth. |
| Permission/approval | Inline ask cards and brokered approval flows, including ACP-native permission integration, scoped tool rules and distinct product confirmations. Security policy says Full access must not approve credentials, routines, skills or peer communication. | Central approval broker binds approval to agent, task, tool, version and input digest, with timeout and fail-closed denial. Tool registry carries permission levels/scopes. | GrokBot's digest-bound approval primitive is good. OpenMausBot has more complete interaction patterns and native driver-specific consent integration. Build a durable UI around GrokBot's binding; never replace digest binding with a generic yes/no flag. |
| Computer/desktop | Boat cloud computers, Local VM, VPS/SSH tunnels, local host CUA and companion clients. Viewer relay creates per-device/per-bot sessions, proxies noVNC HTTP/WebSocket and binds Local VM viewing to control leases. | Docker desktop manager creates per-agent container, network and persistent volume; publishes loopback ports for noVNC and CDP; egress proxy performs DNS/public-address checks. | OpenMausBot has richer viewer lifecycle and cross-device relay. GrokBot has stronger explicit per-agent Docker and egress isolation. Borrow relay/session lifecycle, not its local-process trust model. |
| Authentication | server/request-auth.ts distinguishes owner/service loopback trust, paired sessions, bearer/cookie/ticket credentials and scopes. Packaged mutations require a private per-launch capability or paired session; built-in agent integrations use turn-scoped capabilities. | Runtime host currently uses one high-entropy bearer token and loopback binding. Dashboard keeps that token in sessionStorage and sends it as Authorization. | OpenMausBot has more granular identity and capability separation. GrokBot needs browser-session login/CSRF protections and per-agent viewer tickets, not a shared token embedded in browser storage. |
| MCP | Stdio MCP server exposes a deliberately bounded team control plane: inspect, message, wait, create/configure safe profiles, switch model, interrupt. It intentionally excludes approvals, deletion, credentials and computer lifecycle. Separate turn-scoped MCP proxies exist for built-in agent tools. | MCP client supervisor validates remote URLs, explicit agent allowlists, tool policies, credential references, request/output sizes and concurrency. A full external MCP server/control plane was not identified. | Strong client-side MCP security exists in GrokBot; external orchestration server is a clear missing capability. Implement a bounded MCP server as an adapter over existing runtime APIs. |
| UI/roster | React 19 chat-centric UI with bot roster, channels/rooms, per-agent model selection, conversation streaming, approvals, computer panels, app connections, settings and mobile/companion clients. | Vanilla dashboard UI currently provides overview, agents, workspace, tasks/history, providers, tools, MCP servers, approvals, diagnostics and settings. | OpenMausBot is substantially ahead in product UX and interaction depth. Evolve GrokBot toward chat-first roster/workspace, keeping the dashboard as admin/operations surface. |
| Team import/export | Template sharing/import for bot/team profiles and skills, with explicit scrub of private paths, identifiers and secrets; chats, memory and keys excluded. | No equivalent user-facing team template workflow identified in current tree. | Valuable later feature. Implement safe profile/role templates, not raw agent-store or workspace snapshots. |
| Process/lifecycle | Broad server process subsystem, engine pools, session reuse, recovery, idle policy, process monitoring and companion relay lifecycle. | Docker manager has create/start/stop/destroy, per-agent volumes, bounded Docker operations, volume backup/restore; runtime has durable SQLite task leases and fencing. | OpenMausBot has broader engine lifecycle; GrokBot has stronger durable cross-process task coordination and per-agent container isolation. Integrate observability/reconnect patterns, retain leases/fences. |
| Installer/update | Electron Builder packaging for macOS/Windows/Linux, NSIS per-user Windows setup, embedded harness, bundled server/UI/resources and updater metadata. | No finished end-user Windows installer/updater identified in current tree; current setup is npm workspaces + Docker image/manager/runtime host. | Large delivery gap. OpenMausBot packaging is a reference, but GrokBot should retain the low-friction Windows one-click bootstrap requirement and Docker Desktop diagnostics. |

## B. Feature-by-feature gaps

### OpenMausBot is more complete in

1. Agent driver compatibility: ACP shared core plus provider-specific support modules, model discovery, session restore, steering, usage-limit/error classification and CLI compatibility. GrokBot has a capable provider manager but not this full driver ecosystem.
2. Harness event delivery: rich typed events, streaming, replay, reconnect and cursor-based consumption.
3. Permission UX: interactive approval cards and driver-native permission handling; more explicit separation between provider tool permission and product-level confirmations.
4. Viewer architecture: session-scoped viewer relay, HTTP and WebSocket proxy, device identity, expiry, socket revocation and lease checks for Local VM.
5. Authentication: scoped sessions, pairing, tickets, owner/service loopback distinctions and narrow per-turn capabilities.
6. MCP server: external clients can inspect and orchestrate agents through a bounded API.
7. Product UX: chat-first roster, channels, per-agent settings, live replies, app integrations and companion mode.
8. Import/export: privacy-scrubbed team/bot templates.
9. Packaging: embedded Electron application, Windows installer, updater and multi-platform packaging.

### GrokBot is stronger or has a better strategic foundation in

1. Per-agent runtime isolation: Docker container/network/volume per agent, rather than simply spawning local agent CLIs with the user's operating-system privileges.
2. Outbound network control: per-agent egress proxy with hostname policy, DNS resolution checks, public-IP filtering, redirect reauthorization and fail-closed behavior.
3. Durable task ownership: SQLite task leases, fencing counters and reservation semantics protect against stale workers and duplicate execution.
4. Artifact ownership and durable recovery: SQLite task/artifact boundaries and multi-agent crash recovery should remain authoritative.
5. Centralized tool execution: registry validation, scopes, policy levels, approvals, bounded I/O and execution constraints are explicit components.
6. Local-first cost posture: GrokBot can target local models and local Docker desktops without mandatory hosted computer or inference subscriptions.

## C. Security comparison

### OpenMausBot: verified design patterns

- The harness server binds to loopback and uses request-auth that distinguishes owner trust from service trust. Browsers do not receive automatic loopback trust.
- Packaged mutations use a private per-launch desktop capability or paired session; built-in agent integrations use narrower turn-scoped capabilities.
- The MCP server is intentionally restricted: no approval grants, deletion, credentials, arbitrary settings or computer lifecycle.
- The companion viewer relay generates 24-byte random session IDs, binds sessions to device and bot identity, caps session count, expires sessions (eight-hour sliding TTL in the inspected implementation), tracks sockets for revocation, and ensures proxied targets remain on the session's stored origin.
- Local VM viewer sessions can be bound to a control lease; failed lease checks fail closed and active sockets are closed when the lease is lost.
- The relay token implementation verifies Ed25519 signatures using public keys only, validates host identity and token lifetime, and supports key rotation.
- The security policy is candid about limitations: it explicitly notes local agent processes run with the user's privileges, defines Full access boundaries, and calls out a configuration-dependent shared-loopback exposure for selected Slack worker mutations when the optional relay token is not enabled.

### OpenMausBot: limitations and caveats

- Its viewer session TTL is eight hours with sliding refresh in the inspected code, and relay host tokens can last twelve hours. This is a useful lifecycle pattern, not a direct match for GrokBot's desired short-lived viewer tickets.
- Its default local agent processes run as the user's OS account. The permission broker is a consent layer, not a kernel sandbox. A trusted or compromised local agent may have access to user-readable files and credentials; the project's own security policy says so.
- The viewer-relay code reviewed is a companion/VPS path. It does not prove every local desktop route or every cloud-computer backend is equivalently isolated.
- The documented desktop-viewer verification uses synthetic RFB and a manual fixture; the document explicitly says it does not prove real container/VPS, Tailscale, Safari/iPhone or native Electron acceptance.

### GrokBot: current findings

- Runtime host binds to loopback and requires a high-entropy bearer token; dashboard assets are served with restrictive CSP and no-store headers.
- The browser dashboard currently stores the runtime bearer token in sessionStorage. This is convenient but broader exposure than a same-origin, HttpOnly session cookie plus CSRF/Origin validation.
- Docker desktop ports for noVNC and CDP are published to host loopback. Loopback binding reduces network exposure but is not authentication; another local process can still connect.
- The desktop still has x11vnc without a password, permissive Chromium remote debugging origin configuration, and Chromium --no-sandbox in the current proof-of-concept. These remain blockers for a strong security claim.
- GrokBot's egress policy has meaningful code and CI coverage, but successful CI does not by itself prove a hostile multi-tenant security boundary; Docker shares the host kernel.

### Security decision

Adopt OpenMausBot's shape for viewer access: authenticated manager-issued session, opaque random ticket, exact agent binding, strict origin binding, WebSocket authorization, socket tracking and immediate revocation. Tighten it for GrokBot: one-use ticket exchange, short expiry measured in minutes, no token in URL/logs, and no direct published noVNC or CDP port. CDP must use a manager-only channel inaccessible to the browser and agent shell.

Do not copy its local-process security assumptions into GrokBot. Keep Docker isolation, egress proxy and durable ownership checks.

## D. Licensing, provenance and dependencies

- The pinned OpenMausBot root declares Apache-2.0 and includes the full root LICENSE.
- Its NOTICE says the project was relicensed from MIT to Apache-2.0 with contributor consent. It lists substantial third-party adaptations and components under separate licenses, including T3 Code (MIT), Hermes Agent (MIT), Puppeteer (Apache-2.0), Vexa (Apache-2.0), noVNC (MPL-2.0), WebRTC (BSD), Open Bot Avatar (MIT), and other packages/data.
- Its NOTICE also identifies proprietary Cursor @cursor/sdk usage and hosted service partners. Root Apache-2.0 does not relicense those components or make them open source.
- Any code reuse must be file-by-file. Preserve upstream copyright and license notices, include required license texts and NOTICE attributions, mark modified files, and check the exact source file's provenance before copying. Apache-2.0 does not remove obligations from MIT/BSD/MPL/proprietary components.
- No OpenMausBot source has been copied in this audit. The safest immediate reuse is independently implemented architecture and protocol ideas, not file copying.
- OpenMausBot's README identifies optional or service-specific integrations: Boat cloud computers, ModelGo inference, Hindsight memory, AdPlug, Composio and hosted voice services. Its local Free tier is described as $0 with user-provided AI accounts/API keys; its Pro cloud workspace is listed at $89/month on the current pricing page. These are not suitable as mandatory GrokBot dependencies.
- OpenMausBot requires Node >=24. GrokBot currently targets Node 22.22.3; directly transplanting packages or build assumptions may break our compatibility baseline.
- Full dependency-license review remains a release gate: inspect the pinned lockfile and each candidate package's transitive license, native binaries, provenance and platform constraints before adding it.

## E. Reusable recommendations

1. Adopt the driver SPI pattern: a small stable interface for describe/create/restore/send/stop/events, with capability declarations and provider-specific hooks. Keep GrokBot's existing API providers as one driver family; add ACP as an optional local process driver.
2. Adopt event cursors/replay: sequence every durable task/agent event, support reconnect-from-cursor, bounded replay and explicit gap detection. SQLite remains the source of truth.
3. Adopt permission request semantics: show the exact agent/task/tool/input digest and scope in approval UI; approve only that digest and only once; expire and deny by default.
4. Adopt viewer relay lifecycle: random one-use ticket, exact agent binding, origin check, WebSocket check, short expiry, per-session socket registry, revocation and lease check. Hide direct noVNC and CDP ports.
5. Add bounded MCP server: use existing runtime and store APIs. Start read-only; add message/delegate/interrupt and safe profile changes only after scopes and audit tests. Never expose approval decisions, raw secrets, destructive deletion or desktop lifecycle in the first version.
6. Adopt template import/export: profile, role, skills and tool configuration only, with path/secret scrub and preview-before-import. Do not export chats, task leases, secrets or raw Docker volumes by default.
7. Adopt Electron packaging/update lessons: embed runtime assets, per-user Windows installer, verify updater metadata and rollback, and test on clean Windows 11.

## F. Build ourselves

- Durable coordinator and specialist scheduler backed by current SQLite leases/fencing.
- Per-agent Docker desktop gateway and manager-side CDP broker.
- Runtime event log/cursor API tied to SQLite task events.
- Dashboard chat/roster and live task views integrated with current store.
- Bounded MCP server integrated with current runtime host.
- Resource quotas, disk accounting, retention previews and explicit cleanup confirmations.
- Windows installer and one-click bootstrap/update that preserves local configuration and Docker volumes.

## G. Explicitly avoid importing

- Do not replace the Docker runtime with same-user local CLI processes as the default execution boundary.
- Do not replace SQLite leases, fencing, artifact ownership, crash recovery or current network isolation with an in-memory event or task system.
- Do not add mandatory Boat, Composio, ModelGo, Hindsight, AdPlug, paid inference, hosted relay or voice services.
- Do not import proprietary Cursor SDK or any package whose license/provenance is unclear.
- Do not copy a large portion of OpenMausBot wholesale or assume its Apache root license covers all vendored/adapted files.
- Do not expose broad MCP tools for approving requests, secrets, deletion, arbitrary settings or computer lifecycle.
- Do not adopt its eight-hour sliding viewer session lifetime for GrokBot's manager-facing viewer tickets.

## H. Prioritized implementation plan

| Priority | Change | Acceptance tests |
|---|---|---|
| P0 | Keep baseline CI green and pin donor audit reference | Workflow exact SHA; all jobs; PR remains open/draft/unmerged |
| P1 | Authenticated viewer gateway; remove direct host-published noVNC path | missing/expired/reused ticket, wrong agent, wrong Origin, WebSocket bypass, revoke active socket, browser keyboard/mouse/screenshot interaction |
| P1 | Manager-only CDP broker; no browser/agent direct route | host port scan, wrong agent, unauthenticated request, agent-container access, authorized Playwright operation |
| P1 | Chromium sandbox under current UID/capabilities/seccomp/no-new-privileges | real container launch, Playwright/CDP, browser navigation, filesystem restrictions; no broad privilege grants |
| P2 | Driver SPI and ACP adapter | fake ACP JSON-RPC server, spawn failure, timeout, cancellation, session restore, event ordering, provider fallback, Windows process-tree termination |
| P2 | Durable event cursor and replay API | reconnect, duplicate suppression, cursor gap, stale cursor, task recovery, concurrent subscribers |
| P2 | Bounded external MCP server | unauthenticated denial, per-tool scope, agent isolation, bounded output, rate limit, no approval/secret/destructive tools |
| P3 | Chat roster and approval cards | real Playwright chat, task/delegation status, approval digest binding, responsive layout, keyboard accessibility |
| P3 | Safe team templates | secret/path scrub, malicious import, skills preview, no chats/keys/leases/volume data |
| P3 | Resource accounting and retention | per-agent disk limit, quota exceeded, cleanup preview, explicit confirmation, cross-agent data integrity |
| P4 | Windows 11 packaging and updater | clean Windows 11 install, non-admin install, start/stop, update, rollback, preserve data, offline/local-only path |

## Immediate next implementation slice

The first code change should be the viewer gateway, not a wholesale harness rewrite. GrokBot already has a manager-owned Docker lifecycle and a bearer-authenticated runtime host; introduce a manager-issued, short-lived, single-use viewer ticket and WebSocket upgrade path through the authenticated host, then remove direct host port publishing for noVNC. In the same security slice, move CDP behind a manager-only channel rather than exposing a browser-reachable port. Keep each change behind integration tests and do not ship a partial gateway that leaves the old direct port as a bypass.

After viewer/CDP acceptance, add the provider/driver SPI as a separate commit. This sequencing closes a concrete security gap before broadening agent compatibility.
