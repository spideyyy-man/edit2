# EDIT2 Film Crew Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every job in a new idea-only film is done by a specialist role with whole skills, its own files and a deterministic check, working on one HyperFrames film project driven by one timeline.

**Architecture:** A new `apps/server/src/ai/crew/` module holds the role registry, the film project folder (ownership, content-addressed versions), the timeline contract, and a runner that turns today's studio job folder into a per-role job (local `claude -p` or fake fixtures). Each crew stage is a small executor that runs one or more roles, checks their output with shared checks (`apps/server/studio/checks.mjs`, used by both the workers' helper and the server), and records owned files. New idea-only productions get the crew recipe; existing productions keep today's executors.

**Tech Stack:** TypeScript (Node 22, tsx), Fastify, PGlite/Postgres, vitest 2, zod, ffmpeg/ffprobe, HyperFrames 0.9.19 CLI (headless Chrome), GSAP, Python 3.13 in `.venv-whisper` (faster-whisper, numpy, soundfile, scipy, soxr), the vendored lemo-opuscar audio tools, React (apps/web).

**Spec:** `docs/superpowers/specs/2026-12-12-edit2-film-crew-design.md` (read it with this plan; section numbers below refer to it).

## Global Constraints

- Only new `idea_only` productions use the crew. They are marked `config.engine = 'crew'` at creation. Every other production, including stored idea-only ones, keeps today's stages and executors unchanged.
- Role models (spec §5.1, the quality-first preset): `claude-opus-5-5` for director, rhythm, designer, scene, editor, sound, final-check; `claude-sonnet-5-5` for the researcher's pick. Voice and mixer use no model.
- One automatic retake per failed role check, with the check's problems as the critique. One QC fix round per film. One pass of requests between roles per stage run.
- A worker reads only its job folder and writes only the paths its owner entry allows. Copy-back rejects anything else and logs the path.
- Usage limits rethrow (`rethrowIfLimit`), so the production pauses. They never become a card, a skip or "unavailable".
- No HeyGen path. HyperFrames' hosted `cloud render` is never called. Telemetry stays off (`HYPERFRAMES_NO_TELEMETRY=1`).
- Skills come only from the vendored library through `skills.lock.json`; nothing updates by itself.
- Engagement bar for crew films: `GENERATED_BAR` (`maxStaticSec: 1.5`, `minCutsPer10s: 1.5`, `hookSec: 3`, `maxSilenceSec: 1.5`, `minSfxPerMin: 4`).
- Caption band: the bottom 18 % of the frame. Loudness: −14 LUFS integrated, −1 dBTP. Voice RMS about 10 dB above music (pass band 7–13 dB).
- Film size: `targetDurationSec` (30 s when 0, blueprint ±30 %), aspect and fps (24, 25, 30, 50 or 60) from project settings. Frame tolerance = `1 / timeline.fps`.
- Missing samples: the reason text is exactly `score synthesised: instrument samples not installed`.
- Tests never need the full sample bank, live Claude, or a network. Real HyperFrames renders in tests use a small size (320×180) and short films.
- The laptop runs test files in small foreground batches (each under 10 minutes); a setup timeout at low RAM means "not run", not "failed".
- No `git commit` or push: the user commits on request. Each task ends at a checkpoint instead.

## Review Focus

1. **A scene with no narration** (the image "breathes"): no words, so no word hits. Rhythm must still give it beats and cut hits, and the editor shows no caption there. Pinned in Task 4 (`cueCheck` with a silent scene) and Task 8 (fixture scene 2 is silent).
2. **A worker writes outside its files**: `../`, an absolute path, a symlink, or a scene writing another scene's folder. It must be rejected and logged, and the film folder must stay unchanged. Pinned in Task 3.
3. **Portrait 9:16 at 24 fps**: frame tolerance and the caption band follow the film's real size and fps, not 1080p30. Pinned in Task 4 (24 fps cue check) and Task 11 (caption-band check at 1080×1920).
4. **Non-English narration**: faster-whisper returns one segment for an unspaced script. Word timings fall back to splitting the line's time by character count (HyperFrames `captions.md` rule). Pinned in Task 7.
5. **A memory pause or usage limit in the middle of `visuals`**: finished scenes are kept, and the resume re-makes only the rest. Pinned in Task 10 and Task 16.

---

### Task 1: Measure a whole-film render on this laptop (gate)

**Files:**
- Create: `apps/server/scripts/measure-film-render.mts`

**Interfaces:**
- Produces: a JSON report on stdout: `{ ok: boolean, seconds: number, peakTreeMb: number, freeMbAtStart: number, workers: number, width: number, height: number, fps: number, durationSec: number, error?: string }`.

- [ ] **Step 1: Write the script.** It builds a throwaway HyperFrames project in `cfg.tmpDir`: a root `index.html` (1920×1080, 30 fps, `data-duration` 40) mounting 8 templated sub-compositions in `compositions/scene-1..8.html`, 5 s each with a 0.5 s CSS transition overlap. Each scene uses GSAP (vendored `gsap/dist/gsap.min.js`) to move 3–5 shapes and one 3-word headline, with the bundled fonts (`skills-assets/fonts`). It runs `node <hyperframesCli()> render <dir> --quality looks --workers <n> -o <dir>/out.mp4` (`hyperframesCli` from `src/claude/studio.ts`, args `--workers 1` by default, `--workers 2` with `--workers=2`). Every 500 ms it samples the render's whole process tree working set: PowerShell `Get-CimInstance Win32_Process` walked from the render's PID by `ParentProcessId`. It probes the output with ffprobe and deletes the folder.
- [ ] **Step 2: Ask the user to free memory, then run it.** Run: `npx tsx apps/server/scripts/measure-film-render.mts` at ≥ 2000 MB free (the script refuses below that and prints the free MB).
Expected: one JSON line.
- [ ] **Step 3: Gate.** If `ok` is false or `peakTreeMb > 2500`, stop the plan here and report the JSON to the user (spec §5.5). Otherwise record the JSON in the epic `edit2-gte` notes (`bd update edit2-gte --notes "…"`) and continue.
- [ ] **Step 4: Checkpoint** (no commit).

