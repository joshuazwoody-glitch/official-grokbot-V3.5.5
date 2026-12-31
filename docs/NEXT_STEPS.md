# Next steps

The current code and latest CI were rechecked on 2026-12-31. The provider router, connected dashboard, bounded coordinator delegation, terminal adapter and Windows launch scripts already exist; do not restart those tasks as if they were missing.

## Highest-priority next milestone: transactional persistence

1. Inspect the existing `createFileAgentStore` and tool execution store contracts, all call sites, data formats and concurrency assumptions.
2. Add a versioned SQLite-backed implementation behind the existing agent/task store interface. First verify the supported Node.js runtime and select an approach that does not introduce a brittle native build requirement on Windows.
3. Add schema migrations and transactional operations for agent configuration, task lifecycle, parent/child links, dependencies, events and model usage. Preserve existing records through an explicit import/migration path; never silently discard or overwrite user data.
4. Add tests for migration from existing file-backed records, concurrent updates, crash-safe commits, task/event consistency, corruption handling, backup/restore, and cross-agent authorization.
5. Keep the file-backed adapter available as a compatibility/test adapter until the SQLite implementation has passed the complete test suite and migration acceptance checks.
6. Update the architecture, security, Windows installation and recovery documentation. Run all six software suites and the Linux Docker/noVNC smoke; then verify Windows CI.

## Follow-on milestones

7. Build a durable scheduler/lease layer and general DAG execution on top of transactional task state. Enforce cycle checks, dependency state transitions, cancellation propagation, bounded concurrency, retry safety and restart recovery.
8. Add structured worker-to-coordinator messages and explicitly authorized artifact exchange. Keep artifacts scoped by agent/task, verify integrity, and never expose arbitrary filesystem paths to model callers.
9. Add stronger security and reliability controls: filesystem symlink/race regressions, disk quotas, terminal network egress policy, CDP authentication boundary, retention and backup/restore drills.
10. Run target-host acceptance on Windows 11 with Docker Desktop: clean install, start/stop/status/update, two independent desktops, persistence after restart, live noVNC viewing/takeover and real agent interaction.

## Verification boundaries

- Latest verified commit: `621905c7e7e8c9205bf24ae486572a72c84a4904`.
- Latest full CI: [52994453185](https://github.com/joshuazwoody-glitch/official-grokbot-V3.5.5/actions/runs/52994453185), successful on Linux and Windows runners.
- CI does not establish live provider credentials, browser E2E, or interactive operation on the user's Windows 11 host.
- PR #1 must remain draft and unmerged without explicit owner authorization.
