# GrokBot Windows 11 Testing Checklist

This runbook is for the first hands-on test of the current GrokBot feature branch. Follow the order below and keep the first run small. Do not expose GrokBot's manager, runtime host, browser viewer, or CDP port to your LAN or the internet.

## What this checkpoint does and does not prove

- **Automated CI verified:** the branch's current GitHub Actions workflow exercises the Windows PowerShell launchers and software suites, Linux software suites, minimum Node.js 22.22.3 on both OSes, dependency audit, Docker image build, noVNC smoke, multi-container isolation/recovery, multi-agent crash-recovery acceptance, and Docker volume archive security.
- **Physical Windows verified:** NOT YET. You must run the host steps in this document on your Windows 11 laptop.
- **Viewer security limitation:** the current desktop POC still has a loopback-published noVNC viewer and CDP relay without a per-viewer authenticated gateway. Keep this a single-user trusted-local test only. Do not share viewer URLs, open firewall ports, or use it for hostile/untrusted workloads.
- **Browser isolation limitation:** Chromium currently uses `--no-sandbox` in the desktop image. Docker containers share the host kernel. This is not a hardened hostile-code or multi-tenant boundary.
- **Provider limitation:** provider protocol tests use stub responses. A successful local test does not prove vendor credentials, billing, quota, or live model availability.
- **Backup limitation:** the offline data backup and manager-owned Docker-volume backup are separate. Environment-only provider keys are not backed up.

## 1. Prerequisites

1. Windows 11, fully updated.
2. A Windows account allowed to install applications and run Docker Desktop.
3. Internet access for the first install, npm packages, Docker image build, and optional provider access.
4. Windows Package Manager (winget). Check:

   ```powershell
   winget --version
   ```

5. WSL 2 and virtualization support. Check:

   ```powershell
   wsl --status
   wsl --version
   systeminfo
   ```

   Expected: WSL reports a usable version. The installer checks WSL state and, if `wsl --status` fails, requests the supported `wsl --install --no-distribution` setup through a Windows UAC administrator prompt. It stops and asks you to restart Windows if required, then rerun `install.bat`. It does not change BIOS/UEFI settings. If virtualization is disabled in firmware, ask the device owner/admin to enable it; GrokBot cannot do that safely.

6. Node.js 22.22.3 or newer. Check:

   ```powershell
   node --version
   npm --version
   ```

   Expected: Node is at least `v22.22.3`. The installer can install Node.js LTS using winget when missing or too old.
7. Docker Desktop with the Linux-container backend. Start Docker Desktop and wait until Engine is running. Check:

   ```powershell
   docker version
   docker info
   ```

   Expected: both client and server information are printed. If the server is unavailable, open Docker Desktop, enable its WSL 2 backend/integration if offered, select Linux containers, and wait for Engine to become ready.

## 2. Get the repository and select the testing branch

If you already have a clean clone, open PowerShell in that folder and run:

```powershell
git status --short
git fetch origin
git switch phase-0-docs-desktop-poc
git pull --ff-only origin phase-0-docs-desktop-poc
git rev-parse HEAD
```

Expected: the worktree is clean before updating; the branch name is `phase-0-docs-desktop-poc`; HEAD matches the latest handoff commit shown in the repository/PR. If `git status --short` prints local changes, stop and back them up before updating. Never use `git reset --hard` to make the updater work.

If you need a fresh clone:

```powershell
git clone https://github.com/joshuazwoody-glitch/official-grokbot-V3.5.5.git
cd official-grokbot-V3.5.5
git switch phase-0-docs-desktop-poc
```

## 3. Install GrokBot

Double-click `install.bat` in File Explorer, or run:

```powershell
.\install.bat
```

The installer:
- Checks Windows 11 build 22000+, at least 15 GB free on the repository drive, HTTPS access to github.com, WSL status/version, firmware virtualization reporting and conflicts on default ports 8890/8891.
- Requests UAC and runs `wsl --install --no-distribution` if WSL status is unavailable; it stops for any required reboot and must be rerun afterward.
- Checks/installs Node.js LTS and Docker Desktop with winget when missing, then verifies npm and that Docker Engine reports Linux containers.
- Does not alter BIOS/UEFI settings, silently reboot, or change your Docker context.
- Creates `.env` from `.env.example` if needed.
- Generates two different random bearer tokens for the desktop manager and runtime host.
- Installs workspace dependencies without running package install scripts.
- Runs the desktop-manager tests.
- Builds the Linux desktop image `grokbot-desktop:dev`.

