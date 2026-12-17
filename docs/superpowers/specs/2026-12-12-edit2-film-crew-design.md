# EDIT2 film crew: design

Date: 2026-12-12. Status: draft for the user's approval. Approach A was chosen by the user in conversation ("A", 2026-12-12).
Tracker: `edit2-gte`. Builds on `2026-12-07-edit2-skill-system-design.md` (vendored skills, studio worker) and `2026-12-10-edit2-production-ready.md` (approval levels, usage-limit pause, memory gate, M8 cloud workers).

## 1. Intent

The user's diagnosis, in their words: "there is no precision in delegation, not making the best workers handle what they do, we have the tools, we have the skills but the system does not bring the fullest." Their priority: "build the best car, we have the driver; let's use the driver efficiently after having the best car". Quality comes first. Cutting cost and testing with live Claude come after.

The bar is the film a desktop Claude session makes with the user's lemo-opuscar library: sound, rhythm, camera and directing, in that order. The user rejected the first idea-only film as "a 2015 beginner edit".

What the code does today, for idea-only films:

| Job | Today | Skills it gets |
|---|---|---|
| Plan the film | one prompt, skills and tools off (`runJson`, `--setting-sources ''`) | condensed craft packs |
| Animate each shot | a confined `claude -p` worker with HyperFrames (`claude/studio.ts`) | 5–7 whole skills: the only job that gets any |
| Shot review, gate critics, final QC | one prompt each, reads frames | condensed craft packs |
| Edit: transitions, titles, captions | fixed code (`compose.ts`) and libass subtitles; cut, dissolve or fade only | none |
| Music and sound effects | the offline synth score and synthesised whooshes (`scoreIdea`, `sfxCues.ts`) | none |
| Colour | a preset ffmpeg grade | none |

Only 12 of the 34 vendored skills reach any worker. The shot worker's brief has no narration word timings, nothing about its neighbouring shots, and never any images (`assets: []`). The vendored HyperFrames skills were adapted to expect word timings, transitions and captions from EDIT2, but EDIT2 supplies none of them.

## 2. Goals, non-goals, anti-goals

**Goals**
1. Every job in an idea-only film is done by a named specialist role. Each role has whole skills, its own tools, a precise brief, the files it owns, and a deterministic check.
2. Each production has one HyperFrames film project and one timeline file. The timeline drives the picture, captions, music, sound and checks.
3. Captions, titles and transitions are made inside the film, designed for that film.
4. Sound is designed in three layers (ambience, sound tied to visible actions, music), with real recorded instruments and voice word timings.
5. The final review sends each fix to the role that owns it, for one round.
6. Workers run through one runner with a single switch for where they run: the laptop now, a Claude cloud session later (M8). No file in the film project depends on a laptop path.
7. The whole pipeline is testable without live Claude: stand-in workers, plus the real deterministic tools and checks.

**Non-goals**
- The other three scenarios (video + audio, audio only, video only). They keep today's path.
- Cost tuning and live Claude runs. Both come after this work, and the user decides when.
- Building the cloud runner itself. That is M8; this design fixes only the interface it plugs into.
- HyperFrames' hosted `cloud render`. It is a paid hosted service, and the user's no-HeyGen rule covers it.
- Dragging a crew film's titles or captions in EDIT2's timeline editor. They are part of the render and change through the editor role.

**Anti-goals: this fails even if it runs if…**
- a worker writes outside the files it owns, or reads outside its job folder;
- a skill update silently changes output (the existing lock and refresh script stay the only way in);
- any path can reach a HeyGen service;
- a failed check turns into a silent downgrade the person doesn't see;
- a role gets more than one automatic retake per failed check;
- approval levels, resume after a pause, the usage-limit pause or the memory gate stop working;
- the other three scenarios behave differently.

## 3. Constraints

