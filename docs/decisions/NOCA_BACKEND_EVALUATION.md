# NVIDIA NOCA / OpenShell Backend Evaluation

**Evaluation date:** 2027-01-01  
**Current upstream framing:** The NOCA README describes the project as an experimental research toolkit for studying computer-use agents across desktop applications, browsers and terminals.
**Decision:** No-go for embedding NOCA's autonomous task runtime as a GrokBot execution backend. Conditional future go for a controller-only backend with a dedicated controller bundle and target environment per GrokBot agent.  
**Implementation status:** No NOCA adapter is implemented by this decision. GrokBot's existing Docker desktop backend remains the only supported runtime backend.

## 1. Scope and source snapshot

This evaluation is based on the current public NOCA `main` source snapshot:

- Repository: [NVIDIA/NOCA](https://github.com/NVIDIA/NOCA)
- Inspected source commit: [`3e901c089916543881f0ca2b10014e2e4ef0be1e`](https://github.com/NVIDIA/NOCA/commit/3e901c089916543881f0ca2b10014e2e4ef0be1e)
- License reported by the repository: Apache-2.0.
- OpenShell public project/documentation: [NVIDIA/OpenShell](https://github.com/NVIDIA/OpenShell), [OpenShell Community source](https://github.com/NVIDIA/OpenShell-Community), [OpenShell installation](https://docs.nvidia.com/openshell/latest/about/installation/), and [support matrix](https://docs.nvidia.com/openshell/latest/about/support-matrix).

Primary NOCA source references pinned to the inspected commit:

- [README](https://github.com/NVIDIA/NOCA/blob/3e901c089916543881f0ca2b10014e2e4ef0be1e/README.md)
- [CLI architecture](https://github.com/NVIDIA/NOCA/blob/3e901c089916543881f0ca2b10014e2e4ef0be1e/docs/architecture.md)
- [Managed task protocol](https://github.com/NVIDIA/NOCA/blob/3e901c089916543881f0ca2b10014e2e4ef0be1e/docs/cli-protocol-spec.md)
- [CLI reference](https://github.com/NVIDIA/NOCA/blob/3e901c089916543881f0ca2b10014e2e4ef0be1e/docs/cli/README.md)
- [Agent architecture](https://github.com/NVIDIA/NOCA/blob/3e901c089916543881f0ca2b10014e2e4ef0be1e/agent/docs/architecture.md)
- [SQLite task store](https://github.com/NVIDIA/NOCA/blob/3e901c089916543881f0ca2b10014e2e4ef0be1e/agent/src/noca_agent/store.py)
- [Agent orchestrator](https://github.com/NVIDIA/NOCA/blob/3e901c089916543881f0ca2b10014e2e4ef0be1e/agent/src/noca_agent/orchestrator.py)
- [Credential delivery](https://github.com/NVIDIA/NOCA/blob/3e901c089916543881f0ca2b10014e2e4ef0be1e/agent/src/noca_agent/credentials.py)
- [Host-mediated transfer](https://github.com/NVIDIA/NOCA/blob/3e901c089916543881f0ca2b10014e2e4ef0be1e/agent/src/noca_agent/transfer.py)
- [Controller overview and requirements](https://github.com/NVIDIA/NOCA/blob/3e901c089916543881f0ca2b10014e2e4ef0be1e/controllers/README.md)
- [Operator and target requirements](https://github.com/NVIDIA/NOCA/blob/3e901c089916543881f0ca2b10014e2e/hosted_docs/docs/quickstart/requirements.mdx)
- [Credentials documentation](https://github.com/NVIDIA/NOCA/blob/3e901c089916543881f0ca2b10014e2e/hosted_docs/docs/docs/credentials.mdx)

The online operator handbook is versioned separately from the source tree and can change independently. This document records source-level behavior at the commit above and links to the current official docs for operational details.

## 2. What NOCA actually contains

NOCA is not only a controller API. It is an experimental computer-use toolkit made of three major layers:

1. **Go/Cobra operator CLI.** Creates and manages an OpenShell gateway, provisions or registers target machines, installs controller services, configures model routing, and launches/inspects tasks.
2. **Python agent runtime.** A Pydantic AI application that plans work, schedules executor steps, assesses evidence, handles approval/input requests, and persists task state.
3. **Target-side controllers.** Three independently launched HTTPS services on the machine whose desktop, browser, and shell are being controlled.

The agent sandbox and the target machine are distinct roles. In a managed NOCA flow, the agent runs in an OpenShell sandbox and calls the target computer/browser/terminal controllers over HTTPS. SSH is used separately by the trusted host for remote provisioning, validation, and file relay.

### 2.1 CLI capabilities

The current `noca` CLI includes:

- Gateway lifecycle and inspection: start, status, info, select, stop, destroy.
- Sandbox lifecycle and inspection: create, list, status, edit, link, unlink, destroy, logs.
- Target VM registration/provisioning: Multipass-created VMs, local targets, and SSH-accessible BYOVM targets.
- Controller service lifecycle: status, start, stop, restart, package install and credential refresh for target bundles.
- Model router operations: providers, route aliases, probes and router lifecycle.
- Task commands: start/resume, pause, stop, status, result, events, logs, inject, respond and approval decisions.
- Lite-mode direct service sessions and requests, where the caller/operator chooses the next controller request rather than delegating to NOCA's autonomous loop.

The CLI is an external process interface. It accepts command arguments and returns command output plus an exit status; task read commands return JSON snapshots. The current protocol document explicitly does not define a stdin-driven JSON bridge or a general streaming stdout event channel. An external system could poll the CLI, but that is not equivalent to an in-process backend API.

### 2.2 Agent runtime and task lifecycle

The native agent is organized around:

- A planner that proposes a typed plan.
- Profile-specific executors for computer, browser and terminal operations.
- An orchestrator that validates plans and dependencies, schedules steps, tracks requests and budgets, and controls task state.
- An assessor that evaluates the final result against task requirements and evidence.
- A SQLite-backed store for tasks, plans, step results, requests/responses, task events and usage, plus files for large artifacts/history.

The store schema includes task, step, request and event records. Writes are short SQLite transactions; model and tool calls run outside those transactions. The store uses an OS-level runner lock for a state directory, enforces revision checks, and marks work interrupted when the prior runner disappears. The current implementation uses `fcntl.flock` in the agent runtime, which is appropriate to its Linux sandbox runtime, not a native Windows task host.

The CLI's managed task flow launches a NOCA-owned runtime inside an OpenShell sandbox. The NOCA CLI also maintains local sandbox metadata and an active-task pointer. A sandbox supports one active managed task at a time. The NOCA docs state that each target VM can be linked to only one sandbox at a time.

**This creates a task-ownership conflict if used as GrokBot's backend.** NOCA's orchestrator and store would own a second task lifecycle, plan, event history, recovery process and approval state. GrokBot would no longer be the sole authority for its existing task IDs, lease owner, fencing, DAG state or final result.

### 2.3 Controllers: computer, browser and terminal

The controllers can run independently of the NOCA CLI, agent runtime, OpenShell and model providers. Each is a separate FastAPI service (or packaged native executable) on the target:

| Controller | Default HTTPS port | Function |
| --- | ---: | --- |
| Computer | 8000 | Desktop observation, screenshots, accessibility, pointer/keyboard input and state-bound actions. |
| Browser | 8001 | Chrome/Chromium automation through browser-use/CDP, navigation, page interaction, tabs, clipboard and download tracking. |
| Terminal | 8002 | Persistent Bash/PowerShell shell, async command operations, cancellation requests and text-file operations. |

The target runs the services in the account/session that owns the resources. Computer access needs the correct interactive desktop and native OS permissions. Browser requires Chrome/Chromium or a CDP endpoint. Terminal executes with the controller account's host permissions.

All controller connections use HTTPS, a server certificate and a bearer token, and a trusted CA at the client. The client must validate the target certificate and check both HTTP status and the controller-specific response payload. A successful HTTP status alone is not proof that an action succeeded.

#### Per-agent isolation limitation

The controller processes are stateful, and their authorization models differ:

- Computer tokens can establish a principal and restrict operation scopes. Saved observations/roots are bound to that principal and the controller instance.
- Browser authentication authorizes the whole service. Browser sessions and the browser-session registry are not partitioned by bearer token; a session ID is a lookup key, not a separate authorization identity or isolated browser profile.
- Terminal authentication authorizes the whole service. All accepted tokens can access the same persistent shell, working directory, filesystem operations and operation records. Async operation IDs do not allocate separate shells.

Therefore, **one shared NOCA Browser or Terminal controller process is not an acceptable multi-agent endpoint**. A controller-only GrokBot backend would need one dedicated target/controller bundle per agent (or another independently demonstrated isolation boundary), with credentials bound to that one environment. It must not merely give different agents different tokens to a shared Browser/Terminal service.

### 2.4 OpenShell integration

The NOCA CLI architecture snapshot explicitly pins and validates OpenShell **v0.1.4**. The CLI provisions its managed gateway and uses OpenShell for sandbox creation and scoped execution. Its operator-side gateway needs a Linux container engine reachable through an absolute Unix `DOCKER_HOST` socket. The operator runs the gateway lifecycle under a user systemd/launchd service; OpenShell manages sandbox bearer tokens and the sandbox boundary.

The host Docker socket is an operator control-plane dependency. It must remain on the trusted operator side. Neither a GrokBot worker nor a NOCA agent process should receive the host Docker socket or gateway administration credentials.

OpenShell's current public support matrix describes Windows through WSL2 + Docker Desktop as **experimental**. Its native Windows/MXC implementation is under development, is not production-qualified, and is not supplied by the standard installer/release channel. The inspected NOCA operator handbook requires Linux CLI, systemd and a Linux Docker Unix socket for WSL2. Its own managed gateway contract is pinned to OpenShell v0.1.4; do not assume current OpenShell development features are available to that pinned NOCA integration.

### 2.5 Models and provider routing

NOCA bundles no model weights. It expects reachable model endpoints (including OpenAI-compatible endpoints). Its packaged native configuration includes roles such as `planner`, `computer_use`, `browser_use`, `terminal_use` and `vision`; routes can select separate models/profiles for different tasks.

The NOCA Model Router is a separate operator-host service. Sandboxes call the fixed router endpoint `http://host.openshell.internal:8090/v1`; route aliases include `noca/planning` and `noca/general` (with an optional parser route). The router owns upstream provider credentials and translates/forwards requests to the configured provider. It starts independently and initially has no configured providers/routes.

Provider credentials are separate from registry, gateway, SSH and target-controller credentials. NOCA supports references to environment variable names, host-saved credential references on Linux, or key input via stdin. Raw provider keys are not meant to be persisted in `router.yaml` or placed in CLI arguments; the router resolves keys on the trusted host. However, this is still a **second model/provider configuration plane**. Running NOCA's autonomous agent would move model selection away from GrokBot's router, contrary to the requested ownership rule.

### 2.6 Approvals, cancellation and recovery

In native mode, actions that may change the target normally require approval. The CLI supports explicit `task respond --decision approve|deny`; `--approve-tools` pre-approves all available tools for a newly created native task. Codex has a different policy and runs without the native approval prompts; the explicit flag is rejected for Codex.

Pause and stop are cooperative task controls. Stop preserves task history and completed target effects; it is not an undo or rollback of operations already dispatched. The store can retain an operation's intent/start without its final response if the process dies during a call. On resume, the native runtime checks configuration and target state, reconciles interrupted operations, and requires fresh approval after recovery/target changes. For unknown external outcomes it asks for inspection or replans after verifying current state rather than assuming that an action did or did not happen.

These are useful behaviors, but they are NOCA's lifecycle and approval semantics. They are not an adapter contract that lets GrokBot inject its own task lease/fencing and approval result into NOCA without also delegating task authority.

### 2.7 Events and artifact transfer

NOCA stores task events and makes them available through `task events`/`task logs` polling commands. The event sequence is persisted in its own task store; the command returns snapshots rather than a model-token stream.

The native agent's host-mediated transfer moves files between its sandbox workspace/task artifacts and a linked target through the NOCA host relay. The source implements bounded manifests, SHA-256 verification, no-follow/single-link file checks, chunked transfers (up to 256 KiB per chunk), and a 1 GiB / 10,000-entry limit. Existing destination overwrite is a separately approved action; interrupted publication is inspected before retry. This is not a GrokBot artifact-store API, and it relies on NOCA's linked target, host relay and NOCA task identity.

A future controller-only backend would need to import/export through GrokBot's artifact store with its own agent/task authorization and integrity checks. It must not trust a path or artifact reference returned by a different task owner.

## 3. Installation, target support and resource requirements

### Operator

The official NOCA CLI release archives documented in the inspected source are Linux amd64/arm64 and macOS Apple Silicon. The documented Windows operator path is Linux CLI inside WSL2, with:

- WSL2 and systemd enabled.
- A working user service manager and user D-Bus session.
- A Linux Docker engine accessible to the operator through a Unix socket.
- Permission for the operator account to use that socket.
- The NOCA CLI, Cosign for default signed image verification, and the configured host credential backend.

NOCA's managed gateway fetches/uses its pinned OpenShell v0.1.4 components. Docker must be running before managed sandboxes are started. Private agent images may require GHCR credentials. Multipass is required only for NOCA's managed local VM creation; an already registered external target does not require Multipass.

### Target

Published controller packages cover Linux amd64/arm64, Windows amd64 and macOS arm64. Windows target operation requires a logged-in, unlocked interactive desktop and controllers launched in that user's session. An SSH session or Windows service running in Session 0 does not supply the interactive desktop. macOS requires interactive Aqua permissions; Linux visual control requires X11 and relevant accessibility services for semantic control.

Browser executable installation is a separate target prerequisite. The controller package does not embed Chrome/Chromium. Terminal commands have the target service account's permissions.

### Agent and source build

The agent package requires Python >=3.12 and includes Pydantic, Pydantic AI, HTTP clients, Pillow, PyYAML, cryptography, JSON schema validation and DNS support. Controller source uses Python 3.12 for source CI and supports Python >=3.11 per its README. The Go CLI's `go.mod` declares Go 1.26.12. Normal managed execution uses the signed `ghcr.io/nvidia/noca` agent image rather than requiring the end user to build the Python agent locally.

The inspected quickstart does not specify a single minimum RAM or CPU number for the full stack. Actual capacity depends on the operator's Docker/OpenShell gateway, agent sandbox count, per-agent target VMs or desktops, browser processes, and selected external model providers. Do not assume the resource footprint is comparable to GrokBot's current per-agent Docker desktop container.

## 4. Windows 11 compatibility for this project

- **Standard GrokBot Windows 11 installation:** must remain independent of NOCA, OpenShell, WSL2, Multipass and the NOCA model router.
- **NOCA operator on Windows:** documented through WSL2, with systemd and a Linux Docker engine accessible through a Unix socket. Current OpenShell documentation labels WSL2 + Docker Desktop support experimental.
- **NOCA target on Windows:** supported through the separate Windows controller package, but requires an unlocked interactive user session and appropriately launched controller services.
- **Native Windows NOCA operator:** not in the inspected NOCA CLI release archive matrix. Do not equate Windows target-controller support with a native Windows operator CLI.
- **Install-free Windows operation:** not supported. NOCA requires an installed CLI and its WSL2/Linux/Docker/OpenShell stack on the operator side, or a separately provisioned target/controller machine.

## 5. Licensing and third-party notices

The NOCA repository reports Apache-2.0. The agent package declares Apache-2.0 and includes `LICENSE`, `NOTICE`, `THIRD_PARTY_NOTICES.md`, and a bundled third-party license inventory. The controller directory also has its own license/notice material. OpenShell's published source reports Apache-2.0; its dependency notices still apply.

No NOCA or OpenShell source code is copied into GrokBot by this evaluation. If code is imported in a later milestone, preserve the original SPDX/copyright headers, applicable `LICENSE`, `NOTICE`, `THIRD_PARTY_NOTICES.md`, and relevant nested third-party license files. Re-run a license inventory on the exact files/dependencies being imported; the repository-level Apache-2.0 identifier does not replace third-party notices.

## 6. Compatibility decision

### 6.1 Direct NOCA task-runtime backend: NO-GO

Do not wrap `noca task start` as a GrokBot worker execution call in the current architecture. That would:

- Start a second planner/executor/assessor loop.
- Create a second SQLite task store, task state machine and event history.
- Add NOCA task IDs, runner locks and its own active-task pointer.
- Move provider selection to NOCA's separate router.
- Move action approval and re-approval into NOCA's approval flow.
- Complicate cancellation/recovery because a GrokBot task lease would not own the NOCA runner or its in-flight controller operations.

Passing GrokBot task IDs as strings to `noca task start` would not preserve ownership, fencing, or idempotency. Passing `--approve-tools` would bypass the intended GrokBot approval gate. A wrapper process around the CLI would still leave these independent state machines in place.

### 6.2 Controller-only backend: CONDITIONAL FUTURE GO

NOCA's controllers are standalone HTTPS services and can be used without its agent or model router. A future adapter could keep GrokBot as the only orchestrator if all of the following are demonstrated:

1. Provision one target and one complete controller process bundle per GrokBot agent; never share Browser or Terminal controller state between agents.
2. Keep target TLS CA, bearer tokens, SSH credentials and any NOCA CLI/OpenShell operator credentials in trusted host-side storage. Do not put them in a worker container or expose Docker/OpenShell administration interfaces to an agent.
3. Use only controller APIs from GrokBot's central registry. Do not run the NOCA autonomous agent, `noca task start`, NOCA planner, NOCA model router, or NOCA approval workflow.
4. Preserve GrokBot's agent ID, task ID, lease/fencing owner, DAG dependencies, authorization checks and audit history on every call.
5. Map every mutating operation to GrokBot's approval system before dispatch. Validate controller operation results and reconcile uncertain remote operations; an HTTP success or a cancelled client request is not proof that a target action completed or stopped.
6. Import/export artifacts through a GrokBot-owned task/agent boundary, validating paths, file types, sizes and SHA-256 before publishing into GrokBot's artifact store.
7. Treat environment provisioning as a separate trusted host-side capability. For Multipass/remote targets, verify target lifecycle, cleanup, health, TLS rotation, controller ownership and failure rollback before exposing the feature flag.
8. Test cross-agent attempts against dedicated controller instances and ensure the adapter cannot select another agent's environment by changing a URL, token, target ID, session ID or operation ID.

The NOCA docs prove that controller-only use is possible, but they do not provide a prebuilt GrokBot backend package or a multi-tenant authorization layer across all three controllers. The controller-process-per-agent isolation and host lifecycle bridge have not yet been implemented or adversarially tested here. Therefore no NOCA adapter or feature flag is shipped by this decision.

### 6.3 Future narrow contract

If the conditions above are satisfied, a future controller-only adapter should implement the same host-owned contract as GrokBot's existing desktop manager:

- Environment create/start/stop/delete and cleanup inspection.
- Readiness/health, capability and resource reporting.
- Computer observation/screenshot/actions, browser session/actions, terminal execution and operation cancellation.
- Execution event collection into GrokBot's audit/task history.
- Artifact import/export via the GrokBot artifact store.
- Explicit target identity and per-agent credentials on every request.

The adapter must be optional and disabled by default. The Docker backend must remain usable without the NOCA CLI, OpenShell, Multipass, Python controller source, external model API keys, or NOCA credentials.

## 7. Acceptance checklist for any future adapter

- [ ] No NOCA task runner or provider router launched for GrokBot-owned tasks.
- [ ] No NOCA provider credential or hidden model fallback introduced.
- [ ] One isolated target/controller process bundle per GrokBot agent.
- [ ] Cross-agent browser-session, shell, observation and artifact attacks rejected.
- [ ] GrokBot's task lease/fencing and approval checks remain the decision authority.
- [ ] Cancellation is followed by remote operation reconciliation; uncertain outcomes are never blindly replayed.
- [ ] Events are durably recorded in GrokBot before a task can be reported complete.
- [ ] Artifact imports are path-confined, type-checked, size-bounded and SHA-256 verified.
- [ ] Linux host integration test passes with a compatible NOCA/OpenShell install.
- [ ] Windows WSL2 operator requirements and a separate interactive Windows target test are verified.
- [ ] Standard GrokBot Windows installer/tests still pass with NOCA absent.
