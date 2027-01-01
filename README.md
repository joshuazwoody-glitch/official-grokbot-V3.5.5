# GrokBot

An open-source, local-first multi-agent desktop automation platform. GrokBot is designed around isolated agent workspaces, a permissioned universal tool system, multiple model providers, and human-visible execution.

> Independent community project. Not affiliated with or endorsed by xAI or any provider referenced by the project.

## Project status

The Phase 0 architecture and donor audit are documented on the feature branch. GrokBot now has a Responses API agent loop connected to the permissioned tool registry, persistent agent/task stores, an MCP supervisor bridge, desktop computer-use tools, an authenticated loopback runtime host, and Playwright attached to Chromium in each desktop. Browser navigation is disabled by default and uses a host-administered exact-host allowlist. Per-agent filesystem tools provide list/stat/read/search/write/mkdir/delete inside each desktop's isolated workspace; read/write grants are opt-in and deletion is approval-gated. An opt-in terminal adapter provides asynchronous start/poll/cancel tools for Git, Node.js/npm, Python, builds and tests inside the agent's own non-root desktop container. It applies command, time, output, process and file limits; the full Linux Docker smoke passes in CI. The runtime also has separate coordinator/planner/developer/researcher/browser-operator/tester/debugger profiles, with one-level specialist delegation through the central tool registry and persistent parent/child task records. This is an initial bounded orchestration slice, not yet a full DAG/message/artifact scheduler. Public Git clones work without credentials; private Git credentials are not passed into containers. Live Windows-host validation remains outstanding. See docs/TEST_RESULTS.md. The engineering sequence is:

1. Phase 0 — repository audit, architecture, security model, and implementation decisions.
2. Desktop POC — a local Docker-managed Linux GUI desktop with browser viewing through noVNC.
3. Universal tool runtime — registry, schema validation, permissions, approvals, execution tracing, and MCP client support.
4. Agent runtime — role-aware coordinator and bounded specialist delegation are implemented; multi-provider routing is being integrated and validated; full DAG scheduling, persistent memory and shared artifacts remain in progress.
5. Dashboard and Windows packaging.

The desktop/browser POC is a trusted-local development prototype, not a hardened multi-tenant or hostile-code execution boundary. Review [SECURITY.md](SECURITY.md) before using it.

## Chosen project decisions