### Task 2: Vendor lemo's audio tools and styles, Python deps, the sample banks and a test subset

**Files:**
- Modify: `apps/server/skills/sources.json` (the `lemo-opuscar` entry)
- Modify: `apps/server/scripts/vendor-skills.ts:47` (`KEEP_EXT` gains `.py`)
- Modify: `apps/server/src/config.ts` (`samplesDir`)
- Create: `apps/server/scripts/fetch-samples.mts`
- Create: `apps/server/scripts/make-sample-fixture.py`
- Create: `apps/server/test/fixtures/samples/` (generated subset + `LICENSE` CC0 text)
- Modify: `DEPLOYMENT.md` (`SAMPLES_DIR`, the Python packages)
- Test: `apps/server/test/skills-library.test.ts`

**Interfaces:**
- Produces: `cfg.samplesDir: string` (env `SAMPLES_DIR`, default `<dataDir>/samples`); vendored files `skills/lemo-opuscar/{TECHNIQUE.md,core/audio/sampler.py,core/audio/sfx.py,core/audio/INSTRUMENTS.md,styles/<slug>/STYLE.md}`; the fixture folder `test/fixtures/samples/` laid out like `core/audio/instruments/` (one `vsco2ce` instrument, 3 notes, plus `index.json`).

- [ ] **Step 1: Write the failing test** in `skills-library.test.ts`:

```ts
it('vendors lemo-opuscar audio tools and style references, not demos or pluck', () => {
  const lock = loadLock();
  const lemo = lock.skills.find((s) => s.name === 'lemo-opuscar')!;
  const files = Object.keys(lemo.files);
  for (const f of ['DIRECTOR.md', 'TECHNIQUE.md', 'core/audio/sampler.py', 'core/audio/sfx.py', 'core/audio/INSTRUMENTS.md']) expect(files).toContain(f);
  expect(files.some((f) => /^styles\/[^/]+\/STYLE\.md$/.test(f))).toBe(true);
  expect(files.some((f) => /demo\/|pluck\.py/.test(f))).toBe(false);
});
```

- [ ] **Step 2: Run it.** `npx vitest run apps/server/test/skills-library.test.ts` → FAIL (only `DIRECTOR.md` and `LICENSE` vendored).
- [ ] **Step 3: Vendor.** The `include` becomes `["DIRECTOR.md","TECHNIQUE.md","LICENSE","core/audio/sampler.py","core/audio/sfx.py","core/audio/INSTRUMENTS.md","styles/*/STYLE.md"]`. Add `.py` to `KEEP_EXT`. Run `npx tsx apps/server/scripts/vendor-skills.ts --apply lemo-opuscar`.
- [ ] **Step 4: Run it.** Same command → PASS, and the existing size and HeyGen-free tests in that file still pass.
- [ ] **Step 5: Python packages.** Run `.venv-whisper/Scripts/python.exe -m pip install scipy soxr`, then `.venv-whisper/Scripts/python.exe -c "import scipy, soxr"` → no output. Add both to the Python line in `DEPLOYMENT.md`.
- [ ] **Step 6: Sample fetch script.** `fetch-samples.mts [all|<lib>…]` downloads lemo's instrument packs (`freepats karoryfer salamander vcsl vsco2ce`). Take each pack's URL and sha256 from the Python embedded in `C:/Users/GOD/lemo-opuscar/tools/fetch.sh`, and copy them into the script as constants with that file's commit (`143f387`) in a comment. It checks free disk ≥ 2.2 × the pack size before each pack, resumes partial downloads, verifies sha256, extracts into `cfg.samplesDir/<lib>/`, and copies the pack's `index.json` to `cfg.samplesDir/index.json` (merged). It exits non-zero with a reason on any failure. The user chose all five (spec §5.6).
- [ ] **Step 7: Run it.** `npx tsx apps/server/scripts/fetch-samples.mts all` → five packs under `cfg.samplesDir`, about 1.4 GB.
- [ ] **Step 8: Fixture subset.** `make-sample-fixture.py <samplesDir> <out>` copies 3 notes of `vsco2ce` `violins` (low, mid, high) and writes a matching `index.json` via the vendored sampler's `build_index` with `ROOT` pointed at `<out>`. Run it into `apps/server/test/fixtures/samples/` and add VSCO 2 CE's CC0 licence text as `LICENSE`. The folder must be under 2 MB.
- [ ] **Step 9: Checkpoint** (no commit).

### Task 3: The film project folder and file ownership

**Files:**
- Create: `apps/server/src/ai/crew/film.ts`
- Create: `apps/server/src/ai/crew/roles.ts` (ownership table only in this task)
- Test: `apps/server/test/crew-film.test.ts`

**Interfaces:**
- Produces (`roles.ts`):
  - `type RoleId = 'director' | 'rhythm' | 'designer' | 'scene' | 'editor' | 'sound' | 'final-check'`;
  - `type OwnerId = RoleId | 'voice' | 'researcher' | 'mixer'`;
  - `OWNERSHIP: Record<OwnerId, string[]>`, globs relative to `film/`, where `{n}` is the scene index:
    - director: `brief/**`
    - voice: `audio/voice/**`, `timing/**`
    - rhythm: `timeline.json`, `audio/score.json`, `audio/score.wav`
    - designer: `design.md`, `fonts.css`, `assets/fonts/**`, `frames/**`
    - researcher: `assets/scene-{n}/found/**`
    - scene: `compositions/scene-{n}.html`, `assets/scene-{n}/**` excluding `found/**`, `previews/scene-{n}.mp4`
    - editor: `index.html`, `captions/**`, `cues.json`, `out/film.mp4`
    - sound: `audio/sound.json`, `audio/sfx/**`
    - mixer: `audio/stems/**`, `audio/mix.wav`
    - final-check: `review/**`
  - `ownsPath(owner: OwnerId, rel: string, scene?: number): boolean`.
