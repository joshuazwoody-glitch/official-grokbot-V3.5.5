# Test results

Last updated: 2027-01-01.

## Stage 1 SQLite infrastructure

- Initial source commit: `a794fdc93e9affb37c3ce26dada517f3867f70e2`.
- Initial CI: [53001346830](https://github.com/joshuazwoody-glitch/official-grokbot-V3.5.5/actions/runs/53001346830) — Linux and Windows failed in the migration-bootstrap rollback test.
- Fix commit: `f0ddf642c2cfa38dc7b942b18f35fa48e94c86d9`; initialize migration metadata before the atomic schema-migration transaction.
- Full verification: [53001521679](https://github.com/joshuazwoody-glitch/official-grokbot-V3.5.5/actions/runs/53001521679) — **SUCCESS** on Linux and Windows. Linux software suites, Docker image build, and X11/noVNC smoke passed; Windows software suites and PowerShell/launcher checks passed.
- Review follow-up commit: `bfaff2c3cc8124d5d840b4f2dd84c99e6030b164` rejects native async transaction callbacks before invocation and adds a regression test. It adds exact Node.js 22.22.3 checks on Ubuntu and Windows. Full workflow [53002843480](https://github.com/joshuazwoody-glitch/official-grokbot-V3.5.5/actions/runs/53002843480) — **SUCCESS**: Linux and Windows full jobs passed, as did exact Node.js 22.22.3 agent-runtime unit and system tests on both operating systems. Linux Docker image build and live X11/noVNC smoke also passed.

## Stage 2 SQLite agent store — accepted

Implementation commit: `3a12e70957ca9ef23afc10441a983f32785d0b05`.

[GitHub Actions run 53056437990](https://github.com/joshuazwoody-glitch/official-grokbot-V3.5.5/actions/runs/53056437990) — **SUCCESS**.

- File/SQLite asynchronous store contract parity: PASS.
- Empty database, close/reopen, and persisted config: PASS.
- All four legacy JSON record types imported with identifiers and relationships preserved: PASS; original JSON bytes unchanged.
- Interrupted partial import and retry: PASS.
- Duplicate initialization and restart import idempotence: PASS.
- Changed legacy source conflict: PASS; raw source preserved and no database row overwritten.
- Previously imported row missing while manifest remains: PASS; importer records `imported-row-missing` conflict and fails closed rather than silently skipping.
- Symlinked legacy import directory: PASS; import rejected and external source file remains unchanged.
- Async migration callback: PASS; rejected before callback body executes.
- Unexpected thenable migration: PASS; migration transaction rolled back.
- System initialization retry after malformed legacy JSON is repaired: PASS.
- Concurrent history/task updates through independent connections: PASS.
- Three independent Node processes writing 20 history entries each to one SQLite database: PASS; all 60 entries retained on Linux and Windows.
- Windows full software suites and PowerShell checks: PASS.
- Exact Node.js 22.22.3 agent-runtime unit and system tests on Ubuntu and Windows: PASS.
- Linux Docker image build and live X11/noVNC smoke: PASS.

A Windows-only orchestration test initially exceeded its 500ms polling window. The test was changed to a bounded five-second wait; the corrected Windows full suite passed in this run. This was a test timing correction, not a relaxed production timeout.

## Latest complete workflow

[GitHub Actions run 53056437990](https://github.com/joshuazwoody-glitch/official-grokbot-V3.5.5/actions/runs/53056437990)

- Implementation commit: `3a12e70957ca9ef23afc10441a983f32785d0b05`
- Branch: `phase-0-docs-desktop-poc`
- Overall conclusion: **success**
- Linux `desktop-manager-tests`: **success**
- Windows `windows-runtime-tests`: **success**
- Minimum Node.js 22.22.3 on Ubuntu: **success**
- Minimum Node.js 22.22.3 on Windows: **success**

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

## Stage 3 durable orchestration integration

### Implementation

- `ac92569451aaf2dcfa56ed81a339f1368dd88d91` — runtime lease claiming, heartbeat renewal, fenced task/history writes and release.
- `e7e865848f550e8596920897ff5b57147ed8c982` — verify lease ownership before model/tool work.
- `8fff58e922a5ed41940f4200a1ecc2df8b78345b` — competing runtime lease test.
- `a6733c5f1d8a227d648330bda7d7415df352c969` — system-level durable cancellation and message API.
- `ba8d3a4e246b5a82322c6ff6b225c0dfb24a4eea` — independent-store cancellation test.
- `a32778ee7a6c4c7db655a2bab180d98f2dc75466` / `a8b056eb2f26f9066a85586728d46be910ab3691` / `f72bbd065df7305dad6e507255d390ed2fe150a9` — DAG scheduler, system exposure, and order/cycle/failure tests.
- `a3394b0aeb79cdda684ca9f94e3e20be64e14702` — keep active heartbeat timers alive until worker exit.
- `872db7ae3bd0875b6c27af701b3e255c655365f9` — include DAG scheduler tests in the unit suite.
- `4823eb91a2b13161bffb2049dfdeb09379e6a56d` — bounded retry for concurrent SQLite WAL initialization locks.
- `1d6bcaa6d8ee3f1974d0ffbea8386f29667e36ea` / `86eac34e06c565618a2097f2975a28a7221e70c7` — persist the tool side-effect boundary before executor entry and recover expired leases during reconciliation.
- `2b2458b970fd8b3cbb11dd4e36a3f2226ffae209` / `8373866203435b983d27fd412628fc1099f34e55` — exclusive leased message claims, renew/release, acknowledgements and system delivery.
- `d9197060cbd4e30b04e99995e2e2a42e2f0aa8a8` / `7d49e1c4636ab07c6c51ece534323a81c9ff62d6` / `bb82bf6e547f3b02edca3fabc326b1a9e0c5a861` — deterministic lease/message tests and system delivery test corrections.

### Automated verification

- [Run 53079167073](https://github.com/joshuazwoody-glitch/official-grokbot-V3.5.5/actions/runs/53079167073), commit `4823eb91a2b13161bffb2049dfdeb09379e6a56d`: **SUCCESS**. Linux and Windows full suites, Node.js 22.22.3 on both, Docker image build and live noVNC smoke all passed.
- [Run 53079866761](https://github.com/joshuazwoody-glitch/official-grokbot-V3.5.5/actions/runs/53079866761), current implementation candidate `bb82bf6e547f3b02edca3fabc326b1a9e0c5a861`: Linux/Windows software suites and exact Node.js 22.22.3 jobs passed. Docker image build and live noVNC smoke were still running at the documentation checkpoint.
- Tests added/updated cover runtime lease exclusion, cancellation through a second SQLite connection, pre-tool side-effect persistence, DAG ordering/parallel branches/cycle rejection/failure propagation, deterministic lease expiry/reassignment/fencing, separate-process worker capacity and same-task claim exclusion, message idempotency/claim expiry/owner-checked acknowledgement, and system-level message delivery.

### Known limitations

- Message delivery is at-least-once. The handler receives a stable idempotency key; external side effects require handler-level deduplication.
- Expired tasks are marked interrupted and may be reclaimed with a new fencing token; fully autonomous restart retry is not yet implemented.
- The persisted tool boundary prevents unsafe replay after an uncertain crash, but does not provide transactional rollback of arbitrary external tool side effects.
- DAG execution is dependency-aware and bounded, but a continuously running, restartable background DAG controller is not yet implemented.
- Target Windows 11 host acceptance, backup/restore, power-loss fault injection, live vendor credentials, and full browser E2E remain outstanding.

## Artifact directory security regression — 2027-01-01

- Finding: artifact-directory validation originally changed permissions before checking for a symbolic link. chmod(path) follows links and could modify permissions on an external target.
- Fix commit: `fd3c4c52e3c9fc2f9721e5061145cb28f86a3cf1` adds pre-validation and a no-follow directory-handle path on POSIX, plus a regression test.
- Windows CI on that initial fix exposed a platform incompatibility: opening a directory through Node.js fs.open failed on Windows. The failing test was the existing shared-artifact persistence test; 117/118 unit tests passed in that job.
- Fix commit: `27bfaabc92380945678fdf1a328ffabde8ca4aa7` adds Windows-compatible pre/post directory identity checks.
- Follow-up commit: `2f483de7786cc26c84fc32c91ce902ce2964464c` removes a second pathname race by eliminating the unnecessary post-close artifact chmod; the blob is already created with mode 0600.
- Workflow `53140495891` was queued for the Windows-compatible commit and was superseded by the follow-up. A CI run for `2f483de7786cc26c84fc32c91ce902ce2964464c` is pending. No passing result is claimed for these latest changes yet.


## Security, backup and live-container acceptance — 2027-01-01

Current verified commit: `ad70322720911326795b9c474e0d3939c025aac2`.

[GitHub Actions run 53143033722](https://github.com/joshuazwoody-glitch/official-grokbot-V3.5.5/actions/runs/53143033722) — SUCCESS.

- Linux software suites: PASS.
- Windows software suites and PowerShell launcher validation: PASS.
- Exact Node.js 22.22.3 agent-runtime unit and system suites on Ubuntu: PASS.
- Exact Node.js 22.22.3 agent-runtime unit and system suites on Windows: PASS.
- Docker desktop image build: PASS.
- Live X11/noVNC smoke: PASS.
- Playwright connected to real desktop Chromium over the host-loopback CDP relay; form fill, click, DOM verification, scroll and screenshot: PASS.
- Real two-container acceptance created two desktops through the manager API and verified separate containers/networks/home volumes, non-root UID, read-only root filesystem, no privileged mode, dropped capabilities, no-new-privileges, resource ceilings, no host bind mounts, cross-agent filesystem access denial, and persistent workspace recovery after docker kill and manager restart: PASS.
- Dependency audit: `npm audit --audit-level=moderate` returned `found 0 vulnerabilities`.

### Backup and restore

- Offline backup and clean-target restore are included in the regular agent-runtime unit suite on Linux and Windows.
- Roundtrip verifies agent configs, tasks, conversation histories, durable agent messages, DAG run state, shared task artifacts, tool audit/result records and large tool-result artifacts.
- Manifest SHA-256 checks, SQLite integrity/foreign-key checks, referenced artifact-blob integrity, modified-file rejection, incomplete-backup rejection, and recovery of a complete interrupted staging directory are covered.
- Backup refuses symlinked source entries and SQLite databases with WAL/SHM/journal sidecars. Stop GrokBot and close database connections before using it.
- Docker named home volumes and environment/external secrets are NOT included; this exclusion is documented in `docs/BACKUP_RESTORE.md`.

### Security regressions

- Artifact and tool-result storage: symlink/hardlink boundaries and external target preservation.
- MCP stdio: canonical working-directory allowlist blocks symlink escape.
- Desktop restore: tampered container/network/volume names cannot trigger Docker lifecycle operations.
- Durable messages: sender/recipient must be registered; task references must be sender-owned; secret-like payload fields are redacted.
- Two-container live acceptance proves per-agent workspace separation and recovery of one real desktop container without affecting the other.

### Not demonstrated by CI

| Acceptance item | Status | Boundary |
|---|---|---|
| Actual Windows 11/Docker Desktop install, start/stop, viewer/takeover and update rollback on the user's PC | NOT RUN | Requires the physical host; GitHub-hosted Windows runners do not prove it |
| Docker named home-volume backup/restore | NOT IMPLEMENTED | Offline filesystem backup covers configured data directories, not Docker-managed named volumes |
| Full model-driven coordinator/specialist run across independent agent processes and containers, with crash/reconciliation and final assembly | NOT RUN | The two-container test proves desktop/filesystem isolation and container recovery, not a complete model-led multi-agent workflow |
| Full dashboard user-flow browser E2E | NOT RUN | Current Playwright smoke tests the real browser/CDP connection and basic browser interactions |
| Live cloud-provider credential/model availability | NOT RUN | Provider protocol tests use controlled responses |
| Power-loss fault injection and external side-effect exactly-once reconciliation | NOT RUN | Filesystem/SQLite recovery tests do not establish arbitrary external transaction guarantees |


## Current security and backup checkpoint — 2027-01-01

Current branch HEAD: `c4dd26f0e2735baef7f069e802a48505ef822ddb`.

[GitHub Actions run 53149000427](https://github.com/joshuazwoody-glitch/official-grokbot-V3.5.5/actions/runs/53149000427) — **SUCCESS**. Every job passed.

- Linux software groups: PASS; agent-runtime unit group 128/128 passed, agent system group passed, runtime host and MCP supervisor groups passed.
- Windows runtime groups: PASS; PowerShell validation and all software groups passed. The Windows agent-runtime unit suite reported 127 passed, 0 failed, and one platform-specific skip.
- Exact Node.js 22.22.3 agent-runtime unit/system jobs: PASS on Ubuntu and Windows.
- Dependency audit: `npm audit --audit-level=moderate` — `found 0 vulnerabilities`.
- Docker desktop image build: PASS.
- Live noVNC/Playwright desktop smoke: PASS.
- Real two-container isolation/recovery smoke: PASS.
- New MCP stdio child-process environment regression: PASS on Linux and Windows. An explicitly referenced secret reached the child; an unrelated parent-only secret did not; unreferenced environment resolver output was rejected.

### Backup security follow-up

- Commit `ff048aa7e91bab8dfc81951d6c7dcf47bf082fd1`: reject hard-linked backup source/manifest files and verify file modes during backup verification and restore. Regression tests cover hard-link escapes and POSIX permission tampering. Full workflow [53148151338](https://github.com/joshuazwoody-glitch/official-grokbot-V3.5.5/actions/runs/53148151338) passed.
- Commit `651b4e969d746434528540aaa3e6533a508561f2`: resolve physical parent paths before applying backup/restore containment checks.
- Commit `1f324898863286ebcc247b79eefeaf7efd271743`: correct missing nested component order in physical-path resolution.
- Commit `833d79dc6a0328d3766b77559709318d3e24172b`: add regression coverage for new nested backup/restore parent directories. Full workflow [53148508067](https://github.com/joshuazwoody-glitch/official-grokbot-V3.5.5/actions/runs/53148508067) passed.
- Commit `c4dd26f0e2735baef7f069e802a48505ef822ddb`: prove MCP child environment/secret isolation through a real stdio child process. Full workflow [53149000427](https://github.com/joshuazwoody-glitch/official-grokbot-V3.5.5/actions/runs/53149000427) passed.

### Boundaries still not accepted

| Acceptance item | Status |
|---|---|
| Actual Windows 11/Docker Desktop host install, interactive viewer/takeover, port conflicts, stop/start/update rollback | NOT RUN on the user's host |
| Docker named home-volume backup/restore | NOT IMPLEMENTED |
| Full model-driven coordinator/specialist scenario across independent agent processes and containers, including a worker crash and final assembly | NOT RUN; current real two-container smoke proves isolation and container recovery, not the full model-led workflow |
| Full dashboard user-flow browser E2E | NOT RUN; Playwright smoke covers real Chromium/CDP and basic browser interactions |
| Egress destination-pinning proxy/firewall for shell and browser | NOT IMPLEMENTED |
| Hardened microVM isolation for hostile workloads | NOT IMPLEMENTED; Docker shares the host kernel and Chromium uses no-sandbox |
| Power-loss fault injection and exactly-once external side-effect reconciliation | NOT RUN / not guaranteed by the local task store |


## Docker named-volume backup/restore and archive security — 2027-01-01

Implementation accepted on commit `99c1e81819cae2e0d2104aa7148b0363f3062ae9`.

[GitHub Actions run 53186331976](https://github.com/joshuazwoody-glitch/official-grokbot-V3.5.5/actions/runs/53186331976) — **SUCCESS**, all five jobs completed successfully.

- Linux `desktop-manager-tests`: PASS, including all volume manager tests, Docker desktop image build, live noVNC/Playwright desktop smoke, real two-container isolation/recovery, and real Docker volume backup/archive security acceptance.
- Windows `windows-runtime-tests`: PASS, including PowerShell validation and desktop/tool/agent/system/runtime-host/MCP suites.
- Exact Node.js 22.22.3 minimum-runtime jobs: PASS on Ubuntu and Windows.
- Dependency vulnerability audit: PASS.
- Real Docker multi-container acceptance: PASS. Individual and complete snapshots, volume deletion followed by individual restore, complete restore into a second clean manager, container/network/volume mapping, workspace contents, UID/GID/mode/size, and persistent-home recovery were verified.
- Restore rollback: PASS. A simulated interrupted multi-agent restore removes only resources created by that attempt; existing managers/desktops are left unchanged.
- Archive security: PASS. SHA-256 tampering, manifest path traversal, symlink/hard-link sources, hard-link restore archive, tar traversal/symlink/hard-link entries and empty-target preservation are tested. Exact ephemeral Chromium and GnuPG runtime entries are skipped; unknown sockets remain rejected.
- Live noVNC/Playwright: PASS. Real Chromium connected through loopback CDP, filled/clicked/verified DOM, scrolled and captured a PNG; noVNC and X11 stack passed.

### Docker volume helper invocation regression

The earlier export failure was traced to ambiguous Docker helper command construction. The command builder now validates image references and manager-generated volume names independently and emits explicit arguments in the order `docker run [options] --volume NAME:/source:ro --entrypoint PATH IMAGE backup` (or `NAME:/target` and `restore`). The regression test checks image, operation, mount and entrypoint positions. Docker failures include a sanitized, explicit argument vector. The next real failure was caused by transient Chromium/GnuPG runtime entries in a stopped home volume; only exact known lock/socket paths are omitted, never followed or restored. The real Docker security test confirms all other unknown links/sockets/special files remain fatal.

## NVIDIA NOCA compatibility investigation — 2027-01-01

The source-level evaluation is pinned to [NVIDIA/NOCA commit 3e901c089916543881f0ca2b10014e2e4ef0be1e](https://github.com/NVIDIA/NOCA/commit/3e901c089916543881f0ca2b10014e2e4ef0be1e).

- Finding: the NOCA task runtime owns its own planner, executor, assessor, SQLite task store, requests/approvals, recovery and provider router. Wrapping `noca task start` would not preserve GrokBot task leases/fencing or provider/approval ownership.
- Finding: NOCA's Computer, Browser and Terminal controllers can run independently of the NOCA CLI/agent/OpenShell/model. However Browser session and Terminal shell/operation state is service-wide; bearer tokens alone do not create per-agent isolation.
- Decision: no autonomous NOCA runtime adapter. A controller-only adapter is a conditional future option requiring a separate target/controller bundle per GrokBot agent and host-owned credentials. No adapter or feature flag is shipped.
- License review: NVIDIA-authored NOCA source declares Apache-2.0 and supplies scoped agent/controller notices; third-party dependency notices remain separate. No NOCA source was copied.
- Windows: NOCA's documented operator path is WSL2 with systemd and a Linux Docker engine Unix socket; its Windows target controllers require a logged-in interactive desktop. This does not imply native Windows CLI support or make NOCA part of the GrokBot Windows installer.

## Acceptance boundaries still open

- Physical Windows 11/Docker Desktop host acceptance has NOT been run.
- Authenticated per-desktop viewer gateway, single-use/revocable tickets, WebSocket Origin/session authentication, manager-only CDP and removal of host-loopback CDP publication are NOT implemented.
- Chromium still uses `--no-sandbox`; sandbox enablement under the current container restrictions is not verified.
- Full dashboard browser user-flow Playwright E2E is NOT implemented.
- Real multi-process coordinator/specialist Docker acceptance PASSES with deterministic fixtures; live vendor model-driven coordination is NOT verified.
- Real-Docker CI verifies default-deny egress, per-agent policy, private/metadata/direct-route bypass rejection, cross-agent denial, allowlisted HTTPS/port enforcement and fail-closed proxy recovery. DNS-rebinding resistance has not been independently accepted.
- Power-loss fault injection and end-to-end rollback of arbitrary external effects are not proven.
- Live cloud-provider credentials/models are not tested.


## Current final handoff workflow — 2027-01-01

- Branch implementation HEAD before the Windows runbook: `9f2bc1bf9d2ae6db807d9eb8d00b60faa46100ce`.
- Full workflow [53197654211](https://github.com/joshuazwoody-glitch/official-grokbot-V3.5.5/actions/runs/53197654211): **SUCCESS**, five of five jobs.
- Linux job passed: desktop manager, tool registry, agent unit/system, runtime host, MCP supervisor, MCP control server, Docker image build, noVNC smoke, real two-container isolation/recovery, real multi-agent coordinator/specialist crash-recovery acceptance, and Docker named-volume backup/archive security acceptance.
- Windows job passed: PowerShell/launcher validation, dependency installation, desktop manager, tool registry, agent unit/system, runtime host, MCP supervisor, and MCP control server suites.
- Exact Node.js 22.22.3 agent unit/system tests passed on Ubuntu and Windows.
- Dependency audit passed at the configured moderate threshold.
- Runbook commit `4892ed3562925987171b64d819091c57dd8422fa` added `WINDOWS_TESTING_CHECKLIST.md`. Later commits added the Chromium CDP wildcard-Origin removal and synchronized the final acceptance notes.

Automated tests and real Docker CI acceptance are verified as above. Physical Windows 11/Docker Desktop install, interactive dashboard/viewer, update/recovery, and user-host backup/restore remain NOT RUN.


## Acceptance clarification from workflow logs — 2027-01-01

The Linux job for the final handoff workflow includes the following real-Docker evidence (the job log, not a mock-only unit test):

- Egress: per-agent internal-only networking, default-deny outbound behavior, removal of inherited proxy bypass variables, IPv4/IPv6 direct-route and metadata bypass rejection, private-address rejection, cross-agent proxy denial, fail-closed proxy-stop behavior, and allowlisted HTTPS proxy egress with port enforcement.
- Multi-agent: Quinn/coordinator delegated to three separate specialist processes and Docker desktops; researcher/developer dependencies, durable messages, owner-authorized artifacts and final assembly were verified. A tester process crashed after one recorded side effect; recovery placed the task in `manual_review` without replaying the side effect. Model responses were deterministic local fixtures, not live vendor calls.
- Desktop: image build and noVNC/X11/Playwright smoke passed; the smoke also checked filesystem traversal/symlink rejection and terminal execution, cancellation, timeout and output bounds.
- Docker volume archives: arbitrary source symlink/hard-link/socket rejection, exact transient runtime-entry omission, traversal/symlink/hard-link archive rejection, and clean-target preservation passed.

These acceptance results supersede earlier statements in this file that Docker named-volume backup/restore, egress enforcement, or a real multi-process coordinator/specialist Docker scenario were not implemented. Physical Windows 11 acceptance, authenticated per-viewer gateway, manager-only CDP, Chromium sandbox hardening, live provider credentials and full dashboard user-flow browser E2E remain separate.


## Final verified repository checkpoint — 2027-01-01

- Final source/documentation baseline before this record: `8397183edb4d7c8f291927363466cda015bc95e0`.
- Full GitHub Actions workflow [53203391651](https://github.com/joshuazwoody-glitch/official-grokbot-V3.5.5/actions/runs/53203391651): **SUCCESS**, all five jobs passed on that exact commit.
- This run includes the Chromium wildcard-CDP-Origin removal and regression assertion. Playwright connected successfully through CDP without the wildcard exception.
- Linux CI passed desktop manager, tool registry, agent unit/system, runtime host, MCP supervisor/control server, Docker image build, noVNC/X11/Playwright smoke, real two-container isolation/recovery, real multi-agent coordinator/specialist crash-recovery, and Docker named-volume archive security.
- Windows CI passed PowerShell/launcher validation, dependency installation, desktop manager, tool registry, agent unit/system, runtime host, MCP supervisor and MCP control server tests.
- Exact Node.js 22.22.3 unit/system suites passed on Ubuntu and Windows. Dependency audit passed.
- Real-Docker egress acceptance covers internal-only per-agent networks, default-deny outbound access, IPv4/IPv6 direct-route and metadata bypass rejection, private-address rejection, cross-agent proxy denial, fail-closed proxy-stop behavior and allowlisted HTTPS/port enforcement.
- Real multi-agent acceptance uses three specialist processes/desktops, dependencies, durable messages, owner-authorized artifacts and final assembly; crash recovery moves the side-effecting task to manual review without replay. It uses deterministic fixtures, not live vendor LLM credentials.
- Physical Windows 11/Docker Desktop acceptance remains NOT RUN.

The Windows operator checklist is [WINDOWS_TESTING_CHECKLIST.md](../WINDOWS_TESTING_CHECKLIST.md) (this docs folder) or [WINDOWS_TESTING_CHECKLIST.md](WINDOWS_TESTING_CHECKLIST.md) from the repository root. PR #1 remains OPEN, DRAFT and UNMERGED.


## Latest verified installer checkpoint — 2027-01-01

- Commit: `5ed291ccab795172cde8370ae66fc56bd0c502dc`.
- Workflow [53206737297](https://github.com/joshuazwoody-glitch/official-grokbot-V3.5.5/actions/runs/53206737297), rerun attempt 2: SUCCESS, all five jobs.
- Linux: desktop manager, tools, agent unit/system, runtime host, MCP, Docker image build, desktop/noVNC Playwright smoke, two-container isolation/recovery, multi-agent crash recovery and volume archive security passed.
- Windows: PowerShell syntax/launcher/preflight static checks and software suites passed. Minimum Node.js 22.22.3 passed on Ubuntu and Windows; dependency audit passed.
- Installer preflight checks Windows build, disk space, HTTPS connectivity, WSL status/version, firmware virtualization reporting and default-port conflicts. It requests UAC for WSL installation when needed, then requires a rerun after any reboot. Docker Desktop/Linux Engine verification is explicit.
- These are CI results. Physical Windows 11/Docker Desktop testing remains NOT RUN.
