# EDIT2 Skill System Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make `idea_only` films skill-driven. Pinned, HeyGen-free skills feed the rules in every prompt, the specialist critics at approval gates, a shared film design, and the HyperFrames studio worker that makes each shot. Kokoro narrates, and a scorecard measures the result.

**Architecture:**
- A vendored skill library with a lock file is the single source.
- Craft packs and critic rubrics are condensed from it and hash-checked against it.
- Whole skill folders are copied into confined studio jobs by shot kit.
- Critics run in the stage handler and reuse the existing change-request path for one auto-revise.
- Everything plugs into the existing recipes, stage executors, `shotMaker` fallback chain and TTS provider selection.

**Tech Stack:** TypeScript (Node 22), Fastify, PGlite, vitest, FFmpeg, Claude Code CLI (`-p`), HyperFrames 0.9.19 (pinned), GSAP (vendored), Python (`.venv-whisper`) for Kokoro.

**Spec:** `docs/superpowers/specs/2026-12-07-edit2-skill-system-design.md`. It builds on `2026-12-06-edit2-foundation-design.md` and `2026-12-06-spike-report.md`.

## Global Constraints

- **Machine:** Windows laptop, 4 cores, 16 GB RAM (often 1–2 GB free), integrated GPU.
  - One studio run at a time.
  - Free-RAM preflight floor `STUDIO_MIN_FREE_MB`, default 1200.
- **Claude:** runs through the signed-in CLI. No API key, no `--bare`.
- **Cost and sign-ins:** no paid credits and no service sign-ins. **No HeyGen path anywhere**: no sign-in, TTS, BGM catalogue, credits or telemetry.
- **The person's media:** never uploaded.
- **Sourced assets:** public domain, CC0 or CC BY only, credited in Sources & rights.
- **Skill licences:** MIT, Apache-2.0 or CC-BY-4.0. No skill without a licence is vendored. vidmoat's CC-BY text is credited in `apps/server/skills/NOTICE.md`.
- **HyperFrames:** `HYPERFRAMES_NO_TELEMETRY=1` on every call. `hyperframes events`, `cloud` and `auth` are never run.
- **Library limits:** at most 1 MB per vendored file and 20 MB for the whole library. Text files plus preset `.woff2` only.
- **Compatibility:** new schema fields are optional, so old projects and blueprints load unchanged.
- **Verification:** each task passes its named tests and `npm run typecheck`. It also passes `npm run build` when web code changes, and a Playwright look at 1280 and 390 px for UI.
- **No commits.** Changes stay in the working tree.
- **Disk and downloads:** check free disk before installs and downloads. Kokoro packages plus its model (~450 MB) are approved. Anything larger asks first.
- **Sibling projects:** EDIT2 never reads or writes EDIT or EDIT1. It does not call OpenMontage at runtime.
- **Live runs:** only on the user's go, after a free-RAM check (Task 9).

## Review Focus

1. **A critic call errors or returns non-JSON:** the stage still reaches AWAITING_APPROVAL with its first output, and the log says the critic was skipped. Pinned in Task 4 (`a critic that errors is skipped…`).
2. **The auto-revise re-run throws** (for example on a Claude usage limit): the first output is kept, not a FAILED stage. Pinned in Task 4 (`a re-run that throws keeps the first output`).
3. **Kokoro is not installed or its model can't download offline:** narration falls back to Piper and says why. Pinned in Task 7 (`kokoro failure falls back to piper with the reason`).
4. **A studio job folder whose path contains a space**, which every EDIT2 path does: the helper, build-frame and the runner all work. Pinned in Tasks 3 and 5.
5. **An upstream skill changed but was not re-vendored:** the output does not change, and `vendor-skills --check` lists it. A re-vendored skill fails the pack staleness test until its packs are rewritten. Pinned in Tasks 1 and 2.

---

### Task 1: Skill library, lock and HeyGen-free overlay

**Files:**
- Create:
  - `apps/server/skills/sources.json`
  - `apps/server/skills/skills.lock.json` (generated)
  - `apps/server/skills/NOTICE.md`
  - `apps/server/skills/README.md`
  - `apps/server/skills/<name>/…` (vendored)
  - `apps/server/skills-overlay/<name>/<path>` (hand-edited replacements)
  - `apps/server/scripts/vendor-skills.mjs`
- Test: `apps/server/test/skills-library.test.ts`