- **Laptop:** 16 GB RAM, often 1–3 GB free. Locally, one worker or one render runs at a time. The studio RAM floor (`STUDIO_MIN_FREE_MB`) and the stage memory gate (`STAGE_MIN_FREE_MB`) apply to every role that renders.
- **Claude:** the signed-in CLI on the subscription. The usage limit throws `UsageLimitError`, and the production pauses (existing).
- **Licences:** MIT, Apache-2.0, CC0 and CC-BY only. lemo-opuscar is MIT (`C:\Users\GOD\lemo-opuscar`). The VSCO 2 CE samples are CC0. Check each other sample library's licence before vendoring it.
- **Downloads:** the user said yes to all five sample libraries (about 1.4 GB). Check the disk first; D: had 21 GB free on 2026-12-12.
- **Python:** lemo's audio tools need numpy, soundfile and soxr. EDIT2's `.venv-whisper` has numpy, soundfile, faster-whisper and kokoro-onnx, but not soxr.
- **Git:** no commits or pushes unless the user asks.

## 4. Approaches

| | Approach | Trade-off | Verdict |
|---|---|---|---|
| **A** | **A specialist crew working on one shared HyperFrames film project, driven by one timeline** | Highest ceiling; follows the method behind the user's benchmark. Biggest rebuild (visuals, assembly, sound). Titles and captions become part of the render. | **Chosen by the user** |
| B | The same crew on today's separate shot clips, joined by ffmpeg | Smaller rebuild, and the timeline editor keeps working. But transitions and text stay at today's level and nothing carries across a cut. | Rejected |
| C | One free-roaming director agent that makes the whole film | Closest to a desktop session. But it skips approval steps, can't resume after a pause, and is hard to keep reliable on this laptop. | Dropped |

## 5. Design

### 5.1 The crew

Each role is one row in a crew registry (`apps/server/src/ai/crew.ts`, shaped like `recipes.ts`). Model choices are the quality-first preset. They are settings in the registry, so cost tuning later edits a table, not code.

| Role | Stage | Model | Whole skills it gets | Reads | Owns (only it writes) | Its check |
|---|---|---|---|---|---|---|
| Director | `concept` (and `script`, `storyboard` revisions) | Opus | `explainer-producer` or `ad-promo` (by mode), `faceless-explainer`, `unslop`, lemo `DIRECTOR.md` | the brief, the client's brand, capabilities | `brief/treatment.md`, `brief/blueprint.json` | `blueprintProblems` (exists), plus: a named benchmark with what to learn and what not to take |
| Voice | `voiceover` | none (Kokoro, then Piper) | none | the blueprint's lines | `audio/voice/line-K.wav`, `timing/words.json` (each word's start and end **relative to its line**, from faster-whisper alignment) | each line transcribes back (faster-whisper); one re-voice on a mismatch |
| Rhythm | `rhythm` (new; replaces `music`) | Opus | `music-bed`, lemo `INSTRUMENTS.md` and sampler guide, HyperFrames `sound.md` | blueprint, `words.json` | `timeline.json`, `audio/score.json`, `audio/score.wav` | every hit lands on a beat within 1 frame (cue check); score length; low-end balance |
| Designer | `design` (new) | Opus | `design-dna`, `hallmark`, `hyperframes-creative`, `unslop`, the frame presets inside the vendored `hyperframes` skill, lemo `STYLE.md` references | blueprint, brand | `design.md`, `fonts.css`, `assets/fonts/`, `frames/style-1..3.png` | contrast (existing `buildDesign` checks); three style frames exist at the film's size |
| Picture researcher (one per scene that needs real imagery) | `visuals`, before its scene | Sonnet | `broll` craft pack, licence rules | the scene's blueprint entry (`stockQuery`, `imagePrompt`) | `assets/scene-N/found/` and its licence lines | each file is real, licensed (keyless providers first, existing `findClip` judging) and credited |
| Scene designer (one per scene) | `visuals` | Opus | studio base + the scene's kit (existing), `hyperframes-animation` (including its Three.js adapter) | design, timeline (its section, hits, words), blueprint entries of the scenes before and after, the previous scene's file and last frame, `assets/scene-N/found/` | `compositions/scene-N.html`, the rest of `assets/scene-N/`, `previews/scene-N.mp4` | `hyperframes check` with no errors; longest still span within the bar; hits landed; no text in the caption band; every on-screen word listed |
| Editor | `edit` (new; replaces `graphics`, `captions`, `compose` for idea-only) | Opus | `hyperframes`, `hyperframes-core`, `hyperframes-animation` (transitions), `caption-styling`, `titles`, `film-editor`, `retention-editor`, `pacing` | everything above | `index.html`, `captions/`, `cues.json`, `out/film.mp4` | duration matches the timeline; caption hold times (lemo `readcheck`); 3–5 transition kinds, at most a third hard cuts; no black frames; still spans |
| Sound designer | `sound` | Opus | `sound-designer`, `audio-ducking`, `hyperframes-audio`, lemo `sfx.py` guide | timeline, scene event lists, words, score | `audio/sound.json`, `audio/sfx/` | every row of the sound table is in the mix; at least two silences; at least two sound-led cuts (J or L) |
| Mixer | `sound` (after the sound designer) | none (deterministic) | — | voice, score, sound table | `audio/stems/voice.wav`, `audio/stems/music.wav` (ducking baked in), `audio/stems/sfx.wav`, and a reference `audio/mix.wav` | the reference mix: −14 LUFS and −1 dBTP; voice about 10 dB over the music; no clipping |
| Final check | `qc` | Opus | the `qc-bar` craft pack, lemo review loop | contact sheets, 0.2 s strips, measurements, the full film | `review/review.json` | every finding names its owner role and target (scene N, seam K, a caption group, a sound row) |

