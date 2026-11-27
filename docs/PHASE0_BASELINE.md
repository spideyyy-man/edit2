# Phase 0 — Baseline, isolation and four-case map

Recorded 2026-11-27 against the code as found (CHANGELOG v0.5.15). Git baseline: commit `a6ff08a`.

## 1. Boundary

| Item | Verified state |
|---|---|
| Authorised root | `D:\spideyy\Automation and Agents\EDIT2` |
| Protected siblings | `EDIT` exists. `EDIT1` **does not exist** on disk (the directive names it; nothing to protect yet, but the guard covers it). Contents were not inspected. |
| Version control | EDIT2 had **no Git repository**. Initialised; the untouched code is commit `a6ff08a`. |
| Runtime guard | `apps/server/src/isolation.ts` — `loadConfig()` throws if `dataDir`, `storageDir`, `tmpDir`, `webDist`, Whisper/Piper/Chromium/Claude paths resolve (after following junctions/symlinks, case-insensitive) inside `EDIT` or `EDIT1`. Applies to the API, the worker and every test. |
| Static guard | `apps/server/test/isolation.test.ts` — fails if any tracked code/config file hard-codes a sibling path, or if a top-level entry / workspace link resolves outside EDIT2. |
| Own resources | DB: embedded PGlite in `EDIT2/data/pglite` (or `DATABASE_URL`). Storage/tmp: `EDIT2/data/`. Logs: `EDIT2/logs/`. Dependencies: `EDIT2/node_modules`, `.venv-whisper`, `.piper`. Ports: API 8799, Vite dev 5273 (both overridable: `PORT`, `vite.config.ts`). |
| Not verifiable without inspecting EDIT | Whether EDIT also defaults to 8799. EDIT2 was originally forked from EDIT (README), so a clash is plausible; `scripts/common.ps1` already refuses to start on a busy port. Run one project at a time or set `PORT`. |

## 2. Baseline results (before any phase change)

| Check | Result |
|---|---|
| `npm run typecheck` (shared, server, web) | pass |
| `npm run build` (web) | pass, 46 s |
| `npm test` (3 shards, ~25 min on this machine) | 150 tests: **146 passed, 3 skipped** (opt-in large upload, key-gated Claude, one env-gated), **1 failed + 1 file hook timeout** — `keyless-smoke` (local Whisper) and `loudness-envelope` (PGlite start) hit the 60 s timeout while typecheck/build ran in parallel. Re-run alone: both pass (3/3). Treat as load-sensitive timeouts, not defects. |
| `isolation.test.ts` (new) | 4/4 pass |

## 3. Architecture (verified from code)

- **Web**: React 18 + Vite + Tailwind 4, TanStack Query, Zustand. Routes: `/` projects dashboard, `/new`, `/p/:id/*` manual 12-stage editor, `/ai`, `/ai/new`, `/ai/:pid` AI Production, `/team`, `/settings`.
- **Server**: Fastify 5 (tsx). Postgres job queue (`SKIP LOCKED`), ffmpeg wrapper, render planner (timeline → ffmpeg graph + libass), providers (Whisper API / local faster-whisper, Claude Code CLI or API for vision + reasoning, OpenAI/Piper TTS, OpenAI/Pollinations/local images, Pexels/Jamendo stock, local Three.js scene render).
- **Shared**: `packages/shared` — the one canonical timeline document (integer frames, tracks/clips/captions/graphics/audio FX) + pure edit ops + zod schemas. Manual editor and AI Production both write it; render reads it.
- **DB tables**: users, sessions, workspaces, workspace_members, workspace_invites, projects, assets, uploads, jobs, job_events, analysis_results, transcripts, sync_records, suggestions, timelines, project_versions, exports, audit_log, app_settings, productions, production_stages, production_stage_versions, production_approvals, production_assets, production_events.
- **AI Production engine** (`ai/production/engine.ts`): DB-backed per-stage state machine, background stage jobs, auto-advance, approval pauses, versioned outputs, downstream invalidation, restart resume.

## 4. Four-case map (directive case → code)

The directive's four cases map onto four code scenarios. Cases 2 and 3 share `audio_only` and are split by `audioContent`; case 4 covers two code scenarios. **This mapping is kept as-is.**

| Directive case | Code scenario | Stage order (`stages.ts` ORDER) | Audio rule (`compose.ts`) |
|---|---|---|---|
| 1 Idea only | `idea_only` | concept → script → storyboard → visuals → voiceover → music → graphics → captions → sound → compose → qc → export (rough cut skipped) | voiceover only if a TTS provider exists (OpenAI or local Piper); otherwise silent and `narrated:false`, QC flags it. Keyless ambient bed when no music. |
| 2 Audio / narration | `audio_only`, audioContent narration / podcast / mixed | analyze → transcribe → concept → storyboard → visuals → graphics → captions → sound → compose → qc → export | supplied audio is the primary track, never replaced; captions from its transcript |
| 3 Music only | `audio_only`, audioContent `music` | same list; transcribe + captions **skipped** (no speech) | music is primary; never captioned; no extra music bed laid over it |
| 4 Existing video | `video_only` (embedded audio) | analyze → transcribe → concept → roughcut → voiceover → music → broll → graphics → captions → sound → compose → qc → export. With speech in the footage, concept + voiceover are skipped (talking head). | embedded audio preserved |
| 4 Video + separate clean audio | `video_plus_audio` | analyze → transcribe → sync → roughcut → broll → graphics → captions → sound → compose → qc → export | sync offset applied, scratch audio muted, clean audio used; no usable sync ⇒ warns and keeps the embedded audio |

