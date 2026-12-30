# Technology stack

| Area | Choice | Reason |
|---|---|---|
| Main language | TypeScript / Node.js | Selected donor already has a TypeScript backend |
| First desktop manager | Node.js ESM + built-in modules | Small and dependency-light |
| Main API later | Hono | Present in donor, suited to local control plane |
| Dashboard later | React + TypeScript + Vite | Align with donor |
| Persistence | SQLite initially | Local-first with migrations and transactions |
| Agent orchestration | Persisted task DAG/state machine | Bounded parent/child tasks, budgets, deadlines, retries, approvals and cancellation |
| Tool validation | JSON Schema plus Zod-compatible validators | Shared inspectable contracts |
| Browser | playwright-core over per-desktop loopback CDP, GUI fallback | DOM automation in the existing Chromium profile; keep screenshots for visual verification |
| Desktop viewer | noVNC + websockify | Browser-native X11 viewer |
| Desktop | Docker container per desktop | User-selected first backend |
| MCP | Official TypeScript SDK | Avoid handwritten partial protocol |
| Realtime | WebSockets or SSE | Separate events from tool execution |
| Local inference | Ollama adapter | Optional local path |
| Provider gateway | Direct adapters first; LiteLLM optional | Preserve provider-specific capabilities |

## Runtime split

The desktop manager is a narrow host-side controller. It invokes fixed Docker command templates using argument arrays. Agents do not receive Docker socket access and cannot provide arbitrary paths, image names, mounts, environment variables or Docker arguments.

The desktop container contains Debian, XFCE, Xvfb, Chromium, x11vnc and noVNC/websockify. It runs non-root with CPU/memory/process bounds, dropped Linux capabilities, no-new-privileges, read-only root filesystem and explicit writable mounts. Viewer publishing is loopback-only.

## Not selected yet

No Kubernetes, Redis, NATS, mandatory cloud provider, Python sidecar or Rust rewrite in the first release. Model capabilities remain explicit; no universal provider compatibility is assumed. A normal Docker container shares the host kernel and is not a microVM.

Node.js >=22.22.3. Initial Windows workflow expects Docker with Linux containers and Node available in PowerShell. The POC does not install Docker automatically.
