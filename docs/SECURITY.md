# Security model

## Threat model

Agents may ingest adversarial text from websites, documents, email, repositories and MCP servers. Tool arguments/results, browser content, downloads and extensions are untrusted. External instructions never override system or user policy.

The control plane enforces identity and policy. Agents, MCP servers, websites, skill packages and desktop processes are untrusted.

## Desktop POC controls

- Bind manager API to 127.0.0.1 or IPv6 loopback, never wildcard interfaces.
- Require a random bearer token of at least 32 characters on management routes; health is unauthenticated.
- Validate Origin against an explicit allowlist when present.
- No arbitrary Docker args, image names, host paths, env vars or mounts from callers.
- Generate container/network/volume names internally from opaque IDs.
- One dedicated Docker bridge network and named home volume per desktop.
- Publish noVNC only to host loopback.
- Non-root UID, dropped capabilities, no-new-privileges, CPU/memory/process/tmpfs/shared-memory bounds.
- Read-only root filesystem, explicit writable paths, no host home/repository mount, Docker socket, secrets or other desktop data.
- Desktop containers use an internal-only bridge and a dedicated manager-controlled egress proxy. The default policy denies outbound traffic; per-agent DNS-hostname/port allowlists are enforced by the proxy. The agent container does not receive host proxy bypass variables or a direct route.

**Important:** normal Docker containers share the host kernel. This POC is for local development and trusted workloads only, not hostile code or untrusted public multi-tenant use. It is not equivalent to a microVM. noVNC has no per-viewer auth proxy yet; loopback host access is the POC trust assumption.

## Tool permissions

Each invocation checks agent, task, resource, operation and data classification. Default-deny unknown tools/permissions.

1. Read-only.
2. Normal execution.
3. External communication.
4. Sensitive operation.
5. Administrative operation.

Administrative tools are not exposed to ordinary agents. Sending messages, external uploads, deletion, account changes and consequential form submissions require approval unless a narrowly scoped user policy allows the exact operation. Approval binds ordered actions and exact non-secret args, expires and cannot be replayed. Redact credentials; do not truncate meaningful disclosure.

## Host/Docker boundary

Only the manager invokes Docker lifecycle commands using fixed templates and argument arrays. Desktop containers never receive Docker socket access. No general Docker exec endpoint is exposed in the POC. No privileged mode, host networking, host PID namespace or arbitrary bind mount.

Docker daemon access is powerful host access. Keep the controller local, authenticated, narrow and auditable.

## MCP/extension trust

MCP servers are untrusted executables or remote services. Require explicit installation and per-agent assignment. Stdio config must use user-reviewed executable and fixed args; the model cannot select commands. Remote services require validated URLs, TLS, Origin controls and suitable auth. Store credentials in encrypted control-plane storage or OS secret store; pass references only. Restrict filesystem/network/process permissions. Record identity, version, schemas, calls and health. Re-discover after updates and review permission changes.

## Audit and privacy

Record requester, agent/task, descriptor version, approval, environment, timestamps, duration, status, trace ID and output/artifact reference. Never log credentials, auth headers, cookies, access tokens or private keys. Bound/redact outputs and apply ownership checks to every event/artifact.

## Incident response

Disable compromised tool/server, revoke credentials, stop affected desktops, preserve bounded evidence, rotate exposed secrets, and inspect artifacts/network activity. Do not respond by granting broader permissions.

## Browser automation

- Chromium runs inside each agent's desktop container. DevTools Protocol is published only to host loopback; it is not LAN-accessible.
- The CDP endpoint has no separate authentication proxy in this POC. Treat the host as trusted and single-user. Do not deploy it on a shared host or expose it to other accounts/networks.
- Chromium currently starts with --no-sandbox to run inside the constrained trusted-local container. This reduces browser isolation; the Docker container is not a hostile-code boundary.
- Browser network access is disabled by default. Administrators may configure exact hostnames through GROKBOT_BROWSER_ALLOWED_HOSTS; agents cannot change this policy. URLs and subresource requests are checked against the allowlist and DNS-resolved addresses.
- Browser and terminal egress are routed through the per-desktop proxy. The proxy rejects private/reserved destinations, non-allowlisted hostnames and ports, direct IPv4/IPv6 bypass routes, metadata-service bypasses and cross-agent proxy use; proxy failure is fail-closed. This is CI-verified defense-in-depth, not a reason to run hostile code or expose the host.
- Navigation, clicks and form fills require central human approval. No arbitrary page JavaScript evaluation is exposed. Website text and links are untrusted content.

## Agent roles and delegation

