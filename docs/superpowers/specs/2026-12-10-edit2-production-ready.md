# EDIT2: production-ready product — design and roadmap

Status: **builder's design, user delegated the how** ("make this a complete production ready product, do whatever is needed", 2026-12-10). Sources of intent: the production-company directive (2026-11-26, `docs/PRODUCTION_COMPANY_PLAN.md`), the foundation and skill-system designs (2026-12-06/07), and the 2026-12-10 conversation.

## 1. Intent

EDIT2 is a video production company in a box. The person brings taste, direction and approval; EDIT2 does the production. Its edge over similar tools is **control**: every department is run by a specialist with its own skills and critic, and the person decides, per department, how much they want to approve. The only paid dependency is the person's **Claude subscription** (no API keys, no paid generators, no HeyGen).

## 2. What "production-ready" means here

A release is production-ready when, on this laptop and on a Claude subscription alone:

1. **Control.** The person can run any production approval-driven, balanced or autonomous, change any department's level while it runs, and send back work after the chain moved on without losing unrelated approved work.
2. **Four cases intact.** Idea, narration audio, footage, footage + clean audio each produce their correct path (directive §2), verified on real media.
3. **Honest and dependable.** Hitting the Claude usage limit, low RAM or a crash pauses the production with the reason and resumes cleanly; nothing fakes success; no placeholder ships as finished work.
4. **Client work.** Clients and brand profiles exist and change the output; review, revision history, restore and delivery work.
5. **Delivery.** Platform profiles (Reels 9:16, YouTube 16:9, square), captions/subtitles export, loudness-mastered, validated files.
6. **Safe.** Client data separated, path traversal and upload limits tested, no secrets in logs, isolation from EDIT/EDIT1.
7. **Runs.** One documented command starts it on Windows; health and capability page tells what works and what doesn't.
8. **Verified.** Full test suite, typecheck, build green; each case run live once and the film inspected and scored.

## 3. Approval levels (milestone M1)

### Approaches
| | Approach | Trade-off | Verdict |
|---|---|---|---|
| A | A mode per department on the existing stage engine; item actions via the existing shot re-make and B-roll picker | Small, fits the engine and data model | **Chosen now** |
| B | A new approval layer for every item (shot, clip, cue, SFX) | Fullest item control; new tables, executors and screens | Later (M6), grows out of A when B-roll and SFX are their own departments |
| C | One production-wide approval/autonomous switch | Trivial, but no per-department control | Rejected: loses "super control" |

