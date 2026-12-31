# Development status

Last updated: 2026-12-31.

## Verified repository checkpoint

- Repository: `joshuazwoody-glitch/official-grokbot-V3.5.5`
- Branch: `phase-0-docs-desktop-poc`
- Verified implementation HEAD: `fb67686a152d3fa51be85ff721c2c219312a628d`
- Latest full CI: [53003879662](https://github.com/joshuazwoody-glitch/official-grokbot-V3.5.5/actions/runs/53003879662) — success on Linux and Windows plus exact Node.js 22.22.3 jobs on both operating systems.
- PR #1: open, draft, unmerged. Keep it that way absent explicit owner authorization.

## Implemented foundations

- Apache-2.0 project bootstrap, donor/license audit and architecture/security/roadmap records. No donor source files have been copied.
- Docker Debian/XFCE/Xvfb/Chromium/x11vnc/noVNC image and authenticated loopback desktop manager with per-agent container, network and persistent home volume.
- Versioned universal tool registry with schema validation, agent assignments/scopes, permission tiers, approval binding, timeouts, cancellation, input/output bounds, retry policy, audit/result hooks and reliability metrics.
- File-backed tool execution/audit store with JSONL persistence, redaction, task-linked queries, result artifacts, integrity hashes and agent-scoped access.
- Agent runtime, transactional SQLite-backed agent store (default), legacy JSON import with SHA-256 manifests/conflict preservation, explicit file-store fallback, role profiles, bounded coordinator-to-specialist delegation, parent/child task records, dependency checks, concurrency budgets, cancellation, heartbeats and stale-task reconciliation.
- Desktop screenshot/input tools, Playwright browser tools, per-agent filesystem tools and an opt-in isolated terminal adapter routed through the central registry.
- MCP supervisor and registry bridge with authorization proof and approval integration. Live transport and credential-vault acceptance remains separate.
- Multi-provider router for OpenAI, Anthropic, Google/Gemini, xAI, OpenRouter, Groq, Cerebras, NVIDIA NIM, Mistral and Ollama. Model capabilities are explicitly configured; keys come from environment variables; Ollama is keyless by default. Protocol tests use stubs and do not prove live vendor credentials or availability.
- Same-origin runtime-host dashboard with authenticated API integration for agent management, chat, providers/models, tasks, tools, MCP, approvals, workspace operations and desktop viewer links.
- Windows batch launchers and PowerShell install/start/stop/status/update scripts.

## Latest CI verification

Run [53003879662](https://github.com/joshuazwoody-glitch/official-grokbot-V3.5.5/actions/runs/53003879662) completed successfully on commit `fb67686a152d3fa51be85ff721c2c219312a628d`.

- Linux: all six software test groups passed, including SQLite agent-store parity/migration/concurrency tests; Docker desktop image built; live X11/noVNC smoke passed.
- Windows: PowerShell/launcher checks, dependency installation and all six software test groups passed, including SQLite agent-store tests.
- Node.js 22.22.3: exact-minimum agent-runtime unit and system tests passed on Ubuntu and Windows.

This is automated GitHub-hosted CI evidence. It is not proof of interactive operation on the user's Windows 11 computer.

## Remaining work

### Stage 1 database infrastructure
- Implemented a dependency-free `node:sqlite` adapter with secure local file creation, foreign-key enforcement, WAL/FULL-sync settings, bounded busy timeout, synchronous transactions, ordered checksum-verified migrations, and rollback behavior.
- Full Stage 1 CI passed in runs `53001521679` and `53002843480`, including exact Node.js 22.22.3 verification on Linux and Windows.

### Stage 2 SQLite agent store — first slice implemented
- Added `createSqliteAgentStore()` behind the existing asynchronous store methods and made it the default system backend. `createFileAgentStore()` remains available with `agentStoreBackend: 'file'`.
- Imports agent config, conversation history, MCP config, and task JSON records one file per transaction; stores SHA-256 manifests; preserves source JSON; fails closed on changed-source or primary-key conflicts.
- Task updates/events and history appends are transactional. Runtime startup uses an atomic task-plus-first-history write when supported by the store.
- File/SQLite contract parity, empty DB, restart, partial import retry, duplicate import, conflict preservation, independent-connection concurrency, and atomic rollback tests pass in full CI run `53003879662`.
- Remaining acceptance: add a child-process concurrency test and review operational recovery. The current concurrency test uses independent SQLite connections in one process; it is not a cross-process test.

## Next implementation step
- Complete cross-process concurrency verification and review the store's recovery/error paths before considering Stage 2 complete.
- Keep DAG scheduling, worker messaging, durable memory, and artifact exchange deferred until the storage foundation is accepted.

### Agent collaboration
- General DAG scheduling and durable leases.
- Structured worker-to-coordinator messaging.
- Approved, integrity-checked artifact exchange.
- Durable memory and restart-safe scheduler recovery.

### Security and host acceptance
- Filesystem adversarial tests, disk quotas and terminal network egress enforcement.
- CDP authentication boundary and stronger isolation before untrusted/shared-host browsing.
- Browser E2E and two-desktop isolation/recovery.
- Live clean install and interactive desktop/agent validation on Windows 11 with Docker Desktop.

## Verification discipline

Do not describe a feature as complete solely because it is documented or mocked. Keep automated CI, live provider tests, browser E2E and target Windows-host acceptance separate. The current desktop container is a trusted-local development prototype, not a hardened hostile-code or public multi-tenant boundary.
