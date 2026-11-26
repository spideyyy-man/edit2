# Architecture

## Shape

```
apps/web  (React 18 + Vite + Tailwind 4, TanStack Query, Zustand)
   │  REST/JSON, cookie session, polling for job status
apps/server (Fastify 5, TypeScript via tsx)
   ├─ routes/      auth, projects+timeline+versions, assets+jobs, editing (sync, rough cut, b-roll, captions, QC, export)
   ├─ jobs.ts      Postgres-backed queue (claim with FOR UPDATE SKIP LOCKED), retries, timeouts, recovery, events
   ├─ processing   probe/thumbnail/proxy/waveform, analysis, transcription, sync handlers
   ├─ render/      plan.ts (timeline → ffmpeg graph + ASS, pure) · render.ts (run + validate output)
   ├─ editing.ts   rough cut, caption mapping, B-roll ranking (pure, tested)
   ├─ media/       ffmpeg wrapper (spawn, arg arrays, timeouts) · correlate.ts (FFT onset alignment)
   ├─ providers.ts transcription (OpenAI Whisper API / local faster-whisper) and vision (Anthropic) adapters
   └─ storage.ts   Storage interface; local-disk adapter
packages/shared  canonical timeline model + pure edit ops + captions + API schemas (zod), used by both sides
```

`worker-main.ts` runs the same handlers as a separate process (production, `INLINE_WORKER=false`).

## Key decisions

| Decision | Why |
|---|---|
| **Timeline = one validated JSON document per project** (`timelines.data`, with `revision`) rather than normalized `tracks`/`clips` tables | Edits are whole-document transforms (undo/redo, split, ripple); atomic save with optimistic concurrency is trivial; schema-validated on every write; versions are snapshots. Tracks/clips/captions/graphics/audio effects all live in this document. Querying across clips isn't needed. |
| Integer **frames** at timeline fps for all timeline positions | Frame accuracy; seconds only at I/O boundaries. `rescaleTimeline` on fps change. |
| Non-destructive: clips reference `assetId` + `sourceIn`/`duration` | Originals never modified; proxies/thumbnails/waveforms stored beside them. |
| **Postgres job queue** instead of Redis | One less service; `SKIP LOCKED` is enough at this scale; jobs, events and results are in the same DB. |
| **PGlite** fallback when `DATABASE_URL` is empty | No credentials needed to run/test; real Postgres SQL. Dev only (single process, relaxed durability). Production requires Postgres. |
| Plain parameterized SQL, hand-written migrations | Small surface; no ORM needed. `migrations.ts` is append-only. |
| ffmpeg built-ins for analysis (scene score, silencedetect, blackdetect, freezedetect, volumedetect) | No Python/OpenCV dependency; real measurements. |
| Captions + text graphics rendered with **libass (ASS)** via ffmpeg `subtitles` filter | One renderer for captions, lower thirds, titles, callouts, karaoke word highlight; animations via ASS tags. Browser preview mirrors layout with shared `resolveTextStyle`. |
| Sync = onset-envelope cross-correlation (FFT), with prominence-based confidence | Robust to different mics/gain; honest "no reliable match" when ambiguous. |
| Export job carries the **timeline snapshot** | The file always corresponds to the revision it was requested from. |
| Rough cut / B-roll / captions are **rule-based and labelled as such**; AI providers are optional adapters | Never present simulated output as AI. |

## Data model (Postgres)

users, sessions (hashed tokens), workspaces, workspace_members (owner/editor/viewer), projects (settings jsonb, soft delete, archive),
assets (content-detected kind, sha256 dedupe per project, metadata jsonb, role, description, tags), jobs (+ job_events),
analysis_results (per asset & kind, with method/provider/source/approval), transcripts (segments with word timing),
sync_records (offset, confidence, method, approval), suggestions (cut/broll, batch, status, reason, method),
timelines (document + revision), project_versions (snapshots), exports (settings, revision, probe, QC), audit_log.

## Processing pipeline

upload → content validation (ffprobe / subtitle parse) → `probe` job (metadata, thumbnail, 540p proxy if not browser-playable, waveform)
→ `analyze` job (scenes, quality, silence, loudness, optional vision) → user-triggered: `transcribe`, `sync`
→ synchronous, cheap edit operations (rough cut propose/apply, B-roll propose/apply, caption generation) → `render` job (preview or export)
→ post-render validation (decode, duration, resolution, audio, unexpected black, frozen, clipping).

## Storage

`Storage` (storage.ts) has two adapters behind one interface. Media tools always work on local files:
`ensureLocal(key)` returns a local path (S3: downloads into the cache once, de-duplicating concurrent requests), `putFile(key, tmp)` commits a finished file (S3: multipart-capable upload via lib-storage, then keeps the cached copy).
Serving: local files stream with Range support; in S3 mode media redirects to a presigned URL and small files (thumbnails, waveforms) are proxied.

## Uploads

Small files: one multipart request. Files > 32 MB (client side): resumable sessions — `POST /api/projects/:id/uploads` → `PUT /api/uploads/:id?offset=N` (raw chunks, server file length is the offset authority, 409 tells the client where to resume) → `POST …/complete`, which runs the same `ingestFile` validation/dedupe path. The browser remembers the session per file, so a reload resumes.

## Teams

Workspaces have members with owner/editor/viewer roles (`workspace_members`). Owners create single-use invite links (`workspace_invites`, hashed tokens, bound to an email, 7-day expiry). Access to every project resource is resolved through membership, so removing a member revokes access immediately.

## Extending

- **New AI provider**: add an adapter in `providers.ts`; results must set `source: 'real'` and `provider`.
- **Desktop companion**: the engine (`packages/shared`, `render/plan.ts`, `media/*`) has no HTTP dependency and can run locally.
