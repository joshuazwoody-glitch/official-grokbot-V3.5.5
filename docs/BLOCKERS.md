# Blockers

No confirmed implementation blocker currently requires owner input. The JSONL persistence adapter is local/single-process; SQLite migration, multi-process coordination and retention are planned.

## Verification and environment limitations

- The latest successful run is [GitHub Actions 52788142987](https://github.com/joshuazwoody-glitch/official-grokbot-V3.5.5/actions/runs/52788142987): 10/10 desktop manager tests, 15/15 registry tests, Docker image build, and the loopback noVNC/X11 container smoke check all passed.
- Earlier failed CI runs exposed incorrect test assertions and a key-combination validation bug. Those were fixed and the latest complete run passed.
- A local clone attempt in this session failed before project code ran because the execution environment could not resolve github.com. GitHub Actions successfully checked out and built the repository, so this is a limitation of the current tool environment rather than a repository blocker.
- Actual interactive browser viewing, two-desktop persistence/isolation and Windows 11 host testing have not been performed on the user's PC.
- Chromium CDP is published only on host loopback but has no separate authentication proxy; it assumes a trusted single-user host. Chromium currently uses --no-sandbox inside the trusted-local POC container. Do not expose it to LAN/shared users or hostile workloads.
- Browser navigation defaults to disabled. Exact hostname allowlisting and DNS/private-address checks are implemented, but DNS pinning and network-level egress enforcement are still required before untrusted browsing.
- Container-only isolation is approved for trusted local development only. Hostile-code and public multi-tenant use require a stronger VM boundary and a viewer authentication proxy.

## Escalation template

### CHATGPT HELP REQUEST
1. Problem:
2. Objective:
3. Project context:
4. What was tried:
5. Evidence:
6. Environment:
7. Research:
8. Your diagnosis:
9. Possible solutions and tradeoffs:
10. Exact question:

Keep blocked work documented while continuing independent tasks. Do not escalate a missing local Docker daemon or a cancelled CI run as if it were a code failure.
