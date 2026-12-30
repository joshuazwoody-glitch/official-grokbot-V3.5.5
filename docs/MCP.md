# Model Context Protocol (MCP)

Research baseline checked 2026-12-30: the official documentation currently serves a specification revision dated 2026-07-28. MCP uses JSON-RPC and separates its data layer from transports. The standard transports described are stdio and Streamable HTTP. Servers may expose tools, resources and prompts; the host manages a client connection per server.

Official references:
- Specification overview: https://modelcontextprotocol.io/specification/2026-07-28/basic
- Transports: https://modelcontextprotocol.io/specification/2026-07-28/basic/transports
- Architecture: https://modelcontextprotocol.io/docs/2026-07-28/learn/architecture
- Tools: https://modelcontextprotocol.io/specification/2026-07-28/server/tools
- Authorization: https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization
- Changelog: https://modelcontextprotocol.io/specification/2026-07-28/changelog

## Integration design

Use the official TypeScript SDK as client. Create a client supervisor per configured server and agent authorization context. Map discovered tools into the central registry with namespaced IDs such as mcp.server-id.tool-name. Preserve upstream schemas/metadata but wrap them in GrokBot permission, timeout, output and approval policies.

Support:
- Local stdio server launched only from user-reviewed executable + fixed args, with allowlisted environment and working directory.
- Remote Streamable HTTP with validated URLs, TLS, Origin controls and supported authentication.
- Tool discovery/invocation; resource/template discovery and reading; prompt listing/retrieval where supported.
- Health checks, recovery, schema re-discovery, per-agent assignment and permission overrides.
- Progress/cancellation metadata where supported by SDK/server.

## Current-spec warning

The 2026-07-28 revision changes Streamable HTTP compared with older examples: protocol-level sessions and Mcp-Session-Id are removed; initialize/notifications/initialized handshake is removed; requests carry protocol version and client capability metadata in _meta. Do not copy stale examples. Pin the official SDK version and test its behavior against the chosen revision.

The current overview says HTTP authorization is optional at protocol level; when implemented, HTTP transports SHOULD follow the framework. Stdio transports SHOULD obtain credentials from environment rather than that HTTP authorization flow. Never pass credentials to model prompts.

## Trust model

No MCP server is trusted by default. Installation and per-agent assignment require user action. Record publisher/source, transport, command/URL, pinned version/revision, schema digest, permissions, health and errors. For stdio, command and args are configuration, not model input. For remote servers, validate DNS/IP and Origin to reduce SSRF/DNS-rebinding risk; block loopback/private/link-local destinations unless an explicit trusted local-server setting allows them. Revalidate redirects and resolved addresses.

Restrict untrusted local servers' filesystem/network/process access. Set timeouts/output limits. Review permission/schema changes after discovery updates.

## Dashboard

Future Tools > MCP screen manages install/remove, transport, command/URL, auth, test connection, discovered tools/resources/prompts, health, logs, permissions and agent assignments. Credentials are write-only after saving.
