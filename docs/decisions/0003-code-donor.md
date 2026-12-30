# ADR 0003: Code donor

- Status: Accepted
- Date: 2026-12-30

Use Free-Grok-Bot selectively for agent loop, provider, memory, tool adapter and existing security/test patterns. No wholesale fork. MIT notice must be retained for imported code. Its current Docker Sandbox component is shell-only; its graphical desktop still uses Orgo, so GrokBot builds a separate local GUI runtime.
