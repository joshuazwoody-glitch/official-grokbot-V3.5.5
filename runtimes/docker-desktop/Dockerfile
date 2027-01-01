FROM debian:bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive \
    HOME=/home/grokbot \
    DISPLAY=:99 \
    LANG=C.UTF-8 \
    npm_config_update_notifier=false \
    npm_config_fund=false

# The desktop image is also the agent's isolated developer environment.
# Install Node.js 22 from its maintained Debian package channel; keep build
# tools inside the container and never mount the host Docker socket.
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates curl gnupg git build-essential \
      dbus-x11 chromium fonts-liberation python3 python3-venv imagemagick xdotool \
      novnc websockify x11vnc xvfb x11-utils socat \
      xfce4 xfce4-terminal xfce4-session tini \
    && curl -fsSL https://deb.nodesource.com/setup_22.x | bash - \
    && apt-get install -y --no-install-recommends nodejs \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --create-home --uid 10001 --shell /bin/bash grokbot \
    && mkdir -p /home/grokbot/.config /home/grokbot/workspace /home/grokbot/.grokbot/terminal /tmp/.X11-unix \
    && git config --file /home/grokbot/.gitconfig user.name 'GrokBot Agent' \
    && git config --file /home/grokbot/.gitconfig user.email 'agent@grokbot.local' \
    && chown -R 10001:10001 /home/grokbot /tmp/.X11-unix

COPY start-desktop.sh /usr/local/bin/start-desktop
COPY grokbot-fs.py /usr/local/bin/grokbot-fs
COPY grokbot-terminal.py /usr/local/bin/grokbot-terminal
COPY grokbot-volume.py /usr/local/bin/grokbot-volume
COPY grokbot-egress-proxy.mjs /usr/local/bin/grokbot-egress-proxy.mjs
RUN chmod 0755 /usr/local/bin/start-desktop /usr/local/bin/grokbot-fs /usr/local/bin/grokbot-terminal /usr/local/bin/grokbot-volume /usr/local/bin/grokbot-egress-proxy.mjs

USER 10001:10001
EXPOSE 6080 9223
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/start-desktop"]
