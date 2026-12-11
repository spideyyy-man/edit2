# EDIT2 skill system: design

Date: 2026-12-07. Status: approved by the user in conversation ("yes start working", 2026-12-07).
Builds on: `2026-12-06-edit2-foundation-design.md` (recipes, craft packs, studio worker) and `2026-12-06-spike-report.md` (Task 0).

## 1. Intent

The user wants EDIT2's `idea_only` films to reach the polish of professional and SaaS launch edits. They want quality to come from **skills**: curated, versioned rule sets and tool kits that experts wrote, not from prompts invented in EDIT2's code.

- Depending on **HyperFrames** (npm CLI, Chrome render, its skills) is fine.
- Depending on **HeyGen** (sign-in, TTS, music catalogue, credits, telemetry) is a fault, wherever it hides.
- Gaps are filled from the internet or from `D:\spideyy\_engineering-os`.
- When a clear output exists, the user tests the approve-and-continue flow themselves.

The Task 0 spike showed HyperFrames shots beat today's output on EDIT2's own checker. This design turns the spike into a system.

## 2. Goals, non-goals, anti-goals

**Goals**
1. EDIT2 keeps its own pinned copy of every skill it uses, with source, commit, file hashes and licence. Nothing updates by itself.
2. No skill a worker can read mentions a HeyGen service. A test enforces it.
3. One skill map decides which skills drive each video type, each stage, each approval gate and each kind of shot.
4. Each approval gate gets a specialist review first; EDIT2 revises once before pausing for the person.
5. Shots are made by the confined HyperFrames studio worker with a kit of skills that fits the shot.
6. Narration uses a local voice better than Piper (Kokoro), with no HeyGen path.
7. "Good" is measured by a scorecard on fixed briefs, not assumed.
8. A new tides film comes out of the full pipeline, for the user to judge and to test approvals on.

**Non-goals (this design)**
- Graphics layers over the person's own footage (old foundation Task 7). It stays deferred in the foundation plan.
- Original music composition (`music-skill`, ~1 GB of instrument banks). It needs its own yes, and is a later add-on.
- Rebuilding a style from a reference video (Reanimate). It comes later, once the design step exists.
- Remotion, Suno, Higgsfield, or any paid or cloud generator.

**Anti-goals: this fails even if it runs if…**
- a skill update silently changes output;
- any path can prompt for a HeyGen sign-in or spend credits;
- the critic loop multiplies cost, by more than one auto-revise per gate;
- a run on this laptop (often 1–2 GB free RAM) hangs instead of failing with a reason.

## 3. Constraints

- The foundation plan's Global Constraints apply unchanged. They cover the laptop's limits, the signed-in Claude CLI, free and keyless media only, licences, telemetry off, no commits, and disk checks.
- Licences: skills are MIT, Apache-2.0 or CC-BY-4.0. CC-BY text (vidmoat) is credited in `apps/server/skills/NOTICE.md`. Skills with no licence (e.g. `benjitaylor/skills`, `mattypark/Motion-graphics-skill`) are never vendored.
- Worker confinement is the set proven in the spike (spike report, Step 3), not the foundation plan's original flags.
- Downloads: Kokoro's Python packages plus its ~340 MB model are approved. They go to EDIT2's existing Python environment (`.venv-whisper`) and HyperFrames' cache. Anything larger asks first.

## 4. Approaches considered

| | Approach | Trade-off | Verdict |
|---|---|---|---|
| A | Read the user's shared skills (`~/.agents/skills`, plugin cache) live at runtime | No copy to maintain. But it pulls HeyGen paths in, and output changes whenever a skill updates. | Rejected |
| B | Rewrite all the rules inside EDIT2 | Full control. But it throws away upstream expertise and drifts from it. | Rejected |
| **C** | **Vendor pinned copies with provenance and a HeyGen-free overlay; condense rules from them; copy whole skills into worker jobs** | One refresh script to maintain; upstream changes are visible and opt-in | **Chosen** |

## 5. Design

### 5.1 The skill library