Expected: it ends with “GrokBot installation completed.” If it reports Docker is not ready, start Docker Desktop and rerun `install.bat`. If it reports a reboot or a new terminal is needed, do that before retrying.

**Keep `.env` private.** It contains management credentials and may later contain provider keys. Never commit it, paste it into chat, or include it in screenshots/log uploads. The two service tokens must remain different and at least 32 characters.

## 4. First startup and health check

Run:

```powershell
.\start.bat
```

Expected:
- Desktop manager starts on `http://127.0.0.1:8890`.
- Runtime host starts on `http://127.0.0.1:8891`.
- Persisted desktops are inspected and stopped desktops are asked to start.
- Browser opens the dashboard at `http://127.0.0.1:8891/dashboard`.

Then run:

```powershell
.\status.bat
```

Expected: “Desktop manager: healthy and authenticated”, “Runtime host: healthy and authenticated”, and “Docker Engine: running”.

If startup fails, inspect `.grokbot\logs\desktop-manager.stderr.log`, `.grokbot\logs\runtime-host.stderr.log`, and the matching stdout logs. Do not paste bearer tokens or provider keys into a bug report.

## 5. Create the first agent

1. Open `http://127.0.0.1:8891/dashboard`.
2. In the dashboard connection panel, enter the runtime bearer token from the `GROKBOT_RUNTIME_TOKEN` line in `.env`. Do not share it.
3. Use the dashboard's agent creation control to create one agent with a simple name (for example, `test-agent-1`) and a conservative built-in role.
4. Confirm the new agent appears in the agent list and can be opened.

Expected: the agent is persisted and appears after a page refresh. Start with one agent and no optional tools until basic operation is confirmed.

## 6. Configure and select a provider/model

Cloud providers are optional. For a no-cost local test, install/run Ollama separately and pull a model that your laptop can run. The project does not install Ollama or download models automatically.

To configure a provider:
1. Stop GrokBot before editing `.env`.
2. Add only the required provider key to the matching environment variable, or configure a local Ollama model. Supported environment variables are listed in `.env.example` and `docs/PROVIDERS.md`.
3. Set `GROKBOT_PROVIDER_CONFIG` with an exact model ID, context window, and explicit capability flags. Set `GROKBOT_DEFAULT_MODEL=provider/model-id` if you want a default.
4. Restart GrokBot and use the dashboard provider/model controls to inspect availability and select a model for the agent.

Example local Ollama configuration (replace the model ID with one actually installed in Ollama):

```dotenv
GROKBOT_DEFAULT_MODEL=ollama/qwen3:8b
GROKBOT_PROVIDER_CONFIG={"ollama":{"models":[{"id":"qwen3:8b","contextWindow":32768,"maxOutputTokens":4096,"capabilities":{"tools":true,"vision":false,"streaming":false}}]}}
```

Expected: the configured model appears and a simple text-only conversation completes. Do not mark vision, tool calling, or streaming as supported unless the selected model actually supports it. Live vendor credentials and model availability are not covered by stubbed CI tests.

## 7. Test a basic conversation and task

1. Open the agent's conversation.
2. Send a harmless text-only request, such as “Summarize the current project status in three bullets.”
3. Check that a response appears and the conversation remains after refreshing.
4. Create a simple task through the dashboard if that control is available; watch its status and task history.

Expected: a completed response is associated with the selected agent; task state and history remain visible after refresh. If a model is not configured, the app should report that it cannot make a model call rather than silently claiming success.

## 8. Start and interact with one desktop

1. From the agent/dashboard desktop controls, create or start a desktop for the test agent.
2. Open the viewer link from the dashboard.
3. Confirm the XFCE desktop loads. Interact only with a harmless test page or local workspace.
4. Capture a screenshot using the dashboard's desktop controls if available.
5. Stop and start that desktop; confirm its home/workspace data persists.

Expected: the desktop is associated with the correct agent, and its workspace survives a stop/start.