**Every scene is a HyperFrames composition.** Stock footage, photos and generated stills are materials inside a scene, not separate clips. A 3D scene uses HyperFrames' Three.js adapter. The labelled card stays as the last fallback, and QC's hard reject still blocks export. For crew films the recipe's engines become `studio` and `card`.

Export stays as it is. It renders EDIT2's timeline, which for a crew film holds the picture (`out/film.mp4`) and the three stems at the mixer's gains. Export's existing loudness master finishes the sound. Delivery profiles, the grade and SRT export (from `cues.json`) keep working, and timeline revisions like "make the music quieter" still work on the stems.

### 5.2 Stages for idea-only

`concept → script → storyboard → voiceover → rhythm → design → visuals → edit → sound → qc → export`

- `music`, `graphics`, `captions` and `compose` leave the idea-only recipe. `rhythm`, `design` and `edit` join it. Each new key gets a `META` entry (title, kind, approval).
- `concept` and `qc` stay film gates: the person always decides them.
- `design` is a creative gate and waits in the approval and balanced presets, like `storyboard`. Style frames are the cheapest place to stop a wrong look (my call).
- Order follows lemo: the voice comes first, then the music grid, then the picture locks to that grid.
- **Voice and Rhythm split the work on lines.** Voice owns the audio of each line and its word timings relative to the line. Rhythm owns where each line starts. It picks the tempo and the pauses between lines so key words land on beats, and it never stretches or edits the audio. A word's time on the film is its line's start plus its offset. A placement change never re-runs Voice.
- **Film size:** length from the project's `targetDurationSec` (30 s when unset; the blueprint allows ±30 %), aspect and fps (24–60) from the project's settings.
- **Approval screens:** the `design` gate shows the three style frames as images in the existing approval panel. The `visuals` stage shows each scene's preview, and *Request changes* there takes an optional note per scene, so only the named scenes are re-made (a small UI addition).
- **Existing productions** keep their stored stages and today's executors. Only new idea-only productions get the crew recipe. The old idea-only code stays until the user decides to remove it.

### 5.3 The film project folder

Each production has `<dataDir>/storage/productions/<id>/film/`. It is self-contained: relative paths only, fonts and GSAP bundled, every image copied in.