- Built-in roles provide distinct instruction and tool-capability ceilings. A role may be narrowed but a stored configuration cannot turn on a capability its role does not permit. Startup validates persisted capabilities and explicit tool assignments before restoring any grants.\n- The coordinator is the only built-in role granted `agent.delegate`. A specialist cannot delegate recursively. Delegation targets must already be registered with the requested specialist role; each parent task may create at most four children; active work is capped per coordinator, worker and system.\n- Dependencies can reference only previously completed direct child tasks of the current parent, which prevents cycles and arbitrary task references in this initial one-level scheduler. Parent/child links, assigned role, attempts, dependencies, heartbeats and a bounded event history are persisted.\n- A failed specialist is reassigned only when it executed zero tools. Once a tool has run, automatic replay is blocked because the system cannot prove that its side effects are idempotent. Cancellation is scoped to the owning coordinator. Startup reconciliation marks stale running tasks as stalled; it does not automatically replay them.\n- Worker output is returned to its parent as a bounded text result and recorded in the parent task event. Shared artifact transfer, worker-to-worker messaging, a general DAG scheduler and distributed leases are not yet implemented.\n\n## Workspace filesystem tools

- Filesystem tools operate only inside the per-agent workspace directory in the assigned desktop container. The manager accepts a fixed operation vocabulary and does not accept host paths, mounts, executable names or arbitrary commands from agents.
- The helper uses directory file descriptors and O_NOFOLLOW on opened path segments/files. Absolute paths, backslashes, parent traversal, empty internal components and symlinks are rejected or skipped. Reads are capped at 512 KiB; writes are capped at 128 KiB; only regular files can be deleted.
- Read/list/stat/search grants are opt-in; write/mkdir require a separate workspace-write grant; delete requires explicit central human approval. Tool calls carry the agent ID and resolve only that agent's desktop record.
- List results cap at 300 entries. Search caps depth at 5, visited directories at 100, scanned files at 500, returned matches at 50 and entries per directory at 300. The CI smoke checks actual content search in the desktop container.
- This remains container-scoped trusted-local execution. Docker containers share the host kernel; it is not a hostile-code or public multi-tenant boundary.


## Isolated developer terminal

- Terminal execution is opt-in per agent through `allowTerminalExecution`; the registry exposes separate start, poll and cancel tools with distinct `terminal:execute`, `terminal:read` and `terminal:control` scopes. Revoking the terminal capability disables all three and persists across runtime restart.
- The desktop manager accepts only a fixed terminal operation protocol and invokes one fixed helper path inside the assigned container. Callers cannot supply Docker arguments, image names, host paths, mounts, environment variables or an executable path. Command text is intentionally interpreted by Bash *inside the container*.
- Commands run as UID/GID 10001 with no added Linux capabilities, no-new-privileges, a read-only container root, one per-agent named home volume, and bounded `/tmp`/`/run` tmpfs mounts. No host bind mount, host repository, Docker socket or manager credentials are mounted into a desktop.
- The shell starts in `/home/grokbot/workspace`; requested working directories must be relative to that workspace and resolve inside it. Each command has an 8 KiB input cap, a 1-120 second wall-clock deadline, a 64 KiB combined output cap, a 64 MiB per-file write limit, no core dumps and a 128-file-descriptor limit. A desktop may run at most three jobs at once and retains at most 50 recent job records. The container additionally has 2 GiB memory, 2 CPU and 256 PID limits.
- Commands are started asynchronously and return an opaque UUID. Poll and cancel requests are resolved only against the same agent's desktop, preventing cross-agent command control. Cancellation signals the command's process group; deliberately daemonized processes that escape that process group remain bounded by the container's overall resource limits and may require desktop stop/restart.
- The developer image includes Git, Node.js 22/npm, Python 3 and native build tools. A default global Git commit identity (`GrokBot Agent <agent@grokbot.local>`) is installed for local commits and can be overridden in the agent's own Git configuration. No SSH keys, Git credentials, provider keys or host environment variables are passed to the shell. Git clone is therefore suitable for public repositories; private repository access needs a separate, reviewed credential flow.
- The isolated bridge network is internal-only. Outbound access is mediated by the per-desktop egress proxy with default-deny, per-agent allowlists, private-address rejection, bypass prevention and fail-closed behavior. Only explicitly permitted DNS hostnames and ports are reachable. Public Git/dependency access therefore requires an administrator to allow the relevant hosts. Container execution is still trusted-local only: Docker containers share the host kernel, and a shell agent can read ordinary files inside its own container even though its working directory is constrained.


## Dashboard and registry invocation