**Important security warning:** viewer and CDP paths are not yet protected by a dedicated authenticated per-desktop gateway. Keep this viewer local to your own machine. Do not forward ports, expose it on Wi-Fi/LAN, share its URL, or use it while other untrusted local users can access the machine.

## 9. Test multiple agents and delegation

1. Create a second agent with a different name and an appropriate built-in specialist role.
2. Create/start its desktop if needed.
3. Verify each agent is shown separately.
4. Assign only the minimum tools needed for the test.
5. Use the coordinator role to create a small, bounded task that delegates to the registered specialist.
6. Inspect parent and child task records, statuses, and event history.

Expected: the coordinator owns the parent task; specialists receive child tasks; task status and results are recorded. Real Docker CI has exercised three specialist processes/desktops, dependencies, durable messages, owner-authorized artifacts, final assembly and crash recovery using deterministic model fixtures. Live vendor model-driven delegation remains unverified.

## 10. Test permissions and approvals

1. Open the agent's tool/permission controls.
2. Confirm unassigned tools are unavailable to that agent.
3. Assign a harmless read-only tool first and test it.
4. If testing a consequential action, use a safe test environment and verify that an approval is requested before execution.
5. Reject one approval and confirm the action does not execute.
6. Approve only a clearly understood, low-risk test action and confirm the approval is bound to that action.

Expected: denied/rejected actions do not execute; changing agent selection does not grant another agent's permissions. Never test destructive operations against real accounts, data, or external services.

## 11. Test backup and restore

There are two distinct backup paths.

### Application data backup

Stop GrokBot first and close all processes writing to its data directory. Determine the actual configured data directories from `.env` and the runtime configuration. The desktop manager's default `GROKBOT_DESKTOP_DATA=../../data` is relative to its service working directory; do not assume every data store is in the same folder.

Example (replace source/destination paths with the actual data directory and a new destination):

```powershell
npm run data:backup -- backup "C:\path\to\grokbot\data" "D:\GrokBotBackups\app-data-test"
npm run data:backup -- verify "D:\GrokBotBackups\app-data-test"
```

Expected: backup completes and verification reports success. Restore only into a new, empty directory:

```powershell
npm run data:backup -- restore "D:\GrokBotBackups\app-data-test" "C:\GrokBot\restore-test"
```

Do not restore over the live data directory. The tool refuses an existing target. Never run the offline backup while SQLite writers are active.

### Docker desktop home-volume backup

With Docker and the desktop manager running, use the manager's authenticated backup controls/API documented in `docs/BACKUP_RESTORE.md`. Start with one test agent. Confirm the backup set is listed and restore into a clean manager state/target; do not restore over an existing registered desktop. The CI suite covers this flow with real Docker, but the laptop test is still important.

Expected: the restored desktop gets new manager-owned resources and retains the test workspace. Docker home volumes are not included in the offline application-data backup. Provider keys/external secrets are not included in either backup path.

## 12. Inspect logs and diagnose ports

Logs and process state are stored under the repository's `.grokbot` directory:
- `.grokbot\logs\desktop-manager.stdout.log`
- `.grokbot\logs\desktop-manager.stderr.log`
- `.grokbot\logs\runtime-host.stdout.log`
- `.grokbot\logs\runtime-host.stderr.log`
- `.grokbot\run\*.pid`

Check the configured ports (defaults 8890 and 8891):

```powershell
Get-NetTCPConnection -State Listen -LocalPort 8890,8891 -ErrorAction SilentlyContinue
docker ps --filter "label=com.grokbot.managed=true"
docker volume ls
docker network ls
```

If a port is already in use, do not kill an unknown process. Identify it first:

```powershell
Get-NetTCPConnection -State Listen -LocalPort 8890,8891 | Select-Object LocalAddress,LocalPort,OwningProcess
Get-Process -Id <PID>
```

Stop or reconfigure only a process you recognize. Change GrokBot's configured ports in `.env` only if the service supports the chosen value, then restart.

## 13. Update GrokBot

1. Back up important application data and desktop volumes first.
2. Ensure the repository worktree is clean:

   ```powershell
   git status --short
   ```

3. Double-click `update.bat` or run `.\update.bat`.

