#!/usr/bin/env bash
# Installs the Sahayogi server and website on an Ubuntu 24.04 VM.
# Run from the folder that holds sahayogi-server.tgz:  bash setup.sh
# Safe to run again after uploading a newer package: attendance data in /var/lib/sahayogi is kept.
set -euo pipefail

DOMAIN="${DOMAIN:-attendance.kartiksingla.in}"
cd "$(dirname "$0")"
test -f sahayogi-server.tgz || { echo "sahayogi-server.tgz is not in this folder"; exit 1; }

sudo apt-get update
sudo apt-get install -y curl
curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash -
sudo apt-get install -y nodejs caddy

id sahayogi >/dev/null 2>&1 || sudo useradd --system --no-create-home --shell /usr/sbin/nologin sahayogi
sudo mkdir -p /opt/sahayogi /var/lib/sahayogi
sudo tar -xzf sahayogi-server.tgz -C /opt/sahayogi
sudo chmod -R a+rX /opt/sahayogi
sudo chown -R sahayogi:sahayogi /var/lib/sahayogi
sudo chmod 700 /var/lib/sahayogi

sudo tee /etc/systemd/system/sahayogi.service >/dev/null <<EOF
[Unit]
Description=Sahayogi attendance server
After=network.target

[Service]
User=sahayogi
WorkingDirectory=/opt/sahayogi
ExecStart=/usr/bin/node server/index.js
Restart=always
Environment=HOST=127.0.0.1 PORT=8090 DATA_DIR=/var/lib/sahayogi
Environment=COOKIE_SECURE=1 TRUST_PROXY=1 DEFAULT_TIMEZONE=Asia/Kolkata
Environment=PUBLIC_ORIGIN=https://$DOMAIN

[Install]
WantedBy=multi-user.target
EOF

# Keep the previous Caddy settings in case another site was configured there.
if [ -f /etc/caddy/Caddyfile ]; then
  sudo cp /etc/caddy/Caddyfile "/etc/caddy/Caddyfile.bak.$(date +%s)"
fi
sudo tee /etc/caddy/Caddyfile >/dev/null <<EOF
$DOMAIN {
    reverse_proxy 127.0.0.1:8090
}
EOF

sudo systemctl daemon-reload
sudo systemctl enable sahayogi caddy
sudo systemctl restart sahayogi caddy

sleep 3
if curl -fsS http://127.0.0.1:8090 >/dev/null; then
  echo "Server is running. Open https://$DOMAIN"
  echo "First admin password:  sudo cat /var/lib/sahayogi/INITIAL_ADMIN_PASSWORD.txt"
else
  echo "Server did not answer. See:  sudo journalctl -u sahayogi -n 50"
  exit 1
fi
