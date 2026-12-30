# Next steps

1. Run npm run desktop:test; fix any failures and update TEST_RESULTS.md.
2. Run npm run desktop:build on a Docker-capable host.
3. Start manager with random local token and test create/view/stop/start/delete.
4. Verify two-agent resource isolation and persistence after manager restart.
5. Add screenshot/input adapters behind central registry.
6. Implement registry engine: descriptors, JSON Schema validation, agent assignment, permissions, approvals, audit, bounded output, cancellation and idempotency.
7. Implement MCP with official TypeScript SDK; test stdio and Streamable HTTP independently against current spec.
8. Adapt reviewed donor components incrementally; preserve MIT attribution.
