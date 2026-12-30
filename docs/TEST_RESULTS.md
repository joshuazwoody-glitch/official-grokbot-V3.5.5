# Test results

Last updated: 2026-12-30.

| Test | Status | Evidence |
|---|---|---|
| Repository bootstrap | PASS | README commit 75d0c31f75dd6bc04f24c908b64d217364501afd created on main |
| Feature branch | PASS | phase-0-docs-desktop-poc exists |
| Donor license review | PASS | Free-Grok-Bot LICENSE and THIRD_PARTY_NOTICES inspected |
| Desktop manager CI tests | FAIL (test assertions corrected in follow-up) | Run 52786873326 on Node v22.24.0: 8/10 passed. Failures were assertions that misidentified the container named-volume destination as a host mount and expected executable name `import` instead of `/usr/bin/import`. No manager runtime exception occurred. |
| Universal tool registry CI tests | NOT RUN | Skipped because desktop manager test step failed first |
| Docker image CI build | NOT RUN | Skipped because desktop manager test step failed first |
| Local Docker image build | NOT RUN | No local Docker daemon used in this session |
| Live desktop/noVNC | NOT RUN | Requires browser on Docker host |
| Two-desktop isolation/persistence | NOT RUN | Requires Docker host |
| Windows smoke test | NOT RUN | Requires target Windows environment |

The two incorrect assertions have been updated to test the actual named-volume/no-bind-mount boundary and exact screenshot command path. A fresh CI run is needed to verify those corrections. A failed CI run is never described as passing.
