# GrokBot

An open-source, local-first multi-agent desktop automation platform. GrokBot is designed around isolated agent workspaces, a permissioned universal tool system, multiple model providers, and human-visible execution.

> Independent community project. Not affiliated with or endorsed by xAI or any provider referenced by the project.

## Project status

The repository is being bootstrapped. The initial engineering sequence is:

1. Phase 0 — repository audit, architecture, security model, and implementation decisions.
2. Desktop POC — a local Docker-managed Linux GUI desktop with browser viewing through noVNC.
3. Universal tool runtime — registry, schema validation, permissions, approvals, execution tracing, and MCP client support.
4. Agent runtime — Quinn coordinator, specialist agents, provider routing, persistent task graph, and memory.
5. Dashboard and Windows packaging.

The first desktop POC is a development prototype, not a hardened multi-tenant or hostile-code execution boundary. Review [SECURITY.md](SECURITY.md) before using it.

## Chosen project decisions

- **Main project license:** Apache-2.0.
- **Initial desktop backend:** Docker containers.
- **Code donor:** [Free-Grok-Bot](https://github.com/joshuazwoody-glitch/Free-Grok-Bot), subject to its MIT license and preservation of all required notices for any imported code.
- **Backend direction:** TypeScript/Node.js; the first desktop manager is dependency-light and uses the Docker CLI through argument arrays (never a host shell).
- **Desktop:** Debian + XFCE + Xvfb + x11vnc + noVNC + Chromium.

## Desktop POC

See [the desktop runtime](runtimes/docker-desktop/), [the manager API](apps/desktop-manager/), and the [POC runbook](docs/POC_ACCEPTANCE.md).

## Architecture and engineering records

- [Architecture](docs/ARCHITECTURE.md)
- [Repository and donor audit](docs/REPO_AUDIT.md)
- [Technology decisions](docs/TECH_STACK.md)
- [Universal tool system](docs/TOOL_SYSTEM.md)
- [MCP integration plan](docs/MCP.md)
- [Security model](docs/SECURITY.md)
- [Roadmap](docs/ROADMAP.md)
- [Decision records](docs/decisions/)

## Development

Requirements for the desktop POC: Node.js 22+, Docker Engine/Desktop with a working Linux-container backend, and PowerShell 7 or Windows PowerShell for the helper scripts.

```powershell
npm run desktop:test
npm run desktop:build
$env:GROKBOT_DESKTOP_TOKEN = 'use-a-random-secret-at-least-32-characters'
npm run desktop:manager
```

The manager binds to `127.0.0.1` by default. Every management API route except `/health` requires a bearer token. The viewer is only published on a loopback host port.

## License

Original project material is licensed under Apache-2.0; see [LICENSE](LICENSE). Third-party and imported components retain their own license terms. Any code imported from Free-Grok-Bot must retain the applicable MIT copyright and permission notices.