```
film/
  brief/          treatment.md, blueprint.json            (director)
  timing/         words.json                              (voice)
  timeline.json                                           (rhythm)
  design.md, fonts.css, assets/fonts/, frames/            (designer)
  assets/scene-N/found/                                   (picture researcher N)
  compositions/scene-N.html, assets/scene-N/, previews/scene-N.mp4   (scene designer N)
  index.html, captions/, cues.json, out/film.mp4          (editor)
  audio/voice/, audio/score.*, audio/sfx/, audio/sound.json         (voice, rhythm, sound designer)
  audio/stems/, audio/mix.wav                             (mixer)
  review/         contact sheets, strips, review.json      (final check)
```

- **Ownership is enforced.** A worker gets a job folder holding read-only copies of what it reads. After its check passes, the runner copies back only the paths that role owns. A file outside them is rejected, and the reason goes in the stage log.
- **Versions:** a finished stage records the paths and sha256 of its owned files in its outputs. Re-running a stage replaces exactly those files, and `invalidateDownstream` (existing) re-runs the stages after it. *Request changes* on a stage re-runs that role with the person's note.
- **Resume:** a resumed `visuals` stage keeps scenes whose inputs are unchanged (the existing shot-cache idea, keyed on the scene's inputs).

### 5.4 The timeline file

Only Rhythm writes it, and every other role reads it. A role that needs it changed says so in its manifest; it goes back to Rhythm and is never edited elsewhere.

```json
{ "fps": 30, "durationSec": 38.4, "bpm": 96,
  "lines":    [{ "scene": 0, "start": 0.6, "end": 3.1, "text": "…" }],
  "words":    [{ "id": "w0", "text": "Two", "start": 0.6, "end": 0.82, "line": 0 }],
  "sections": [{ "id": "hook", "scene": 0, "t": 0, "beats": 8 }],
  "hits":     [{ "id": "h1", "t": 2.5, "kind": "cut|accent|reveal|word", "scene": 0, "word": "w3" }],
  "silences": [{ "t": 21.0, "dur": 0.8 }] }
```

Scene designers animate on their hits and words. The editor places seams on `cut` hits and captions on `words`. The sound designer places sounds on hits and on the events scenes report. The cue check measures all of it.

### 5.5 The runner

`runRole(role, job, { where })` grows out of today's `runStudio` and `assembleJob`:

- **Job folder:** `.claude/settings.json` confinement (the spike-proven set), the role's skills copied whole from the vendored library (pinned by `skills.lock.json`), read-only inputs, `brief.json`, the role's rules (`apps/server/studio/roles/<role>.md`), and `helper.mjs` limited to that role's verbs.
- **Manifest:** every role writes `out/manifest.json`. It is validated like today's (real files, inside the job, sizes and durations probed), then the role's check runs.
- **A failed check:** one retake, with the check's output as the critique. A second failure fails the stage with the reason shown. A scene may still fall back to a labelled card, and QC's existing hard reject blocks export.
- **Where it runs:** `'local'` (`claude -p`, one at a time, RAM floor), `'fake'` (tests: copies a fixture output into the job), and later `'cloud'` (M8: push the job folder to a private job repo, `claude --cloud`, pull the result). A job is always a folder, a command and an expected manifest, so the cloud runner needs nothing more.
- **Usage limit:** rethrown, so the production pauses (existing). Cost per role per run is recorded in the stage outputs for later tuning.
- **Requests between roles:** a role can't change files it doesn't own. When it needs one changed (the editor needs a different exit in scene 4; any role needs a timeline change), its manifest lists `requests: [{ owner, target, note }]`. Each request runs the owner once with the note, then the requesting role once more. That happens once per stage run.
- **Rendering the film:** the editor renders the whole `index.html` in one HyperFrames render, with bounded workers, under the memory gate. The plan's first task measures an 8-scene, 40 s, 1080p render on this laptop at about 2 GB free. If it fails or peaks above 2.5 GB, the builder brings the result back to the user before building the editor; it is not changed silently.

### 5.5b The final check's fix round

The final check runs once on the finished film. Its findings go to their owners in order: scenes first, then the editor (which re-renders), then the sound designer and mixer. All deterministic checks then run again, and the final check reviews the film once more. Anything still failing a hard rule blocks export, as today. This round is separate from the one automatic retake a role gets when its own check fails, and it runs once per film.

### 5.6 What gets vendored

- **lemo-opuscar** (MIT): `TECHNIQUE.md`; `core/audio` (`sampler.py`, `sfx.py`, `pluck.py`, `INSTRUMENTS.md`); `core/render` (`readcheck.mjs`, `sheet.py`, `srt.py`); and the `STYLE.md` of each style, as designer references. No demos. Source: the user's clone at `C:\Users\GOD\lemo-opuscar` (github.com/lemomo-ai/lemo-opuscar, commit `143f387`), pinned through `vendor-skills.ts` and the lock like every other skill. Today only `DIRECTOR.md` is vendored.
- **Samples:** all five of lemo's libraries, chosen by the user: VSCO 2 CE (CC0), VCSL (CC0), Salamander piano (CC BY 3.0), FreePats with the MuldjordKit drums (CC0 and CC BY 4.0), and Karoryfer (CC0). About 1.4 GB, 97 instruments. The CC-BY instruments get a line in each film's credits. They are downloaded once as a setup step, with the size shown and a disk check, into a configurable folder outside git. They are never fetched mid-production. Without them, Rhythm uses today's synth score, and both the stage's reasoning and the QC screen say "score synthesised: instrument samples not installed", so the downgrade is visible. Tests never need the full bank; they use a tiny CC0 subset (a few notes, under 2 MB) kept as a fixture.
- **Python:** `soxr` added to `.venv-whisper`.
- Everything goes through `scripts/vendor-skills.ts` and the lock, the same as today's library.

### 5.7 Testing without live Claude

- Every check gets good and bad fixtures: cue check, caption hold, transition grammar, ownership, sound table, silences, loudness, ASR line check.
- The `'fake'` runner plays recorded role outputs from `apps/server/test/fixtures/crew/<role>/`. That runs the full idea-only pipeline end to end with real checks, a real HyperFrames render of a tiny two-scene film, and a real mix.
- Resume, invalidation and the usage-limit pause each get tested per role.
- Live Claude runs are the user's call, after the build.

### 5.8 Cloud (M8): only the shape here

The film folder and the job folders are portable by construction (5.3, 5.5). M8 adds the `'cloud'` runner, per-project consent before media leaves the laptop, and parallel scenes. It starts with a short live test: can the cloud machine run HyperFrames' Chrome and ffmpeg, and how many cloud sessions does the plan allow at once?

## 6. Decided, my calls, and left to the builder

**Decided by the user:** approach A; quality first; cost and live testing later; cloud later through M8; all five instrument sample libraries (about 1.4 GB).

**My calls (the user can override):**
- the quality-first model for every creative role is Opus; the picture researcher, a judging job, runs on Sonnet;
- `design` waits in the approval and balanced presets;
- `script` and `storyboard` stay as revision gates of the director's plan;
- the voice keeps Kokoro, then Piper;
- one retake per failed check, and one QC fix round per film;
- every scene is a HyperFrames composition; stock and stills live inside scenes;
- Rhythm places lines and never edits voice audio;
- the timeline holds three stems, so audio stays editable there;
- per-scene notes on *Request changes* for `visuals`;
- existing productions keep today's path; no per-production switch between old and new.

**Left to the builder:**
- how stage versions of the film folder are stored (snapshot folders or content-addressed files), as long as an approved version restores exactly and survives a restart;
- the exact JSON schemas of each role's manifest;
- the helper verbs for each role;
- how scene events are reported (a list in the scene manifest is the starting point).
