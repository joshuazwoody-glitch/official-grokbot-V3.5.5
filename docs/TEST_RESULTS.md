# Test results

Last updated: 2026-12-30.

| Test | Status | Evidence |
|---|---|---|
| Repository bootstrap | PASS | README commit 75d0c31f75dd6bc04f24c908b64d217364501afd created on main |
| Feature branch | PASS | `phase-0-docs-desktop-poc` exists |
| Donor license review | PASS | Free-Grok-Bot LICENSE and THIRD_PARTY_NOTICES inspected |
| Earlier CI debugging runs | FAIL, corrected | Runs 52786873326, 52787166183 and 52787287673 exposed incorrect test assertions and an over-escaped key validator; subsequent fixes were verified |
| Desktop manager tests | PASS | Run 52788142987, commit 1ccbdd8, Node v22.24.0: 10 passed, 0 failed |
| Universal tool registry tests | PASS | Run 52788142987, commit 1ccbdd8, Node v22.24.0: 15 passed, 0 failed |
| File-backed tool store tests | PENDING | Added persistence, task-filtering, agent-boundary, redaction, artifact-integrity, and concurrent append tests; await CI |
| Docker GUI image build | PASS | Run 52788142987: `docker build -t grokbot-desktop:dev ./runtimes/docker-desktop` completed |
| Container/noVNC smoke | PASS | Run 52788142987: X11 available, x11vnc running, noVNC page served, host publishing bound to 127.0.0.1, and UID 10001 verified |
| Interactive browser session on Windows | NOT RUN | Requires the target Windows/Docker host |
| Two-desktop persistence/isolation on Windows | NOT RUN | Requires the target Windows/Docker host |
| Windows smoke test | NOT RUN | Requires target Windows environment |

A successful CI smoke test verifies that the Linux container starts and serves its viewer page. It does not prove an interactive browser session on the target PC. Never change NOT RUN without direct evidence.

| Agent runtime and MCP/desktop integration | PASS on baseline | Run 52797527566: runtime, registry, MCP, host, desktop and container smoke passed before browser CDP was added |
| Playwright browser adapter tests | PENDING | Per-agent grants, URL allowlist/private-address, DOM inspection, approval-gated actions and subresource route tests added |
| Browser grant revoke tests | PENDING | Coverage added for disabling and explicit revocation of mutating browser tools while retaining read-only inspection |
| Chromium CDP + Playwright smoke | PENDING | CI connects to Chromium in Docker, fills a field, clicks a button, verifies DOM state and captures a PNG |
| Browser policy test correction | COMMITTED | Earlier failures were incorrect expectations (TOOL_UNAUTHORIZED and sorted read-only tool order); corrected on the feature branch |

| Agent runtime + filesystem workspace integration | PASS | Run 52818373561, commit 905154c1fc3180b5d8610ccb1cb70e77074fd987: system test verifies a model function call writes src/main.mjs inside its own workspace, then reads and searches it; all software suites, Docker build and desktop/browser smoke passed |
| Workspace search directory budget and real Docker smoke | PENDING | Commit cb67008fd52cbfc314353ab44307d6fb3eb41272 adds a 100-directory ceiling and validates search of ci/smoke.txt inside the running desktop container; run 52819435952 is in progress |
