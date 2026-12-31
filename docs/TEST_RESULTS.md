# Test results

Last updated: 2026-12-31.

## Stage 1 SQLite infrastructure

- Initial source commit: `a794fdc93e9affb37c3ce26dada517f3867f70e2`.
- Initial CI: [53001346830](https://github.com/joshuazwoody-glitch/official-grokbot-V3.5.5/actions/runs/53001346830) — Linux and Windows both failed in the new migration rollback test. The issue was that the test expected the migration metadata table to survive a transaction that intentionally rolled back its creation.
- Fix: initialize the migration metadata table before beginning the transaction that applies schema migrations. The schema migration and its applied-checksum record remain atomic.
- Corrected commit CI is pending. No Stage 1 test pass is claimed yet.

## Latest complete workflow

[GitHub Actions run 52994453185](https://github.com/joshuazwoody-glitch/official-grokbot-V3.5.5/actions/runs/52994453185)

- Commit: `621905c7e7e8c9205bf24ae486572a72c84a4904`
- Branch: `phase-0-docs-desktop-poc`
- Workflow: `Desktop POC`
- Event: push
- Overall conclusion: **success**
- Linux job `desktop-manager-tests`: **success**
- Windows job `windows-runtime-tests`: **success**

### Linux job steps

- Dependency installation: PASS.
- Desktop manager tests: PASS.
- Universal tool registry tests: PASS.
- Agent runtime unit tests: PASS.
- Agent system integration tests: PASS.
- Runtime host tests: PASS.
- MCP supervisor tests: PASS.
- Docker desktop image build: PASS.
- Live X11/noVNC container smoke test: PASS.

### Windows job steps

- PowerShell syntax and launcher validation: PASS.
- Workspace dependency installation: PASS.
- Desktop manager tests: PASS.
- Universal tool registry tests: PASS.
- Agent runtime unit tests: PASS.
- Agent system integration tests: PASS.
- Runtime host tests: PASS.
- MCP supervisor tests: PASS.

The workflow job summaries confirm all listed steps succeeded. This record does not invent per-suite test counts; consult the linked run logs for individual test totals.

## Previous checkpoint

[GitHub Actions run 52993592120](https://github.com/joshuazwoody-glitch/official-grokbot-V3.5.5/actions/runs/52993592120) on commit `55ffd96ce98f32244fce7b68cadacc565c409b54` also passed the Linux desktop image build and live noVNC smoke, along with the software suites.

## Acceptance not yet demonstrated

| Test | Status | Why |
|---|---|---|
| Interactive browser viewing on target Windows 11 host | NOT RUN | Requires live testing on the user's computer |
| Desktop takeover and real agent interaction on target host | NOT RUN | Not covered by GitHub-hosted CI |
| Two-desktop isolation and persistent home-volume recovery on target host | NOT RUN | Requires multi-desktop host acceptance |
| Clean Windows 11 install/start/stop/update with Docker Desktop | NOT RUN | Windows CI validates scripts and Node suites, not the target machine's Docker Desktop workflow |
| Live provider credential and vendor model checks | NOT RUN | Provider protocol tests use stub HTTP responses; credentials and vendor availability are not validated |
| Full browser E2E of dashboard workflows | NOT RUN | Host/API and static/CSP tests do not substitute for end-to-end browser testing |

## Verification history

Earlier successful runs include:
- [52788142987](https://github.com/joshuazwoody-glitch/official-grokbot-V3.5.5/actions/runs/52788142987): initial desktop manager/tool registry tests, Docker image build and noVNC smoke.
- [52818373561](https://github.com/joshuazwoody-glitch/official-grokbot-V3.5.5/actions/runs/52818373561): agent runtime, filesystem registry integration, Docker build and browser/container smoke.
- [52986463525](https://github.com/joshuazwoody-glitch/official-grokbot-V3.5.5/actions/runs/52986463525): six software test groups, Docker image build and desktop/noVNC/terminal smoke.

Historical pending entries from earlier checkpoints are superseded by the latest workflow above. Preserve the distinction between automated CI and target-host acceptance.
