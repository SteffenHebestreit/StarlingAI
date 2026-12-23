# Browser-VNC — a headed Chrome on a viewable VNC display for the human-in-the-loop
# browser handoff (solve a reCAPTCHA mid-run, then let browser_agent continue).
#
# Stack: Xvfb (virtual X display) + headed Google Chrome (CDP) + a socat forwarder
# that re-exposes CDP off localhost + x11vnc (raw VNC on :5901) + websockify
# serving the noVNC web client on :6080. supervisord runs all five.
#
# Why nginx: modern Chrome ALWAYS binds the DevTools port to 127.0.0.1 (ignores
# --remote-debugging-address) AND rejects /json requests whose Host header is a
# hostname ("not an IP address or localhost" — DNS-rebinding protection). So the
# Playwright MCP in another container can't reach CDP via browser-vnc:9222
# directly. Chrome listens on 127.0.0.1:$CDP_INTERNAL_PORT (9223); nginx listens
# on 0.0.0.0:$CDP_PORT (9222) and (a) rewrites the inbound Host to localhost so
# Chrome accepts it, and (b) rewrites the webSocketDebuggerUrl in /json responses
# back to browser-vnc:9222 so the client's follow-up WS connect returns here.
FROM ubuntu:24.04

ENV DEBIAN_FRONTEND=noninteractive \
    DISPLAY=:1 \
    VNC_PORT=5901 \
    NOVNC_PORT=6080 \
    CDP_PORT=9222 \
    CDP_INTERNAL_PORT=9223 \
    SCREEN_GEOMETRY=1600x900x24 \
    VNC_PASSWORD=starling

