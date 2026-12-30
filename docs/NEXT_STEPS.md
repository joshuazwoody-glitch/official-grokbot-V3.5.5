# Next steps

1. Inspect the next GitHub Actions run after the named-volume/screenshot assertion fixes and key-shortcut validator fix. Check desktop tests, tool-system tests, and Docker image build; diagnose any remaining failures from job logs.
2. On a Docker-capable host, start the manager with a fresh random bearer token, create two desktops, open both noVNC URLs, and verify screenshot/input ownership boundaries.
3. Verify desktop home files persist across stop/start and manager restart; delete one desktop and confirm the other remains unaffected.
4. Add Playwright browser automation, clipboard/window operations, and a safe terminal tool that executes only inside the assigned desktop or isolated worker.
5. Add durable persistence for tool descriptors, per-agent policies, task-linked results, audit events and artifact references.
6. Implement the MCP supervisor with the official TypeScript SDK; test stdio and Streamable HTTP against the selected spec revision, including server permissions and health.
7. Adapt reviewed Free-Grok-Bot agent loop/provider/memory components incrementally; retain MIT notices and run focused tests after each import.
8. Implement Quinn/Bob orchestration, provider capability-aware routing, dashboard Tools/MCP views, skill/marketplace lifecycle and Windows packaging.
