#!/usr/bin/env bash
set -euo pipefail

CONTAINER="grokbot-desktop-smoke"
NETWORK="grokbot-desktop-smoke-net"
VOLUME="grokbot-desktop-smoke-home"

cleanup() {
  status=$?
  if [ "$status" -ne 0 ]; then docker logs "$CONTAINER" 2>&1 || true; fi
  docker rm --force "$CONTAINER" >/dev/null 2>&1 || true
  docker volume rm "$VOLUME" >/dev/null 2>&1 || true
  docker network rm "$NETWORK" >/dev/null 2>&1 || true
  exit "$status"
}
trap cleanup EXIT

docker network create --driver bridge "$NETWORK" >/dev/null
docker volume create "$VOLUME" >/dev/null

docker run --detach \
  --name "$CONTAINER" \
  --network "$NETWORK" \
  --user 10001:10001 \
  --read-only \
  --tmpfs "/tmp:rw,nosuid,nodev,uid=10001,gid=10001,mode=1777,size=512m" \
  --tmpfs "/run:rw,nosuid,nodev,uid=10001,gid=10001,mode=755,size=64m" \
  --mount "type=volume,src=$VOLUME,dst=/home/grokbot" \
  --publish 127.0.0.1::6080 \
  --publish 127.0.0.1::9223 \
  --memory 2g \
  --cpus 2 \
  --pids-limit 256 \
  --shm-size 512m \
  --cap-drop ALL \
  --security-opt no-new-privileges:true \
  grokbot-desktop:dev >/dev/null

PUBLISHED="$(docker port "$CONTAINER" 6080/tcp)"
case "$PUBLISHED" in
  127.0.0.1:*) ;;
  *) echo "Viewer did not bind to loopback: $PUBLISHED" >&2; exit 1 ;;
esac
PORT="${PUBLISHED##*:}"
CDP_PUBLISHED="$(docker port "$CONTAINER" 9223/tcp)"
case "$CDP_PUBLISHED" in
  127.0.0.1:*) ;;
  *) echo "CDP endpoint did not bind to loopback: $CDP_PUBLISHED" >&2; exit 1 ;;
esac
CDP_PORT="${CDP_PUBLISHED##*:}"
PAGE_READY=0
CDP_READY=0
X_READY=0
VNC_READY=0
for _ in $(seq 1 45); do
  if curl --fail --silent "http://127.0.0.1:$PORT/vnc.html" >/dev/null 2>&1; then
    PAGE_READY=1
  fi
  if curl --fail --silent "http://127.0.0.1:$CDP_PORT/json/version" >/dev/null 2>&1; then
    CDP_READY=1
  fi
  if docker exec "$CONTAINER" xdpyinfo -display :99 >/dev/null 2>&1; then
    X_READY=1
  fi
  if docker exec "$CONTAINER" sh -c 'test -s /tmp/x11vnc.pid && kill -0 "$(cat /tmp/x11vnc.pid)" 2>/dev/null'; then
    VNC_READY=1
  fi
  if [ "$PAGE_READY" -eq 1 ] && [ "$CDP_READY" -eq 1 ] && [ "$X_READY" -eq 1 ] && [ "$VNC_READY" -eq 1 ]; then
    break
  fi
  sleep 2
done

if [ "$PAGE_READY" -ne 1 ] || [ "$CDP_READY" -ne 1 ] || [ "$X_READY" -ne 1 ] || [ "$VNC_READY" -ne 1 ]; then
  echo "Desktop readiness failed: noVNC_HTTP=$PAGE_READY CDP_HTTP=$CDP_READY X11=$X_READY x11vnc_process=$VNC_READY" >&2
  for FILE in /tmp/xvfb.log /tmp/xfce.log /tmp/x11vnc.log /tmp/chromium.log /tmp/cdp-relay.log; do
    echo "--- $FILE ---" >&2
    docker exec "$CONTAINER" cat "$FILE" 2>&1 || true
  done
  echo "--- process list ---" >&2
  docker top "$CONTAINER" 2>&1 || true
  exit 1
