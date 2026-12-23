# Deployment

**Status:** Render blueprint ready in the repo; the service is created when the owner applies it in the Render dashboard (needs their Render account).

## Requirements
- Node 22+, ffmpeg/ffprobe 6+ (with libass + libx264) on API and worker hosts.
- PostgreSQL 14+ (`DATABASE_URL`). PGlite is refused in production.
- Storage: either a persistent disk shared by API and workers (`STORAGE=local`), or an S3-compatible bucket (`STORAGE=s3`) — then each host only needs scratch disk for its cache. Bucket must be private; the app hands out signed URLs.
- With several API instances, route `/api/uploads/*` with sticky sessions (the per-upload chunk lock is in-process).
- HTTPS termination in front of the API (cookies are `Secure` in production).

## Render (configured: `render.yaml` + `Dockerfile`)
1. Render Dashboard → **New → Blueprint** → connect GitHub and select `spideyyy-man/cutroom` → **Apply**.
2. Render creates: web service `cutroom` (Docker, Starter, 20 GB disk at `/data`), Postgres `cutroom-db`, and a generated `SETTINGS_KEY`. First build takes ~5–10 min.
3. Open the service URL → register: **the first account becomes the administrator** — do this immediately after deploy.
4. Settings → AI providers: add OpenAI / Anthropic keys if wanted.
- Pushing to `main` redeploys automatically. Rollback: Render → service → Deploys → pick an earlier deploy → Rollback.
- Starter has 512 MB RAM; if 1080p exports fail with out-of-memory, change `plan` to `standard`.
- A service with a disk runs a single instance (no horizontal scaling) — fine for the inline worker.

## Settings page vs environment
API keys, local Whisper, vision model, product name and upload limits can be set by an administrator on **Settings** (the first account registered is the administrator). Values saved there override the environment variables below and apply without a restart, including in separate worker processes. Database, storage and worker topology stay environment-only.

**First run.** While there are no accounts, the server writes a one-time code to `DATA_DIR/setup-code.txt`, and the first account (the administrator) can only be created with it. `START_EDIT2.bat` opens the browser with the code already filled in; on a server, open `https://<host>/?setup=<code>` yourself. After that, accounts are by invitation (`REGISTRATION`).