The updater stops services/desktops, performs `git pull --ff-only`, installs workspace dependencies, rebuilds the desktop image, and starts GrokBot. It refuses to update if local Git changes exist. It does not reset or overwrite local edits. If it stops on dirty files, back them up and resolve them manually; do not force-reset.

## 14. Stop and restart

Run:

```powershell
.\stop.bat
.\status.bat
.\start.bat
.\status.bat
```

Expected: the services stop; desktop home volumes and records are preserved; start restores persisted desktops and the dashboard becomes reachable again. Stopping GrokBot does not delete agents or their persistent Docker home volumes.

## 15. Uninstall / clean removal

There is no separate automated `uninstall.bat` in this checkpoint. To remove the app safely:

1. Run `.\stop.bat`.
2. Back up application data and Docker desktop volumes if you need them.
3. Keep a copy of `.env` only if you intentionally need its configuration; protect it as a secret file.
4. Remove the repository folder only after confirming backups.
5. Remove Docker volumes/images only through Docker Desktop after identifying the exact GrokBot resources. Do not run broad `docker system prune --volumes` commands; they can delete unrelated data.

## 16. Known limitations and troubleshooting

| Symptom | What to check |
|---|---|
| `winget` not found | Update/install App Installer from Microsoft Store, open a new terminal, rerun installer. |
| Node version too old | Run `node --version`; install Node.js LTS >=22.22.3, reopen PowerShell. |
| Docker Engine unavailable | Start Docker Desktop, wait for Engine, check WSL 2/Linux containers, run `docker info`. |
| WSL errors | Run `wsl --status`, `wsl --update`; reboot if Windows requests it. |
| Image build fails | Check free disk space, Docker Desktop logs, and `docker info`; rerun `install.bat` after resolving the cause. |
| Dashboard cannot authenticate | Use the exact `GROKBOT_RUNTIME_TOKEN` from local `.env`; never use the desktop token. |
| Manager/runtime not healthy | Inspect `.grokbot\logs\*.stderr.log`; run `.\status.bat`; verify ports 8890/8891 are free. |
| Desktop will not start | Check Docker Engine, image existence (`docker image inspect grokbot-desktop:dev`), and manager logs. |
| Viewer does not load | Confirm desktop is running and viewer port is loopback-bound; do not expose it to LAN. Capture logs and report the error. |
| Agent cannot call model | Confirm provider/model configuration, key environment variable, model ID and capability metadata; check provider health. |
| Update refuses | Run `git status --short`; back up/commit local changes. The updater intentionally refuses dirty worktrees. |
| Backup fails | Stop all writers; ensure source exists and backup/restore target is new, empty, and outside the source tree. |

### Stop testing and preserve data if

- A restore proposes overwriting an existing agent or desktop.
- A backup verification fails.
- A desktop appears to access another agent's workspace.
- A service unexpectedly binds to a non-loopback interface.
- A container starts privileged, mounts the host home/repository, or exposes the Docker socket.
- You see unexplained deletion, repeated database migration errors, or data disappearing after restart.

Do not repeatedly retry destructive actions. Stop the affected services, preserve logs, and report the exact command, error message, commit SHA, and whether the data still exists. Redact all tokens, API keys, cookies and private data.

## First test sequence

For the first session, do only: install -> start -> status -> create one agent -> configure one model -> text conversation -> create one desktop -> viewer -> stop/start -> status. Once that is stable, test second agent/delegation, approvals, and backups. Keep a copy of the commit SHA and logs for every issue report.


## Latest installer and CI checkpoint — 2027-01-01

- Commit `5ed291ccab795172cde8370ae66fc56bd0c502dc` passed workflow [53206737297](https://github.com/joshuazwoody-glitch/official-grokbot-V3.5.5/actions/runs/53206737297), rerun attempt 2, all five jobs.
- Windows CI passed PowerShell syntax/launcher/preflight static checks and software suites. Linux CI passed the desktop build, Playwright noVNC smoke, two-container isolation/recovery, multi-agent crash recovery and volume archive security. Minimum Node.js 22.22.3 passed on both OSes; dependency audit passed.
- The preflight script is CI syntax/static-checked, not yet exercised on the target physical laptop. Physical Windows 11/Docker Desktop acceptance remains your next test.
