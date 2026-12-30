# Development status

Last updated: 2026-12-30.

## Completed
- Confirmed target repo was empty before bootstrap; added README on main.
- Created phase-0-docs-desktop-poc branch.
- Audited Free-Grok-Bot license, third-party notices, package metadata, architecture, Docker Sandbox boundary, selected agent/tool/computer sources.
- Added full Apache-2.0 project license and documented preservation of MIT donor notices; no donor source copied yet.
- Added architecture, stack, roadmap, security, tool-system, MCP, audit, decision, progress, blocker and POC acceptance docs.
- Added Docker XFCE/Xvfb/Chromium/noVNC desktop image.
- Added authenticated loopback desktop manager with create/list/start/stop/delete, per-agent resource mapping, persistent home volumes, dedicated networks, bounded container resources, strict Origin allowlist, agent-scoped screenshots and fixed click/type/key actions.
- Added fake-Docker API tests and GitHub Actions test/image-build workflow.

## In progress
- GitHub Actions verification is queued; prior commits' runs were cancelled by concurrency as newer commits superseded them.
- Real Docker build/viewer and two-desktop persistence/isolation smoke tests require a Docker host.

## Not yet implemented
Main dashboard, complete universal registry runtime, full MCP client, OAuth/connector vault, desktop input/screenshot tools, Playwright service, Quinn/Bob runtime, provider routing, durable agent memory, marketplace and Windows packaging.

## Verification rule
Source creation is not compilation. Tests are marked PASS only after actual execution in a runtime. Docker integration tests are distinct from fake-runner tests.
