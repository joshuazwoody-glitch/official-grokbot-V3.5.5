#!/bin/sh
set -eu

export HOME=/home/grokbot
export DISPLAY=:99
export XDG_RUNTIME_DIR=/tmp/xdg-runtime
mkdir -p "$HOME" "$XDG_RUNTIME_DIR" /tmp/.X11-unix
chmod 700 "$XDG_RUNTIME_DIR"

Xvfb "$DISPLAY" -screen 0 1440x900x24 -nolisten tcp -ac >/tmp/xvfb.log 2>&1 &
XVFB_PID=$!

cleanup() {
  kill "$XVFB_PID" 2>/dev/null || true
}
trap cleanup EXIT INT TERM

ready=0
attempt=0
while [ "$attempt" -lt 50 ]; do
  if xdpyinfo -display "$DISPLAY" >/dev/null 2>&1; then ready=1; break; fi
  attempt=$((attempt + 1))
  sleep 0.2
done
if [ "$ready" -ne 1 ]; then
  echo "Xvfb did not become ready" >&2
  exit 1
fi

dbus-run-session -- startxfce4 >/tmp/xfce.log 2>&1 &
x11vnc -display "$DISPLAY" -forever -shared -rfbport 5900 -localhost -nopw -noxdamage -repeat >/tmp/x11vnc.log 2>&1 &
X11VNC_PID=$!
echo "$X11VNC_PID" >/tmp/x11vnc.pid

chromium \
  --no-sandbox \
  --disable-dev-shm-usage \
  --no-first-run \
  --no-default-browser-check \
  --user-data-dir="$HOME/.config/chromium" \
  --remote-debugging-port=9222 \
  --remote-allow-origins='*' \
  --proxy-server='http://grokbot-egress-proxy:3128' \
  --proxy-bypass-list='localhost;127.0.0.1;[::1]' \
  --start-maximized \
  about:blank >/tmp/chromium.log 2>&1 &
CHROMIUM_PID=$!
echo "$CHROMIUM_PID" >/tmp/chromium.pid

# Chromium intentionally binds DevTools to container loopback. Relay it to a
# distinct container port; Docker publishes that port only on host 127.0.0.1.
socat TCP-LISTEN:9223,bind=0.0.0.0,reuseaddr,fork TCP:127.0.0.1:9222 >/tmp/cdp-relay.log 2>&1 &
CDP_RELAY_PID=$!
echo "$CDP_RELAY_PID" >/tmp/cdp-relay.pid

exec websockify --web=/usr/share/novnc/ 0.0.0.0:6080 127.0.0.1:5900
