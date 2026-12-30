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
- Container has outbound network access for browser use; egress allowlists/proxy are future work.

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
- DNS checks do not eliminate DNS rebinding or time-of-check/time-of-use risk. Enforce network egress through a dedicated proxy/firewall with destination pinning before untrusted browsing.
- Navigation, clicks and form fills require central human approval. No arbitrary page JavaScript evaluation is exposed. Website text and links are untrusted content.