fi

USER_ID="$(docker exec "$CONTAINER" id -u)"
if [ "$USER_ID" != "10001" ]; then
  echo "Desktop is not running as the expected unprivileged UID: $USER_ID" >&2
  exit 1
fi
node scripts/ci/playwright-smoke.mjs "$CDP_PORT"

# Exercise the actual X11 input path inside this desktop container.
docker exec "$CONTAINER" xdotool mousemove 700 420 click 1
docker exec "$CONTAINER" xdotool click --repeat 2 --delay 50 5
docker exec "$CONTAINER" xdotool key ctrl+l
docker exec "$CONTAINER" xdotool type --clearmodifiers --delay 10 -- 'about:blank'
docker exec "$CONTAINER" xdotool key Return
sleep 1

GUI_SCREENSHOT="$(mktemp)"
docker exec "$CONTAINER" /usr/bin/import -display :99 -window root png:- >"$GUI_SCREENSHOT"
python3 - "$GUI_SCREENSHOT" <<'PY'
import pathlib
import sys

data = pathlib.Path(sys.argv[1]).read_bytes()
if len(data) < 24 or data[:8] != bytes.fromhex('89504e470d0a1a0a'):
    raise SystemExit('X11 screenshot was not a valid PNG')
width = int.from_bytes(data[16:20], 'big')
height = int.from_bytes(data[20:24], 'big')
if width < 640 or height < 480:
    raise SystemExit(f'Unexpected X11 screenshot dimensions: {width}x{height}')
print(f'X11 interaction screenshot passed: {width}x{height}, {len(data)} bytes')
PY
rm -f "$GUI_SCREENSHOT"


docker exec -i "$CONTAINER" /usr/local/bin/grokbot-fs <<'JSON'
{"operation":"mkdir","path":"ci"}
JSON

docker exec -i "$CONTAINER" /usr/local/bin/grokbot-fs <<'JSON'
{"operation":"write","path":"ci/smoke.txt","content":"hello-grokbot"}
JSON

READ_RESULT="$(docker exec -i "$CONTAINER" /usr/local/bin/grokbot-fs <<'JSON'
{"operation":"read","path":"ci/smoke.txt"}
JSON
)"
case "$READ_RESULT" in
  *aGVsbG8tZ3Jva2JvdA==*) ;;
  *) echo "Workspace file read did not return the expected base64 contents: $READ_RESULT" >&2; exit 1 ;;
esac

SEARCH_RESULT="$(docker exec -i "$CONTAINER" /usr/local/bin/grokbot-fs <<'JSON'
{"operation":"search","path":".","query":"hello-grokbot"}
JSON
)"
python3 - "$SEARCH_RESULT" <<'PY'
import json
import sys

result = json.loads(sys.argv[1])
matches = result.get("results", [])
if not any(item.get("path") == "ci/smoke.txt" and "hello-grokbot" in item.get("excerpt", "") for item in matches):
    raise SystemExit("Workspace search did not find the test file: " + json.dumps(result))
if result.get("directoriesVisited", 0) > 100 or result.get("filesScanned", 0) > 500 or len(matches) > 50:
    raise SystemExit("Workspace search exceeded its configured budgets: " + json.dumps(result))
print("Workspace content search passed within configured traversal and result budgets.")
PY

docker exec "$CONTAINER" ln -s /etc/passwd /home/grokbot/workspace/escape-link
if docker exec -i "$CONTAINER" /usr/local/bin/grokbot-fs <<'JSON'
{"operation":"read","path":"escape-link"}
JSON
then
  echo "Filesystem helper followed a symlink outside the workspace" >&2
  exit 1
fi

if docker exec -i "$CONTAINER" /usr/local/bin/grokbot-fs <<'JSON'
{"operation":"read","path":"../../etc/passwd"}
JSON
then
  echo "Filesystem helper accepted a path traversal attempt" >&2
  exit 1
fi

echo "Desktop smoke test passed: X11, x11vnc, noVNC page, loopback-only Playwright CDP relay, loopback publishing and UID $USER_ID."
