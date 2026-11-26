# Production image: API + inline worker + built web UI. ffmpeg (with libass, libx264) from Debian.
FROM node:22-trixie-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg fontconfig fonts-liberation fonts-dejavu-core ca-certificates \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
# Install dependencies first so code changes don't invalidate this layer.
COPY package.json package-lock.json ./
COPY packages/shared/package.json packages/shared/
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
RUN npm ci --no-audit --no-fund

COPY . .
RUN npm run build && npm prune --omit=dev --no-audit --no-fund \
 && ffmpeg -hide_banner -version | head -1

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8787 \
    DATA_DIR=/data \
    INLINE_WORKER=true
EXPOSE 8787
CMD ["node", "--import", "tsx", "apps/server/src/main.ts"]
