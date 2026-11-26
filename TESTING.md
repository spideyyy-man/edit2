# Testing

## Commands
| Command | What runs | Time on this machine |
|---|---|---|
| `npm test` | unit + integration (real media, real ffmpeg) incl. process-kill crash test | ~5 min |
| `npm run e2e` | builds the web app, starts a fresh server, runs the Playwright journey in Edge | ~2.5 min |
| `npm run test:large` | opt-in: 1.1 GB uploads (writes ~3.5 GB temp) | ~2.5 min + fixture generation |
| `npm run typecheck` | tsc for shared, server, web | |

## What is covered
- **Unit**: frame/timecode math, edit ops (split/trim/move/snap/rescale, immutability), captions + SRT/VTT, rough cut, caption mapping through cuts, B-roll ranking, FFT sync alignment (incl. aliasing regression).
- **Pipeline (real media)**: upload → analysis → honest STT failure → sync (+750 ms ±20) → rough cut with clean audio → captions → B-roll → graphics/logo (409 on stale revision) → QC → export → ffprobe + pixel check of the lower third.
- **Security**: auth, CSRF header, cross-origin rejection, cross-user isolation, validation, path traversal.
- **Resumable uploads** (`uploads.test`): chunking, offset mismatch → 409 with resume point, resume after "reload", early-complete refused, oversize chunk → 413 with offset unchanged, other users get 404, dedupe, content validation at completion, size limit, abort cleans the part file.
- **Teams** (`team.test`): email-bound single-use invites, wrong account refused, editor/viewer permissions, role change, revoke, member removal revokes access, owner can't be removed, leaving, new projects land in the creator's own workspace.
- **S3 storage** (`s3.test`, against an in-memory S3-compatible server — not a real provider): originals + thumbnails + waveforms in the bucket, S3 multipart for a 12 MB file, signed media URLs (TTL, Range), CSP origin, re-download after the local cache is wiped, render + signed download with `Content-Disposition`, deletion removes objects.
- **Crash recovery** (`crash.test`): real server process with inline worker; a 2-minute render is hard-killed (whole process tree, incl. ffmpeg) at ≥3 % progress; restart on the same DB → job requeued, attempt 2/2 succeeds, 120 s output, session cookie survives.
- **Large uploads** (`large-upload.test`, opt-in): 1.13 GB WAV over real HTTP via resumable (32 MB chunks) and single multipart request; both stored byte-identical (SHA-256); then probe/waveform/analysis of the 98-minute file.
- **Browser** (`e2e/journey.spec.ts`): register → project → upload 6 files (fake rejected) → analysis + SRT transcript → auto-sync +750 ms + approve → rough cut → captions → lower third → **timeline drag (+60 frames), trim (−30 frames), split, undo — each checked against the saved server timeline** → QC 0 errors → 720p export → download + ffprobe duration matches timeline → invite a teammate who registers through the link and sees the shared project → no horizontal overflow on 15 pages at 390 px.

## Latest results — 2026-11-18
```
npm test         Test Files 8 passed | 1 skipped (9)   Tests 32 passed | 1 skipped (33)
npm run e2e      1 passed (2.3m)
test:large       1 passed — resumable 32.1 s, multipart 15.8 s, peak RSS growth 183 MB
tsc              shared/server/web: 0 errors
```

## Defects found by testing (all fixed)
1. Sync lag aliasing beyond clip length → clamped lag range + regression test.
2. Slow uploads on embedded Postgres → relaxed durability (dev DB) + real two-at-a-time upload queue.
3. Base CSS overrode Tailwind utilities; stale static assets after rebuild; phone-width overflow; misleading loading state; unreliable sync approvable without warning.
4. Resumable upload: an oversized chunk hung the request (stream error never settled) → drain-and-reject design.
5. New projects of an invited editor would have been created in the inviter's workspace (role sort order) → own workspace first.

## Not yet covered
Ducking level measurement; real S3/R2 bucket; transcription/vision providers (no credentials); multi-instance API (upload lock is in-process).
