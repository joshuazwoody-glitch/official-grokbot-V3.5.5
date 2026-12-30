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

docker run --detach --init \
  --name "$CONTAINER" \
  --network "$NETWORK" \
  --user 10001:10001 \
  --read-only \
  --tmpfs "/tmp:rw,nosuid,nodev,uid=10001,gid=10001,mode=1777,size=512m" \
  --tmpfs "/run:rw,nosuid,nodev,uid=10001,gid=10001,mode=755,size=64m" \
  --mount "type=volume,src=$VOLUME,dst=/home/grokbot" \
  --publish 127.0.0.1::6080 \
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
READY=0
for _ in $(seq 1 45); do
  if curl --fail --silent "http://127.0.0.1:$PORT/vnc.html" >/dev/null 2>&1 &&
     docker exec "$CONTAINER" xdpyinfo -display :99 >/dev/null 2>&1 &&
     docker top "$CONTAINER" 2>/dev/null | grep -q '[x]11vnc'; then
    READY=1
    break
  fi
  sleep 2
done
if [ "$READY" -ne 1 ]; then
  echo "Desktop X server, x11vnc, and noVNC page did not all become ready" >&2
  exit 1
fi

USER_ID="$(docker exec "$CONTAINER" id -u)"
if [ "$USER_ID" != "10001" ]; then
  echo "Desktop is not running as the expected unprivileged UID: $USER_ID" >&2
  exit 1
fi
echo "Desktop smoke test passed: X11, x11vnc, noVNC page, loopback publishing and UID $USER_ID."