### Design (A)
- **Levels.** Film (creative direction `concept`, final `qc`) is always the person's: locked to *decide*. Every other stage that is a gate today (`requires_approval` true: `sync`, `script`, `storyboard`, `visuals`, `roughcut`, `voiceover`, `music`, `broll`, `graphics`, `captions`) is a **department** with a mode. Technical stages (`analyze`, `transcribe`, `sound`, `compose`, `export`) have no mode: EDIT2 just does them (directive Level 1).
- **Modes** (stored per stage, `approval_mode`):
  - `decide` — "I decide": stage stops at AWAITING_APPROVAL (today's behaviour).
  - `review` — "Show me": stage becomes APPROVED, the chain continues, and the stage is flagged `needs_review`.
  - `trust` — "Trust": stage becomes APPROVED; its specialist and critic sign off.
- **Critics** run on every department in every mode (they already run whenever `requires_approval` is true; that column keeps meaning "this stage is a gate").
- **Presets** chosen at production start (stored on the production as `approval_preset`):
  - `approval` (approval-driven): every department `decide`.
  - `balanced` (the website's default): `storyboard` `decide`; other departments `review`.
  - `autonomous`: every department `trust`.
  Film-level stages are `decide` in all presets.
- **Switching a mode while it runs.** Allowed for departments only (locked stages refuse with 409). If the stage is AWAITING_APPROVAL and the new mode is `review` or `trust`, it is released at once (recorded as an approval by the person; `review` also sets `needs_review`). Otherwise the new mode applies the next time the stage completes.
- **Reviewing a "Show me" stage.** "Looks good" clears `needs_review`. "Request changes" with feedback records the change request and re-runs the stage with it; the engine already invalidates the stages that depend on it (`enqueueStage` on an APPROVED stage). Refused (409) while a dependent stage is PROCESSING, with the stage named.
- **Events.** Every mode change, automatic approval ("approved automatically — Trust"), review flag and review decision is a production event.
- **Item level now.** Re-make one shot (`/scenes/:index/regenerate`) and swap a B-roll clip (stock picker) — both exist.

### API contract
- `POST /api/productions` and `POST /api/projects/:id/productions` accept optional `approvalPreset: 'approval' | 'balanced' | 'autonomous'`. The server default is `approval` (today's behaviour, so existing callers, tests and `live-idea.mts` are unchanged); the website preselects `balanced`.
- `POST /api/productions/:pid/stages/:key/mode` body `{ mode: 'decide' | 'review' | 'trust' }` → production view; 409 for a locked or non-department stage.
- `POST /api/productions/:pid/stages/:key/review` body `{ decision: 'ok' | 'changes', feedback?: string }` (feedback required for `changes`) → production view; 409 when the stage is not flagged or a dependent stage is running.
- The production view's stages carry `approval_mode`, `needs_review`, and `mode_locked: boolean`; the production carries `approval_preset`; the view carries `reviewCount` (stages with `needs_review`).

### Website
- New-production flow: a preset chooser (three options, one line each, `balanced` preselected).
- Production page: on each department a three-way control (I decide / Show me / Trust); locked stages read "Always yours"; a "Needs your review" badge and panel with *Looks good* and *Request changes*; a review count near the title. Desktop and phone widths.

## 3b. Subscription-only reliability (milestone M2)

Evidence: tides5 (2026-12-08) lost 5 of 9 shots, the film review and a QC re-make to "You've hit your weekly limit"; each failed call degraded silently (cards, "review unavailable", skipped critics). Claude is called from ~11 places and several swallow errors (`.catch(() => null)`), so the fix belongs in one place.

- **Typed limit error at the controller.** `claude/controller.ts` turns a usage-limit reply into a thrown `UsageLimitError { resetsAt }` (parsed from the CLI text, e.g. "resets Dec 10, 4:30pm (Asia/Kolkata)" or "resets 12:40am"; unparseable → now + 30 min). After one, the controller fails fast without spawning until `resetsAt`. Every `catch` around a Claude-calling path rethrows it (one helper). This replaces the visuals-only check added on 2026-12-10.
- **Production pause.** The stage handler catches `UsageLimitError`: the stage goes back to NOT_STARTED (version kept), the production becomes `paused` with `pause_reason` and `resume_at`, and a `production_resume` job is queued with `run_after = resume_at + 2 min`. `maybeAdvance` does nothing while paused. The page shows "Paused: Claude usage limit — resumes automatically at 4:32 pm" with *Resume now*.
- **Keep finished work.** Visuals (and QC re-makes) reuse shots already made for the same stage version and an unchanged shot brief (they are already ingested as production assets), so a resume continues instead of re-paying.
- **Memory.** Heavy stages (visuals, compose, qc, export) check free RAM before starting; below the floor the production pauses with "waiting for memory" and retries on a backoff (max 6 tries, then fails with the reason). Child processes (Chromium, ffmpeg, claude, hyperframes) are killed with their tree on cancel/timeout; verified by a test that counts them.
- **Crash recovery.** A production interrupted by a restart resumes its running stage on start (the worker already re-queues running jobs); verified by a test that kills mid-stage.

## 3c. Client operations (milestone M3)

A studio serves several clients, and each client's brand has to show up in the film without the person retyping it into every brief. Three parts, each shipped and verified on its own:

**M3a. Clients and brand profiles that change the output.**
- A client belongs to a workspace. It has a name, tone, colours (hex, up to 6), fonts (only families EDIT2 bundles, from `skills-assets/fonts/fonts.json`), references, notes, and two remembered lists: *liked* and *rejected* (the client's feedback memory, newest 20 kept each). It can be archived; archived clients are hidden from pickers but keep their productions.
- A production may name a client of the same workspace (checked on the server; a client of another workspace is a 404). The client is fixed once the concept stage has run.
- Every Claude call that plans or judges the film gets the client's `BrandContext` (the slot already in `briefBlock`): concept, script, storyboard, blueprint, critics, idea QC.
- Brand colours become the idea film's palette (`buildDesign` already falls back to the preset's palette when contrast fails, and says so). Brand colours and a bundled brand font override the style's look for titles and captions at compose.
- Feedback memory: when the person approves or requests changes on a stage, they can tick "Remember this for <client>". Their note is added to *liked* (approve) or *rejected* (changes). Both lists are editable on the client page.
- Logo: stored and shown with the client now; placing it on the film (end card or corner mark) belongs to delivery profiles in M4.
- Website: a Clients page (list, create, edit, archive), a client picker when starting a production, the client's name in the production header, and a client filter on the productions list.

**M3b. Templates.** Save a production's setup (case, brief fields, style, approval preset, client) as a named template of the workspace; start a new production from one. Editing a template never changes productions already made from it.

**M3c. Review, deliver, archive.**
- A *review link* for the finished film: a random token (stored hashed), valid 14 days, revocable, read-only. It shows only that production's final export, with *Approve* and *Request changes* (name and comment). It needs no account.
- The client's decision is recorded in the production's approval history under the client's name and shown to the team. A change request does not re-run anything by itself: the team decides what to do with it.
- *Mark delivered* records which export went out, when and to whom. *Archive* hides a production from active lists and makes it read-only. Unarchive brings it back.
- The review link is public by design, so M7's security review covers it.

## 4. Roadmap

Each milestone ends verified: targeted tests, typecheck, build, a browser check for UI, and a ledger line.

| # | Milestone | Scope |
|---|---|---|
| M1 | Approval levels | §3 |
| M2 | Subscription-only reliability | Usage-limit pause/resume for every Claude-using stage (not just visuals): pause with reset time, resume after; low-RAM preflight with a clear reason; no orphaned processes; crash recovery verified |
| M3 | Client operations (directive phase 12) | Clients + brand profiles (logo, colours, fonts, tone, references, approved/rejected examples) that feed every creative prompt and the film design; templates; review → deliver; archive |
| M4 | Delivery + captions (phases 9–10) | Delivery profiles with validation; subtitle export (SRT/VTT); caption styles; multilingual only where providers allow |
| M5 | Revisions (phase 11) | Revision history per stage and film, compare two versions, restore an approved version |
| M6 | Item-level approvals (approach B) | B-roll alternatives per shot, music cues, SFX as items with their own approve/swap/redo |
| M7 | Security + performance (phases 13–14) | Security review, client separation, path traversal, upload limits, concurrency bounds on 4c/16 GB |
| M8 | Claude cloud workers (optional engine) | Shot rendering in Claude Code cloud sessions via a private GitHub job repo, per-project consent before any media leaves the laptop |
| M9 | Acceptance + release (phase 15) | All four cases live on real media, films scored, one-command start, docs, release notes |

**Parked (needs the person):** the three video types beyond the four (EDIT2's stated goal is seven; they are not defined yet).

## 5. Constraints

Directive §2–4 and §20 apply. Laptop: 4 cores, 16 GB, often under 2 GB free — tests run as targeted files in the foreground. No commits or pushes unless the person asks. HeyGen never; HyperFrames is fine. Treat `.account/` and secrets as off-limits.
