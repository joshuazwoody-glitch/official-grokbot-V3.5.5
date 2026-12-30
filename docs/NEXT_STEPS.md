# Next steps

1. Verify the current CI revision through desktop tests, tool registry, agent runtime/browser tests, runtime host, MCP SDK tests, Docker image build and the real Chromium CDP/Playwright smoke.
2. On a supported Windows/Docker host, open noVNC, inspect the assigned browser, verify screenshots, and test approved navigation/click/fill within a configured test hostname.
3. Add safe filesystem tools scoped to the assigned desktop home; test path traversal, symlink escapes, permissions and cross-agent access denial.
4. Add a terminal tool restricted to the assigned desktop container, with fixed executable policy, time/output limits, cancellation and no host-shell/Docker-socket access.
5. Add task/result/artifact previews and a dashboard for agents, desktops, tools, MCP, approvals, tasks and logs backed by the runtime host API.
6. Migrate JSONL stores to SQLite with migrations, transactions, retention, rotation and multi-process coordination.
7. Add a CDP authentication proxy and network egress enforcement/DNS pinning before shared-host or untrusted browsing.
8. Implement Quinn/Bob orchestration, provider capability-aware routing, skill/marketplace lifecycle and Windows packaging/updater.
