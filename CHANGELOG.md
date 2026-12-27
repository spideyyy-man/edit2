# Changelog

## 0.10.0 (unreleased): a studio that delivers
- **A failed re-make never makes the film worse.** When one scene is made again (by you, the editor or the final check) and both takes fail, the film keeps the scene it has instead of getting a placeholder card, and says so.
- **The final check does not overclaim.** Scenes made again are listed as fixed only once the film has been cut again with them.
- **The call to action keeps its place.** A graphic that would leave the closing line no room to be read is dropped, not the closing line.
- **A five-minute recording is a five-minute recording.** A fraction of a second of padding no longer keeps it from the film crew, and a recording that is too long is named with its real length.
- **Captions read better.** A long sentence no longer leaves one word to flash by in a caption of its own, and sentences in Hindi and other scripts, or ending in a quote, start a new caption. The film crew's editor is told the same.
- **The editor fits a phone.** The seek bar and the timeline's zoom buttons are no longer off the screen, the project's name can be read, each page's text has the full width, and the mixer's Mute and Solo stay together.
- **Footage gets its graphics.** For filmed videos, the Motion graphics stage plans an opening title, name strap, key points, figures and a call to action from the brief and what is said, each at its moment. Names, figures and addresses that are in neither the brief nor the recording are left out, and the stage says so. They land on the timeline in the film's look, clear of the captions, and can be edited.
- **Your pictures and logos are in the film.** Films from an idea or a recording use the pictures uploaded to the project: the director looks at them and places them in scenes, a logo in the ending, and says which were left out.
- **Every spoken word is seen.** In crew films, from a recording or an idea, each scene must show every word as it is said. A scene with a word nothing expresses, an event off its word, or a frozen picture under a word is sent back; if its second take still misses one, the scene is kept and the log names the word.
- **A dip in free memory no longer fails a film.** A crew worker waits up to 20 minutes for room (`STUDIO_MEMORY_WAIT_MIN`) before its stage fails.
- **The whole crew knows the brief.** Every role after the director, not only the director, is given what you asked for and the director's plan; scene workers also see the approved style frames. The final check reports a must-include that is missing, or something to avoid that is there.
- **Recordings are not misquoted.** Without a transcript, a recording no longer gets captions from an invented script; a storyboard change that would lose words of the recording is refused; and when the film crew cannot take a recording, the production's log says why.
- **A film look for 3D scenes.** Scene workers have offline bloom, depth of field, tone mapping and room reflections for three.js, and are asked for depth, motivated light and a camera that travels.
- **The film crew works from your voice.** Spoken recordings of up to 5 minutes in all become a crew film cut on its words, with your own music when you add a track and a score of its own when you don't; longer talks still become an editable timeline. In an idea film, *Use my own recording* on the voiceover stage replaces the generated voice: each storyboard line is found in the recording and cut out of it.
- **Every word of longer and split recordings.** Several spoken recordings become one crew film, joined in upload order with each word at its time; your own music plays under it.
- **Choose the voice.** Pick and hear the narrator when starting a film or on its voiceover stage.
- **Pages the crew writes are shut in.** While HyperFrames opens or renders them they reach no network and no file outside their job folder; 3D scripts can no longer import a file from elsewhere.
- **The checks catch text that goes too fast.** A title or lower third that leaves the screen before it can be read is now a warning, as captions already were.
- **Edit by transcript.** On the Rough cut stage, pick words in the footage's transcript and cut them, or put them back. They join the suggested cuts and stay when suggestions are made again.
- **A client's comments become changes.** *Make this change* on a review answer sends the comment to the stage you pick. A stage that was already approved can now be asked for changes.
- **Back to the automatic film.** After editing by hand, one button on the timeline brings back the film as EDIT2 made it; your edit is kept as a version.
- **Dissolves by hand.** A clip can dissolve from the one it touches, in the preview and the export.
- **Clean audio over several clips.** Footage with separate sound uses every main clip, each matched to its own part of the recording; a clip without a match keeps its own sound.
- **Approve one thing at a time.** Each B-roll cutaway, music track and sound effect can be approved, swapped, redone or removed on its own; approved ones are kept when the rest is redone.
- **Clips.** One long video (an upload, a YouTube link or a direct video link) becomes captioned vertical reels of its best moments.
- **Cloud rendering, as an option.** An export, a production's final video or a reel can render on GitHub Actions in your own private repository. Off until it is set up; see the README.
- **Footage is edited like a pro's cut.** Retakes keep only the last take; a greeting before the first real line is cut so the film opens on the hook; recorded speech gets rumble, noise and sibilance cleanup with gentle levelling; a landscape speaker in a vertical or square film is cropped around their face (OpenCV, in the Whisper venv) and jump cuts alternate wide and a 1.15× punch-in. Footage films with no uploaded music get an original score kept under the voice (up to 5 minutes).
- **3D models in idea films.** Scene workers can build a model with Sculta 0.4.7 (a separate GPL program, pinned and checksum-checked; `SCULTA_PATH`) and animate it with an offline three.js.
- **Delivery profiles.** An export can target Reels/TikTok/Shorts (9:16), YouTube (16:9), a square or a portrait feed. The edit is retargeted to that shape, footage reframed on the speaker, and the file checked against the platform's length.
- **Client review and delivery.** A review link (14 days, revocable, no account needed) shows the client the latest finished export; they approve or ask for changes under their name, and that answer lands in the production's history. *Mark delivered* records what went out, when and to whom.
- **Revision history.** Each stage lists its earlier versions with their approvals; any one can be opened next to the current work and restored. Later stages built on the replaced version are redone.
- **Security hardening** after a pre-release review: see `SECURITY.md`. A studio worker can no longer get the helper to load a file it wrote; workers no longer inherit the server's secrets.
- **Each person's own Claude.** Settings has a *Your Claude* card: sign in with a Claude account (on Anthropic's own page, on the computer EDIT2 runs on) or save an API key. Productions, clips, shot descriptions and "revise by description" run on the Claude of the person whose work it is, also when a teammate approves a step; one person's usage limit pauses only their work.
- **Render on your own Claude.** With a storage bucket set up, a person can save a task on claude.ai once, and their cloud renders run there and count toward their plan. Not proven on a real account yet; see the README.
- **Jobs survive more.** Closing EDIT2 puts a running job back in the queue without using up a try; a job that keeps crashing the server is given up on after two more tries; cancelling a job stops it and shows its stage as cancelled; a stage waiting for other jobs no longer holds their place in the queue. A separate worker process can now run productions.
- **Production stages recover.** A failed or cancelled final render reopens the Export stage, so it can be run again; a stage skipped while running (no voice set up, for example) can be run once that is fixed; Transcribe fails with the reason when nothing could be transcribed.
- **A signed-out Claude says so.** AI steps on this computer's Claude stop with how to sign in, where some used to go on and make a weaker film.
- **The same file is not worked on twice.** A file already analysed or transcribed in another project of the workspace reuses those results (migration 16); asking for either again still does the work again.
- **Piper on any Windows language**: narration in UTF-8, and newer Piper versions that dropped `-q` work.
- **Current Claude models**: Opus 5.6 and Sonnet 5.6 are the defaults where a step names a model.
- **Work is not lost or left behind.** A film stage cut off by a closing server keeps the shots it finished; `STOP_EDIT2.bat` lets EDIT2 close properly before it ends it; deleting a project stops its work, and its films' folders go with it after 30 days; "Find again" keeps clips you renamed or trimmed.
- **Daily database backups** in `data/backups` (the newest 7), made while nothing is running and enough memory is free. Restore steps: `DEPLOYMENT.md`.
- **Forgotten password**: `node scripts/launch.mjs reset-password <email>` on the computer EDIT2 runs on gives a one-time code for the sign-in page.
- **Exports can be deleted** to free disk space, unless a live review link or a delivery uses them. Renders and heavy film stages stop with a clear message when less than 1 GB of disk is free.
- **Less waiting**: a new upload is read, and a paused film resumed, while long work runs; the film page is not sent again when nothing changed; generated pictures and videos get small previews; Settings opens faster.
- **Rough edges**: the productions list shows a failed stage; the production header no longer overlaps between 768 and 1536 px; dialogs are named for screen readers; phone toasts no longer cover the buttons just pressed.