- **Location:** `apps/server/skills/<name>/…`. It holds only text files (`.md`, `.mjs`, `.js`, `.json`, `.css`, `.html`, `.txt`, `.yaml`) plus preset `.woff2` fonts. This replaces the foundation plan's `apps/server/studio/skills/`.
- **Sources:** `apps/server/skills/sources.json` lists, per skill:
  - name and source folder (a device path or `_engineering-os/repos/<owner>--<repo>/…`);
  - upstream repo URL and commit (when it is a git checkout);
  - licence;
  - `exclude` globs;
  - whether an overlay applies.
- **Lock:** `apps/server/skills/skills.lock.json`, generated. Per skill it holds the source, commit, licence, date, and a sha256 for every vendored file. For overlaid files it also holds the upstream file's sha256.
- **Script:** `apps/server/scripts/vendor-skills.mjs`.
  - `--check` (the default) lists the upstream changes since the lock: changed, added and removed files, and overlays whose upstream moved.
  - `--apply <name>` re-vendors one skill. Only the person runs it; nothing runs it automatically.
- **Size limits:** 1 MB per file and 20 MB for the whole library. A test enforces both. Heavy skills (e.g. `claude-drawing`, 168 MB) are not vendored whole.

**First set**, grouped by use. The plan pins exact sources and exclude lists.

| Use | Skills |
|---|---|
| Studio base | `hyperframes`, `hyperframes-core`, `hyperframes-animation`, `hyperframes-keyframes`, `hyperframes-cli`, `hyperframes-registry`, `motion-graphics`, claude-motion `motion-design` and `review-loop` |
| Story and design | `faceless-explainer` (presets, story, visual design, cut catalogue, motion language), `hyperframes-creative`, Design DNA (`zanwei/design-dna`), HALLMARK (`nutlope/hallmark`, `SKILL.md` + `references/` only), UNSLOP |
| Shot kits | `diagram-design`, HAIRLINE `hairline-create`, `magic-ui`, `ui-ux-pro-max` (text only). `dataviz` is built into Claude Code and not on disk, so the data kit uses HALLMARK's `data-viz` reference and `diagram-design`. |
| Directors and critics | vidmoat `explainer-producer`, `ad-promo`, `film-editor`, `pacing`, `retention-editor`, `motion-designer`, `titles`, `caption-styling`, `colourist`, `sound-designer`, `music-bed`, `audio-ducking` |
| Sound | `hyperframes-audio`, claude-motion `sound-design` |

### 5.2 HeyGen-free overlay

- **HeyGen-only files** are excluded at vendoring, for example:
  - `hyperframes-cli/references/cloud.md`
  - `faceless-explainer/scripts/audio.mjs`
  - the whole `media-use` skill, which is not vendored.
- **Mixed files** (for example `hyperframes/SKILL.md`, `faceless-explainer/SKILL.md`) get a hand-edited replacement in `apps/server/skills-overlay/<skill>/<path>`. It is the upstream file with the HeyGen steps removed or pointed at EDIT2's own stages: voice is the voiceover stage, music is the music stage. The lock keeps the upstream hash, so `--check` flags an overlay whose source changed.
- **The test:**
  - It fails if any vendored file matches `/heygen/i`.
  - The one allowed exception is the open-source repo path `heygen-com/hyperframes`, which names HyperFrames' home, not a HeyGen service.
  - It also fails on any of `HEYGEN_API_KEY`, `heygen.com/`, `hyperframes cloud`, `hyperframes auth` and `hyperframes events`.

### 5.3 The skill map

Skills are used in three ways:

1. **Rules.** Condensed craft packs (`apps/server/craft/*.md`) appended to `claude -p` prompts. This is what exists today.
   - From now on, every pack's `sources:` lines point into the library (`<skill>/<file> sha256:<12 hex>`).
   - A test fails when a pack's source hash no longer matches the lock, so a refreshed skill flags the packs to rewrite.
   - **New packs:**
     - `director-explainer`: vidmoat `explainer-producer` and faceless-explainer `story-design`.
     - `director-promo`: vidmoat `ad-promo`, the SaaS launch look.
     - `design-system`: faceless-explainer `visual-design`, Design DNA's token model, and the HALLMARK and UNSLOP anti-generic checks.
   - Existing packs are rewritten from the larger set:
     - `sound` adds claude-motion `sound-design` cue sheets, `audio-ducking` and `music-bed`.
     - `motion` adds claude-motion `motion-design`.
     - `pacing-and-edit` adds `film-editor`, `pacing` and `retention-editor`.
     - `type-and-captions` adds `titles` and `caption-styling`.