Classifier: `ai/intake.ts` `classifyIntake` — deterministic; user can force a mode, mismatch is reported. Dependencies are linear over the applicable stages (`planProductionStages`).

### Defects found while mapping — **fixed in Phase 2** (see CHANGELOG 0.6.0)

Phase 2 also found the root cause sat one step earlier: upload names any audio "voiceover" unless the filename says music, so the user-role check never saw "music" either. A second defect turned up alongside: audio-only compose took the first uploaded audio as primary, so a music bed uploaded before the narration replaced it.

1. **Unlabelled music is treated as speech.** `summaries()` (`stages.ts:114`) never passes `speechRatio`, and `isCleanSpeechAudio` treats unlabelled audio with unknown speech ratio as speech. Effects: case 3 with a music file whose role was not set ⇒ classified narration ⇒ music gets transcribed and captioned. Case 4 with video + an unlabelled music file ⇒ `video_plus_audio` ⇒ sync attempted against music and the footage's own audio muted. Today only a manual role or mode choice prevents it. The silence-based ratio the classifier comment mentions would not help either: music has little silence, so it reads as "speech-like".

## 5. Capability matrix (as found)

Status: **Working** (implemented, has tests) · **Partial** · **Blocked** (needs credentials/infra) · **Missing**.

| Area | Status | Evidence / gap |
|---|---|---|
| Four-case intake + stage plans | Working (defect above) | `intake.test.ts`, `production-scenarios.test.ts`, `production-e2e.test.ts` |
| Persistent orchestration, approvals, invalidation, restart | Working | `production.test.ts`, `crash.test.ts` |
| Canonical timeline + manual editor | Working | `engine.test.ts`, e2e journey |
| Media analysis (scenes, black/freeze, silence, R128 loudness) | Working | `pipeline.test.ts`, `loudness.test.ts`, `silence.test.ts` |
| Speech-to-text | Working locally if `.venv-whisper` has faster-whisper; else Blocked | `keyless-smoke.test.ts` |
| Vision shot descriptions | Working via Claude Code CLI when signed in; off under test | |
| Audio sync (FFT onset + self-consistency) | Working | `correlate.test.ts` |
| Rough cut (silence/filler/stutter, emphasis pacing) | Working | `roughcut.test.ts`, `editing.test.ts` |
| B-roll ranking (TF-IDF) | Partial — uploaded clips only | `broll.test.ts` |
| Stock media (Pexels, Jamendo) | Blocked without keys; honest `unavailable` | `production-stock.test.ts` |
| Image generation | OpenAI (key) / Pollinations (remote opt-in) / local procedural card (labelled) | `media-generate.test.ts` |
| Animated scenes (Claude-authored Three.js, offline render) | Partial — reliable only for a few scenes on this machine | `scene-render.test.ts` |
| Live-action video generation | Blocked — no provider | |
| TTS | Working locally (Piper, `.piper/`) or OpenAI | `tts-piper.test.ts` |
| Music generation | Missing (keyless ambient drone only, labelled `rule`) | |
| Motion graphics (titles, lower thirds, callouts, kinetic text) | Working (libass) | |
| Captions (karaoke, CPS governance, SRT/VTT) | Working | `captions.test.ts` |
| Sound (ducking, EQ, denoise, fades, loudness revise) | Working | `ducking.test.ts`, `render-revise.test.ts` |
| Render + post-render validation | Working (decode, duration, resolution, audio, black/frozen, clipping) | `pipeline.test.ts` |
| QC creative evaluation of the rendered video (vision) | Missing — QC is technical + rule findings only | |
| Natural-language revision → timeline ops | Missing — revisions are stage re-runs with free-text feedback | |
| Client / brand profiles, preference learning | Missing | no tables |
| Production templates | Missing | |
| Review / delivery / archive for clients | Partial — exports + project archive only | |
| Teams, auth, invites | Working | `team.test.ts` |
| Deployment | Blocked — host decision | DEPLOYMENT.md |

## 6. Contradictions in existing docs

| Doc | Claim | Reality |
|---|---|---|
| PROJECT.md (AI Production table) | "Text-to-speech … No local TTS" | Local Piper TTS is implemented and auto-detected (IMPLEMENTATION_PLAN, `tts-piper.test.ts`). |
| CLAUDE.md §4 | Lists EDIT and EDIT2 only | Directive also protects EDIT1, which does not exist yet. |
| IMPLEMENTATION_PLAN.md | 15-phase "editor" plan, all VERIFIED | That plan predates this directive; it is kept as history. The new 16-phase plan is tracked in `docs/PRODUCTION_COMPANY_PLAN.md`. |
| Directive §4 | "Tailwind CSS" | Tailwind 4 (`@tailwindcss/vite`). |
| Stray file | `Graphics.tsx` at repo root, 0 bytes | Unused; left in place (not deleted without the owner's say). |
