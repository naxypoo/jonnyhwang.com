#!/usr/bin/env bash
set -euo pipefail

DOMAIN="${DOMAIN:-udp-ord.jonnyhwang.com}"
APP_DIR="/opt/faceit-udp"

echo "==> Installing prerequisites, Node.js 22, and Caddy..."
export DEBIAN_FRONTEND=noninteractive
apt-get update -y
apt-get install -y curl ca-certificates gnupg debian-keyring debian-archive-keyring apt-transport-https ufw

if ! command -v node >/dev/null 2>&1 || [[ "$(node -v)" != v22.* ]]; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -y nodejs
fi

if ! command -v caddy >/dev/null 2>&1; then
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' \
    | gpg --dearmor --yes -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' \
    > /etc/apt/sources.list.d/caddy-stable.list
  apt-get update -y
  apt-get install -y caddy
fi

echo "==> Installing Node dependencies (Linux node-datachannel prebuild)..."
cd "$APP_DIR"
npm install --omit=dev

echo "==> Configuring UFW firewall (22/tcp, 80/tcp, 443/tcp, 40000/udp)..."
ufw allow 22/tcp
ufw allow 80/tcp
ufw allow 443/tcp
ufw allow 40000/udp
ufw --force enable

echo "==> Configuring Caddy auto-HTTPS for ${DOMAIN}..."
cat <<EOF > /etc/caddy/Caddyfile
${DOMAIN} {
    reverse_proxy 127.0.0.1:8787
}
EOF
systemctl enable caddy
systemctl restart caddy

echo "==> Creating systemd service faceit-udp.service..."
cat <<EOF > /etc/systemd/system/faceit-udp.service
[Unit]
Description=FACEIT 64-Tick WebRTC UDP Diagnostics Server (Chicago)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=${APP_DIR}
Environment=NODE_ENV=production
Environment=PORT=8787
Environment=UDP_PORT=40000
Environment=REGION_ID=chicago
Environment=REGION_CODE=ORD
Environment=REGION_CITY=Chicago, IL
Environment=REGION_LABEL=Chicago (US Central)
ExecStart=/usr/bin/node ${APP_DIR}/server.js
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable faceit-udp
systemctl restart faceit-udp

sleep 1
echo "==> Service status:"
systemctl status faceit-udp --no-pager -l | head -n 15
echo "==> Local health check:"
curl -s http://127.0.0.1:8787/info
echo ""
echo "==> DONE! Test https://${DOMAIN}/info in your browser."
