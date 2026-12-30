# Next steps

1. Verify the search-hardening commit and in-container content-search smoke through the full CI workflow.
2. Add a safe terminal adapter behind the central tool registry. Execute only through a fixed container-side command broker in the assigned desktop; never expose the host shell, Docker socket, arbitrary mounts or caller-selected executable paths.
3. Add filesystem security regressions for symlink races, parent-path symlink insertion, binary reads, list/search truncation, read/write size limits and cross-agent workspace separation.
4. Test multiple separate desktops and recovery after container stop/start, manager restart, Chromium disconnect/reconnect and agent-turn cancellation.
5. Build the real dashboard: agent management, live desktop viewing/takeover, chat, task history/logs, providers/models, tool assignments, MCP servers, approvals and persistent settings. Every screen must consume real runtime API state.
6. Add Quinn coordinator/specialist orchestration with structured messages, explicit lifecycle control, progress tracking, delegation-depth/call budgets and failure recovery.
7. Expand provider adapters for OpenAI, Anthropic, Gemini, xAI, OpenRouter, Groq, Cerebras, NVIDIA NIM, Mistral and Ollama with capability detection, streaming and configured fallback.
8. Migrate local JSONL stores to SQLite with migrations, transactions, retention and multi-process coordination.
9. Add a CDP auth proxy and network egress enforcement before shared-host or untrusted browsing. Perform live validation on a supported Windows 11/Docker host.
