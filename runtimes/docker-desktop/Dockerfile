FROM debian:bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive \
    HOME=/home/grokbot \
    DISPLAY=:99 \
    LANG=C.UTF-8

RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates dbus-x11 chromium fonts-liberation python3 imagemagick xdotool \
      novnc websockify x11vnc xvfb x11-utils socat \
      xfce4 xfce4-terminal xfce4-session \
      tini \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --create-home --uid 10001 --shell /bin/bash grokbot \
    && mkdir -p /home/grokbot/.config /tmp/.X11-unix \
    && chown -R 10001:10001 /home/grokbot /tmp/.X11-unix

COPY start-desktop.sh /usr/local/bin/start-desktop
COPY grokbot-fs.py /usr/local/bin/grokbot-fs
RUN chmod 0755 /usr/local/bin/start-desktop /usr/local/bin/grokbot-fs

USER 10001:10001
EXPOSE 6080 9223
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/start-desktop"]