- Produces (`film.ts`):
  - `filmDir(cfg: Config, productionId: string): string` returns `<cfg.storageDir>/productions/<id>/film`;
  - `safeRel(root: string, rel: string): string` returns the normalised relative path, and throws on `..`, absolute paths, or a real path outside `root`;
  - `interface FileRef { path: string; sha256: string }`;
  - `copyBack(jobDir: string, film: string, owner: OwnerId, files: string[], scene?: number): Promise<{ copied: FileRef[]; rejected: { path: string; why: string }[] }>` copies only owned, safe, real files, replacing the owner's old files;
  - `storeFiles(film: string, files: FileRef[]): Promise<void>` stores the content-addressed copies in `film/.store/<sha256>`;
  - `restoreFiles(film: string, files: FileRef[]): Promise<void>`;
  - `ownedFiles(film: string, owner: OwnerId, scene?: number): Promise<FileRef[]>`.

- [ ] **Step 1: Write the failing tests** in `crew-film.test.ts`:
  - `ownsPath('scene', 'compositions/scene-2.html', 2)` is true; `ownsPath('scene', 'compositions/scene-3.html', 2)`, `ownsPath('scene', 'assets/scene-2/found/a.jpg', 2)` and `ownsPath('editor', 'timeline.json')` are false; `ownsPath('researcher', 'assets/scene-2/found/a.jpg', 2)` is true.
  - `safeRel(root, '../x')`, `safeRel(root, 'C:/x')` and a symlink in the job pointing outside all throw.
  - `copyBack` with `['index.html', 'timeline.json', '../evil.txt']` for `editor`: copied = `[index.html]`; rejected names the other two with a reason; `timeline.json` in the film folder is unchanged (byte-equal).
  - `storeFiles` then deleting the file then `restoreFiles` gives a byte-equal file.
- [ ] **Step 2: Run them.** `npx vitest run apps/server/test/crew-film.test.ts` → FAIL (module missing).
- [ ] **Step 3: Implement** `roles.ts` (ownership only) and `film.ts`. Reuse the `within` rule of `claude/studio.ts`: export it from there as `withinDir` and import it, rather than copying it.
- [ ] **Step 4: Run them** → PASS.
- [ ] **Step 5: Checkpoint.**

### Task 4: The timeline contract and the shared checks module

**Files:**
- Create: `apps/server/src/ai/crew/timeline.ts`
- Create: `apps/server/studio/checks.mjs`, `apps/server/studio/checks.d.mts`
- Test: `apps/server/test/crew-checks.test.ts`

**Interfaces:**
- Produces (`timeline.ts`): `FilmTimelineSchema` (zod, exactly the shape in spec §5.4, plus optional per-section `bpm`); `type FilmTimeline`; `parseTimeline(raw: unknown): { timeline: FilmTimeline | null; problems: string[] }`; `type WordsFile = { lines: { line: number; scene: number; durationSec: number; text: string; words: { id: string; text: string; start: number; end: number }[] }[] }` (word times relative to the line).
- Produces (`checks.mjs`, plain JS, no imports outside `node:`; each returns `{ ok: boolean, problems: string[] }`):
  - `beatTimes(tl)`: every section's beats as times, `t + k * 60 / (section.bpm ?? tl.bpm)`;
  - `cueCheck(tl, words)`: every hit within `1/tl.fps` of a beat; a word hit's `t` equals its word's film time (`line.start + word.start`) within `1/tl.fps`; each line's `end - start` equals its voiced `durationSec` within 0.02 s; no lines overlap; `durationSec` ≥ the last line's end;
  - `textHolds(cues)`: captions open at or before their first word and close at or after their last word; titles hold ≥ `max(1.5, chars / 15 + 1.5)` s;
  - `transitionGrammar(seams)`: with ≥ 4 seams, 3–5 distinct kinds; hard cuts ≤ a third; no `crossfade` between different scenes' worlds (`kind: 'crossfade'` is rejected);
  - `captionBand(boxes, width, height)`: no scene text box's bottom edge below `0.82 * height`;
  - `sceneHits(events, tl, scene)`: every timeline hit of kind `accent` or `reveal` in that scene has a scene event within `1/tl.fps`;
  - `soundTable(sound, tl)`: at least two `silence` rows, or two `tl.silences`; at least two rows with `link: 'J' | 'L'` placed within 0.5 s before (J) or after (L) a `cut` hit; every row's file is listed.
- `checks.d.mts` declares these signatures for TypeScript.

- [ ] **Step 1: Write the failing tests** in `crew-checks.test.ts`, one `describe` per function, with good and bad inputs. Required cases:
  - `cueCheck` passes a 96 BPM, 30 fps fixture; fails with `Hit h2 is 0.06 s off the nearest beat` when a hit is 2 frames off; passes the same film at 24 fps when hits are on 24-fps-rounded beats; passes a silent scene with no words and two `cut` hits (Review Focus 1);
  - `textHolds` fails a 12-letter title held 1.6 s (needs 2.3 s);
  - `transitionGrammar` fails 6 seams that are all `cut`;
  - `captionBand` fails a box with bottom 1700 on a 1080×1920 film (band starts at 1574.4) and passes it on 1920×1080 at bottom 880 (Review Focus 3);
  - `soundTable` fails with one silence.
- [ ] **Step 2: Run them.** `npx vitest run apps/server/test/crew-checks.test.ts` → FAIL.
- [ ] **Step 3: Implement** `timeline.ts` and `checks.mjs`. Problems are plain sentences naming the item (`Hit h2…`, `Caption "…"…`), because they become a worker's critique.
- [ ] **Step 4: Run them** → PASS.
- [ ] **Step 5: Checkpoint.**

### Task 5: Role registry, role rules, helper verbs and the runner