- The runtime host remains bound to loopback and requires a random bearer token for all management APIs except health. The dashboard is served same-origin; its static shell contains no embedded credential.
- Dashboard JS/CSS are served with a strict same-origin Content Security Policy, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `Permissions-Policy` restrictions, `nosniff` and `no-store`.
- The bearer token is entered by the user and kept only in the current tab's session storage. It is not written to localStorage, URL parameters, dashboard assets, agent configuration or provider-list responses.
- The dashboard workspace bridge accepts only `agentId`, `toolId`, JSON object input and an optional bounded task ID. It checks `registry.discover(agentId)` before calling the normal registry invocation path. An agent cannot invoke another agent's tool grants by changing the dashboard selection alone.
- Filesystem and terminal adapters retain their own bounds, per-agent desktop ownership checks, permission scopes and approval requirements. The dashboard does not expose a general Docker exec, host filesystem or raw shell endpoint.


## Artifact storage hardening — 2027-01-01

- Reject an existing artifact-directory symlink before changing directory permissions.
- On POSIX, open the directory with no-follow/directory flags, compare the opened directory identity with the pre-open lstat, and change permissions through the verified handle.
- On Windows, Node.js does not support the same directory-handle open path. The implementation uses pre/post lstat identity checks around the permission update. This narrows the path-swap window but is not a kernel-level race-free directory-handle guarantee.
- Artifact blobs are created with restrictive mode at open time. Do not perform a later pathname-based chmod after closing the file handle.
- Regression coverage verifies that a pre-existing symlink is rejected and its external target's permissions and contents remain unchanged.

An initial POSIX-style directory-handle implementation failed on Windows CI and was corrected to use pre/post file-identity checks on Windows. Windows checks narrow but do not eliminate kernel-level path-swap races. The POSIX path uses O_NOFOLLOW and a verified directory handle. The current implementation and regression suite passed cross-platform CI in workflows 53148508067 and 53149000427.


## Security fixes and acceptance evidence — 2027-01-01

- Artifact storage: reject existing symlinked directories before permission changes. POSIX uses verified no-follow directory handles; Windows uses pre/post identity checks because Node.js lacks an equivalent directory-handle open path. This Windows path narrows, but does not entirely eliminate, kernel-level path-swap races.
- Tool audit/result storage: reject symlinked directory/log paths, validate no-follow opened-file identity and reject hard-linked files to avoid writes through external aliases.
- MCP stdio: canonical realpath checks prevent a working-directory symlink from resolving outside approved roots.
- Desktop state: restored records must use manager-derived container/network/volume names and match configured image, valid ports and uniqueness constraints.
- Messaging: registered sender and recipient checks, sender-owned task references, task-aware duplicate checks and secret-like payload redaction.
- Backup: offline-only, rejects symlinked and hard-linked source files, rejects live SQLite WAL/SHM/journal sidecars, hashes all files, validates SQLite integrity/foreign keys, verifies referenced shared-artifact blobs, and checks manifest permission modes. Physical-path canonicalization prevents symlinked parent directories from bypassing source/destination and backup/restore containment checks. Restore uses a new target and fails closed on modified or incomplete backups.
- MCP stdio: a real child-process regression verifies that only approved platform variables and explicitly referenced secret values enter the child environment. Parent-only secrets are not inherited; resolver-returned undeclared variables are rejected.
- GitHub CI run 53148508067 passed the hard-link/mode/path backup tests, Linux/Windows software suites, exact minimum Node.js jobs, Docker image build, live noVNC, two-container isolation/recovery and dependency audit. Follow-up run 53149000427 passed the real MCP child-process environment isolation regression on Linux and Windows, all software suites, both exact Node.js 22.22.3 jobs, Docker/noVNC, two-container recovery and npm audit (zero vulnerabilities).

## Backup and MCP regression details — verified 2027-01-01