2. **Worker skills.** Whole skill folders are copied into a studio job's `.claude/skills/`, chosen by shot kit (5.6).
3. **Critics.** A short rubric (`apps/server/craft/critics/<id>.md`, condensed from one specialist skill) plus a JSON verdict call (5.5).

**The map is code**, in the places that already hold this kind of choice:

- **Recipe** (`recipes.ts`): gains `critics: Partial<Record<stageKey, CriticId[]>>`. The director pack goes into `craft.concept` and `craft.storyboard`.
  - `idea_only` carries `director-explainer` by default.
  - The concept step switches to `director-promo` when the brief is a product or feature launch. The blueprint gains `mode: 'explainer' | 'promo'`, and the prompt carries both directors' one-line summaries so the choice is informed.
- **Shot kits** (`ai/skills.ts`): `SHOT_KITS: Record<ShotKit, string[]>`, the skill names per kind of shot.

### 5.4 The film design step

**Why:** consistency across shots is the cheapest big quality lever. The spike's shots shared a palette but nothing else.

**The blueprint's `direction`** gains:
- `preset`: one of faceless-explainer's presets;
- `motionPersonality`: a short phrase plus easing and speed defaults;
- `texture`: grain, glow, paper and the like.

Its palette and typeface stay.

**`design.md`:** the concept stage writes it once per production from the direction, the `design-system` pack and the chosen preset's frame tokens. Every shot worker gets the same file.

**Building `design.md`:** the server runs the vendored `faceless-explainer/scripts/build-frame.mjs` with:
- the chosen preset, from `hyperframes-creative/frame-presets/`;
- a tokens file built from the blueprint palette.

The preset's own fonts are kept.

**Fonts:** the presets name 20 Google Fonts families, and HyperFrames' lint requires an `@font-face` pointing at a local file.
- EDIT2 bundles those families as OFL `.woff2` files (400 and 700 weights) in `apps/server/skills-assets/fonts/`, with their licences. About 2–3 MB, from the `google/fonts` repository.
- The shot worker gets the preset's font files plus the `@font-face` rules. This fixes the spike's font fallback.
- The blueprint's `typeface` (a Windows face) stays for captions, which libass draws.

### 5.5 Specialist critics at approval gates

**Where:** after a stage's executor returns, and before `completeStage` sets AWAITING_APPROVAL. If the recipe names critics for that stage, the handler runs them.

**Each critic** is one `claude -p` JSON call that sees:
- its rubric;
- the stage output, summarised: the blueprint's shots, the storyboard's lines and timings;
- the brief.

It returns:

```json
{ "verdict": "pass" | "revise", "issues": [{ "severity": "must" | "should", "note": "..." }] }
```

**When any critic says `revise` with a `must` issue:**
1. The handler inserts a `production_approvals` row: decision `changes`, `user_id` NULL, feedback `"<critic>: <notes>"`.
2. It runs the executor again once. The executor's existing `stageFeedback` picks the notes up, so there is no new plumbing.
3. The critics do not run a second time on the revised output.

**Recording:** the stage outputs record `critique: { critics, verdict, issues, revised }`. The production page shows it on the stage card, so the person sees what was fixed before approving.

**Limits:**
- At most one auto-revise per stage version.
- A critic that fails (CLI error, bad JSON) is logged and skipped. It never blocks the stage.

**Gates for `idea_only`:**
- concept: `story` critic, from explainer-producer or ad-promo by mode;
- storyboard: `editor` critic, from film-editor, pacing and retention-editor.

**Not gated by critics:**
- Visuals: each shot is reviewed inside the studio loop (5.6).
- QC: the existing film review gains the `motion-designer`, `sound-designer` and `colourist` rubrics as packs.

### 5.6 Studio worker and shot kits

This is the foundation plan's Tasks 5–6, rebuilt with the spike's findings.

