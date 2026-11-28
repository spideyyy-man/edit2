# Production-company plan (16 phases)

Tracks the "video production company in a box" directive. One row per phase. Status: NOT STARTED · IN PROGRESS · DONE (verified) · BLOCKED. Each phase ends in a commit named `phase-N: …`.

Ground rules carried through every phase: the four-case workflow (`docs/PHASE0_BASELINE.md` §4) stays four distinct paths; one canonical timeline; no placeholder presented as real footage; EDIT/EDIT1 untouched (enforced by `isolation.ts` + `isolation.test.ts`).

| # | Phase | Status | Scope decided after inspection |
|---|---|---|---|
| 0 | Audit, isolation, baseline | DONE | Git baseline, isolation guard + test, four-case map, capability matrix |
| 1 | Unified workspace | DONE | Shared section nav (Productions · Projects), two-way editor ↔ AI production links, project cards badge their production, phone header compaction. Client context follows in phase 12 |
| 2 | Four-case integrity | DONE | Probe-time speech/music measurement + role correction (user roles never overridden); narration preferred over a music bed; one shared intake summary; real-media regression for cases 2, 3, 4 (`four-case.test.ts`) on top of the existing four-scenario e2e |
| 3 | Creative intelligence | DONE | Shared briefBlock (goal, audience, must-include, avoid, references, brand slot) in every creative prompt; feedback history applied; script + storyboard revisable via reviseScenes; change requests re-run the stage; honest failure when feedback cannot be applied |
| 4 | Media intelligence | DONE | Speech/music class (phase 2), shots, black/frozen spans and vision findings described to the creative plan per asset; rough cut trims black picture at clip edges (never speech, never mid-clip or static shots) |
| 5 | Asset sourcing | DONE | Sources & rights panel: every made or sourced asset labelled honestly (placeholder, code-rendered, synthetic voice, stock licence + author + link, prompt); provider health panel already existed |
| 6 | Editorial intelligence | DONE | Plain-words revision → Claude-proposed, server-validated, all-or-nothing timeline operations; original audio protected in code; one revision per request with Undo; panel under the final video |
| 7 | Motion graphics | DONE | Per-style looks (font, colours, outline, title + caption motion) applied at compose; fonts verified to render; brand override follows with client profiles (phase 12) |
| 8 | Audio post | DONE | Exports mastered to a loudness target (web -14, speech -16, broadcast -23 LUFS; true peak <= -1 dBTP) measured to EBU R128 on the delivered file; audio-only mastering pass keeps video untouched and keeps only an improvement; target picker on Export; delivery profiles will set it (phase 10) |
| 9 | Captions | NOT STARTED | Verify; multilingual only where providers allow |
| 10 | Rendering | NOT STARTED | Delivery profiles (Reels 9:16, YouTube 16:9, square ad) with validation |
| 11 | QC + revisions | NOT STARTED | Frame-sampled vision review of the actual render; revision history/compare |
| 12 | Client operations | NOT STARTED | Clients + brand profiles (DB, API, UI), feedback memory, templates, review/approve/deliver |
| 13 | Performance | NOT STARTED | Verify concurrency bounds on 4c/16 GB |
| 14 | Reliability/security | NOT STARTED | Client-data separation tests, path traversal, recovery |
| 15 | Acceptance + release | NOT STARTED | All four cases end to end on real media, inspected output, release notes |