RUN apt-get update && apt-get install -y --no-install-recommends \
    xvfb x11vnc \
    novnc websockify \
    supervisor iproute2 nginx \
    wget curl ca-certificates gnupg \
    fonts-liberation fonts-dejavu \
    # This Chrome is also the PDF renderer behind render_pdf (raw CDP Page.printToPDF),
    # so its installed fonts ARE the document's font coverage. Liberation + DejaVu alone
    # cover Latin/Greek/Cyrillic and marks like ✓ → but render CJK and emoji as tofu —
    # verified by inspecting the embedded fonts of a generated PDF. Noto closes both gaps.
    fonts-noto-cjk fonts-noto-color-emoji \
    libasound2t64 libnspr4 libnss3 libxss1 libgbm1 xdg-utils \
    && apt-get clean && rm -rf /var/lib/apt/lists/*

# Google Chrome stable (CDP-capable; Playwright connects over the DevTools proto).
RUN wget -qO /tmp/chrome.deb 'https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb' \
    && (dpkg -i /tmp/chrome.deb || apt-get update && apt-get install -y --no-install-recommends -f) \
    && rm -f /tmp/chrome.deb && rm -rf /var/lib/apt/lists/*

RUN useradd -m -s /bin/bash browser && mkdir -p /home/browser/profile && chown -R browser:browser /home/browser

# noVNC convenience: serve vnc.html as index.
RUN ln -sf /usr/share/novnc/vnc.html /usr/share/novnc/index.html || true

COPY <<'EOF' /etc/supervisor/conf.d/browser.conf
[supervisord]
nodaemon=true
logfile=/tmp/supervisord.log

[program:xvfb]
# The display's lock and socket outlive an Xvfb that died, and a container restarted (not
# recreated) keeps its /tmp: Xvfb then refuses with "Server is already active for display 1",
# supervisord gives up on it, and Chrome, finding no display, gives up too. supervisord runs one
# Xvfb at a time, so whatever lock is there when it starts one is stale.
command=/bin/sh -c "rm -f /tmp/.X1-lock /tmp/.X11-unix/X1; exec /usr/bin/Xvfb :1 -screen 0 %(ENV_SCREEN_GEOMETRY)s -ac +extension RANDR"
autorestart=true
priority=10
stdout_logfile=/tmp/xvfb.log
stderr_logfile=/tmp/xvfb-err.log

[program:chrome]
# --remote-debugging-address=0.0.0.0 is ignored for BINDING (Chrome still binds
# 127.0.0.1) but it disables the DNS-rebinding Host-header check, so requests
# arriving via socat with Host: browser-vnc:9222 are accepted.
# Flags in /usr/local/bin/start-chrome (below): it adds the egress proxy when one is set.
command=/usr/local/bin/start-chrome
user=browser
environment=DISPLAY=":1",HOME="/home/browser"
autorestart=true
priority=20
startsecs=5
startretries=10
stdout_logfile=/tmp/chrome.log
stderr_logfile=/tmp/chrome-err.log

# Re-expose Chrome's localhost-only CDP off-localhost with Host rewriting so the
# Playwright MCP (a separate container) can connect via browser-vnc:9222.
[program:cdp-proxy]
command=/usr/sbin/nginx -g "daemon off;"
autorestart=true
priority=25
startretries=30
stdout_logfile=/tmp/cdp-proxy.log
stderr_logfile=/tmp/cdp-proxy-err.log

# No VNC password — the only path to :6080 is through the gateway's
# `/ws/browser-vnc/:id` proxy, which validates a JWT before upgrading the
# socket. Port 6080 is never published to the host (compose declares no
# ports), so x11vnc is reachable only from inside the docker network the
# gateway already gates. Adding a VNC password on top would just deadlock
# the noVNC client (websockify passes raw RFB; the frontend never gets the
# password) — the symptom is the dashboard sitting at "connecting" forever.
[program:x11vnc]
command=/usr/bin/x11vnc -display :1 -nopw -forever -shared -rfbport %(ENV_VNC_PORT)s -noxdamage -repeat
autorestart=true
priority=30
stdout_logfile=/tmp/x11vnc.log
stderr_logfile=/tmp/x11vnc-err.log

[program:novnc]
command=/usr/bin/websockify --web=/usr/share/novnc %(ENV_NOVNC_PORT)s localhost:%(ENV_VNC_PORT)s
autorestart=true
priority=40
stdout_logfile=/tmp/novnc.log
stderr_logfile=/tmp/novnc-err.log
EOF

# nginx CDP proxy: 0.0.0.0:9222 → 127.0.0.1:9223 with Host rewrite + ws-URL
# rewrite (see the header note). Host/ports are fixed by compose so they're
# hardcoded here. Remove the default :80 site to keep nginx focused.
RUN rm -f /etc/nginx/sites-enabled/default
COPY <<'NGINX' /etc/nginx/conf.d/cdp.conf
server {
    listen 9222;
    server_name _;

    location / {
        proxy_pass http://127.0.0.1:9223;
        proxy_set_header Host localhost:9223;     # Chrome accepts localhost Host
        proxy_set_header Accept-Encoding "";       # keep /json plain so sub_filter works
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;     # CDP WebSocket upgrade
        proxy_set_header Connection "upgrade";
        proxy_read_timeout 86400;

        # Chrome builds webSocketDebuggerUrl from the (rewritten) Host, so /json/*
        # responses point at localhost:9223. Rewrite them to the address the
        # Playwright MCP actually dialed so its WS connect comes back here.
        sub_filter "localhost:9223" "browser-vnc:9222";
        sub_filter "127.0.0.1:9223" "browser-vnc:9222";
        sub_filter_once off;
        sub_filter_types application/json;
    }
}
NGINX

# Chrome's command line. With BROWSER_EGRESS_PROXY set (docker-compose.yml browser-egress), every
# request a page makes goes through that proxy, which refuses private and local addresses when the
# connection opens: --proxy-bypass-list=<-loopback> sends even localhost through it (so a page
# cannot reach the CDP port on 127.0.0.1), and WebRTC may not send UDP around it. Without the
# variable Chrome starts as it always did.
RUN cat <<'CHROME' > /usr/local/bin/start-chrome
#!/bin/sh
PROXY_ARGS=""
if [ -n "$BROWSER_EGRESS_PROXY" ]; then
  PROXY_ARGS="--proxy-server=$BROWSER_EGRESS_PROXY --proxy-bypass-list=<-loopback> --force-webrtc-ip-handling-policy=disable_non_proxied_udp"
fi
exec /usr/bin/google-chrome --no-sandbox --disable-gpu --disable-software-rasterizer --disable-crashpad --disable-breakpad --no-first-run --no-default-browser-check --disable-dev-shm-usage --remote-debugging-address=0.0.0.0 --remote-debugging-port="$CDP_INTERNAL_PORT" --remote-allow-origins=* --user-data-dir=/home/browser/profile --window-position=0,0 --window-size=1600,900 --start-maximized $PROXY_ARGS about:blank
CHROME
RUN sed -i 's/\r$//' /usr/local/bin/start-chrome && chmod +x /usr/local/bin/start-chrome

# Entrypoint: run supervisord. No VNC password setup — see x11vnc supervisord
# block above for why. $VNC_PASSWORD is accepted but ignored. A restarted container
# keeps the profile's Singleton* links, which name a Chrome of the last run: nothing
# of that run is running now, so they go before anything starts.
RUN cat <<'ENTRY' > /usr/local/bin/entrypoint.sh
#!/bin/sh
set -e
rm -f /home/browser/profile/SingletonLock /home/browser/profile/SingletonSocket /home/browser/profile/SingletonCookie
exec /usr/bin/supervisord -c /etc/supervisor/conf.d/browser.conf
ENTRY
RUN sed -i 's/\r$//' /usr/local/bin/entrypoint.sh && chmod +x /usr/local/bin/entrypoint.sh

EXPOSE 5901 6080 9222

CMD ["/usr/local/bin/entrypoint.sh"]