**The runner:**
- `ClaudeController.runAgent` uses the proven confinement set.
- `runStudio` assembles one job folder holding:
  - the kit's skills;
  - `design.md` and the font;
  - vendored `gsap.min.js`;
  - `brief.json`;
  - the assets;
  - `CLAUDE.md`, the job rules;
  - `helper.mjs`, with fixed verbs `check`, `snapshot`, `render`, `probe` and path confinement.
- HyperFrames is a pinned server dependency at 0.9.19, so renders run offline. Telemetry is off.
- One run at a time.
- A free-RAM preflight with a configurable floor: `STUDIO_MIN_FREE_MB`, default 1200. The spike showed renders work, slowly, at 0.5–1.5 GB free.
- A cap of about 9 minutes per worker.

**The manifest contract** is unchanged. The server trusts nothing it is told, and checks every file with ffprobe.

**Per-shot motion check:** EDIT2's static-span measure runs on each rendered shot. A shot whose longest near-still span is over the recipe's bar gets one retry, with the measurement and the frame times as critique.
- **Why:** the spike's shot 3 passed the worker's own rule and failed the checker.

**Shot kits:** the blueprint's `motion2d` shots gain `kit`. Each kit lists the skills copied into the job folder.

| Kit | Skills (on top of the studio base) |
|---|---|
| `kinetic-type` | `hyperframes-creative`, vidmoat `titles` |
| `diagram` | `diagram-design` |
| `data` | `diagram-design`, `hallmark` |
| `ui` | `magic-ui`, `ui-ux-pro-max` |
| `illustration` | HAIRLINE `hairline-create` |

`scene3d`, `still` and `stock` shots keep today's engines. A studio failure falls through to Three.js, then a card, as the foundation design says.

### 5.7 Sound without HeyGen

**Voice:**
- A `kokoroTtsProvider` runs `hyperframes tts` (pinned dependency), with `HYPERFRAMES_PYTHON` pointing at EDIT2's Python environment, where `kokoro-onnx` and `soundfile` are installed.
- It is the default when available. Piper stays as the fallback, then OpenAI only if the person configured it.
- Voice choice is a setting, defaulting to one natural English voice.

**Music:** unchanged sources: open-licence tracks through the stock providers, and `scoreSynth` offline. The `music-bed` and `audio-ducking` rules go into the sound pack.

**Sound effects:** cue rules from claude-motion `sound-design` go into the sound pack. `planSfxCues`' timing logic is unchanged in this plan. `sfxSynth` and Openverse stay the sources.

### 5.8 The scorecard

- **Briefs:** `apps/server/bench/briefs.json` holds three fixed briefs: the tides explainer, a SaaS feature promo and a data story.
- **Script:** `apps/server/scripts/scorecard.mts <film.mp4> [--brief <id>]` scores a finished film. It records:
  - engagement measures and misses against the recipe bar;
  - loudness;
  - the QC critics' verdicts.
- **Output:** each run appends a row to `e2e-artifacts/scorecard.jsonl`, keyed by the lock's hash.
- **The rule:** a skill refresh stays only if the benchmark scores do not drop. This is a process rule, written in `apps/server/skills/README.md`, because a full benchmark run costs about $6 and 2–3 hours on this laptop. It runs only on the user's go.

## 6. Order of work

1. Library, lock, overlay and HeyGen test. Output does not change yet.
2. Skill map, rewritten and new packs, and the pack staleness test. Prompts improve straight away and cheaply.
3. Film design step.
4. Critics at the concept and storyboard gates, with UI display.
5. Studio runner (old Task 5).
6. Studio as the `idea_only` shot engine, with kits and the per-shot motion check (old Task 6).
7. Kokoro voice.
8. Scorecard script and briefs.
9. Live: the tides film through the whole pipeline, on the user's go. Then the user judges it and tests approve-and-continue.

## 7. Left to the builder

- Exact exclude globs per skill, within the 1 MB per file and 20 MB total caps.
- Rubric wording for each critic, condensed from its source skill and kept under 2,000 characters.
- The `design.md` format, as long as it carries palette, typeface plus font file, preset tokens, motion personality and texture.
- How the concept prompt detects a launch brief: the model's judgement, recorded in `mode`.