**Interfaces:**
- Produces:
  - `vendor-skills.mjs` exports:
    - `loadSources(): SourceEntry[]`
    - `vendorSkill(entry, { libDir, overlayDir }): LockEntry`
    - `diffSkill(entry, lockEntry): { changed: string[]; added: string[]; removed: string[]; overlayUpstreamMoved: string[] }`
    - `HEYGEN_PATTERNS: RegExp[]`
    - `isAllowedHeygenMention(line: string): boolean`
  - CLI: `node scripts/vendor-skills.mjs [--check] [--apply <name>|--apply-all]`.
  - `SourceEntry = { name: string; source: string; repo?: string; commit?: string; licence: string; exclude?: string[]; overlays?: string[] }`
  - `LockEntry = { name: string; source: string; repo: string | null; commit: string | null; licence: string; date: string; files: Record<string, string /* sha256 hex */>; overlays: Record<string, { upstreamSha256: string }> }`
  - `skills.lock.json` is `{ version: 1, skills: LockEntry[] }`.
- `HEYGEN_PATTERNS`: `/heygen/i`, `/HEYGEN_API_KEY/`, `/heygen\.com\//i`, `/hyperframes\s+(cloud|auth|events)\b/`. A line whose only `heygen` match is inside `heygen-com/hyperframes` is allowed.

**Sources** (`source` paths are absolute; `R` = `D:/spideyy/_engineering-os/repos`, `A` = `C:/Users/GOD/.agents/skills`):

| name | source | exclude / overlay notes |
|---|---|---|
| hyperframes, hyperframes-core, hyperframes-animation, hyperframes-keyframes, hyperframes-cli, hyperframes-registry, hyperframes-creative, hyperframes-audio, motion-graphics, faceless-explainer, magic-ui, ui-ux-pro-max | `A/<name>` | Exclude `*.test.mjs`, binaries other than preset `.woff2`, and `media-use` links. Exclude `hyperframes-cli/references/cloud.md` and `faceless-explainer/scripts/audio.mjs`. Overlay each remaining file that matches a HeyGen pattern beyond the allowed repo path. Exclude `ui-ux-pro-max` data files over 1 MB. |
| diagram-design | `D:/spideyy/.account/claude/plugins/cache/diagram-design/diagram-design/2.6.141/skills/diagram-design` | copy only, the plugin's skill folder |
| explainer-producer, ad-promo, film-editor, pacing, retention-editor, motion-designer, titles, colourist, sound-designer, music-bed | `R/vidmoat--skills/skills/vidmoat/<name>` | licence `CC-BY-4.0` (text), commit `ec2c2a9` |
| audio-ducking, caption-styling | `R/vidmoat--skills/skills/core/<name>` | as above |
| motion-design, review-loop, sound-design | `R/whaleyxbt--claude-motion/.claude/skills/<name>` | MIT, commit `6f80380` |
| design-dna | `R/zanwei--design-dna` | MIT, commit `593e39b`; only `SKILL.md`, `references/`, `LICENSE` |
| hallmark | `R/nutlope--hallmark/skills/hallmark` | MIT, commit `04977e1`; exclude `*.jpg`, `agents/` |
| unslop | `R/heydamir--unslop/skills/unslop` | licence as its repo states; exclude images |
| hairline-create | `R/lucasmarkes--hairline/skills/hairline-create` | MIT, commit `034f4bf` |

For skills under `A`, record `repo` from the device registry `D:/spideyy/_engineering-os/registry/skills-index.json` when it lists one; otherwise `null`. Record `commit: null`.

- [ ] **Step 1: Write the failing tests** in `skills-library.test.ts`:
  - `it('every vendored file is in the lock with a matching sha256, and every lock file exists')`
  - `it('no vendored file names a HeyGen service')`: scan every file line by line with `HEYGEN_PATTERNS` and `isAllowedHeygenMention`. On failure, list `file:line`.
  - `it('every skill has a licence from the allowed list')`: allowed are `MIT`, `Apache-2.0` and `CC-BY-4.0`.
  - `it('the library stays under 1 MB a file and 20 MB in all')`
  - `it('diffSkill reports a changed, an added and a removed upstream file, and an overlay whose upstream moved')`: build a temp source dir and a lock entry by hand. Use a dir name containing a space.