**Files:**
- Modify: `apps/server/src/ai/crew/roles.ts` (role specs)
- Create: `apps/server/src/ai/crew/runner.ts`
- Create: `apps/server/studio/roles/{director,rhythm,designer,scene,editor,sound,final-check}.md`
- Modify: `apps/server/studio/helper.mjs` (role-limited verbs)
- Modify: `apps/server/src/claude/studio.ts` (export `withinDir`, `validateManifest` reuse; no behaviour change)
- Create: `apps/server/test/fixtures/crew/` (layout described below)
- Test: `apps/server/test/crew-runner.test.ts`

**Interfaces:**
- Consumes: `OWNERSHIP`, `copyBack`, `storeFiles` (Task 3); checks (Task 4); `ClaudeController.runAgent`, `rethrowIfLimit`, `STUDIO_TOOLS`, `kitSkills`, `SKILLS_DIR`.
- Produces (`roles.ts`): `interface RoleSpec { id: RoleId; model: string; skills: string[]; craft: CraftPackId[]; verbs: string[]; maxTurns: number }` and `ROLES: Record<RoleId, RoleSpec>`, with the skills of spec §5.1. Scene skills are `kitSkills(kit)` plus `hyperframes-animation`, added per job. Verbs:
  - director: none;
  - rhythm: `render-score`, `cuecheck`;
  - designer: `check`, `snapshot`;
  - scene: `check`, `snapshot`, `render-preview`, `probe`, `still`;
  - editor: `check`, `snapshot`, `render`, `probe`, `textholds`, `transitions`;
  - sound: `render-sfx`, `soundcheck`;
  - final-check: `sheet`, `strip`, `measure`.
- Produces (`runner.ts`):

```ts
export interface RoleJob { role: RoleId; scene?: number; kit?: ShotKit; brief: Record<string, unknown>; inputs: string[]; critique?: string; width: number; height: number }
export interface SceneEvent { t: number; what: string; material?: string }
export interface TextBox { text: string; box: [number, number, number, number] }
export interface Seam { after: number; kind: string; at: number }
export interface RoleRequest { owner: RoleId; scene?: number; target: string; note: string }
export interface RoleManifest { files: string[]; summary: string; requests?: RoleRequest[]; events?: SceneEvent[]; text?: TextBox[]; seams?: Seam[] }
export interface CheckResult { ok: boolean; problems: string[]; measures?: Record<string, unknown> }
export type RoleCheck = (jobDir: string, m: RoleManifest) => Promise<CheckResult>;
export interface RoleResult { ok: boolean; manifest: RoleManifest | null; files: FileRef[]; takes: number; costUsd: number | null; check: CheckResult | null; reason?: string }
export interface RunnerDeps { where?: 'local' | 'fake'; fixtures?: string; preflight?: typeof studioPreflight }
export function assembleRoleJob(cfg: Config, film: string, job: RoleJob): string;
export async function runRole(ec: ExecCtx, job: RoleJob, check: RoleCheck, deps?: RunnerDeps): Promise<RoleResult>;
```

- `assembleRoleJob` builds a folder like `assembleJob` (same `SETTINGS`, deny list, `claudeMdExcludes`, a space in the folder name). It holds:
  - the role's skills copied whole;
  - read-only copies of `job.inputs` at the same relative paths;
  - `brief.json`;
  - `CLAUDE.md` from `studio/roles/<role>.md`;
  - `checks.mjs`;
  - `helper.mjs` with `@setup` baked as `{ cli, ffprobe, ffmpeg, python, samplesDir, verbs }`.
- `runRole` runs the agent (`ROLES[role].model`, `STUDIO_TOOLS`, `STUDIO_ALLOWED`, `maxTurns`, `cfg.studioTimeoutMs`) through the existing one-at-a-time queue, reads `out/manifest.json`, then runs `check`. If the check fails, it runs one more take with `critique` = the problems joined. On a pass it runs `copyBack` + `storeFiles`, and returns `files`. It removes the job folder in every case.
- `where: 'fake'` copies `<fixtures>/<role>/` (or `<role>/scene-<n>/`, or `<role>/take-<k>/` when present) into the job folder instead of calling Claude. The cost is 0.
- `helper.mjs` exits 2 with `verb "<v>" is not allowed for this role` for a verb not in `SETUP.verbs`. The new verbs:
  - `cuecheck`, `textholds`, `transitions` and `soundcheck` call `checks.mjs`;
  - `render-score` and `render-sfx` run the Task 8 and Task 12 Python scripts;
  - `render-preview` renders `preview.html`;
  - `still` measures the longest still span (ffmpeg `freezedetect`, the same parameters as `engagement.ts`);
  - `sheet`, `strip` and `measure` use ffmpeg (tile, 0.2 s frames, `ebur128` + `blackdetect` + `freezedetect`, as JSON).
- Role rules (`studio/roles/*.md`): each is under 60 lines, in the style of `studio/CLAUDE.md`. Each names:
  - the files the role owns;
  - the verbs it may run;
  - its manifest fields;
  - its role-specific rules from spec §5.1 and lemo `DIRECTOR.md` §6–§8.

- [ ] **Step 1: Write the failing tests** in `crew-runner.test.ts`, all with `where: 'fake'` and a fake `ExecCtx` built as in `studio-shot.test.ts`:
  - the job folder holds `.claude/settings.json` with `blockReadsOutsideWorkingDirectories: true`, the role's skill folders, `checks.mjs`, and `helper.mjs` whose baked `verbs` equal `ROLES.editor.verbs`;
  - a passing fixture copies back only owned files; a fixture that also writes `timeline.json` as editor ends with `rejected` containing it and the film's `timeline.json` unchanged;
  - a check failing on take 1 and passing on take 2 (`take-1/`, `take-2/` fixtures) returns `takes: 2`, and the second job's `brief.json` carries `critique` equal to take 1's problems;
  - failing twice returns `ok: false` with the problems in `reason`;
  - a runner whose agent throws `UsageLimitError` rethrows it (the test injects a fake `runAgent` that throws);
  - `node helper.mjs render` in a scene job exits 2 with the not-allowed message.
