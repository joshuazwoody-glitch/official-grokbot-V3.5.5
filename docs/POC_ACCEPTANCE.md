# Desktop POC runbook

## Requirements

- Node.js >=22.22.3.
- Docker with Linux-container backend; docker info responds.
- Enough RAM/disk for one GUI desktop.
- No Docker socket mounted inside desktop.

## Build and test

    npm run desktop:test
    npm run desktop:build
    $env:GROKBOT_DESKTOP_TOKEN = 'generate-a-random-secret-with-at-least-32-characters'
    npm run desktop:manager

Manager default is http://127.0.0.1:8890. Management routes require the bearer token. Never share it or put it in prompts.

## API smoke test

Authenticated local HTTP client:
- GET /health — no auth.
- POST /desktops with JSON {"agentId":"agent-alpha"} — create.
- GET /desktops — list.
- GET /desktops/{id} — inspect manager state.
- POST /desktops/{id}/stop, /start and /restart.
- GET /desktops/{id}/screenshot with X-GrokBot-Agent set to the assigned agent ID — returns PNG bytes.
- POST /desktops/{id}/actions/click and /actions/double-click with x, y, button; /actions/move with x/y; /actions/type with text; /actions/key with a key name/combination; /actions/scroll with bounded deltas. Each requires the matching X-GrokBot-Agent.
- DELETE /desktops/{id} — delete its container, network and home volume.

Open the returned loopback-only noVNC URL on the Docker host. Confirm XFCE loads and Chromium can be started from the desktop menu.

## Real-host acceptance (not claimed until performed)

- Image builds on a clean supported host.
- Manager creates desktop and noVNC connects.
- Container runs non-root with expected security/resource flags.
- Host port binds only to loopback.
- Create a file in home; stop/start; verify persistence.
- Create a second desktop; verify distinct container, network, volume, profile and viewer port.
- Stop/delete one desktop; verify other remains running and files remain.
- Restart manager; metadata persists and lifecycle commands still work.
- No credential, host home/repo, or Docker socket is mounted.

GitHub Actions verification on run 52788142987 passed 10 manager tests, 15 registry tests, the Docker image build, and `scripts/ci/desktop-smoke.sh`. The container smoke check verifies X11, x11vnc, the noVNC HTTP page, loopback port publishing, and UID 10001. It is not a substitute for a human opening the viewer and interacting with it on Windows.

Automated manager tests use a fake Docker runner to validate command construction, state transitions, auth/input controls and resource uniqueness. They do not replace real-host tests.