- [ ] **Step 2:** Run `npx vitest run apps/server/test/skills-library.test.ts`. Expected: FAIL (module and library missing).
- [ ] **Step 3: Implement `vendor-skills.mjs`.**
  - It uses `fs`, `crypto` and simple glob matching (`*`, `**`) with no new dependency.
  - Write `sources.json` from the table.
  - Then read each HeyGen hit in the sources with `grep -n -i heygen`. For each:
    - leave it if it is only the repo path;
    - exclude the file if it is HeyGen-only;
    - otherwise write an overlay with the HeyGen steps removed or pointed at EDIT2's stages: "the voiceover stage provides narration; the music stage provides music; do not sign in to anything".
  - Write `NOTICE.md` (vidmoat CC-BY attribution with its repo URL and licence) and `README.md`. The README covers how to `--check` and `--apply`, and the scorecard rule from spec 5.8.
- [ ] **Step 4:** Run `node apps/server/scripts/vendor-skills.mjs --apply-all`, then `node apps/server/scripts/vendor-skills.mjs --check`.
  - Expected: the library is written, and `--check` prints `0 changed` for every skill.
- [ ] **Step 5:** Run the Step 2 test plus typecheck. Expected: PASS. Record library size and overlay list in the ledger.

### Task 2: Skill map, packs from the library, critic rubrics

**Files:**
- Create:
  - `apps/server/src/ai/skills.ts`
  - `apps/server/craft/director-explainer.md`
  - `apps/server/craft/director-promo.md`
  - `apps/server/craft/design-system.md`
  - `apps/server/craft/critics/{story,editor,motion-designer,sound-designer,colourist}.md`
- Modify:
  - `apps/server/craft/{motion,pacing-and-edit,sound,type-and-captions,story-and-hook,qc-bar,colour-and-texture,broll}.md`: rewrite from the library and repoint `sources:` into it.
  - `apps/server/src/ai/production/recipes.ts`: pack ids, `critics`, director packs.
  - `apps/server/src/ai/craft.ts`: `mode` filter, rubric loader.
- Test: `apps/server/test/craft.test.ts` (extend)

**Interfaces:**
- Consumes: `skills.lock.json` (Task 1).
- Produces:
  - `CRAFT_PACK_IDS` gains `'director-explainer' | 'director-promo' | 'design-system'`.
  - `type CriticId = 'story' | 'editor' | 'motion-designer' | 'sound-designer' | 'colourist'`. `Recipe.critics?: Partial<Record<string /* stage key */, CriticId[]>>`.
  - `idea_only.critics = { concept: ['story'], storyboard: ['editor'] }`.
  - `idea_only.craft.concept` adds `'director-explainer', 'director-promo', 'design-system'`. `craft.storyboard` adds both directors. `craft.shot` adds `'design-system'`. `craft['film-review']` adds `'sound'`.
  - `craftFor(stage: CraftStage, scenario: Scenario, mode?: 'explainer' | 'promo'): string`. When `mode` is given, it drops the other director pack.
  - `criticRubric(id: CriticId): { id: CriticId; sources: string[]; body: string }`, read from `craft/critics/<id>.md`, same frontmatter as packs.
  - `skills.ts`:
    - `SKILLS_DIR`
    - `loadLock(): { version: 1; skills: LockEntry[] }`
    - `type ShotKit = 'base' | 'kinetic-type' | 'diagram' | 'data' | 'ui' | 'illustration'`
    - `SHOT_KITS: Record<ShotKit, string[]>`
    - `STUDIO_BASE: string[]`
    - `kitSkills(kit: ShotKit): string[]`, which returns the base skills plus the kit's.
  - `STUDIO_BASE = ['hyperframes','hyperframes-core','hyperframes-animation','hyperframes-keyframes','hyperframes-cli','motion-graphics','motion-design','review-loop']`.
  - The kits are as in spec 5.6: `data = ['diagram-design','hallmark']`, `kinetic-type = ['hyperframes-creative','titles']`, `diagram = ['diagram-design']`, `ui = ['magic-ui','ui-ux-pro-max']`, `illustration = ['hairline-create']`, `base = []`.
- **Pack and rubric sources format:** `<skill>/<path-in-library> sha256:<first 12 hex>`.
- **Rubrics:** at most 2,000 characters. Each ends with the JSON verdict contract from Task 4.
- **Packs:** at most 3,000 characters (unchanged). Write concrete, checkable rules, not copied text.

- [ ] **Step 1: Write the failing tests:**
  - `it('every pack and rubric source names a library file whose sha256 starts with the recorded hash')`
  - `it('idea_only concept carries both directors and the design system; mode keeps one director')`
  - `it('every critic a recipe names has a rubric under 2000 chars')`
  - `it('every shot kit names only vendored skills')`