- [ ] **Step 2: Run them.** `npx vitest run apps/server/test/crew-runner.test.ts` → FAIL.
- [ ] **Step 3: Implement** `roles.ts` specs, `runner.ts`, the helper verbs and the role rules. `studio.ts` keeps `runStudio`/`assembleJob` working for existing productions. Only shared helpers move to exports.
- [ ] **Step 4: Run them**, plus `apps/server/test/studio-shot.test.ts` alone → PASS (the old path is unchanged).
- [ ] **Step 5: Checkpoint.**

### Task 6: Director stage

**Files:**
- Create: `apps/server/src/ai/crew/director.ts`
- Create: `apps/server/test/fixtures/crew/director/` (`brief/treatment.md`, `brief/blueprint.json` for a 2-scene, 8 s tides film with one silent scene, `out/manifest.json`)
- Test: `apps/server/test/crew-director.test.ts`

**Interfaces:**
- Consumes: `runRole`, `sanitizeBlueprint`, `blueprintProblems`, `ideaCapabilities`, `brandFor`, `stageFeedback`, `briefBlock`.
- Produces: `crewConcept(ec: ExecCtx, deps?: RunnerDeps): Promise<StageOutcome>`. Its outputs keep today's concept shape (`concept`, `analysis`, `direction`, `scenes`, `mode`, `score`, …, so `StageOutputsBody` and `script`/`storyboard` work unchanged) plus `treatment: string`, `benchmark: { work: string; learn: string; avoid: string }` and `files: FileRef[]`.
- The brief gives the director the settings, the brief block, the capabilities, the brand, the feedback, and `blueprintPrompt`'s SHAPE text. The role writes the two files, and its check is `blueprintProblems` plus "treatment names a benchmark with learn and avoid".

- [ ] **Step 1: Write the failing tests:**
  - with the fixture, outputs have 2 scenes, a benchmark, and `files` holding `brief/blueprint.json`;
  - a take-1 fixture whose durations sum to 30 s against a target of 8 s triggers take 2 with a critique containing `Shot durations sum to 30s but the target is 8s`;
  - feedback from `stageFeedback` appears in the job's `brief.json`.
- [ ] **Step 2: Run them** → FAIL.
- [ ] **Step 3: Implement** `crewConcept`.
- [ ] **Step 4: Run them** → PASS.
- [ ] **Step 5: Checkpoint.**

### Task 7: Voice with word timings

**Files:**
- Create: `apps/server/scripts/align_words.py`
- Create: `apps/server/src/ai/crew/voice.ts`
- Modify: `apps/server/src/ai/production/stages.ts` (`voiceIdeaLines` writes into the film folder for crew productions)
- Test: `apps/server/test/crew-voice.test.ts`

**Interfaces:**
- Produces:
  - `align_words.py <wav> <text> <model> <language|''>` prints JSON `{ transcript, words: [{ text, start, end }], match: boolean }`. It uses faster-whisper with `word_timestamps=True`. `match` compares normalised words (lowercase, punctuation stripped, numbers as digits) and needs ≥ 90 % in order. For an unspaced script (CJK, Thai) or a single-segment result, it splits the segment's time across the line's words by character count.
  - `alignLine(cfg: Config, wav: string, text: string, language: string): Promise<{ words: WordsFile['lines'][number]['words']; match: boolean; transcript: string }>`.
  - `isCrew(p: ProductionRow): boolean` returns `p.config?.engine === 'crew'`.
  - For crew productions, `voiceIdeaLines`:
    - writes each line as `film/audio/voice/line-<k>.wav` (48 kHz mono PCM);
    - aligns each line, re-voicing it once when `match` is false;
    - writes `film/timing/words.json` (`WordsFile`);
    - stores the voice-owned files;
    - adds `wordsFile: 'timing/words.json'` and `files` to its outputs.

    Non-crew behaviour is unchanged.

- [ ] **Step 1: Write the failing tests:**
  - with Piper (skip when `cfg.piperPath` is unset, like `tts-piper.test.ts`), voicing "Two bulges, one spinning planet." gives 5 words, increasing, inside the line's duration, with `match: true`;
  - `align_words.py` given a fake one-segment result (through `--fake-segments <json>`, a test-only flag) for "大海有两次潮汐" returns 7 words with character-proportional times summing to the segment (Review Focus 4);
  - a forced mismatch re-voices exactly once, then keeps the line and logs the transcript.
- [ ] **Step 2: Run them** → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run them**, plus `apps/server/test/production-media.test.ts` → PASS.
- [ ] **Step 5: Checkpoint.**

### Task 8: Rhythm stage: timeline and sampled score

**Files:**
- Create: `apps/server/scripts/render_score.py`
- Create: `apps/server/src/ai/crew/rhythm.ts`
- Create: `apps/server/test/fixtures/crew/rhythm/` (`timeline.json` matching the director and voice fixtures, with scene 2 silent; `audio/score.json`; manifest)
- Test: `apps/server/test/crew-rhythm.test.ts`

**Interfaces:**
- Produces:
  - `render_score.py <score.json> <out.wav> <samplesDir> <durationSec>`. It sets the vendored `sampler.ROOT = samplesDir`, renders the events at 48 kHz stereo, applies `limit`, pads or cuts to `durationSec`, and prints `{ seconds, lowBandDb, restDb }`. `lowBandDb` is the 20–120 Hz energy relative to the rest. It exits 3 with `samples missing: <lib>` when a library is absent.
  - `crewRhythm(ec: ExecCtx, deps?: RunnerDeps): Promise<StageOutcome>`:
    - runs the rhythm role with inputs `brief/blueprint.json` and `timing/words.json`;
    - checks it with `parseTimeline` + `cueCheck` + the score's length within 0.1 s of `durationSec` + `lowBandDb - restDb ≤ -3 + 1.5`;
    - outputs `{ timeline: FilmTimeline, scoreSource: 'samples' | 'synth', bpm, files, reason? }`.
  - With no samples (`samplesDir` lacks `index.json`), it renders the existing synth score (`renderScore`) to `audio/score.wav` and sets `scoreSource: 'synth'` and `reason: 'score synthesised: instrument samples not installed'`.

