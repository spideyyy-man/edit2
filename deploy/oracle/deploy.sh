#!/usr/bin/env bash
# Deploys the committed code (HEAD) to the Oracle VM over SSH. Run from the repo root in Git Bash:
#   deploy/oracle/deploy.sh <server-ip> [domain]
# Default domain: <ip-with-dashes>.sslip.io (free DNS that resolves to the IP; Caddy gets a real HTTPS cert).
# Env: SSH_KEY (default ~/.ssh/cutroom_oracle), SSH_USER (default ubuntu).
set -euo pipefail
IP="${1:?usage: deploy.sh <server-ip> [domain]}"
DOMAIN="${2:-$(echo "$IP" | tr . -).sslip.io}"
KEY="${SSH_KEY:-$HOME/.ssh/cutroom_oracle}"
USER_="${SSH_USER:-ubuntu}"
SSH=(ssh -i "$KEY" -o StrictHostKeyChecking=accept-new -o ServerAliveInterval=30 "$USER_@$IP")
REL="$(git rev-parse --short HEAD)-$(date +%Y%m%d%H%M%S)"

if [ -n "$(git status --porcelain)" ]; then echo "Note: uncommitted changes are NOT deployed (only HEAD is)."; fi

echo "==> server setup (idempotent)"
"${SSH[@]}" "sudo bash -s -- '$DOMAIN'" < deploy/oracle/setup.sh

echo "==> uploading release $REL"
"${SSH[@]}" "sudo mkdir -p /opt/cutroom/releases/$REL && sudo chown $USER_ /opt/cutroom/releases/$REL"
git archive --format=tar HEAD | "${SSH[@]}" "tar -x -C /opt/cutroom/releases/$REL"

echo "==> installing and building on the server"
"${SSH[@]}" "set -e; cd /opt/cutroom/releases/$REL
  npm ci --no-audit --no-fund
  npm run build
  npm prune --omit=dev --no-audit --no-fund
  sudo ln -sfn /opt/cutroom/releases/$REL /opt/cutroom/current
  sudo systemctl restart cutroom
  for i in \$(seq 1 60); do curl -fsS http://127.0.0.1:8787/api/health >/dev/null && break; sleep 2; done
  curl -fsS -o /dev/null -w 'health %{http_code}\n' http://127.0.0.1:8787/api/health
  # keep the 3 newest releases for rollback
  ls -1dt /opt/cutroom/releases/* | tail -n +4 | xargs -r sudo rm -rf"

echo "==> public check"
for i in $(seq 1 30); do curl -fsS -o /dev/null "https://$DOMAIN/api/health" && break; sleep 4; done
curl -sS -o /dev/null -w "https://$DOMAIN -> %{http_code}\n" "https://$DOMAIN/api/health"
echo "Rollback: ssh in, 'sudo ln -sfn /opt/cutroom/releases/<older> /opt/cutroom/current && sudo systemctl restart cutroom'"
