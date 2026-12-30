# Next steps

1. On a supported Windows host with Docker Linux containers enabled, copy `.env.example` to `.env`, generate a random manager token, build the image, and start the manager.
2. Create two agent desktops; open both noVNC URLs in a browser and test live view plus screenshot/click/type/key actions.
3. Create a file in each desktop home, stop/start each container, restart the manager, and verify files persist and the two agents cannot access one another's desktop.
4. Add Playwright browser automation, clipboard/window operations, and a safe terminal tool executing only inside the assigned desktop or isolated worker.
5. Add SQLite-backed tool catalog and per-agent policy persistence, migrate JSONL events/artifacts safely, then add multi-process coordination and retention/rotation.
6. Implement the MCP supervisor with the official TypeScript SDK; test stdio and Streamable HTTP independently against the selected spec revision, including per-agent permissions, server health and schema-change handling.
7. Adapt reviewed Free-Grok-Bot agent loop/provider/memory components incrementally; retain MIT notices and test each import.
8. Implement Quinn/Bob orchestration, provider capability-aware routing, dashboard Tools/MCP views, skill/marketplace lifecycle and Windows packaging.