**Upgrading**
- The first account on a new instance needs the one-time code in `DATA_DIR/setup-code.txt` (`START_EDIT2.bat` passes it). Existing instances already have accounts and are not affected.
- New accounts are by invitation by default (`REGISTRATION=invite`). Set `REGISTRATION=open` to keep open sign-up.
- `X-Forwarded-For` is trusted only for `TRUST_PROXY_HOPS` proxies (1 in production). Set `0` when nothing proxies the server.
- Uploads must leave `MIN_FREE_DISK_MB` (2048) free and one person may have `MAX_OPEN_UPLOADS` (8) uploads in progress.
- Claude Code workers no longer receive `ANTHROPIC_API_KEY` (or any server secret): they run on the signed-in subscription.
- `/api/health` now reports only whether Claude Code is available, and `/api/providers` needs a signed-in user.
- Only the administrator still uses this computer's Claude Code. Everyone else connects their own under *Your Claude* before AI steps run for them. Jobs record whose work they are (migration 14); older jobs and productions without a person keep using this computer's.

## 0.9.0 (unreleased): the film crew
Design: `docs/superpowers/specs/2026-12-12-edit2-film-crew-design.md`, plan: `docs/superpowers/plans/2026-12-12-edit2-film-crew.md`.
- **A film crew builds each idea film.** Specialist Claude Code workers (`ai/crew`, roles in `studio/roles`) each own one stage and one set of files in a single HyperFrames film project per production.
  - Director (concept), rhythm and score, design, one worker per scene (visuals), editor, sound, and a final check that sends findings back to their owners for one fix round.
  - Every role's output is checked before it is accepted. Hard delivery rules stay as the idea QC has them.
- **New idea-only recipe**, 11 stages: `concept`, `script`, `storyboard`, `voiceover`, `rhythm`, `design`, `visuals`, `edit`, `sound`, `qc`, `export`.
  - `rhythm` (Rhythm and score), `design` (Look and style frames) and `edit` (Edit) are new approval stages.
  - `music`, `graphics`, `captions` and `compose` leave the idea-only recipe. Its visual engines are `studio` and `card`.
- **Instrument samples for the score** are optional. Without them the score is synthesised and the stage says so.
  - Fetch them with `npx tsx apps/server/scripts/fetch-samples.mts all`, or name packs: `freepats karoryfer salamander vcsl vsco2ce`. They are about 1.4 GB in all.
  - They go to `SAMPLES_DIR` (default `DATA_DIR/samples`). The script needs about 2.2 times a pack's size free on that disk, resumes a partial download and checks each pack's sha256.
- **Existing productions are unchanged.** A new idea-only production is created with `config.engine = 'crew'`. Productions made earlier keep their stored stages and today's executors, and the other three scenarios are untouched.
  The old idea-only code stays until it is removed on purpose.
- **Crew films need Claude Code installed and signed in, and there is no fallback.** Without it the first stage fails with "Local Claude Code is not available." and no placeholder film is made.
  A crew film spends real Claude usage, and a usage limit pauses the production as in 0.8.0.

## 0.8.0 (unreleased): approval levels, subscription-only reliability, clients
Design: `docs/superpowers/specs/2026-12-10-edit2-production-ready.md` (M1 to M3a), and
`docs/superpowers/specs/2026-12-07-edit2-skill-system-design.md` for the skill system.
- **Skill system**: vendored skills (`scripts/vendor-skills.ts`, `apps/server/skills`) drive idea films.
  - Each shot is a HyperFrames take made by a confined `claude -p` worker in its own job folder (`claude/studio.ts`).
    It runs with a RAM floor (`STUDIO_MIN_FREE_MB`), its manifest is checked, and its whole process tree is killed on timeout.
  - A film design step remixes a frame preset onto the blueprint palette with bundled fonts (`ai/design.ts`).
  - Critics review each approval gate (`ai/critique.ts`).