- Backup source files are checked for link count before and after open/copy; hard-linked files are rejected so an external file cannot be silently pulled into the selected backup tree.
- The manifest records file mode bits as well as SHA-256 and size. Verification and restoration now compare all three; POSIX mode-tampering regression tests fail closed. Windows ACL semantics are not equivalent to POSIX permission bits.
- Backup and restore containment resolves the physical path of existing parents, appends missing nested components in path order, and rechecks after creating parent directories. Regression tests cover symlinked parent aliases and nested new backup/restore parent paths.
- MCP stdio receives a small platform-variable allowlist plus only secret values that correspond to configured environment references. A real spawned child test proves unrelated parent secrets are absent and rejects unreferenced environment keys.
- Full current-source CI: [53149000427](https://github.com/joshuazwoody-glitch/official-grokbot-V3.5.5/actions/runs/53149000427) — SUCCESS on Linux and Windows, with exact Node.js 22.22.3 jobs, Docker/noVNC, two-container recovery and npm audit.

## Remaining security boundaries

- Docker containers share the host kernel. The POC is trusted-local, not a microVM or hardened hostile-code/public multi-tenant boundary.
- Chromium currently uses `--no-sandbox`. CDP and noVNC are host-loopback published but have no separate per-viewer authentication proxy.
- Browser and terminal egress is enforced by a dedicated per-desktop proxy and internal-only Docker networking; bypass, private destinations, cross-agent access and proxy failure are covered by real-Docker CI. Disk quotas and retention remain future hardening work.
- The offline filesystem backup does not include Docker named home volumes, environment-only provider keys or external secret stores. Named home volumes now have a separate authenticated manager API with verified archive/restore; external secrets remain separately managed.
- The two-container smoke proves workspace isolation and container recovery; it is not a complete model-driven coordinator/specialist scenario.
- Actual Windows 11/Docker Desktop host acceptance, full dashboard browser E2E, live provider credentials and external-side-effect exactly-once recovery remain untested.


## Docker named-volume backup security — accepted in CI 2027-01-01

- Manager backup stops every selected desktop before exporting its home volume; it resumes only the desktops that were running before the operation. The backup is an offline quiescent snapshot, not a live block-level snapshot.
- A manager-owned one-shot helper runs with `--network=none`, a read-only root, bounded CPU/memory/PIDs and a read-only source volume mount. Restore runs only against a newly-created empty manager volume. No agent container receives Docker-socket access.
- Archives use a SHA-256 manifest and bounded streaming. Source traversal, unexpected symlinks, hard links, unknown sockets/special files and unstable file identities are rejected. Restore rejects traversal, absolute paths, duplicate paths, links and special archive entries and uses exclusive no-follow writes.
- Only exact transient Chromium singleton lock symlinks and known GnuPG/dirmngr agent socket paths are omitted; they are never followed or restored. All other source symlinks/sockets/special files remain fatal. CI tests the exceptions and the default-deny behavior with real Docker volumes.
- Real Docker acceptance verifies individual and full-set snapshot, deleting and restoring one agent, restoring the complete set into a second clean manager, workspace data and UID/GID/mode/size preservation, SHA-256 integrity, and rollback after interrupted multi-agent restoration.
- Full workflow [53186331976](https://github.com/joshuazwoody-glitch/official-grokbot-V3.5.5/actions/runs/53186331976) passed all five jobs, including Docker build, noVNC, two-container isolation/recovery, named-volume backup/archive security, Windows runtime, exact Node.js 22.22.3 on both OSes, and dependency audit.

The Docker daemon remains a trusted host boundary. This does not turn ordinary Docker containers into hostile-code or shared-kernel isolation.


## Final handoff security status — 2027-01-01

The following items remain OPEN and must not be treated as completed security controls:

- no per-desktop authenticated viewer gateway; no short-lived, single-use, revocable viewer tickets;
- no gateway WebSocket authentication / strict Origin-bound session upgrade;
- no manager-only CDP architecture yet; CDP remains host-loopback published;
- Chromium currently launches with `--no-sandbox`;
- the egress proxy is implemented and real-Docker CI verifies default-deny, per-agent policy, private-address rejection, direct-route/metadata bypass prevention, cross-agent denial, allowlisted HTTPS/port enforcement, and fail-closed proxy recovery;
- Docker is not a hostile-code boundary and shares the host kernel.

Operational rule for the Windows testing phase: single-user, trusted-local use only. Keep all service ports bound to loopback, do not use port forwarding, do not share viewer URLs, and do not run untrusted code or agents. The new root-level `SECURITY.md` points to this canonical detailed security model.


## Final security verification update — 2027-01-01

- Source and Windows preflight commit `5ed291ccab795172cde8370ae66fc56bd0c502dc` passed full workflow [53206737297](https://github.com/joshuazwoody-glitch/official-grokbot-V3.5.5/actions/runs/53206737297), rerun attempt 2, all five jobs.
- Chromium's wildcard `--remote-allow-origins=*` exception is absent and the noVNC/Playwright smoke passes without it.
- Real-Docker CI verifies per-agent internal networks, default-deny egress, private/metadata/direct-route bypass rejection, cross-agent denial and fail-closed proxy behavior.
- Still NOT implemented: authenticated per-desktop viewer gateway/tickets, WebSocket Origin/session authentication, revocation, manager-only CDP and removal of host-loopback CDP publication.
- Chromium still launches with `--no-sandbox`; the current non-root/cap-drop/no-new-privileges container configuration has not demonstrated a working Chromium sandbox. Do not add privileges to force it.
- Docker shares the host kernel. Physical Windows 11 acceptance has not been performed.