- **Main project license:** Apache-2.0.
- **Initial desktop backend:** Docker containers.
- **Code donor:** [Free-Grok-Bot](https://github.com/joshuazwoody-glitch/Free-Grok-Bot), subject to its MIT license and preservation of all required notices for any imported code.
- **Backend direction:** TypeScript/Node.js; the first desktop manager is dependency-light and uses the Docker CLI through argument arrays (never a host shell).
- **Desktop:** Debian + XFCE + Xvfb + x11vnc + noVNC + Chromium.

## Desktop POC

See [the desktop runtime](runtimes/docker-desktop/), [the manager API](apps/desktop-manager/), and the [POC runbook](docs/POC_ACCEPTANCE.md). The desktop tools support create/list/start/stop/delete, agent-scoped screenshots and click/type/key actions through the registry. Browser tools expose tabs, DOM inspection and screenshots; navigation/click/fill are opt-in and approval-gated.

## Model providers

GrokBot has an optional multi-provider router for OpenAI, Anthropic, Google Gemini, xAI, OpenRouter, Groq, Cerebras, NVIDIA NIM, Mistral and local Ollama. Configure model IDs and explicit context/tool/vision/streaming metadata with `GROKBOT_PROVIDER_CONFIG`, select a default with `GROKBOT_DEFAULT_MODEL`, and optionally set compatible failover models with `GROKBOT_FALLBACK_MODELS`. API keys are read from provider-specific environment variables and are not accepted in the JSON provider configuration or returned by provider-list APIs. Ollama uses loopback HTTP by default and requires no cloud key. See [provider configuration](docs/PROVIDERS.md). Provider routing and host integration are under CI validation; do not assume a provider/model capability unless its metadata is configured.

## Connected dashboard

Start the runtime host with `npm run host:start` after setting `GROKBOT_RUNTIME_TOKEN` in `.env`, then open `http://127.0.0.1:8891/dashboard`. The dashboard is served by the same loopback runtime host as the management API. Enter the runtime bearer token in the connection panel; it is kept in the current tab's session storage and is not embedded in the page. The dashboard uses a strict same-origin Content Security Policy. All agent, task, provider, MCP, approval, tool and workspace operations call authenticated runtime-host endpoints. Filesystem and terminal actions are invoked through the agent's assigned tools in the central registry, not through a raw filesystem or shell route. The dashboard can create agents, run turns, open an agent-owned noVNC viewer, manage model selection and health, inspect tasks/artifacts, assign/revoke tools, manage MCP servers and resolve approvals. It is a local control panel, not a remote multi-user UI.

## Architecture and engineering records

- [Architecture](docs/ARCHITECTURE.md)
- [Repository and donor audit](docs/REPO_AUDIT.md)
- [Technology decisions](docs/TECH_STACK.md)
- [Universal tool system](docs/TOOL_SYSTEM.md) — initial registry package is implemented; full adapters, persistence and dashboard remain in progress.
- [MCP integration plan](docs/MCP.md)
- [Security model](docs/SECURITY.md)
- [Roadmap](docs/ROADMAP.md)
- [Decision records](docs/decisions/)

## Windows 11 setup

The repository includes PowerShell 5.1+ setup scripts and double-click launchers:
- `install.bat` checks/installs Node.js LTS and Docker Desktop through `winget` when needed, creates separate local bearer tokens in `.env`, installs dependencies, runs desktop-manager tests and builds the Linux desktop image.
- `start.bat` starts the loopback-only desktop manager and runtime host, restores persisted agent desktops and opens the dashboard at `http://127.0.0.1:8891/dashboard`.
- `stop.bat` stops managed desktops and both local services while preserving each desktop's persistent home volume.
- `status.bat` checks authenticated local services and Docker Engine without printing tokens.
- `update.bat` performs a fast-forward-only update. It refuses to overwrite a dirty Git worktree.

Docker Desktop must be running with its Linux-container backend (normally WSL 2). Keep the generated `.env` private. The Windows GitHub Actions job checks PowerShell parsing and runs the Node test suites on a Windows runner; it does not replace interactive validation on a user's Windows 11 machine. Do not expose either local service or the noVNC viewer to a LAN/public network.

## Development

Requirements for the desktop POC: Node.js >=22.22.3 and Docker with a working Linux-container backend. In the repository root, copy .env.example to .env and replace both the desktop and runtime-host placeholder bearer tokens with separate randomly generated secrets. Set GROKBOT_ALLOWED_ORIGINS only to exact dashboard origins you control. GROKBOT_BROWSER_ALLOWED_HOSTS is empty by default; add exact public hostnames only when the agent needs browser access.

```powershell
npm run desktop:test
npm run desktop:build
npm run desktop:manager
```

The manager binds to `127.0.0.1` by default. Every management API route except `/health` requires a bearer token. The noVNC viewer is published only on a loopback host port. Agent-specific screenshot and input routes additionally require an X-GrokBot-Agent header matching the desktop owner. Do not expose the manager or viewer to a LAN/public network.

## License

Original project material is licensed under Apache-2.0; see [LICENSE](LICENSE). Third-party and imported components retain their own license terms. Any code imported from Free-Grok-Bot must retain the applicable MIT copyright and permission notices.


## Current testing handoff (2027-01-01)

The current feature branch has a connected runtime dashboard, SQLite-backed agent/task persistence, multi-provider routing, MCP supervision, desktop tools, worker leases/fencing, durable messaging, DAG scheduling, artifact ownership, and offline plus Docker-volume backup/restore paths. Consult [development status](docs/DEVELOPMENT_STATUS.md), [test evidence](docs/TEST_RESULTS.md), and the [Windows 11 testing checklist](WINDOWS_TESTING_CHECKLIST.md) for the current boundary and exact operator steps.

**Important security boundary:** this remains a trusted-local, single-user testing build. The desktop viewer/CDP path does not yet have a per-viewer authenticated gateway; Chromium currently uses `--no-sandbox`; Docker containers share the host kernel; and browser/terminal outbound traffic is mediated by a default-deny per-desktop egress proxy with real-Docker CI coverage. Do not expose the manager, dashboard, viewer, or CDP to LAN/public networks. Physical Windows 11 acceptance has not yet been performed. CI results are not a substitute for testing on the target laptop.


### Egress and multi-agent acceptance clarification

The current Docker backend uses an internal-only per-desktop network and a default-deny egress proxy with per-agent allowlists. Real-Docker CI covers IPv4/IPv6 direct-route and metadata bypass rejection, private-address rejection, cross-agent proxy denial, proxy-stop fail-closed behavior, and allowlisted HTTPS/port enforcement. Real-Docker CI also exercises a coordinator with three separate specialist processes/desktops, durable messages, dependencies, artifacts, final assembly and safe manual-review recovery after a worker crash (using deterministic local model fixtures). See [TEST_RESULTS.md](docs/TEST_RESULTS.md) for evidence and limitations.


## Verified final checkpoint

The Windows installer now runs a host preflight for Windows 11 build, disk space, HTTPS connectivity, WSL state, virtualization reporting and default-port conflicts; it requests UAC for supported WSL installation when needed, verifies Linux Docker Engine, and builds the desktop image. It does not change firmware settings or reboot automatically. Source and installer commit `5ed291ccab795172cde8370ae66fc56bd0c502dc` passed full workflow [53206737297](https://github.com/joshuazwoody-glitch/official-grokbot-V3.5.5/actions/runs/53206737297) on rerun attempt 2, all five jobs. Physical Windows 11 acceptance remains the next step; follow [WINDOWS_TESTING_CHECKLIST.md](WINDOWS_TESTING_CHECKLIST.md).


## Latest installer and CI checkpoint

Commit `5ed291ccab795172cde8370ae66fc56bd0c502dc` passed workflow [53206737297](https://github.com/joshuazwoody-glitch/official-grokbot-V3.5.5/actions/runs/53206737297), rerun attempt 2, all five jobs. The Windows installer now performs prerequisite preflight and WSL/Docker verification. See the updated Windows checklist. Physical laptop acceptance remains outstanding.