- [ ] **Step 2:** Run `npx vitest run apps/server/test/craft.test.ts`. Expected: FAIL.
- [ ] **Step 3: Write and update the code.**
  - Write the three new packs and five rubrics.
  - Rewrite the eight packs from the library sources, per spec 5.3:
    - motion adds `motion-design`;
    - pacing-and-edit adds `film-editor`, `pacing` and `retention-editor`;
    - sound adds `sound-design`, `audio-ducking` and `music-bed`;
    - type-and-captions adds `titles` and `caption-styling`.
  - Update `recipes.ts`, `craft.ts` and `skills.ts`.
- [ ] **Step 4:** Run the craft, idea-blueprint, creative, scene-render and idea-qc tests, plus typecheck. Expected: PASS.

### Task 3: Film design step (preset, `design.md`, bundled fonts)

**Files:**
- Create:
  - `apps/server/scripts/fetch-fonts.mjs`
  - `apps/server/skills-assets/fonts/<family>/{*.woff2,OFL.txt}`
  - `apps/server/skills-assets/fonts/fonts.json`
  - `apps/server/src/ai/design.ts`
- Modify: `apps/server/src/ai/blueprint.ts`
  - `ArtDirection` gains `preset`, `motionPersonality` and `texture`.
  - `IdeaBlueprint` gains `mode`.
  - Update the prompt and sanitize.
- Test: `apps/server/test/design.test.ts`

**Interfaces:**
- Consumes: the library (Task 1); `director-*` and `design-system` packs (Task 2).
- Produces:
  - `FRAME_PRESETS: string[]`, the folder names under `skills/hyperframes-creative/frame-presets/`, read once.
  - `ArtDirection.preset: string`, a member of `FRAME_PRESETS`, defaulting to `'blue-professional'`.
  - `ArtDirection.motionPersonality: string` and `ArtDirection.texture: string`.
  - `IdeaBlueprint.mode: 'explainer' | 'promo'`, defaulting to `'explainer'`.
  - `buildDesign(cfg: Config, direction: ArtDirection, outDir: string, signal?: AbortSignal): Promise<{ designMd: string; fontsCss: string; fontFiles: string[] }>`.
    - It writes `<outDir>/design.md`: build-frame's `frame.md`, plus a header with mode, motion personality and texture.
    - It writes `<outDir>/assets/fonts/*.woff2` and `<outDir>/fonts.css`, one `@font-face` per bundled file of each family `frame.md` names.
    - It throws when a named family has no bundled file.
- `fetch-fonts.mjs` takes the families from every preset's `FRAME.md` `fontFamily:` values. Per family:
  - It requests `https://fonts.googleapis.com/css2?family=<Family>:wght@400;700` with a desktop Chrome User-Agent string (no personal data).
  - It downloads the `latin` subset `woff2` URLs and `https://raw.githubusercontent.com/google/fonts/main/ofl/<family-slug>/OFL.txt`.
  - It writes `fonts.json` as `{ family: { files: [{ weight, file }], licence: 'OFL-1.1' } }`.
  - A family that serves only 400 keeps only 400.
- `buildDesign` runs:
  - `node <SKILLS_DIR>/faceless-explainer/scripts/build-frame.mjs --preset <p> --hyperframes <outDir> --preset-dir <SKILLS_DIR>/hyperframes-creative/frame-presets --tokens <outDir>/tokens.json`;
  - with `tokens.json = { title: '', description: '', colors: direction.palette, fonts: [] }`;
  - through the existing `run` helper with a 60 s timeout.

- [ ] **Step 1: Write the failing tests:**
  - `it('buildDesign writes design.md from the preset with the palette remixed in and ships every font it names')`: use real build-frame and a temp dir containing a space. Assert:
    - `design.md` contains at least one palette hex;
    - `fonts.css` has an `@font-face` for each family `design.md` names;
    - each listed file exists.
  - `it('buildDesign throws naming the family when a font is not bundled')`: use a temp preset dir whose `FRAME.md` names `"Nope Sans"`.
  - `it('blueprint sanitize keeps a known preset and mode and defaults unknown ones')`
