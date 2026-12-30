# Development status

Last updated: 2026-12-30.

## Completed

- Confirmed target repository was empty before bootstrap; added a repository README on main and isolated implementation on phase-0-docs-desktop-poc.
- Audited Free-Grok-Bot license, third-party notices, package metadata, architecture, Docker Sandbox boundary, and selected agent/tool/computer sources.
- Added Apache-2.0 license for original GrokBot material and documented MIT notice preservation for any donor code; no donor source files have been copied yet.
- Added Phase 0 architecture, stack, roadmap, security, universal tool, MCP, repository audit, acceptance, decision, blocker, status, test and next-step documentation.
- Added the Debian/XFCE/Xvfb/Chromium/x11vnc/noVNC desktop image.
- Added an authenticated loopback desktop manager with per-agent container/network/home volume, create/list/start/stop/delete, persistent metadata, bounded container resources, strict Origin allowlist, PNG screenshot, and agent-scoped click/type/key operations.
- Added manager fake-Docker tests and a GitHub Actions workflow that runs manager tests, registry tests, and a real Docker image build.
- Added a dependency-light universal tool registry package with versioned descriptors, a bounded JSON Schema validator, category metadata, agent assignment/scopes, permission tiers, sensitive-operation approval binding, timeouts, cooperative cancellation, output/input limits, safe retry policies, idempotency keys, concurrency limits, structured errors, audit/result hooks, and reliability percentiles.
- Added registry tests for discovery, success, malformed input, authorization, approvals, redaction, digest binding, cancellation, timeout, retries, idempotency, error results, metrics and concurrency limits.

## In progress

- Inspected two completed CI failures and recorded their logs. Corrected named-volume and screenshot-path assertions, then fixed the over-escaped key-combination validator which rejected ctrl+l. The follow-up revision has not yet been verified.
- Run a real Docker image build and live noVNC/viewer smoke test on a Docker-capable host.
- Verify two-desktop persistence and isolation on a real Docker host.

## Not yet implemented

- Full persistent database-backed tool catalog, audit/event persistence, artifact store, marketplace and dashboard Tools/MCP screens.
- MCP client supervisor and live stdio/Streamable HTTP integrations.
- OAuth/connector credential vault and individual connector adapters.
- Playwright browser service, safe isolated terminal execution, clipboard/window tools, richer desktop automation.
- Model-connected agent runtime and tool-planning loop, Quinn/Bob task DAG, provider routing, durable agent memory, Windows packaging and updater.

## Verification rule

Source creation is not compilation or execution. Tests are marked PASS only after actual command output or a successful CI job is inspected. Fake-runner tests do not replace Docker-host integration tests.
