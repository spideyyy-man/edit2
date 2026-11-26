#!/usr/bin/env bash
# One-time (idempotent) server setup for Ubuntu 22.04/24.04 on Oracle Cloud (ARM or x86).
# Run as root: sudo bash setup.sh <domain>
# Installs Node 22, ffmpeg, PostgreSQL, Caddy (automatic HTTPS), creates the database,
# a system user, /etc/cutroom.env with generated secrets, the systemd service, and opens ports 80/443.
set -euo pipefail
DOMAIN="${1:?usage: setup.sh <domain>}"
export DEBIAN_FRONTEND=noninteractive

apt-get update -y
apt-get install -y --no-install-recommends ca-certificates curl gnupg openssl ffmpeg postgresql \
  fontconfig fonts-liberation fonts-dejavu-core debian-keyring debian-archive-keyring apt-transport-https

# Node.js 22
if ! node --version 2>/dev/null | grep -q '^v22\.'; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -y nodejs
fi

# Caddy (reverse proxy with automatic Let's Encrypt certificates)
if ! command -v caddy >/dev/null; then
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor --yes -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' > /etc/apt/sources.list.d/caddy-stable.list
  apt-get update -y
  apt-get install -y caddy
fi

# Service user and directories
id cutroom >/dev/null 2>&1 || useradd --system --home-dir /var/lib/cutroom --shell /usr/sbin/nologin cutroom
mkdir -p /opt/cutroom/releases /var/lib/cutroom
chown cutroom:cutroom /var/lib/cutroom
chmod 750 /var/lib/cutroom

# Database + secrets (generated once, never overwritten)
if [ ! -f /etc/cutroom.env ]; then
  DBPASS="$(openssl rand -hex 24)"
  sudo -u postgres psql -v ON_ERROR_STOP=1 -q -c "CREATE ROLE cutroom LOGIN PASSWORD '${DBPASS}';"
  sudo -u postgres createdb -O cutroom cutroom
  umask 077
  cat > /etc/cutroom.env <<EOF
NODE_ENV=production
HOST=127.0.0.1
PORT=8787
DATA_DIR=/var/lib/cutroom
DATABASE_URL=postgres://cutroom:${DBPASS}@127.0.0.1:5432/cutroom
SETTINGS_KEY=$(openssl rand -base64 32)
WORKER_CONCURRENCY=2
MAX_UPLOAD_MB=4096
EOF
  chown root:cutroom /etc/cutroom.env
  chmod 640 /etc/cutroom.env
fi

# systemd service (runs the current release as the unprivileged user)
cat > /etc/systemd/system/cutroom.service <<'EOF'
[Unit]
Description=Cutroom video editor
After=network-online.target postgresql.service
Wants=network-online.target

[Service]
User=cutroom
Group=cutroom
WorkingDirectory=/opt/cutroom/current
EnvironmentFile=/etc/cutroom.env
ExecStart=/usr/bin/node --import tsx apps/server/src/main.ts
Restart=always
RestartSec=3
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=full
ProtectHome=true
ReadWritePaths=/var/lib/cutroom

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable cutroom >/dev/null

# HTTPS reverse proxy
cat > /etc/caddy/Caddyfile <<EOF
${DOMAIN} {
	encode gzip
	reverse_proxy 127.0.0.1:8787
}
EOF
systemctl reload caddy 2>/dev/null || systemctl restart caddy

# Oracle's Ubuntu images block inbound ports with iptables; open 80 and 443 and persist.
for port in 80 443; do
  iptables -C INPUT -p tcp -m state --state NEW --dport "$port" -j ACCEPT 2>/dev/null \
    || iptables -I INPUT 5 -p tcp -m state --state NEW --dport "$port" -j ACCEPT
done
if command -v netfilter-persistent >/dev/null; then netfilter-persistent save >/dev/null; fi

echo "setup ok: node $(node --version), $(ffmpeg -hide_banner -version | head -1 | cut -d' ' -f1-3), caddy for ${DOMAIN}"