- [ ] **Step 1: Write the failing tests:**
  - with `SAMPLES_DIR` = the fixture samples, the fixture timeline passes and `score.wav` exists, is 8.0 ± 0.1 s, and has `scoreSource: 'samples'`;
  - with an empty samples dir, the outcome carries the exact reason text and `scoreSource: 'synth'`;
  - a fixture with a hit 2 frames off fails take 1 and passes take 2.
- [ ] **Step 2: Run them** → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run them** → PASS.
- [ ] **Step 5: Checkpoint.**

### Task 9: Design stage with style frames

**Files:**
- Create: `apps/server/src/ai/crew/design.ts`
- Modify: `apps/server/src/ai/production/engine.ts:123` (`design` decides in the balanced preset, like `storyboard`)
- Create: `apps/server/test/fixtures/crew/designer/` (`frames/style-1..3.png` at 320×180, manifest)
- Test: `apps/server/test/crew-design.test.ts`

**Interfaces:**
- Consumes: `buildDesign(direction, mode, outDir, { signal })`, `brandDirection`, `ingestGenerated`.
- Produces: `crewDesign(ec, deps?): Promise<StageOutcome>`. It builds `design.md`, `fonts.css` and `assets/fonts/` with `buildDesign` into the film folder (owned by designer). Then the designer role (inputs: those files, `brief/blueprint.json`, `timeline.json`) writes three style frames, checked for being PNGs of exactly the film size. Outputs `{ styleFrames: { assetId: string; path: string }[], paletteRejected: boolean, files }`, each frame ingested as an image asset.

- [ ] **Step 1: Write the failing tests:**
  - the fixture frames are ingested as three image assets in order;
  - a frame at the wrong size fails the check with `frames/style-2.png is 320×240, not 320×180`;
  - `presetMode('balanced', 'design')` is `'decide'` (export `presetMode` for the test).
- [ ] **Step 2: Run them** → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run them**, plus `apps/server/test/approval-levels.test.ts` → PASS.
- [ ] **Step 5: Checkpoint.**

### Task 10: Visuals: researcher and scene designers

**Files:**
- Modify: `apps/server/src/ai/production/broll.ts` (export `findMedia`: the search and pick part of `findClip`, without `fitClip`)
- Create: `apps/server/src/ai/crew/visuals.ts`
- Create: `apps/server/test/fixtures/crew/scene/scene-0/`, `scene-1/` (a sub-composition each, `previews/scene-<n>.mp4` at 320×180, manifest with `events`, `text`)
- Test: `apps/server/test/crew-visuals.test.ts`

**Interfaces:**
- Produces:
  - `findMedia(d: BrollDeps, query: string, line: string, dir: string): Promise<{ file: string; candidate: StockCandidate } | null>`; `findClip` calls it, so its behaviour is unchanged.
  - `crewVisuals(ec, deps?: RunnerDeps & { onlyScenes?: number[]; notes?: Record<number, string> }): Promise<StageOutcome>`. Per scene, in order:
    1. Researcher: for `render: 'stock'` or a still with an image provider, `findMedia` (pick model `claude-sonnet-5-5`) into `assets/scene-<n>/found/` with `credits.txt`.
    2. Scene role. Inputs: `design.md`, `fonts.css`, `assets/fonts/**`, `timeline.json`, `timing/words.json`, `brief/blueprint.json`, `assets/scene-<n>/found/**`, and the previous scene's `compositions/` file + `previews/` last frame when present. The brief holds the scene's blueprint entry, its neighbours' entries, its timeline section, hits and words, and `notes[n]` as a critique.
    3. Check: `hyperframes check` with no errors, `still` ≤ 1.5 s (the last scene may hold an end card of `END_CARD_SEC`), `sceneHits`, `captionBand`, and every on-screen word listed.
  - The cache key is a hash of the scene's inputs (the `shotHash` pattern) in `production_shot_cache`, reused on `paused_run`.
  - Outputs keep today's `items` shape: `{ sceneIndex, assetId, kind: 'video', provider: 'crew-scene', fallback, review: null, attempts }`, so the visuals UI works. A scene failing twice becomes a labelled card (existing `localImageProvider` + `stillToMotion`) with `fallback: true`.

- [ ] **Step 1: Write the failing tests:**
  - with fixtures, both scenes pass, `items` has 2 entries, and the composition files are in the film folder;
  - scene 1's job holds scene 0's composition and its brief holds scene 0's blueprint entry;
  - `onlyScenes: [1], notes: { 1: 'slower reveal' }` re-runs only scene 1 with that critique, and scene 0's files are untouched;
  - a `UsageLimitError` on scene 1 after scene 0 is cached; the resumed run (`paused_run` set) reuses scene 0 and runs scene 1 (Review Focus 5).
- [ ] **Step 2: Run them** → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run them**, plus `apps/server/test/broll-source.test.ts` → PASS.
- [ ] **Step 5: Checkpoint.**

### Task 11: Edit stage: assembly, captions, transitions, render

**Files:**
- Create: `apps/server/src/ai/crew/edit.ts`
- Create: `apps/server/test/fixtures/crew/editor/` (root `index.html` mounting the two fixture scenes with one transition, `cues.json`, manifest with `seams`, `requests: []`)
- Test: `apps/server/test/crew-edit.test.ts`

