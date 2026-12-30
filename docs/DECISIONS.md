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

| D-010 | Model-facing function names use provider-safe aliases | Accepted | Internal dotted IDs remain stable while Responses API names use a portable character set |
| D-011 | Playwright attaches to Chromium in each desktop through loopback CDP | Accepted | Reuses the per-agent browser profile; host Playwright is only a control client |
| D-012 | Browser network access is default-deny and exact-host allowlisted | Accepted | Host-controlled destination policy; the model cannot widen the allowlist |
| D-013 | Browser navigation/click/fill require human approval | Accepted | External navigation and state-changing DOM actions are consequential operations |

| D-016 | Filesystem operations are workspace-scoped and individually permissioned | Accepted | Agent file tools use the assigned desktop workspace via the fixed helper; reads and writes are opt-in and deletion is approval-gated |
| D-017 | Workspace search has explicit directory/file/result budgets | Accepted | Limits traversal work and output size for untrusted repositories and documents |