- [ ] **Step 2:** Run `npx vitest run apps/server/test/design.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - Check free disk on D:.
  - Run `node apps/server/scripts/fetch-fonts.mjs`. Expected: all 20 families present; under 4 MB total.
  - Implement `design.ts`.
  - Update the blueprint prompt. The model picks `mode` and `preset` from the list and writes the motion personality and texture. The prompt carries `craftFor('concept', …)` with both directors, as Task 2 set up.
- [ ] **Step 4:** Run the design, idea-blueprint and craft tests, plus typecheck. Expected: PASS.

### Task 4: Specialist critics at approval gates

**Files:**
- Create: `apps/server/src/ai/critique.ts`
- Modify:
  - `apps/server/src/ai/production/handler.ts`, the executor call at lines 35–37;
  - `apps/web/src/pages/Production.tsx`, `StageOutputs` at line 436, to show `outputs.critique`.
- Test: `apps/server/test/critique.test.ts`

**Interfaces:**
- Consumes: `criticRubric`, `recipeFor(...).critics` (Task 2); `ClaudeController.runJson`.
- Produces:
  - `interface CriticIssue { critic: CriticId; severity: 'must' | 'should'; note: string }`
  - `interface Critique { critics: CriticId[]; verdict: 'pass' | 'revise'; issues: CriticIssue[]; revised: boolean; skipped: CriticId[]; costUsd: number }`
  - `summarizeForCritic(stageKey: string, outputs: Record<string, any>, brief: string): string`.
    - concept: the analysis, mode, direction, and per shot the purpose, narration, durationSec, render and kit.
    - storyboard: per scene the narration, durationSec, visual and transition.
    - At most 6,000 characters.
  - `runCritics(ctl: ClaudeController | null, ids: CriticId[], input: { stageKey: string; summary: string }, signal: AbortSignal): Promise<Critique>`.
    - It runs one `runJson` per critic, one at a time, using the model in `cfg.claudeModel`.
    - A critic whose call fails or returns an invalid shape goes into `skipped`.
    - `verdict` is `'revise'` iff some issue is `must`.
  - Verdict JSON contract (ends every rubric): `{"verdict":"pass"|"revise","issues":[{"severity":"must"|"should","note":"<one concrete fix>"}]}`. At most 5 issues.
- **Handler flow**, when the stage requires approval, the outcome is not skipped, and the recipe names critics for the stage key:
  1. Run the critics.
  2. If the verdict is `revise`:
     - insert a `production_approvals` row: decision `changes`, user_id NULL, `stage_version` the stage's version, feedback `Reviewer notes (<critic>): <note>` joined by newline;
     - run the executor once more;
     - if it throws, keep the first outcome and log a warning.
  3. Set `outcome.outputs.critique` (`revised: true` when the re-run succeeded), then `completeStage`.
  - The critics do not re-run on the revised output.
  - The brief is the production's project brief text, as the concept executor already reads it. Read the same field.

- [ ] **Step 1: Write the failing tests.** Use the fake registry and the DB harness the existing `production-scenarios` tests use, with a fake Claude whose `runJson` is scripted.
  - `it('a must issue triggers exactly one re-run with the reviewer notes as feedback')`: the executor sees the notes through `stageFeedback`. The second outcome is stored with `critique.revised === true`. The status is AWAITING_APPROVAL.
  - `it('a critic that errors is skipped and the stage still awaits approval with its first output')`
  - `it('a re-run that throws keeps the first output')`
  - `it('no critic runs for a stage the recipe does not name')`
- [ ] **Step 2:** Run `npx vitest run apps/server/test/critique.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `critique.ts` and the handler change.
  - In `StageOutputs`, add a "Checked by" block:
    - the critic names;
    - "N fixes applied" when `revised`;
    - the issues list, `must` first.
  - Use existing components and classes only.
- [ ] **Step 4:** Run the critique, production-scenarios and four-case tests, plus typecheck and `npm run build`.
  - Then do a Playwright check of a stage with a stored `critique` at 1280 and 390 px, with a throwaway `DATA_DIR` server as in foundation Task 11.
  - Expected: PASS. The block renders with no horizontal scroll at 390 px.

### Task 5: Studio worker runner

This rebuilds foundation Task 5 with the spike's findings.