**Interfaces:**
- Produces: `crewEdit(ec, deps?): Promise<StageOutcome>`.
  - Inputs: everything the scenes and earlier roles own.
  - The editor role renders `out/film.mp4` itself with `render` (the helper uses `--workers` 1).
  - Check: `probe` duration within 0.1 s of `timeline.durationSec`; size exact; every `compositions/scene-<n>.html` referenced from `index.html`; `textHolds(cues)`; `transitionGrammar(seams)`; ffmpeg `blackdetect` finds nothing; the longest still span ≤ 1.5 s except the end card.
  - Requests: for each `requests[]` item to a scene, run that scene's role once with the note (`crewVisuals` with `onlyScenes` and `notes`), then the editor once more. A request to rhythm is logged and shown in the stage reasoning, and is not acted on inside `edit`. This is a deliberate narrowing of spec §5.5: a timeline change would re-time every scene, so it goes to the person, who can *Request changes* on `rhythm`.
  - After the check, `edit.ts` writes `captions/film.srt` from `cues.json` (captions only, `HH:MM:SS,mmm`) and ingests it as a subtitle asset.
  - Outputs `{ filmAssetId, srtAssetId, cues: string, seams, files }`, with `film.mp4` ingested as a video asset.
  - Add `rhythm`, `design`, `edit` and `sound` to `HEAVY_STAGES` in `handler.ts`.

- [ ] **Step 1: Write the failing tests:**
  - the fixture renders a real 320×180 film with HyperFrames, and the duration matches;
  - a fixture whose manifest requests a change to scene 1 runs scene 1 once and the editor twice;
  - a title held too briefly fails with the `textHolds` sentence;
  - the caption-band check runs at 1080×1920 against a portrait fixture timeline (Review Focus 3).
- [ ] **Step 2: Run them** → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run them** → PASS.
- [ ] **Step 5: Checkpoint.**

### Task 12: Sound designer, mixer and the crew timeline

**Files:**
- Create: `apps/server/scripts/render_sfx.py`
- Create: `apps/server/src/ai/crew/sound.ts`, `apps/server/src/ai/crew/mixer.ts`
- Modify: `apps/server/src/ai/production/compose.ts` (`composeCrewTimeline`)
- Create: `apps/server/test/fixtures/crew/sound/` (`audio/sound.json` with ambience, foley, two silences, one J and one L link; manifest)
- Test: `apps/server/test/crew-sound.test.ts`

