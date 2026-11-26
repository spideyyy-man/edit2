#!/usr/bin/env bash
# Deploys the committed code (HEAD) to a Hugging Face Docker Space. Run from the repo root in Git Bash:
#   deploy/huggingface/deploy.sh <hf-username> [space-name]
# The Space must already exist (SDK: Docker). Git asks for your Hugging Face username and an access token
# (write) the first time; Git Credential Manager stores it, so it never appears in this script or a log.
# The GitHub repo is untouched: a throwaway copy with a Space README is force-pushed to the Space.
set -euo pipefail
HF_USER="${1:?usage: deploy.sh <hf-username> [space-name]}"
SPACE="${2:-cutroom}"
SHA="$(git rev-parse --short HEAD)"
if [ -n "$(git status --porcelain)" ]; then echo "Note: uncommitted changes are NOT deployed (only HEAD is)."; fi

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
git archive HEAD | tar -x -C "$TMP"

# Spaces read their config from the README front matter. app_port matches the Dockerfile's PORT.
cat > "$TMP/README.md" <<'EOF'
---
title: Cutroom
emoji: 🎬
colorFrom: gray
colorTo: yellow
sdk: docker
app_port: 8787
pinned: false
---

AI-assisted video editor. Configure DATABASE_URL, DATABASE_SSL, SETTINGS_KEY and DATA_DIR in the Space settings.
EOF

cd "$TMP"
git init -q -b main
git add -A
git -c user.name="deploy" -c user.email="deploy@localhost" commit -q -m "Deploy $SHA"
git push --force "https://huggingface.co/spaces/$HF_USER/$SPACE" main
echo "Pushed $SHA. Build log: https://huggingface.co/spaces/$HF_USER/$SPACE?logs=build"
echo "App URL (after the build): https://${HF_USER}-${SPACE}.hf.space"
