# Decision log

| ID | Decision | Status | Reason |
|---|---|---|---|
| D-001 | Original project material is Apache-2.0 | Accepted | User choice; third-party code keeps its own terms |
| D-002 | Free-Grok-Bot is selected donor | Accepted | Existing TypeScript agent/runtime foundation |
| D-003 | Docker containers are first desktop backend | Accepted | User choice; quickest local GUI slice |
| D-004 | Desktop manager uses fixed Docker CLI vocabulary | Accepted | Avoid general Docker daemon exposure |
| D-005 | Debian/XFCE/Xvfb/Chromium/x11vnc/noVNC | Accepted | Practical Linux GUI/viewer stack |
| D-006 | Loopback-only API and viewer for POC | Accepted | No LAN exposure before viewer auth proxy |
| D-007 | Tool registry/MCP separate from desktop lifecycle | Accepted | Permission and extension boundaries |
| D-008 | TypeScript/Node, React/Vite later, SQLite initially | Accepted | Align with donor without unnecessary migration |
| D-009 | Container POC is trusted-local only | Accepted | Docker containers share host kernel |