**Interfaces:**
- Produces:
  - `render_sfx.py <sound.json> <outDir>` renders each `source: 'synth'` row with the vendored `sfx.py` function named in `row.synth` (`click`, `whoosh`, `thump`, `ding`, `pop`, `rumble`, …) to `audio/sfx/<row.id>.wav`. It prints the files written.
  - `source: 'found'` rows are searched in `crewSound` through `stockProviders(cfg)` of kind `sfx` (Openverse, keyless).
  - `crewSound(ec, deps?)` runs the sound role (inputs: `timeline.json`, `timing/words.json`, `audio/score.wav`, the scene manifests' events from the visuals outputs, `cues.json`). Its check is `soundTable` + every row's file exists. Then it runs the mixer, then `composeCrewTimeline`.
  - `mixStems(cfg, film: string, sound: SoundTable, tl: FilmTimeline): Promise<{ stems: { voice: string; music: string; sfx: string }; reference: string; measures: { lufs: number; truePeak: number; voiceOverMusicDb: number } }>`:
    - voice: lines placed at `timeline.lines[].start`, `acompressor` first;
    - music: `sidechaincompress` keyed on the voice;
    - sfx: rows placed at their times and gains;
    - the reference mix: `loudnorm` two-pass to −14 LUFS, −1 dBTP.
    - Fails on `voiceOverMusicDb` outside 7–13 dB.
  - `composeCrewTimeline(ctx, projectId, userId, { pictureAssetId, stems: { voice, music, sfx }, gains })` saves a timeline (through `saveTimeline`) with one video clip (the picture) and three audio tracks named `Voice`, `Music`, `Effects`. It has no caption track (captions are in the picture). It returns `{ timelineVersion }`.

- [ ] **Step 1: Write the failing tests:**
  - the fixture mix's reference measures `lufs` within −14 ± 1 and `truePeak` ≤ −1;
  - the saved timeline has 1 video clip and 3 audio tracks with those names;
  - a `sound.json` with one silence fails take 1 with the `soundTable` sentence.
- [ ] **Step 2: Run them** → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run them**, plus `apps/server/test/ducking.test.ts` and `apps/server/test/loudness.test.ts` → PASS.
- [ ] **Step 5: Checkpoint.**

### Task 13: Final check and the fix round

**Files:**
- Create: `apps/server/src/ai/crew/qc.ts`
- Modify: `apps/server/src/ai/production/ideaQc.ts` (export its hard-reject rules as `ideaHardRejects(...)` for reuse; no behaviour change)
- Create: `apps/server/test/fixtures/crew/final-check/` (`review/review.json` with one finding for scene 1 and one for seam 0; a second take with no findings)
- Test: `apps/server/test/crew-qc.test.ts`

**Interfaces:**
- Produces: `crewQc(ec, deps?): Promise<StageOutcome>`.
  - It renders the timeline preview (the existing preview path), then runs the final-check role with inputs `out/film.mp4`, the preview, `timeline.json`, `cues.json`, `audio/sound.json` and `brief/blueprint.json`.
  - Each finding is `{ owner: 'scene' | 'editor' | 'sound', scene?: number, target: string, note: string, severity: 'fix' | 'note' }`.
  - The fix round runs once, in order: scenes (`crewVisuals` with `onlyScenes` and `notes`), then `crewEdit` when any scene or editor finding exists, then `crewSound` when any finding exists. Then `measureEngagement`, `ideaHardRejects` and the final-check role run once more.
  - Outputs keep the `QcSummary` fields today's UI reads, plus `findings`, `fixed`, `remaining`.
  - Blocking errors stop export exactly as today.

- [ ] **Step 1: Write the failing tests:**
  - findings on scene 1 and seam 0 re-run scene 1 once, the editor once and the sound once, then the second review;
  - a film whose scene is a fallback card is hard-rejected with today's message;
  - a review with no findings re-runs nothing.
- [ ] **Step 2: Run them** → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run them**, plus `apps/server/test/idea-qc.test.ts` → PASS.
- [ ] **Step 5: Checkpoint.**

### Task 14: Wire the crew recipe into productions

**Files:**
- Modify: `apps/server/src/ai/production/recipes.ts` (idea_only stages)
- Modify: `apps/server/src/ai/production/stages.ts` (`META`, `defaultRegistry`, crew branches)
- Modify: the production-creation route or `createProductionRecord` caller (sets `config.engine = 'crew'` for new idea_only)
- Modify: `CHANGELOG.md` (a 0.9.0 section)
- Test: `apps/server/test/crew-wiring.test.ts`

**Interfaces:**
- Consumes: every `crew*` executor and `isCrew`.
- Produces:
  - idea_only `stages` = `['concept', 'script', 'storyboard', 'voiceover', 'rhythm', 'design', 'visuals', 'edit', 'sound', 'qc', 'export']`, and `engines: ['studio', 'card']`;
  - `META` entries:
    - `rhythm: { title: 'Rhythm and score', kind: 'creative', approval: true }`;
    - `design: { title: 'Look and style frames', kind: 'creative', approval: true }`;
    - `edit: { title: 'Edit', kind: 'creative', approval: true }`;
  - `defaultRegistry` gains `rhythm`, `design` and `edit`, and `concept`, `visuals`, `sound` and `qc` call the crew executor when `isCrew(ec.production)`;
  - every crew executor is called as `crewX(ec, ec.providers.crewDeps)`; `Providers` gains an optional `crewDeps?: RunnerDeps`, unset in production (so `where` defaults to `'local'`) and set only by tests.

- [ ] **Step 1: Write the failing tests:**
  - a new idea_only production has exactly those 11 stages and `config.engine === 'crew'`;
  - a production created with the old idea_only stage list and no `engine` still runs today's `visuals` executor (the test spies on `ideaVisuals`);
  - video_plus_audio, audio_only and video_only stage lists are unchanged (compare with `RECIPES` snapshots taken before the change).
- [ ] **Step 2: Run them** → FAIL.
- [ ] **Step 3: Implement**, and write the CHANGELOG entry (what the crew is, the stage list, the sample setup, old productions unchanged).
- [ ] **Step 4: Run them**, plus `apps/server/test/production.test.ts` and `apps/server/test/recipes.test.ts` → PASS.
- [ ] **Step 5: Checkpoint.**

### Task 15: Approval screens: style frames, scene notes, rhythm and edit

**Files:**
- Modify: `apps/web/src/pages/Production.tsx` (`StageOutputsBody`, the regenerate action)
- Modify: `apps/server/src/routes/production.ts:204` (regenerate takes an optional `note`, max 500 chars)
- Modify: `apps/server/src/ai/production/stages.ts` (`regenerateSceneVisual` routes crew productions to `crewVisuals` with `onlyScenes` + `notes`)
- Test: `apps/server/test/crew-wiring.test.ts` (route), the browser check below

**Interfaces:**
- Produces: `POST /api/productions/:pid/scenes/:index/regenerate` accepts body `{ note?: string }`, validated with zod: a string trimmed to 1–500 characters, otherwise 400.

- [ ] **Step 1: Write the failing test:** for a crew production, regenerate with `{ note: 'slower reveal' }` reaches `crewVisuals` with `notes: { 1: 'slower reveal' }`; a 600-character note answers 400.
- [ ] **Step 2: Run it** → FAIL.
- [ ] **Step 3: Implement the route and the UI:**
  - `design` shows the three frames in a row, using `fileUrl(assetId, 'original')`;
  - `rhythm` shows BPM and the score source, with the samples warning in `text-warn` when `scoreSource === 'synth'`;
  - `edit` shows the film as a `<video controls>`;
  - the visuals regenerate opens a small dialog with an optional note.
- [ ] **Step 4: Run it** → PASS. Run `npm run typecheck` → no errors.
- [ ] **Step 5: Browser check (CLAUDE.md).** Start the app (`START_EDIT2.bat` or `npm run dev`), open a crew production with fixture outputs at 1440×900 and 390×844 with Playwright, screenshot the design, rhythm, visuals and edit panels, and confirm nothing overlaps (the known tablet header issue `edit2-0fc` is out of scope).
- [ ] **Step 6: Checkpoint.**

### Task 16: End-to-end crew film with stand-in workers, and the full verification

**Files:**
- Test: `apps/server/test/crew-e2e.test.ts`

**Interfaces:**
- Consumes: everything above, with `providers.crewDeps = { where: 'fake', fixtures: 'apps/server/test/fixtures/crew' }` (Task 14).

- [ ] **Step 1: Write the test.** A new idea_only production at 320×180, 30 fps, target 8 s runs every stage in `autonomous` preset except the two film gates, which the test approves. Assertions:
  - export produces an mp4 of 8 ± 0.2 s with audio;
  - the stage list matches Task 14;
  - every crew stage's outputs carry `files` hashed in `film/.store`;
  - *Request changes* on `design` re-runs `design`, `visuals`, `edit`, `sound` and `qc`, and not `voiceover` or `rhythm`;
  - a `UsageLimitError` injected at scene 1 pauses the production, and *Resume now* finishes it with scene 0 reused.
- [ ] **Step 2: Run it.** `npx vitest run apps/server/test/crew-e2e.test.ts` (at ≥ 1.5 GB free) → PASS.
- [ ] **Step 3: Full verification.** Run `npm run typecheck`, then every test file in foreground batches of a few files, each under 10 minutes. Order: the new `crew-*` files first, then the 21 files not run on 2026-12-11, then the rest. Report each batch's result. A file that times out at low RAM is re-run alone before it is called a failure.
- [ ] **Step 4: Close out.** `bd close` the tasks; leave epic `edit2-gte` open with a note that live Claude runs are next, the user's call (spec §1).
- [ ] **Step 5: Checkpoint.** Tell the user what changed and what was verified. Commit only if they ask.
