# Test results

Last updated: 2026-12-30.

| Test | Status | Evidence |
|---|---|---|
| Repository bootstrap | PASS | README commit 75d0c31f75dd6bc04f24c908b64d217364501afd created on main |
| Feature branch | PASS | phase-0-docs-desktop-poc exists |
| Donor license review | PASS | Free-Grok-Bot LICENSE and THIRD_PARTY_NOTICES inspected |
| Desktop manager CI tests — run 52786873326 | FAIL | Node v22.24.0: 8/10 passed. Two assertions incorrectly treated the in-container named-volume destination as a host mount and expected executable basename `import` instead of `/usr/bin/import`. |
| Desktop manager CI tests — run 52787166183 | FAIL | Node v22.24.0: 7/10 passed. The two assertion failures remained because their correction had not yet been included in that run; a third failure exposed the over-escaped key-combination validator rejecting `ctrl+l`. |
| Follow-up corrections | COMMITTED, NOT YET VERIFIED | Tests now check named-volume semantics and the exact screenshot path; key combinations are split and each token validated independently. |
| Universal tool registry CI tests | NOT RUN | Skipped because the desktop manager test step failed first |
| Docker image CI build | NOT RUN | Skipped because the desktop manager test step failed first |
| Local Docker image build | NOT RUN | No local Docker daemon used in this session |
| Live desktop/noVNC | NOT RUN | Requires browser on Docker host |
| Two-desktop isolation/persistence | NOT RUN | Requires Docker host |
| Windows smoke test | NOT RUN | Requires target Windows environment |

A fresh CI run must verify the follow-up corrections. A failed/cancelled run is never described as passing.
