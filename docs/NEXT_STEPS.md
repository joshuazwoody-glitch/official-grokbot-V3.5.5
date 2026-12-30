# Next steps

1. Wait for current GitHub Actions run 52785769133 to complete; inspect job steps/logs and fix any actual failures.
2. Run npm run desktop:build on a Docker-capable host and verify noVNC connects.
3. Test two-agent creation, screenshot/input ownership checks, home persistence, manager restart and independent deletion.
4. Add Playwright browser automation and safe isolated terminal tools.
5. Implement registry engine: descriptors, JSON Schema validation, agent assignment, permissions, approvals, audit, bounded output, cancellation and idempotency.
6. Implement MCP with official TypeScript SDK; test stdio and Streamable HTTP independently against current spec.
7. Adapt reviewed donor components incrementally; preserve MIT attribution.