- **Approval levels**: each department runs as *I decide*, *Show me* or *Trust*.
  - There are three presets: approval-driven, balanced (the website's default) and autonomous.
  - Creative direction and final QC always wait for the person.
  - *Show me* stages carry on and are flagged *Needs your review*. *Request changes* re-runs that stage and invalidates only its dependents.
- **Claude usage limit pauses the production**: the CLI's limit message becomes a typed `UsageLimitError` with the reset time.
  - EDIT2 stops calling Claude until the reset, and no caller turns the error into a card, a skip or "unavailable".
  - The stage goes back to not started and the production shows *Paused* with the reason. It resumes 2 minutes after the reset, or at once with *Resume now*.
  - Other routes answer HTTP 429 with `Retry-After`.
- **Resume keeps finished shots**: shots are saved as they are made. A resumed visuals or QC stage reuses shots whose inputs are unchanged.
  Fallback cards are never reused, and a person's re-run or change request always makes fresh shots.
- **Memory gate**: visuals, QC, compose and export wait for `STAGE_MIN_FREE_MB` (1200) of free RAM.
  They pause with the reason and retry after 2, 5, 10, 15, 30 and 30 minutes, then fail.
- **Crash recovery**: a test shows a stage cut off by a restart is re-run once and the production advances.
- **Clients and brand profiles**: each client has tone, colours, bundled fonts, references, notes, a logo, and remembered *liked*/*rejected* notes.
  - Every planning and review call to Claude gets the client's brand.
  - Brand colours become the idea film's palette. Titles take the brand colours and font.
  - *Remember this for <client>* on approvals and change requests adds the note to the client's lists.
  - Clients are scoped to their workspace, and a production for a client is created in that client's workspace.
- **Templates** (M3b): *Save as template* on a production keeps its mode (only if it was picked, not detected), brief fields, style, format, approval preset and client as a named template of its workspace.
  - *Start from template* on the new-production page fills in the form. *Save this form to the template* edits it, and *Delete template…* removes it.
  - A production copies the template's values, so editing a template never changes a production already made from it (tested).
  - Members read templates; editors and the owner save, edit and delete them; another workspace gets 404. A deleted client leaves its templates with no client.
  - The header button is icon-only below 2xl and absent on phones, where the header has no room left.
- **Brand fonts render in burned-in text**: libass here cannot read `.woff2`, so a brand font fell back to Arial.
  Fixed with TTF copies of the bundled fonts (`skills-assets/fonts/ttf`) and an escaped `fontsdir` on the subtitles filter.

## 0.7.0 (unreleased) — Idea-only production engine
Root causes and the trace are in `docs/IDEA_ONLY_AUDIT.md`. Every change is gated on `idea_only` with
a blueprint (shot specs present); the other three scenarios keep their code paths.
- **Blueprint** (`ai/blueprint.ts`): one Opus call acts as creative director, writer, storyboard
  artist, art director and cinematographer and returns a validated plan — idea analysis (message,
  audience, format, assumptions, claims to avoid), art direction (palette, typeface, lighting, motion
  and editing language), script, shot list (size, camera move, subject motion, composition, render
  kind, text role, transition, energy) and a score spec. It is told what this machine can render, so
  it never plans photographs the system cannot make. A plan that breaks the contract (placeholder copy,
  lines too long to speak, repeated framing, narration repeated on screen, wrong total length) is sent
  back once with the specific problems. Stored as the concept stage output (versioned by the existing
  stage history and revisions).
- **Narration cut on the words**: each line is voiced and measured separately; shots are timed on the
  measured lines (`ideaTiming.ts`) and each shot carries its own dialogue clip.
- **One message on screen at a time**: each shot carries captions, a headline or the call to action,
  never stacked; captions are short phrases timed to the spoken span; headlines use the blueprint's typeface.
- **Shot-directed visuals** (`ideaVisuals.ts`, `shotDirector.ts`): every shot is authored from its spec
  and palette as a Three.js scene or 2D canvas motion graphic, rendered offline to its real length, and
  reviewed by Claude from frames of the render; a weak shot (below 6/10, or text in frame) is rewritten
  once with the notes and the better render kept. Stills and fallback cards get the planned camera move.
- **Score** (`media/scoreSynth.ts`): an offline additive synth plays the blueprint's key, mode, tempo,
  progression and instruments, following each shot's energy on the real timings. Labelled synthesised.
- **QC on the actual render** (`ideaQc.ts`): renders a preview, runs the file checks, has an independent
  reviewer score the film on eight weighted dimensions (creative 15, story 15, visuals 20, camera 10,
  motion 10, editing 10, audio 10, technical 10) and every shot; re-makes up to three weak shots once and
  re-inspects. Hard rejects (placeholder copy, all/most visuals fallback, missing required narration,
  under half the brief, failed file checks, reviewer says it does not communicate the idea, score
  under 40) block the export regardless of score.
- **Production page**: the takeaway, format, art direction (palette swatches, typeface), assumptions
  and avoided claims; shot specs; per-shot review scores; QC score, dimensions, rejects and re-makes.
- The fake-Claude e2e no longer ships its placeholder film: it now asserts that QC rejects it.
- `apps/server/live-idea.mts`: live driver that writes video, blueprint, stage log and a contact sheet.

## 0.6.0 (unreleased) — Production-company directive, phases 0–8
- **Phase 8 — audio post: every export is mastered to a delivery loudness target.**
  - *The old loudness pass aimed at the wrong number.* It targeted a raw volumedetect mean (-18 dB),
    which is not how platforms measure loudness, and fixed a miss by re-rendering the whole video.
    Final exports are now measured on the delivered file to EBU R128 (integrated LUFS + true peak)
    and, when off target, mastered by an audio-only pass: video stream copied untouched, one gain for
    the whole mix (relative levels and original audio preserved) then a peak limiter. A pass is kept
    only if it measures closer to target. Up to `QC_REVISE_ROUNDS` passes (default now 2).
  - Each export picks a target (`loudness` in export settings, picker on the Export page): web &
    social -14 LUFS (default), spoken word -16, broadcast EBU R128 -23; true peak at most -1 dBTP.
    The result is a `loudness` QC check on the export, plus `qc.loudness` and `qc.revisions`.
  - `QC_TARGET_DB` is gone; the target comes from the export's loudness setting.
  - Evidence: `render-revise.test.ts` (a quiet mix lands within 1 LU of -14 LUFS, a loud one within
    1 LU of -23, true peak under -1 dBTP, measured independently on the delivered file, picture kept),
    `revise.test.ts` (decision rules). The four e2e renders measured -14.0 to -14.1 LUFS, peak <= -2 dBTP.
- **Phase 7 — motion graphics: the style you pick sets the look.**
  - *Every production looked the same.* Titles and captions were always Arial, white with a yellow
    accent, word-by-word karaoke, whatever style the brief chose. Each style (`clean`, `energetic`,
    `cinematic`, `minimal`, `documentary`) now has its own type and motion (`LOOKS` in `compose.ts`):
    font, colours, outline, title animation (fade or pop) and caption animation (karaoke or fade).
    Brand fonts and colours from a client profile will override these in phase 12.
  - Fonts are standard Windows fonts (Segoe UI, Impact, Palatino Linotype, Bahnschrift, Georgia),
    each verified to render through libass, which silently substitutes Arial for a missing font.
  - Evidence: `looks.test.ts` (each look font renders differently from the Arial fallback, and the
    check itself detects a fallback; a cinematic production's titles and captions carry its look).
- **Phase 6 — editorial intelligence: ask for a change in plain words.**
  - New `POST /api/projects/:id/revise` and an "Ask for a change" panel under the final video. Claude
    reads the timeline (in seconds, protected clips marked) and the brief, and only *proposes*
    operations: update a clip (volume, fades, text, template, animation, style), remove, move, trim,
    track volume/mute/duck, caption style. `ai/timelineRevise.ts` validates them with zod and applies
    them all-or-nothing through the shared edit functions, then saves one new revision with a
    "Before: <request>" snapshot that the panel's Undo restores. Source media is never touched.
  - Original audio is protected in code, not just in the prompt: narration/dialogue clips, footage
    with its own audio, and footage synced to clean audio can't be removed, moved, trimmed, restyled
    or muted, only set between 0.5x and 2x, and scratch audio muted on purpose stays muted.
  - Honest outcomes: a request these operations can't fulfil (e.g. needs new footage) returns the
    explanation and writes nothing; an unsafe or invalid proposal is rejected (422/503) and writes
    nothing; Claude unavailable is a 503 with the reason. Rendering stays the person's choice.
  - Evidence: `timeline-revise.test.ts` (rules, atomicity, route, undo, no-write paths) and an opt-in
    real-Claude test in `claude-integration.test.ts`: "the music is too loud and the title looks
    cheap" lowered the music, added fades and restyled the title while the narration stayed put.
- **Phase 5 — sourcing: every asset says where it came from.**
  - *Provenance was recorded but never shown.* `production_assets` already held provider, prompt,
    fallback flag and, for stock, licence/author/source link; the production view dropped the `meta`
    column and the UI listed none of it. A "Sources & rights" panel now labels each made or sourced
    asset for what it is: placeholder card (not real footage), motion graphic rendered from code,
    synthetic voice, locally generated bed, AI image, or stock with licence, author and a source link
    (http/https only). Placeholders get a visible warning with what to do about them.
  - Evidence: `production-stock.test.ts` asserts the production view carries the stock licence and
    author to the client.
- **Phase 4 — media intelligence: the measurements reach the edit.**
  - *The creative plan was blind to the footage.* It saw only `video/footage, 12s`. Each asset is now
    described from its real analysis: how its audio sounds, whether it has a transcript, shot count,
    seconds of black picture and of no motion, and what the vision provider saw (summary + timed
    shots) when one is configured. Unmeasured assets keep the plain line.
  - *The rough cut kept black picture.* Silent footage has no silence analysis, so it was kept whole,
    lens-cap opening included. Black picture at a clip's start or end is now trimmed (`blackEdgeCuts`).
    Deliberately narrow: mid-clip black (fades, night shots) and static/frozen spans (product shots,
    screen recordings) are never cut, nor any span someone speaks in, nor an all-black clip; with
    footage audio and no transcript, or with separate clean audio and no transcript, nothing is cut.
  - Evidence: `media-intel.test.ts` (cut rules; asset descriptions; real ffmpeg black detection on a
    clip with a 1.5 s black opening trims exactly that), plus the existing production regressions.
- **Phase 3 — creative intelligence: the brief and your feedback drive the plan.**
  - *Brief fields were ignored.* The creative prompt never read the project's `objective` or
    `reference`. One shared `briefBlock` now carries goal, audience, brief, must-include, avoid,
    references and (from phase 12) brand context into every creative call. New fields `audience`,
    `mustInclude`, `avoid` on the brief form; the AI production start page asks for goal + audience.
  - *Change requests on the script and storyboard did nothing.* Both were plain copies of the
    concept, so "make the opening more sensory" regenerated the identical storyboard. They now go
    through `reviseScenes`: Claude changes only what the feedback asks, keeping the approved concept;
    the storyboard follows a revised script. All change requests since the stage was last approved
    are applied (oldest first), not just the latest; concept feedback is passed as data instead of
    being appended to the transcript text.
  - *Requesting changes now revises immediately.* A `changes` decision with feedback re-runs the stage
    (it used to pause until a manual re-run). Rejection still stops. When feedback cannot be applied
    (Claude unavailable) the stage fails with that reason rather than returning the same version.
  - Evidence: `creative.test.ts` (brief reaches the prompt; feedback history ordering; storyboard
    feedback auto-revises to v2 with the brief attached; script revision flows into the storyboard;
    feedback without Claude fails honestly).

Plan and status: `docs/PRODUCTION_COMPANY_PLAN.md`. Baseline and four-case map: `docs/PHASE0_BASELINE.md`.
- **Phase 0 — baseline and isolation.** EDIT2 is now a Git repository (the untouched v0.5.15 code is the
  first commit). `isolation.ts` stops the server, worker and tests at startup if any data, storage,
  model or runtime path resolves into the protected EDIT/EDIT1 projects (junctions and symlinks
  followed); `isolation.test.ts` also fails on hard-coded sibling paths in tracked code.
- **Phase 1 — one workspace.** A shared section nav (Productions · Projects) replaces the two
  separate dashboards' cross-buttons; the editor and its AI production link to each other; project
  cards show when a production exists. Header compacts on phones (was overflowing 141 px at 390 px).
- **Phase 2 — four-case integrity: speech vs music.** Two real defects fixed:
  1. *Unlabelled music was treated as speech.* Upload guesses audio roles from the filename (any name
     without music/song/track/bgm became "voiceover"), and intake never measured content. A music
     file named `sunrise.mp3` was captioned (case 3), and video + that file became "video + clean
     audio" — synced to the music with the footage's own audio muted (case 4). Probe now measures
     speech vs music keylessly from the loudness envelope (`media/audioclass.ts`: low-energy-frame
     ratio + beat rhythmicity, with an `uncertain` band that keeps the old default and says so).
     A role that is still the filename guess (new `assets.role_auto`, migration 5) follows a clear
     measurement; a role a person chose is never overridden. Intake also reads the class directly.
  2. *Narration could lose to the music bed.* Audio-only compose took the first uploaded audio as the
     primary track, so narration + a music bed uploaded first made the music primary and dropped the
     narration (case 2). Narration is now preferred; music-only still uses the music.
  - The intake preview route had its own copy of the asset summary builder; it now shares the
    production's, so the preview and the production always agree.
  - Evidence: `audioclass.test.ts` (real Piper speech, speech over a bed, sustained / percussive /
    staccato music, silence, too-short), `intake.test.ts` (+5), `four-case.test.ts` (real upload →
    probe → production → render: role correction, user role preserved, case 3 music-only, case 2
    narration + bed uploaded first, case 4 talking head keeps its audio). The case-2 test fails
    with the old compose rule.

## 0.5.15 — 2026-11-22 — Test-suite memory hardening (sharded full run) + full-suite verification
- **The full suite now completes on the 16 GB dev machine without an OOM kill.** Prior full runs were
  killed under system memory pressure. Diagnosed with a PID probe: the forks pool **already** recycles a
  **fresh child process per test file** (consecutive files get distinct PIDs even with
  `fileParallelism:false`), so per-file native/WASM memory is reclaimed on process exit — there was **no
  monotonic worker leak to fix**. The real risk was peak RSS + blast radius of one ~13 min run. Fix:
  `vitest.config.ts` pins `poolOptions.forks.singleFork:false` (guards the verified recycling against a
  future regression to the memory-bad single-process mode) with a comment; `package.json` adds
  `test:shard1/2/3` (`vitest run --shard=n/3`) so a full run can be done as 3 separate node invocations —
  each a bounded pass whose peak is one shard, and a memory kill loses only one shard, not the run.
- **Verified.** Full suite run as 3 shards, all green: **122 tests passed, 0 failed, 2 intentionally
  skipped** (`large-upload`, `claude-integration` — both opt-in/key-gated), ~457 s total (139 + 251 + 68),
  no memory kill. This is also the clean full-suite confirmation for 0.5.14 (vocal-energy emphasis).

## 0.5.14 — 2026-11-21 — Pacing listens to the delivery (vocal-energy emphasis)
- **Emphasis now hears how a line was said, not just what it was.** 0.5.13 scored emphasis from the
  transcript (punctuation, content words, dwell). It now also folds in the **vocal energy** of the
  delivered line: a loudness envelope of the footage audio is measured (`loudnessEnvelope` — one keyless,
  low-rate PCM decode, RMS per 50 ms), normalised against the clip's median speech level, so a line
  delivered with energy earns a longer beat **even with no sentence-final punctuation**. When the
  envelope is available the weights become punctuation 0.30 / content 0.25 / dwell 0.20 / **energy 0.25**;
  with no audio envelope it degrades exactly to 0.13's transcript-only score. `media/ffmpeg.ts`
  (`loudnessEnvelope`), `editing.ts` (`phraseEmphasis` + `EnergyAt`), `ai/production/stages.ts` (builds
  the envelope + `energyAt`, wrapped in try/catch so pacing never depends on it).
- **Still sync-safe and keyless.** Energy only feeds the beat length; it never changes the speech. The
  decode is a single ffmpeg pass on the footage already on disk; any failure falls back silently.
- **Verified.** `editing.test.ts` (+1): the same function-word line with no punctuation is held a beat
  **> 0.12 s longer when delivered loud vs flat**, and longer than the words-alone score — proving energy
  adds a beat the transcript misses. `loudness-envelope.test.ts` (new, real ffmpeg): a quiet-then-loud
  tone reads as low RMS in its first half and **> 3× that in its loud half**, so the envelope genuinely
  tracks delivery energy.

## 0.5.13 — 2026-11-21 — Editorial pacing: hold a beat after an emphasised line
- **Cut timing now adapts to the content.** The rough cut collapsed every pause to the same fixed
  padding — correct, but robotic. It now keeps a longer **beat** (breathing room) after an emphasised,
  high-information line and trims flat stretches tight. Emphasis is scored **deterministically** from the
  transcript word timings: sentence-final punctuation, how content-heavy the last few words are (vs.
  function words), and how long the speaker themselves dwelt. `editing.ts` (`phraseEmphasis`, pacing in
  `proposeCuts`); wired into the rough-cut stage with `maxHold: 0.8 s`, reported as `beatsHeld` / "Held a
  longer beat after N emphasised line(s)". `ai/production/stages.ts`.
- **Sync-safe by construction.** Pacing only varies how much of an existing **pause** is retained — it
  never speeds up, slows or stretches the speech — so pitch is untouched and the synced clean-audio path
  (video + separate audio) stays aligned (the same keep ranges drive both video and dialogue). Opt-in:
  with no transcript, or when pacing isn't requested, behaviour is exactly the old fixed-padding trim.
- **Verified** (`editing.test.ts`, +1): a sentence-ending, content-heavy line followed by a 1.2 s pause
  retains a > 0.5 s beat; a function-word line with a short pause stays at ~0.15 s padding — the strong
  line breathes > 0.25 s longer. Baseline (no pacing) collapses both to the fixed 0.15 s, so existing
  behaviour is unchanged. Temporal property, so verified deterministically; the four-scenario real-render
  suite confirms the pipeline still renders valid synced MP4s with pacing active.

## 0.5.12 — 2026-11-21 — Visual coverage repair: a failed scene never leaves a black hole
- **The autonomous visual-QC step, done deterministically (no wasteful re-render).** A scene whose own
  visual failed to generate left its slot with **no clip at all** — a black hole — and because an
  uncovered span is treated as *intentional* black downstream, it was never even flagged. Compose now
  guarantees every scene slot is covered: it uses the scene's own visual, else the **nearest adjacent
  real visual**, held across the slot (via the 0.5.11 last-frame fill). This reuses real adjacent pixels
  and **never fabricates footage** — the only honest keyless alternative to a black gap. Repairs are
  surfaced in `warnings` ("N scene(s) had no generated visual; covered by holding the adjacent shot")
  and the held clip is labelled `Scene N (held)`. `ai/production/compose.ts`.
- **Engineering choice (explicit):** this fixes the defect *before* the render, in one pass. The
  alternative mission framing — render, measure black, re-render, keep the best — would **double render
  time** on this iGPU laptop for an identical result and would mean the shared render handler silently
  editing a *manual* user's timeline; both are the wrong trade. The render handler still inspects the
  actual output (black/frozen detection → `qc.checks`), so prevention + that measurement closes the
  loop. The audio-loudness loop stays a true re-render loop because gain interacts with the mix
  non-trivially and must be re-measured.
- **Verified on a real render, before/after.** 3 scenes where the MIDDLE scene has no visual; avg RGB at
  the middle slot (3 s) — **before**: `(0,1,0)` black; **after**: `(187,55,41)` red (the held neighbour).
  Frames: `e2e-artifacts/coverage-before-3s.png`, `coverage-after-3s.png`. New real-render test
  `apps/server/test/production-coverage.test.ts`: compose reports the repair, scene 1's clip reuses the
  adjacent asset, and the rendered middle slot is red, not black.
- **Test flake hardened.** `production-stock.test.ts`'s two `beforeAll` hooks had no explicit timeout, so
  under the extra CPU contention of the new real-render test files they could exceed vitest's 10 s
  default (app bootstrap + an offline ffmpeg card) and fail setup. Given the explicit `60_000` the other
  heavy suites already use. Not a product change; `production-stock.test.ts` passes 15/15 in isolation.

## 0.5.11 — 2026-11-21 — Visual quality: a shot never cuts to black (hold last frame to fill its slot)
- **Editorial correctness fix.** A video clip whose timeline slot outlasts its source was rendering
  **black for the remainder** — `eof_action=pass` draws nothing over the black canvas once the source
  ends. This bit generated videos hardest: compose stretches the **last scene to cover the whole audio
  spine** (`compose.ts`), so an idea-only video with (say) a 15 s narration and a 5 s final scene clip
  ended on **~10 s of black**. The render plan now **holds the clip's last frame** (`tpad=stop_mode=
  clone`) to fill the slot, so a shot never falls to black mid-scene. Applied in both the normal and the
  reel cover-fill branches, before fades, so the fade-out still lands on the held frame. Images were
  already fine (looped on input); footage trimmed to its source is unaffected (no deficit → no pad).
  `render/plan.ts`.
- **Verified on real renders, before/after.** A 1 s green clip placed in a 4 s slot: the frame at
  **3.5 s** (2.5 s past the source) is now the held green frame, not black. Measured avg RGB at 3.5 s —
  **before** `eof_action=pass`: `(0,1,0)` (black); **after** `tpad clone`: `(8,124,53)` (green). Frames:
  `e2e-artifacts/holdfill-before-3.5s.png`, `holdfill-after-3.5s.png`. New real-render test
  `apps/server/test/render-holdfill.test.ts` asserts the held tail is clearly green and not black.

## 0.5.10 — 2026-11-21 — Fix stale scenario assertion left by 0.5.9
- **Regression fix.** 0.5.9 shipped the cross-dissolve layout (scenes alternate across the `video` and
  `broll` tracks) but left one assertion in `production-scenarios.test.ts` ("idea-only, no TTS") still
  expecting all 3 scenes on the `video` track; with the dissolve layout that track now holds 2 (scenes
  0, 2) and `broll` holds 1 (scene 1), so the test failed (`expected 2 to be 3`). The assertion now
  counts scene visuals across both the `video` and `broll` tracks (`=== 3`), preserving its intent —
  "all three scenes were placed" — rather than weakening it. No production code changed.
- Full default suite now green: **117 passed, 2 skipped** (the 2 opt-in `large-upload` /
  `claude-integration` tests). `apps/server/test/production-scenarios.test.ts`.

## 0.5.9 — 2026-11-21 — True cross-dissolves + scene-render retry
- **Real cross-dissolves between scenes** (replacing the hard cuts of 0.5.8). The timeline forbids
  same-track overlap, so consecutive generated scenes now alternate between the `video` (bottom) and
  `broll` (top) tracks and overlap by one transition: the render draws b-roll over video, so a b-roll
  scene fades in (dissolving over the video scene beneath) and later fades out (revealing the next
  video scene) — a genuine dissolve, no overlap error, no dip-to-black. Verified by sampling a frame
  mid-transition between a red and a green scene and asserting both channels are present
  (`render-dissolve.test.ts`). `ai/production/compose.ts`.
- **Scene code gets one retry before falling back.** The visuals stage now re-authors + re-renders a
  Claude Three.js scene once if the first attempt fails validation/render, so more scenes end up as
  genuine animated 3D instead of a cosmic-card fallback. Bounded (2 attempts, on failure only, aborts
  respected). `ai/production/stages.ts`.
- All four-scenario real renders + compose tests stay green; full suite 116 passed / 2 skipped before
  this change.

## 0.5.8 — 2026-11-21 — Richer generated video: cosmic fallbacks, clean cuts, a music bed
- **The fallback is no longer a flat "plain colour background".** The local, offline image provider now
  renders a **procedural cosmic card** — a radial nebula glow over deep space, a deterministic starfield
  (hash-threshold `geq`) with soft bloom, vignette and fine grain — instead of a two-colour gradient. A
  scene that can't render as animated 3D still reads cinematically. Renamed `local:gradient-card` →
  `local:cosmic-card`. `providers/media.ts`.
- **No more dip-to-black between scenes.** Compose laid each scene fading out to black then the next
  fading up from black, which read as a flat flicker at every cut. Scenes are now **clean hard cuts**
  edge-to-edge (only the very start fades up and the very end fades down). (A true cross-dissolve needs
  multi-track z-ordering — the timeline model forbids same-track overlap — tracked as a follow-up.)
  `ai/production/compose.ts`.
- **A silent generated video is now scored.** For idea-only productions with no uploaded music, the
  `music` stage **synthesises a keyless ambient bed** (a soft evolving minor-chord drone — detuned sine
  partials, slow tremolo, low-pass warmth, echo, in/out fades) with ffmpeg and uses it as the score;
  when music is the only audio it sits up front (0.8) and the loudness QC pass levels the final mix.
  Honest: genuinely-generated audio labelled `rule`, not a licensed track. `providers/media.ts`
  (`renderAmbientBed`), `ai/production/stages.ts` (music stage), compose music gain.
- Tests: the cosmic card is detail-rich (not a flat gradient), the ambient bed is real, audible,
  non-clipping audio (`media-generate.test.ts`); all four-scenario real renders + compose tests stay green.

## 0.5.7 — 2026-11-20 — Autonomous QC revision loop (audio loudness)
- **The renderer now checks its own output and fixes it.** After the real render, it measures the
  actual mix loudness (volumedetect) and, if the mix is **too quiet or clipping**, re-renders once with
  a computed **master gain** toward a target (-18 dBFS mean by default) — then keeps whichever output is
  objectively closer to target and never finalises a worse one. Bounded by `QC_REVISE_ROUNDS` (0–3,
  default 1), skipped for preview renders, and silent/near-silent mixes are left alone (no noise-boosting).
  The gain is peak-guarded so a boost never pushes the mix into clipping. Decisions are measured on the
  rendered media, not the plan. `render/revise.ts`, `render/plan.ts` (`masterGain`), `render/render.ts`,
  `config.ts` (`qcReviseRounds`, `qcTargetDb`).
- The export's `qc` now records `revisions[]` (round, gain, measured mean/peak, clipping, kept) and the
  final `masterGain`, so the revision history is inspectable.
- Tests: decision helpers (boost quiet toward target, cap at peak, attenuate clipping, score with
  penalty, leave silence alone); and a **real render** — a deliberately quiet mix is re-rendered louder
  and the improved version kept (`revise.test.ts`, `render-revise.test.ts`). Existing real-render tests
  (production-render, render-fill) stay green after the render refactor.

## 0.5.6 — 2026-11-20 — Editorial intelligence: transcript-aware pacing + canvas matches the footage
- **Rough cut now uses the transcript, not just silence.** The stage passed empty words, so filler
  removal never ran. It now feeds the word timings in, so the cut also trims **filler sounds**
  (expanded to language-agnostic hesitations incl. romanised Tamil "aa"/"mm") and **stutters** (an
  immediately repeated word — "naan naan", "the the" — drops the first take). Conservative by design:
  meaningful words/particles are never cut, and with no transcript it falls back to pause-only. The
  stage reports how many pause vs filler/stutter cuts it made. `editing.ts`, `stages.ts`.
- **The canvas matches the footage orientation.** A footage production now auto-selects the project
  aspect from the footage (vertical → 9:16, square → 1:1, landscape → 16:9) when every clip agrees and
  it differs from the current aspect — so a vertical reel renders **full-frame natively** instead of
  being pillarboxed (the blurred fill from 0.5.5 remains only as a fallback for forced mismatches).
  `ai/intake.ts` (`aspectForFootage`), `routes/production.ts` (applied in `startProduction`).
- Verified on real footage: `edit_raw.mp4` (1080×1920) → production started at 16:9 auto-switched to
  **9:16**, rendered **720×1280 full-frame** with **Tanglish captions** burned from the transcript; the
  pacing engine correctly made 0 cuts on an already-edited clip. Frame: `e2e-artifacts/live-reel-frame.png`.
- Tests: filler removal keeps Tamil content words while cutting "aa"/"mm"; stutter removal drops the
  first of a repeated word in any language; no fillers cut without a transcript; `aspectForFootage`
  buckets portrait/landscape/square and returns null on mixed/empty (27 editing+intake tests green).

## 0.5.5 — 2026-11-20 — Tanglish captions + no more pillarbox bars on reels
- **Captions can render romanised ("Tanglish") instead of native Indic script.** A Tamil (or Hindi,
  Telugu, Kannada, Malayalam, Bengali, Gujarati, Punjabi, Odia, Sinhala, Marathi, Nepali, Sanskrit)
  transcript is transliterated to clean Latin letters — e.g. `வணக்கம் நண்பர்களே` → `vanakkam
  nanparkale`. Controlled by `CAPTION_SCRIPT` (`auto` default = romanise Indic; `native` = keep the
  script). Latin-script languages are untouched. Uses **aksharamukha** (Tamil-aware → ISO 15919, with
  combining diacritics stripped) in the whisper venv; romanisation degrades to native script on any
  failure and never breaks transcription. This also sidesteps needing an Indic caption font.
  `scripts/transcribe.py`, `config.ts` (`captionScript`), `providers.ts`.
- **Vertical reels no longer get plain black bars.** A full-frame video whose aspect differs from the
  project (e.g. a 1080×1920 reel in a 16:9 timeline) was letterboxed against the black canvas — the
  "plain colour background in every video". The renderer now paints a **blurred cover-fill** of the same
  footage behind the sharp, aspect-preserved clip (the signature reel look), so the frame is always
  filled. Hidden automatically when the clip already matches the frame. `render/plan.ts`.
- Tests: a vertical clip rendered in a 16:9 project now has bright (filled) side columns, not near-black
  bars (`render-fill.test.ts`); existing real-render + e2e suites stay green. Before/after frames from
  real footage in `e2e-artifacts/fill-demo-OLD.png` / `fill-demo-NEW.png`.

## 0.5.4 — 2026-11-20 — Faster scene renderer + all four scenarios verified live
- **Scene renderer is materially faster.** The offline Chromium renderer captured each frame as a PNG
  (CPU-heavy to compress, slow to write); it now captures **JPEG q92** intermediate frames and the
  visuals stage renders at **24 fps** instead of 30. Visually identical after the H.264 encode, but it
  makes multi-scene live renders finish in minutes instead of timing out. `sceneRender.ts`, `stages.ts`.
- **All four scenarios verified LIVE** (real local Claude authoring + faster-whisper + the offline
  Three.js render engine, nothing stubbed), each producing a validated 1280×720 H.264/AAC MP4:
  idea-only (12s, 2 Claude-animated scenes + narration captions), audio-only (5s, 3 Claude-animated
  scenes over the audio), video-only (7s, real footage + whisper captions), video+audio (5s, synced).
  Per-scene render still degrades honestly to a still/gradient card and QC flags placeholders.
- Added `apps/server/live-render.mts`: an in-process live driver (not a test) that runs any subset of
  the four scenarios through the real pipeline with real providers and writes MP4s to `e2e-artifacts/`.

## 0.5.3 — 2026-11-20 — Four-scenario real-render e2e + export honours the chosen resolution
- **Export now renders at the project's chosen resolution/fps**, not a hard-coded 1080p. The production
  `export` stage read its resolution from a literal `'1080p'`, so a 720p (or 1440p/2160p) project still
  exported 1080p. It now takes resolution + fps from the project settings (the renderer already took the
  aspect from the project), so 16:9/9:16/1:1/4:5 at 720p–2160p all export at the format the user picked.
- **New end-to-end test drives the REAL pipeline to a real MP4 for all four scenarios**
  (`production-e2e.test.ts`): the default stage registry, the real timeline composer, real ffmpeg render
  and real Postgres — only the local-Claude boundary is substituted (it is disabled under NODE_ENV=test),
  and scene visuals use the offline local image engine. Inputs are synthesized with ffmpeg so "video",
  "audio" and "video+audio" are genuine media. Each scenario is driven through every approval to a
  validated export, and the renderer's own ffprobe is asserted (video stream present; audio stream present
  for audio-only and video+audio; correct 1280×720 frame for a 720p/16:9 project). Finished MP4s are
  copied to `e2e-artifacts/` for inspection.
- Verified: idea-only → generated cards + narration captions → silent MP4; video-only → footage edited +
  captioned; audio-only → audio preserved under sourced visuals; video+audio → clean audio synced onto the
  footage. All four produce playable 1280×720 H.264/AAC files.

## 0.5.2 — 2026-11-20 — Choose the production mode (not only auto-detect)
- **The start page now has a Mode dropdown.** Audio only · Video only · Audio and video · No audio,
  no video (idea only) — or **Auto-detect from media** (default, the previous behaviour). The choice
  flows through intake so the stage plan below updates immediately to match the selected mode.
- Intake honours a user-selected scenario (`forceScenario`) while still computing audio/speech/stages
  *for that scenario*, so the plan stays internally consistent. The result now reports `selected`
  (the user picked a mode) and `detectedScenario` (what auto-detect would have chosen) so the UI can
  show a quiet "auto-detect would pick …" hint when they differ.
- **Honest about mismatches.** Forcing a mode whose media is absent (e.g. "Video only" with no video,
  or "Idea only" with media uploaded) is allowed but stated plainly in the scenario panel rather than
  failing silently; stages still degrade honestly downstream.
- API: `POST /api/productions` and `POST /api/projects/:id/productions` accept an optional `scenario`;
  `POST /api/projects/:id/intake` accepts an optional `scenario` for the live plan preview.
- Tests: forced-mode overrides detection (video_plus_audio→video_only drops sync), idea_only ignores
  media, matching choice is honoured, and a missing-media mode says so.

## 0.5.1 — 2026-11-20 — Talking-head editing + keyless captions
- **Fixed footage editing, which was broken at step one.** The `analyze` stage joined `analysis_results`
  and `assets` (both have a `kind` column) and selected `kind` unqualified, so the query always threw
  *"column reference kind is ambiguous"* and **every** footage edit failed immediately. Now qualified.
- **A talking-head is captioned, not re-narrated.** A single clip with its own speech classifies as
  `video_only`; that pipeline now **transcribes its own audio and burns captions from it**, and **skips
  `concept` and `voiceover`** when the footage already has speech (no invented concept, no generated
  narration talking over the person). Silent footage still gets a concept + generated voiceover.
- **Keyless local captions actually work.** `scripts/transcribe.py` now decodes the WAV itself (stdlib
  `wave` + numpy) instead of letting faster-whisper open it via PyAV — fixing transcription on Python
  3.13 / modern PyAV (which dropped the `metadata_errors` arg faster-whisper passed). `WHISPER_PYTHON`
  auto-detects a `.venv-whisper` in the repo root, so captioning works offline once faster-whisper is
  installed there — no API key, nothing leaves the machine.
- Verified end-to-end on real vertical talking-head clips: upload → local STT → edit → burned-in,
  correctly-timed captions → 1080×1920 MP4, footage and audio preserved.
- Tests: `video_only`-with-speech plan gating (transcribe/captions on, concept/voiceover off) and silent
  `video_only` (concept/voiceover on); a regression test that runs the real `analyze` stage and asserts
  it no longer fails on the ambiguous join.

## 0.5.0 — 2026-11-20 — Claude-rendered animated visuals (keyless)
- **Visuals are now real motion, not flat cards.** A new local, keyless visual engine has **local
  Claude author an animated Three.js scene per shot**, which is **rendered offline to an MP4 clip**
  with the bundled Chromium (Playwright) + ffmpeg. No image/video model, no API key, and the render
  runs with the **network disabled** — nothing about the production leaves the machine. This replaces
  the gradient-card output for idea/audio scenarios when Claude + a Chromium are present.
- Engine selection via `VISUAL_ENGINE` (`auto` | `render` | `image`); `auto` prefers the render
  engine when available. Each scene **degrades independently**: a failed render falls back to a still
  image, a failed still to a local gradient card — every outcome labelled honestly (`real` vs `rule`).
  Scene code is **sanitised** (no network/import/eval/HTML-injection) and rendered in the Chromium
  sandbox; text (titles/captions) stays on the timeline, not baked into clips.
- **Fixed the caption/scene-title overlap**: when captions occupy the bottom of the frame, a scene's
  lower-third title is raised to the upper third instead of colliding with them (`titleGraphicPlacement`).
- Capability reporting: `video` now reports the local render engine (`claude-render:three`, `real`,
  local) when available, with honest setup guidance when not. Per-scene regeneration also re-renders
  animated scenes when the engine is active. The workspace plays rendered scenes inline (hover to play).
- New: `providers/sceneRender.ts` (offline renderer + browser resolution), `ai/sceneCode.ts` (scene
  authoring + validation), bundled `apps/server/assets/three.min.js`.
- Env: `VISUAL_ENGINE`, `CHROME_PATH`. Setup: `npx playwright install chromium` (one-time, if no browser).
- Tests: scene-code validation/sanitisation, HTML self-containment, engine resolution, title/caption
  placement, and a real **offline render → valid MP4** (opt-in; skips without a Chromium).

## 0.4.2 — 2026-11-19 — Stock security, previews & dependency-aware reset
- **Security**: stock selection now uses server-signed, short-lived HMAC **refs** instead of
  client-submitted URLs/licence/author — the server only downloads and stores data it produced from a
  genuine provider response; tampered or expired selections are rejected. SSRF downloads are hardened:
  **every redirect hop is re-validated** (manual redirects), **private/loopback/link-local/metadata
  hosts are blocked** (incl. 169.254.169.254), https-only, size-capped, and content-type restricted to
  media. Raw provider URLs are never exposed to the client.
- **Previews**: a same-origin preview **proxy** (`GET /api/productions/:id/stock/preview?ref=…`) serves
  thumbnails and playback so the strict CSP is preserved; the UI has real **image/video/audio players**
  with provider, author, duration, resolution and licence shown. Items without a preview URL are not
  shown as previewable.
- **Dependency-aware reset**: `POST /api/productions/:id/reset` accepts a changed asset `role` and
  invalidates only the stages that genuinely consume it (e.g. a music change ⇒ compose/qc/export, not
  concept/storyboard/visuals); `GET …/reset/plan` previews exactly what will regenerate before running.
  Per-scene visual regeneration now invalidates only composition/export, not graphics/captions.
- Provider failures are surfaced in search results (`errors[]`) instead of being silently swallowed.
- Tests: signed-ref round-trip/tamper/expiry, SSRF (private-IP block + redirect-hop validation),
  oversized + non-media rejection, trusted-provenance select, and role-scoped reset.

## 0.4.1 — 2026-11-19 — Stock sourcing & post-start media
- **Stock-media sourcing**: genuine search + licence-tracked retrieval — **Pexels** photos/clips
  (`PEXELS_API_KEY`) and **Jamendo** Creative-Commons music (`JAMENDO_CLIENT_ID`). Search/preview/select
  in the production workspace; downloads are SSRF-guarded (https + host-allowlisted to configured
  providers + size-capped + media-validated) and store the provider, source URL, author and licence.
  Unconfigured ⇒ honest `unavailable` (uploads still work). New: `GET /api/media/stock/capabilities`,
  `GET /api/productions/:id/stock`, `POST /api/productions/:id/stock/select`.
- **Post-start media management**: add/remove/role/preview media after a production starts, then
  **Re-run** from the first stage with dependency-aware invalidation (`resetFrom`) that preserves
  earlier approved work and skipped stages. New: `POST /api/productions/:id/reset`.
- Capability reporting now reflects real stock/music provider state.
- Tests: stock provider parsing (Pexels images/video, Jamendo music), SSRF allowlist (unit + e2e),
  licence-tracked select→asset, capability reporting, and `resetFrom` invalidation.
- Env: `PEXELS_API_KEY`, `JAMENDO_CLIENT_ID`.

## 0.4.0 — 2026-11-19 — AI Production
- New **AI Production** experience (`/ai`): persistent, approval-driven workflow engine (DB-backed
  state machine, background stage jobs, auto-advance, downstream dependency invalidation, restart-resumable)
  that turns an idea / audio / video / video+clean-audio into a real rendered MP4 — reusing the existing
  timeline, render and job infrastructure (no second editing engine).
- All four scenarios work as real media pipelines (verified by probing exported streams): original audio is
  preserved per scenario; video+clean-audio applies the computed sync offset, mutes the embedded scratch
  audio and uses the clean audio as dialogue; music-only is never captioned; idea-only is honestly flagged
  `narrated:false` when no voice is available.
- Media providers: **OpenAI Images** (semantic generation, with `OPENAI_API_KEY`) / **Pollinations** (keyless,
  `MEDIA_REMOTE_ENABLED`) / offline **local gradient-card fallback** (labelled, never passed off as AI);
  **OpenAI TTS** narration with voice selection + preview; honest `unavailable` boundaries for music/SFX/stock/
  generative-video (uploads used when present). `GET /api/media/capabilities` reports exact provider states.
- Storyboard is a production blueprint (per-scene purpose, image prompt, mood, transition, stock query, sfx);
  per-scene **visual regeneration** with alternates and scene-scoped downstream invalidation.
- Actionable production QC (placeholder visuals, missing narration/captions, aspect, pacing, clipping, …).
- Media-intake UI on production creation (upload, roles, remove, live scenario + plan preview).
- Tests: production engine state machine, four-scenario real-media pipelines (stream-probed), offline
  idea→MP4 render, provider resolution/fallback, honest capability labelling, scene regeneration.
- Env: `IMAGE_PROVIDER`, `OPENAI_IMAGE_MODEL`, `TTS_VOICE`, `MEDIA_REMOTE_ENABLED`, `CLAUDE_*`.

## 0.3.0 — 2026-11-18
- Settings page: AI provider keys (encrypted, masked, real connection test), local Whisper, vision model, product name, upload limits, system status; account password change and "sign out other devices". Applies live without restart; admin-only (first account).
- Fix: an oversized file in a multipart batch failed the whole request with a bare 413; now reported per file.

## 0.2.0 — 2026-11-18
- Resumable chunked uploads for files > 32 MB (survive network errors and page reloads); shared `ingestFile` validation path.
- S3-compatible storage (`STORAGE=s3`): bucket storage with local processing cache, signed media/download URLs, multipart uploads, cache eviction.
- Team page: email-bound invite links, editor/viewer roles, role changes, removal, leaving; shared-project badge; workspace choice for new projects.
- Fix: invited editors' new projects were created in the inviter's workspace.
- Tests: resumable uploads, teams, S3 adapter, real process-kill crash recovery, opt-in 1.1 GB uploads, committed Playwright journey (incl. timeline drag/trim/split/undo).

## 0.1.0 — 2026-11-18
- Shared editing engine: frame-based timeline model, pure edit ops (add/move/trim/split/remove/snap/rescale), captions (segmentation, SRT/VTT).
- API: auth, workspaces, projects, versions, secure uploads, Postgres job queue, ffmpeg analysis, onset-correlation audio sync, rough cut, B-roll ranking, caption generation, QC, render/export with output validation.
- Web app: 12 editing stages + dashboard + new project, live preview player, multi-track timeline editor, inspector, jobs drawer.
- Fixes found during browser verification: sync lag aliasing beyond clip length; upload slowness (PGlite flush per commit, unbounded parallel uploads); CSS base rules overriding utilities; static assets after rebuild; phone-width overflow; misleading empty state while loading; approving an unreliable sync now asks for confirmation.
