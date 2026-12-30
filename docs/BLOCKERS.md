# Blockers

No confirmed implementation blocker currently requires owner input. The JSONL persistence adapter is local/single-process; SQLite migration, multi-process coordination and retention are planned.

## Verification and environment limitations

- The latest complete run is [GitHub Actions 52818373561](https://github.com/joshuazwoody-glitch/official-grokbot-V3.5.5/actions/runs/52818373561), commit 905154c1fc3180b5d8610ccb1cb70e77074fd987: desktop manager, registry, agent runtime, runtime host, MCP, Docker build and expanded desktop/browser smoke all passed. This includes the model-to-workspace filesystem integration test.
- Earlier failed CI runs exposed incorrect test assertions and a key-combination validation bug. Those were fixed and the latest complete run passed.
- A local clone attempt in this session failed before project code ran because the execution environment could not resolve github.com. GitHub Actions successfully checked out and built the repository, so this is a limitation of the current tool environment rather than a repository blocker.
- Actual interactive browser viewing, two-desktop persistence/isolation and Windows 11 host testing have not been performed on the user's PC. Filesystem operations have been validated in GitHub's Linux Docker runner, not on the target Windows host.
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

- Search-budget hardening and the in-container content-search smoke are in commit cb67008fd52cbfc314353ab44307d6fb3eb41272; run 52819435952 is the current verification candidate. Do not claim this incremental search hardening is verified until that run completes.