## Environment variables
| Name | Required | Default | Purpose |
|---|---|---|---|
| `NODE_ENV` | yes (prod) | development | `production` enables secure cookies and requires DATABASE_URL |
| `TRUST_PROXY_HOPS` | no | 1 in prod, else 0 | reverse proxies in front of the server whose `X-Forwarded-For` is trusted for the client address (rate limits). Set `0` when nothing proxies the server, or clients can forge their address |
| `REGISTRATION` | no | invite | who may create an account after the first: `invite` (an address with a pending workspace invite) or `open` (anyone) |
| `DATABASE_URL` | prod | — | Postgres connection string |
| `PORT` / `HOST` | no | 8787 / 127.0.0.1 | listen address (`0.0.0.0` in containers) |
| `DATA_DIR` | no | ./data | storage, temp files (and PGlite in dev) |
| `BRAND_NAME` | no | Cutroom | product name shown in UI |
| `MAX_UPLOAD_MB`, `MAX_FILES_PER_UPLOAD`, `MAX_ASSETS_PER_PROJECT` | no | 4096, 20, 500 | upload limits |
| `MAX_OPEN_UPLOADS`, `MIN_FREE_DISK_MB` | no | 8, 2048 | uploads one person may have in progress; free space every upload must leave on the storage drive |
| `SESSION_DAYS` | no | 14 | session lifetime |
| `COOKIE_SECURE` | no | on in prod | override cookie `Secure` |
| `INLINE_WORKER` | no | true | set `false` on API when running a separate worker |
| `WORKER_CONCURRENCY` | no | 2 | parallel jobs per worker |
| `JOB_TIMEOUT_MIN` | no | 60 | per-job hard timeout |
| `FFMPEG_PATH`, `FFPROBE_PATH`, `FFMPEG_THREADS` | no | `.tools/ffmpeg/` from `npm run setup`, then PATH; 0 | media tools |
| `STORAGE` | no | local | `s3` stores media in an S3-compatible bucket (AWS S3, Cloudflare R2, MinIO…); `DATA_DIR/storage` becomes a local cache |
| `S3_BUCKET`, `S3_REGION` | with s3 | —, auto | bucket and region (`auto` for R2) |
| `S3_ENDPOINT`, `S3_FORCE_PATH_STYLE` | with non-AWS s3 | —, false | custom endpoint (R2/MinIO); path-style for MinIO |
| `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` | with s3 | — | credentials (or the standard AWS credential chain) |
| `SIGNED_URL_TTL_SEC` | no | 900 | lifetime of direct media/download URLs |
| `STORAGE_CACHE_DAYS` | no | 3 | S3 mode: local cached copies unused this long are evicted |
| `SETTINGS_KEY` | prod | key file in DATA_DIR | 32-byte base64 key that encrypts API keys saved on the Settings page (`node -e "console.log(crypto.randomBytes(32).toString('base64'))"`). Keep it out of the DB backups |
| `OPENAI_API_KEY` | optional | — | enables Whisper transcription |
| `WHISPER_PYTHON`, `WHISPER_MODEL` | optional | auto-detect `.venv-whisper/` (made by `npm run setup`), base | local faster-whisper instead of OpenAI. That interpreter also runs the film crew's audio tools, which need `scipy` and `soxr` (`pip install scipy soxr`), and the face check that keeps the speaker in frame in vertical and square cuts, which needs `opencv-python-headless` (without it framing stays centred) |
| `YT_DLP_PATH` | no | `.tools/yt-dlp/` from `npm run setup`, then PATH, then `python -m yt_dlp` | imports YouTube links in Clips; `off` disables them |
| `CLOUD_RENDER_REPO` | no | — | private GitHub repository (`owner/name`) for cloud renders, prepared with `npm run cloud:setup`. The server needs the GitHub CLI (`gh`), signed in with access to it |
| `SAMPLES_DIR` | no | DATA_DIR/samples | instrument sample banks for the composer (about 1.4 GB, CC0/CC-BY); fill it with `npx tsx apps/server/scripts/fetch-samples.mts all` |
| `ANTHROPIC_API_KEY`, `ANTHROPIC_MODEL` | optional | —, claude-sonnet-5-6 | enables shot descriptions (or run keyless via the local Claude Code CLI) |
| `PIPER_PATH`, `PIPER_VOICE` | optional | auto-detect `.piper/`, then Piper in `.venv-whisper/` | local, keyless TTS for generated narration (Piper binary + `.onnx` voice); used when no `OPENAI_API_KEY` |
| `SCULTA_PATH` | optional | auto-detect `.sculta/` | [Sculta](https://github.com/wrong-nebula/sculta) 0.4.7, the 3D modeller crew scenes use for hero objects (`model3d`). `npm run setup` puts the pinned release in `.sculta/`. It is GPL-3.0: EDIT2 only runs it as a separate program; an image that ships it must carry its licence and source link. Without it, scenes build their 3D in three.js alone |
| `VISUAL_ENGINE` | optional | auto | AI-Production scene visuals: `render` (animated Three.js scenes), `image` (one still/card per scene), or `auto` (render when a Chromium is present, else image) |
| `SCENE_HW_TIMEOUT_MS`, `SCENE_SW_TIMEOUT_MS` | optional | 45000, 90000 | per-scene render budgets: the renderer tries hardware WebGL within the first, then lean software WebGL within the second, then falls back to a still card — so a stalled GPU/GL context degrades gracefully instead of hanging |
| `SCENE_AUTHOR_TIMEOUT_MS` | optional | 60000 | per-scene budget for Claude to author the Three.js scene code; a stalled generation is killed and falls back to a still |
| `SCENE_RENDER_MAX` | optional | 4 | how many scenes get the expensive author+render path (the rest are stills); caps total load so a render-engine production finishes in bounded time on a memory-constrained machine |

**Rendering on each person's own Claude** uses the `S3_*` settings even with `STORAGE=local`. Add a lifecycle rule to the bucket that
deletes objects under `cloud/` after one day: EDIT2 deletes them itself, but not after being killed mid-render, and a film that was
being sent back at the moment of a cancel can stay.

## Processes
```bash
npm ci && npm run build
NODE_ENV=production INLINE_WORKER=false npm start                    # API + UI
NODE_ENV=production npm run worker -w @cutroom/server                 # 1..n workers
```
Migrations run automatically on start (append-only, transactional). Health: `GET /api/health`.

## Backup / rollback
- **Embedded database** (no `DATABASE_URL`): EDIT2 makes a copy once a day in `DATA_DIR/backups/edit2-<date>.tar.gz` and keeps the newest 7. It waits until no work is running and about 400 MB of memory is free, so leave EDIT2 open for a while. Uploaded media and exports are not in it. To restore:
  1. Stop EDIT2.
  2. In the data folder (`data`), rename `pglite` to `pglite-old` and make a new, empty folder `pglite`.
  3. In a terminal in that new folder, run `tar -xzf ../backups/edit2-<date>.tar.gz` (Windows 10 and later have `tar`).
  4. Start EDIT2. When all is well, delete `pglite-old`.
- Back up Postgres (PITR) and the storage volume together; restoring one without the other leaves dangling references (QC reports them as missing media).
- `DATA_DIR/claude` holds each person's Claude sign-in (one folder per user). Protect and back it up like the database; it is not in the DB backups. Saved API keys are in the database, encrypted with `SETTINGS_KEY`.
- Signing in with a Claude account works only from the computer the server runs on (it opens Anthropic's page in a browser there), and it is off whenever `TRUST_PROXY_HOPS` is above 0 or a request carries forwarding headers. On a hosted server people use an API key until part 4 of the design (`docs/superpowers/specs/2026-12-20-edit2-own-claude-design.md`).
- Rollback = deploy previous build; migrations are additive so older code keeps working unless a migration note says otherwise.