**Files:**
- Create:
  - `apps/server/studio/helper.mjs`: verbs `check`, `snapshot <comp> <t…>`, `render <comp> <out>`, `probe <file>`, and `add <block>` (only when the job's `brief.json` has `allowAdd: true`).
  - `apps/server/studio/CLAUDE.md`: job rules, the contract, offline, no sign-ins or beacons, the `out/manifest.json` shape, "read `design.md` first and use only its palette, fonts and motion personality".
  - `apps/server/src/claude/studio.ts`
- Modify:
  - `apps/server/src/claude/controller.ts`: add `runAgent`;
  - `apps/server/package.json`: `hyperframes` pinned `0.9.19` and `gsap` pinned `3.14.2`. Check disk first.
  - `apps/server/src/config.ts`: `studioMinFreeMb` (env `STUDIO_MIN_FREE_MB`, default 1200) and `studioTimeoutMs` (env `STUDIO_TIMEOUT_MS`, default 540000).
- Test: `apps/server/test/studio.test.ts`

**Interfaces:**
- Consumes: `kitSkills`, `SKILLS_DIR` (Task 2); `buildDesign` output dir (Task 3).
- Produces:
  - `ClaudeController.runAgent(prompt: string, o: { cwd: string; tools: string; allowedTools: string; maxTurns: number; model?: string; timeoutMs: number; signal?: AbortSignal }): Promise<ClaudeRunResult>`.
    - Flags: `-p --output-format json --setting-sources project --strict-mcp-config --no-session-persistence --tools <tools> --allowedTools <allowedTools> --max-turns <n>`.
    - Env: `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` and `HYPERFRAMES_NO_TELEMETRY=1`.
    - `run()` is unchanged.
  - `interface StudioShot { file: string; durationSec: number; shows: string; blocks: string[]; licences: string[]; text: string[] }`
  - `interface StudioJob { brief: object; kit: ShotKit; designDir: string; assets: { src: string; as: string }[]; durationSec: number; width: number; height: number; model?: string; timeoutMs: number; maxTurns: number; signal?: AbortSignal }`
  - `interface StudioResult { ok: boolean; shot: StudioShot | null; reason?: string; jobDir: string; costUsd: number | null }`
  - `studioPreflight(cfg: Config, freeMemBytes?: number): { ok: boolean; reason?: string }`
  - `runStudio(ctl: ClaudeController, cfg: Config, job: StudioJob): Promise<StudioResult>`. It:
    - holds a module lock, so one run at a time;
    - creates `<cfg.tmpDir>/studio job <id>/` (a space in the name on purpose);
    - writes `.claude/settings.json` `{"permissions":{"blockReadsOutsideWorkingDirectories":true}}`;
    - copies `kitSkills(job.kit)` to `.claude/skills/`;
    - copies `design.md`, `fonts.css` and `assets/fonts/` from `designDir`;
    - copies `node_modules/gsap/dist/gsap.min.js` to `assets/gsap.min.js`;
    - writes `CLAUDE.md`, `helper.mjs`, `brief.json` and the assets.
  - Worker tools are `Read,Write,Edit,Glob,Bash,Skill`. Allowed tools are `Read(/**),Edit(/**),Write(/**),Glob,Skill,Bash(node helper.mjs:*)`.
  - `validateManifest(jobDir: string, raw: unknown, probe: (f: string) => Promise<{ duration: number; width: number; height: number }>): Promise<{ shot: StudioShot | null; problems: string[] }>`
- **`helper.mjs`:**
  - It resolves every path against the job folder with realpath and exits 2 on anything outside it.
  - It runs `<server>/node_modules/hyperframes/dist/cli.js` with `--workers 2` for render, and `HYPERFRAMES_NO_TELEMETRY=1`.

- [ ] **Step 1: Write the failing tests:**
  - `studioPreflight refuses below the floor and names the free and needed MB`
  - `validateManifest rejects a missing file, a path outside the job dir, and a duration more than 0.5 s off`
  - `helper refuses paths outside a job dir that contains a space`: spawn `node helper.mjs probe ..\x.mp4` and expect exit 2.
  - `runStudio maps a CLI error to ok:false with the reason`: a fake `runAgent` returns `{ ok: false, error: 'usage limit' }`.
  - `runStudio copies the kit skills, design, fonts and gsap into the job folder`: use a fake `runAgent` that records `cwd` and lists the files.
- [ ] **Step 2:** Run `npx vitest run apps/server/test/studio.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** Check free disk, then `npm install -w apps/server hyperframes@0.9.19 gsap@3.14.2 --save-exact`.
- [ ] **Step 4:** Run the studio tests plus typecheck. Expected: PASS.
  - When `claude` is signed in and free RAM is at least 2 GB, also run the confinement smoke (`STUDIO_LIVE=1`). It writes a file outside the job dir and asserts the attempt lands in `permission_denials`.

### Task 6: Studio as the `idea_only` shot engine, with kits and a motion check

This rebuilds foundation Task 6, for `idea_only` only.

**Files:**
- Create: `apps/server/src/ai/production/studioShot.ts`
- Modify:
  - `apps/server/src/ai/production/ideaVisuals.ts`: in `shotMaker`, a new step between "1. generated still" and "2. authored motion shot"; build the design once per stage run;
  - `apps/server/src/ai/blueprint.ts`: shots gain `kit` (motion2d and scene3d), sanitised to `ShotKit` with default `'base'`.
- Test: `apps/server/test/studio-shot.test.ts`

**Interfaces:**
- Consumes:
  - `runStudio`, `studioPreflight`, `StudioShot` (Task 5);
  - `buildDesign` (Task 3);
  - `craftFor('shot', …, mode)` (Task 2);
  - `measureEngagement`'s freeze probe from `engagement.ts`, exported as a new `longestStaticSpan(cfg, file, signal): Promise<{ sec: number; spans: {start:number;end:number}[] }>`, which reuses the existing `freezedetect` arguments;
  - `recipeFor(...).engines` and `.engagement.maxStaticSec`.
- Produces:
  - `studioShot(ec: ExecCtx, brief: ShotBrief & { kit: ShotKit; onScreenText?: string }, designDir: string, dir: string, deps?: { runStudio?: typeof runStudio; preflight?: typeof studioPreflight; staticSpan?: typeof longestStaticSpan }): Promise<{ file: string; shot: StudioShot; attempts: number } | null>`
  - It returns `null`, with a logged reason, when:
    - the recipe excludes `'studio'`;
    - the preflight fails;
    - both runs fail;
    - or the manifest is invalid.
- **After a successful render,** if `longestStaticSpan > maxStaticSec`, run once more. The critique says: `"Frozen from <start>s to <end>s (<sec> s). Keep something moving: no span over <bar> s."`. Keep the attempt with the shorter span.
- **In `shotMaker`:**
  - Studio applies to shots whose `render` is `motion2d` or `scene3d`.
  - On `null`, the existing chain runs: the Three.js author, then the card.
  - The item gets `engine: 'studio'` and `produced.meta.text = shot.text`.
  - The server still runs `reviewShot` on the result, as today.

- [ ] **Step 1: Write the failing tests.** Fakes are injected through `deps`.
  - `falls back to the Three.js author when the preflight refuses`
  - `uses the studio file, records its text, and passes the blueprint's kit to the job`
  - `a shot frozen past the bar is re-made once with the measurement as critique, and the less frozen take wins`
- [ ] **Step 2:** Run `npx vitest run apps/server/test/studio-shot.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4:** Run the studio-shot, production-scenarios, idea-blueprint and idea-qc tests, plus typecheck. Expected: PASS.

### Task 7: Kokoro voice

**Files:**
- Modify:
  - `apps/server/src/providers/media.ts`: `kokoroTtsProvider`, and `selectTtsProvider` order: OpenAI if configured, then Kokoro, then Piper;
  - `apps/server/src/config.ts`: `kokoroPython` (env `KOKORO_PYTHON`, else `.venv-whisper` python when `import kokoro_onnx` succeeds) and `kokoroVoice` (env `KOKORO_VOICE`, default `am_michael`).
- Test: `apps/server/test/tts-kokoro.test.ts`

**Interfaces:**
- Produces: `kokoroTtsProvider(cfg: Config, deps?: { run?: typeof run }): TtsProvider`, named `kokoro:<voice>`, `remote: false`.
  - It runs `node <server>/node_modules/hyperframes/dist/cli.js tts <textFile> -o <wav> -v <voice> --json` with env `HYPERFRAMES_PYTHON=<kokoroPython>` and `HYPERFRAMES_NO_TELEMETRY=1`. The timeout is 10 minutes, because the first run downloads the model.
  - It converts the wav to mp3 the way `piperTtsProvider` does.
  - `synthesize` throws with the CLI's stderr tail on failure.
  - The voice stage's existing `selectTtsProvider` path then fails the stage. **Ruling to record:** on a Kokoro error, the voiceover executor retries once with `piperTtsProvider` when Piper is configured, and logs `Kokoro failed (<reason>); used Piper.`
- Setup:
  - Check free disk.
  - Read `kokoro-onnx`'s package metadata (`pip download --no-deps` then inspect) before installing.
  - Then `.venv-whisper\Scripts\python -m pip install kokoro-onnx soundfile`.
  - Record installed size and the model cache path in the ledger.

- [ ] **Step 1: Write the failing tests:**
  - `selectTtsProvider picks kokoro when its python is set and no OpenAI key, piper otherwise`
  - `kokoro synthesize passes HYPERFRAMES_PYTHON and the voice, and throws with the stderr tail on failure`: fake `run`.
  - `kokoro failure falls back to piper with the reason`: voiceover executor with a failing fake Kokoro and a fake Piper.
  - `live: kokoro speaks a line` (only with `KOKORO_LIVE=1`): the mp3 is longer than 0.5 s.
- [ ] **Step 2:** Run `npx vitest run apps/server/test/tts-kokoro.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement**, then install the packages.
- [ ] **Step 4:** Run the tests with `KOKORO_LIVE=1`, plus typecheck. Expected: PASS, and the ledger gets the first-run time and model size.

### Task 8: Scorecard and benchmark briefs

**Files:**
- Create:
  - `apps/server/bench/briefs.json`: `[{ id: 'tides', … }, { id: 'saas-feature', … }, { id: 'data-story', … }]`, each with `brief`, `durationSec` and `scenario: 'idea_only'`;
  - `apps/server/scripts/scorecard.mts`;
  - `apps/server/src/ai/scorecard.ts`.
- Test: `apps/server/test/scorecard.test.ts`

**Interfaces:**
- Consumes:
  - `measureEngagement`, `engagementMisses`, `measureLoudnessR128`, `recipeFor`, `emptyTimeline`;
  - `runCritics` (Task 4), with ids `motion-designer`, `sound-designer` and `colourist`, over a contact sheet summary.
- Produces:
  - `scoreFilm(cfg: Config, file: string, o: { briefId?: string; critics?: boolean; ctl?: ClaudeController | null }): Promise<ScoreRow>`.
  - `ScoreRow = { at: string; file: string; briefId: string | null; lockHash: string; engagement: { hookHasMotion: boolean; longestStaticSec: number; staticTotalSec: number; maxSilenceSec: number }; misses: { hard: string[]; soft: string[] }; lufs: number; truePeakDb: number; critics: Critique | null }`.
  - `lockHash` is the sha256 of `skills.lock.json`.
  - CLI: `npx tsx apps/server/scripts/scorecard.mts <film.mp4> [--brief <id>] [--no-critics]` appends a JSON row to `e2e-artifacts/scorecard.jsonl` and prints it.

- [ ] **Step 1: Write the failing test.** `it('scores a fixture film and appends one row keyed by the lock hash')`: use a 4 s ffmpeg `testsrc2` film with a sine tone and `critics: false`.
- [ ] **Step 2:** Run it. Expected: FAIL.
- [ ] **Step 3: Implement.** Write the three briefs: the tides brief from `live-idea.mts`; a SaaS feature launch for a fictional product; a data story on a public-domain dataset.
- [ ] **Step 4:** Run the test plus typecheck. Expected: PASS.
  - Then score `e2e-artifacts/idea/tides-spike/video.mp4` and `tides3/preview-rejected.mp4` with `--no-critics`, as the baseline rows.

### Task 9: Live tides run and hand-off

- [ ] **Step 1: Preflight:** free RAM, free disk, `claude` signed in, Kokoro working. Ask the user for go, and ask them to close Chrome if free RAM is under 3 GB.
- [ ] **Step 2: Run** `LIVE_DRAIN_MS=7200000 npx tsx apps/server/live-idea.mts tides5 40 "<tides brief>"`. The live script auto-approves gates; the user tests approvals manually afterwards. Output goes to `e2e-artifacts/idea/tides5/`.
  - Report:
    - the stage log;
    - the critique per gate;
    - per-shot engine, kit, attempts and static span;
    - total minutes and cost.
- [ ] **Step 3: Score** with `scorecard.mts --brief tides`, and compare with the baseline rows.
- [ ] **Step 4: Hand-off.** Tell the user:
  - the film's path;
  - the scorecard;
  - how to start an `idea_only` production in the web app to test approve-and-continue themselves.
  - Do not run that test for them.
- [ ] **Step 5: Update** `CHANGELOG.md` and the memory note `video-quality-bar.md`.
