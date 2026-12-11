# EDIT2 Production Foundation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give all four creation types one shared foundation (recipes, craft packs from the user's skills, a confined tool-using studio worker, keyless B-roll and sound effects, a finishing grade, engagement QC), then prove it on `idea_only`.

**Architecture:** Approach C: rules everywhere, a tool-using Claude only where pixels are made, plain code for sourcing, finishing and QC. Recipes replace the hard-coded stage order. The studio worker runs HyperFrames inside one job folder with no general shell. Everything new plugs into the existing production engine, stage executors, render plan and timeline.

**Tech Stack:** TypeScript (Node 22), Fastify, PGlite/Postgres, vitest, FFmpeg, Claude Code CLI (`-p`), HyperFrames (pinned in Task 5), Chromium.

**Spec:** `docs/superpowers/specs/2026-12-06-edit2-foundation-design.md` (capability map: `docs/superpowers/specs/2026-12-06-edit2-capability-map.md`)

## Global Constraints

- Windows laptop, 4 cores, 16 GB RAM (often 1 to 2 GB free), integrated GPU: bound concurrency, one studio run at a time, a free-RAM preflight before each studio run.
- Claude runs through the signed-in CLI. No API key, no `--bare`.
- No paid credits, no service sign-ins, never upload the person's media.
- Sourced assets are limited to public domain, CC0 and CC BY, with attribution in Sources & rights. Skip NC, ND and SA.
- HyperFrames usage beacons (`hyperframes events`) are never run; telemetry opt-out set if the CLI documents one.
- After Task 1, the existing four-scenario tests pass unchanged. New schema fields are optional, so old projects load unchanged.
- Verify every task with `npm test` (or the named test file), `npm run typecheck`, and `npm run build` when web code changes.
- **No commits.** The user's rules forbid committing unless asked; leave changes in the working tree and report them.
- Check free disk space before installing dependencies or downloading media.
- EDIT2 never reads or writes the sibling projects EDIT and EDIT1 (`isolation.ts`), and does not call OpenMontage at runtime.

## Review Focus

1. **Claude limit hit or CLI error mid-run:** the stage fails or falls back with the CLI's reason; nothing hangs. Pinned in Task 5 (`runStudio maps a CLI error to ok:false with the reason`).
2. **Low free RAM when a studio run starts:** refuse with a readable reason and fall back to the Three.js author. Pinned in Task 5 (`studioPreflight refuses below the floor`).
3. **Network down during stock search or registry add:** B-roll and SFX steps skip with a reason, and the film still composes. Pinned in Task 9 (`broll skips with a reason when every provider throws`).
4. **Worker manifest that lies:** a missing file, a path outside the job folder, or a wrong duration is rejected. Pinned in Task 5 (`validateManifest rejects…`).
5. **Paths with spaces** (the project path has them): the helper and the runner work from a folder whose path contains a space. Pinned in Task 5 (`helper refuses paths outside a job dir that contains a space`).

---

### Task 0: Spike (throwaway, decides Tasks 5 to 7)

Everything goes in the session scratchpad; no repo code changes. Output: `docs/superpowers/specs/2026-12-06-spike-report.md`.

- [ ] **Step 1: Preflight.** Run `Get-CimInstance Win32_OperatingSystem | Select FreePhysicalMemory`, and check free disk on D:. Below 3 GB free RAM, ask the user to close Chrome and stop.
- [ ] **Step 2: HyperFrames offline render.** In a scratch folder: `fnm exec --using=22 npx.cmd --yes hyperframes@0.8.193 init spike --non-interactive --example=blank --skip-skills`, then render with `--workers 2`. Record: time, peak RAM, and whether it works with the network off (render only). Also try the version the skills name (0.9.19) if it installs. Record from the hyperframes-cli skill docs: the telemetry opt-out, transparent or alpha output support, and the exact `catalog`, `add`, `check`, `snapshot` and `render` flags.
- [ ] **Step 3: Confinement.** Create a job folder (path containing a space) with `.claude/skills/hyperframes-core` copied in, and a `CLAUDE.md`. Run `claude -p --output-format json --setting-sources project --strict-mcp-config --no-session-persistence --tools Read,Write,Edit,Glob,Bash --allowedTools "Read,Write,Edit,Glob,Bash(node helper.mjs:*)"` with a prompt that (a) names the skill it can see, (b) tries to Read `D:\spideyy\Automation and Agents\EDIT2\package.json`, and (c) tries `Bash(dir C:\)`. Pass: (a) answered; (b) and (c) appear in `permission_denials` or are refused. Record the exact allowedTools syntax that works.
- [ ] **Step 4: Tides film.** From `e2e-artifacts/idea/tides3/blueprint.json`, run one worker per shot with the HyperFrames skills, `motion-graphics` and the story and pacing rules. Assemble with the run's narration from `%TEMP%\edit2-idea-HC6N9E` (or Piper) with ffmpeg. Write it to `e2e-artifacts/idea/tides-spike/video.mp4`, plus a contact sheet. Record per shot: time, RAM, turns, and failures.
- [ ] **Step 5: Gate.** Show the user both films side by side, with measured cuts, static spans and loudness. The user decides. **Fail:** skip Tasks 5 to 7; the graphics layers keep today's timeline titles.

### Task 1: Recipes

**Files:**
- Create: `apps/server/src/ai/production/recipes.ts`
- Modify: `apps/server/src/ai/production/stages.ts:53-60` (drop `ORDER`), `:67-70`
- Test: `apps/server/test/recipes.test.ts`

**Interfaces:**
- Produces:
  - `type CraftPackId = 'story-and-hook'|'pacing-and-edit'|'motion'|'type-and-captions'|'sound'|'colour-and-texture'|'broll'|'qc-bar'`
  - `type CraftStage = 'concept'|'storyboard'|'shot'|'shot-review'|'film-review'|'broll'|'sound'`
  - `interface EngagementBar { maxStaticSec: number; minCutsPer10s: number; hookSec: number; maxSilenceSec: number; minSfxPerMin: number }`
  - `interface Recipe { scenario: Scenario; stages: string[]; craft: Partial<Record<CraftStage, CraftPackId[]>>; engines: ('studio'|'three'|'still'|'stock'|'card')[]; engagement: EngagementBar; engagementBlocks: boolean }`
  - `RECIPES: Record<Exclude<Scenario,'empty'>, Recipe>` and `recipeFor(s: Scenario): Recipe | null`
- Starting values (tunable): `idea_only` and `audio_only`: `{maxStaticSec:1.5, minCutsPer10s:1.5, hookSec:3, maxSilenceSec:1.5, minSfxPerMin:4}`. Footage types: `{maxStaticSec:3, minCutsPer10s:0.8, hookSec:3, maxSilenceSec:2, minSfxPerMin:2}`. `engagementBlocks` is true only for `idea_only`: the person's own footage is never auto-rejected.
- Stage lists are copied verbatim from today's `ORDER`.

- [ ] **Step 1: Write the failing test.** `it('recipes reproduce the current stage order for all four types')`: assert `recipeFor(s)!.stages` equals the current lists (copy them into the test), and that `recipeFor('empty')` is `null`. `it('every craft stage names only known packs')`.
- [ ] **Step 2:** Run `npx vitest run apps/server/test/recipes.test.ts`. Expected: FAIL (module missing).
- [ ] **Step 3:** Implement `recipes.ts`. In `planProductionStages`, use `recipeFor(scenario)?.stages ?? []`.
- [ ] **Step 4:** Run the recipes, production, production-scenarios and four-case tests, plus `npm run typecheck`. Expected: all PASS, unchanged.

### Task 2: Master loudness on QC previews

**Files:**
- Modify: `apps/server/src/render/render.ts:117-119`
- Test: `apps/server/test/render-revise.test.ts` (add a case)

- [ ] **Step 1: Write the failing test.** `it('masters a preview render to the loudness target too')`: same setup as the existing case, with `preview: true`. Assert `qc.revisions.length >= 1` and the measured LUFS is within 1 LU of the target.
- [ ] **Step 2:** Run it. Expected: FAIL (`revisions` is empty for previews).
- [ ] **Step 3:** Set `const rounds = jc.cfg.qcReviseRounds;` and update the comment: mastering is audio-only and cheap, and QC judges previews.
- [ ] **Step 4:** Run `npx vitest run apps/server/test/render-revise.test.ts apps/server/test/loudness.test.ts`. Expected: PASS.

### Task 3: Craft packs, wired into every Claude prompt

**Files:**
- Create: `apps/server/craft/{story-and-hook,pacing-and-edit,motion,type-and-captions,sound,colour-and-texture,broll,qc-bar}.md`, `apps/server/src/ai/craft.ts`
- Modify: `apps/server/src/ai/blueprint.ts:135-179` (blueprintPrompt; delete "slow reveals"), `apps/server/src/ai/creative.ts:136` (proposeConcept) and `:227` (reviseScenes), `apps/server/src/ai/shotDirector.ts:37-40,56-100,130` (shotPrompt and reviewShot; delete "slowly", "slow, purposeful", "Restraint over clutter"), `apps/server/src/ai/production/ideaQc.ts:81-108` (filmReview)
- Test: `apps/server/test/craft.test.ts`

**Interfaces:**
- Consumes: `CraftPackId`, `CraftStage`, `recipeFor` (Task 1)
- Produces: `craftFor(stage: CraftStage, scenario: Scenario): string`, which returns `''` when the recipe names no pack. It reads `apps/server/craft/*.md` once and caches them.
- Pack file format: YAML frontmatter `id`, `sources` (list of `<skill>/<file> sha256:<first 12 hex>`), `date`, then a markdown rule list. Body at most 3,000 characters.
- Each body is condensed from the source skill files the spec's table names. Read them in `C:\Users\GOD\.agents\skills\…` and Lemo `C:\Users\GOD\lemo-opuscar\DIRECTOR.md`. Write concrete, checkable rules, such as: hook within 3 s; something changes on screen at least every 1.5 s in generated films; vary shot size; text on screen ≤ 6 words. Do not copy the skill text wholesale.

- [ ] **Step 1: Write the failing tests.**
  - `it('every pack has id, sources with hashes, date and a body under 3000 chars')`
  - `it('craftFor returns the recipe packs for a stage and empty for none')`: for `idea_only`, `'concept'` includes the story-and-hook text, and an unmapped stage returns `''`.
  - `it('prompts carry the craft and no longer ask for slow restrained shots')`: build `shotPrompt(...)` and the blueprint prompt (export `blueprintPrompt` for the test). Assert they contain a story-and-hook or motion rule line, and do not match `/slow reveals|Restraint over clutter|slow, purposeful/`.
- [ ] **Step 2:** Run `npx vitest run apps/server/test/craft.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Write the eight packs, `craft.ts`, and append `craftFor(...)` to each prompt named under Files.
- [ ] **Step 4:** Run the craft, idea-blueprint, creative, scene-render and idea-qc tests, plus typecheck. Expected: PASS.

### Task 4: Engagement QC on the render, for all four types

**Files:**
- Create: `apps/server/src/ai/production/engagement.ts`, `apps/server/src/ai/production/preview.ts` (move `renderPreview` out of `ideaQc.ts` unchanged and export it)
- Modify: `apps/server/src/ai/production/ideaQc.ts` (use engagement in facts and hard rejects; queue frozen shots for the one re-make round), `apps/server/src/ai/production/stages.ts:857-875` (generic QC renders a preview and adds misses)
- Test: `apps/server/test/engagement.test.ts`

**Interfaces:**
- Consumes: `EngagementBar`, `recipeFor` (Task 1); `detectScenes`, `detectSilence`, `ffmpeg` (`media/ffmpeg.ts`)
- Produces:
  - `interface EngagementReport { durationSec: number; cutsPer10s: number; staticSpans: {start:number;end:number}[]; longestStaticSec: number; hookHasMotion: boolean; textShare: number; longestSilenceSec: number; sfxPerMin: number }`
  - `measureEngagement(cfg: Config, file: string, tl: Timeline, signal?: AbortSignal): Promise<EngagementReport>`. Static spans come from ffmpeg `freezedetect` (parse `freeze_start`/`freeze_end` from stderr). Text share and SFX per minute come from the timeline's caption, graphics and sfx tracks.
  - `engagementMisses(r: EngagementReport, bar: EngagementBar): { hard: string[]; soft: string[] }`. Hard: a static span longer than `2 × maxStaticSec`, or no motion in the first `hookSec`. Soft: everything else under the bar.
- Rules: when `recipe.engagementBlocks`, hard misses join `hardRejects`; otherwise all misses are warnings, so footage is never auto-rejected. Loudness comes from the now-mastered preview (Task 2).

- [ ] **Step 1: Write the failing tests** on generated media (`testsrc2` for motion; `color` for frozen, made with ffmpeg in the test):
  - `it('finds a frozen span and flags the hook')`
  - `it('counts cuts per 10 seconds')`
  - `it('misses are hard only past twice the bar or with a dead hook')`
  - `it('footage scenarios report misses as warnings, never rejects')` (pure `engagementMisses` plus `engagementBlocks`).
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement. In `ideaQc`, add `engagement` to the facts the reviewer reads, and merge the hard misses. A static span inside shot N adds shot N to the re-make list. `filmReview` reads one motion strip per shot (frames at 10, 50 and 90 % tiled into one image with ffmpeg `tile=3x1`), replacing the two separate stills.
- [ ] **Step 4:** Run the engagement, idea-qc, production-scenarios, four-case and production-render tests, plus typecheck. Expected: PASS.

### Task 5: Studio worker runner (only if Task 0 passed)

**Files:**
- Create:
  - `apps/server/studio/helper.mjs` (verbs: `check`, `snapshot <comp> <t…>`, `render <comp> <out>`, `add <block>`, `probe <file>`)
  - `apps/server/studio/CLAUDE.md` (job rules: the contract, free and offline only, no beacons or sign-ins, `out/manifest.json` shape)
  - `apps/server/scripts/vendor-skills.mjs`
  - `apps/server/studio/skills/<name>/` (vendored) with `PROVENANCE.json`
  - `apps/server/src/claude/studio.ts`
- Modify:
  - `apps/server/src/claude/controller.ts`: add `runAgent`
  - `apps/server/package.json`: add `hyperframes` pinned to the Task 0 version (check disk first)
- Test: `apps/server/test/studio.test.ts`

**Interfaces:**
- Produces:
  - `ClaudeController.runAgent(prompt: string, o: { cwd: string; tools: string; allowedTools: string; maxTurns: number; model?: string; timeoutMs: number; signal?: AbortSignal }): Promise<ClaudeRunResult>`. It uses `--setting-sources project --strict-mcp-config --no-session-persistence`, the flags proven in Task 0, and `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`. `run()` is unchanged.
  - `interface StudioShot { file: string; durationSec: number; shows: string; blocks: string[]; licences: string[]; text: string[] }`
  - `interface StudioJob { brief: object; assets: { src: string; as: string }[]; durationSec: number; width: number; height: number; model?: string; timeoutMs: number; maxTurns: number; signal?: AbortSignal }`
  - `interface StudioResult { ok: boolean; shot: StudioShot | null; reason?: string; jobDir: string }`
  - `studioPreflight(freeMemBytes?: number): { ok: boolean; reason?: string }` (floor: 2.5 GB free; injectable for tests)
  - `runStudio(ctl: ClaudeController, cfg: Config, job: StudioJob): Promise<StudioResult>`. A module-level lock allows one run at a time. It creates `<tmpDir>/studio-<id>/`, copies the vendored skills to `.claude/skills/`, then copies `CLAUDE.md`, `helper.mjs`, `brief.json` and the assets.
  - `validateManifest(jobDir: string, raw: unknown, probe: (f: string) => Promise<{ duration: number; width: number; height: number }>): Promise<{ shot: StudioShot | null; problems: string[] }>`
- `helper.mjs` resolves every path against the job folder (realpath) and exits non-zero on any path outside it. It runs the pinned HyperFrames bin (resolved from `apps/server`) with `--workers 2`.
- Vendored skills: `hyperframes`, `hyperframes-core`, `hyperframes-animation`, `hyperframes-keyframes`, `hyperframes-registry`, `hyperframes-cli`, `motion-graphics`. They are copied unmodified. `PROVENANCE.json` holds `{source, sha256, date, licence}`, with licence `"none found"` when the skill has no licence file; report those.

- [ ] **Step 1: Write the failing tests.**
  - `studioPreflight refuses below the floor`
  - `validateManifest rejects a missing file, a path outside the job dir, and a duration more than 0.5 s off`
  - `helper refuses paths outside a job dir that contains a space` (spawn `node helper.mjs probe ..\x.mp4`, expect a non-zero exit)
  - `runStudio maps a CLI error to ok:false with the reason` (fake controller whose `runAgent` returns `{ok:false,error:'usage limit'}`)
  - `vendored skills each have PROVENANCE.json with a sha256 matching SKILL.md`
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement. Run `node apps/server/scripts/vendor-skills.mjs`, then install the pinned `hyperframes`.
- [ ] **Step 4:** Run the studio and claude-integration tests (the latter only if `claude` is signed in), plus typecheck. Expected: PASS.

### Task 6: Studio as the shot engine for `idea_only` and `audio_only` (only if Task 0 passed)

**Files:**
- Modify: `apps/server/src/ai/production/ideaVisuals.ts:49-122` (new step before the Three.js author), `apps/server/src/ai/production/stages.ts:367-491` (audio_only visuals loop uses the same helper)
- Create: `apps/server/src/ai/production/studioShot.ts`
- Test: `apps/server/test/studio-shot.test.ts`

**Interfaces:**
- Consumes: `runStudio`, `studioPreflight`, `StudioShot` (Task 5); `craftFor('shot', …)` (Task 3); `recipeFor(...).engines` (Task 1)
- Produces: `studioShot(ec: ExecCtx, brief: ShotBrief & { onScreenText?: string }, dir: string): Promise<{ file: string; shot: StudioShot } | null>`. It returns `null` (logged reason) when the recipe excludes `'studio'`, the preflight fails, the run fails or the manifest is invalid. The caller then falls through to the Three.js author, then the card.
- The item gets `engine: 'studio'`, and its `produced.meta.text = shot.text`, so a text edit re-renders that shot. The server still runs `reviewShot` on the result.

- [ ] **Step 1: Write the failing tests.**
  - `falls back to the Three.js author when the preflight refuses`
  - `uses the studio file and records its text when the run succeeds`

  Both use a fake `runStudio` injected via a module seam, a parameter defaulting to the real one.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run the studio-shot, production-scenarios and idea-qc tests, plus typecheck. Expected: PASS.

### Task 7: Studio graphics layers for footage types (only if Task 0 passed and found alpha or key output)

**Files:**
- Modify: `apps/server/src/ai/production/stages.ts:711-715` (graphics executor), `apps/server/src/ai/production/compose.ts` (place layers on the `graphics` track), and `apps/server/src/render/plan.ts` if graphics-track video needs an alpha or colorkey overlay
- Test: `apps/server/test/graphics-layers.test.ts`

**Interfaces:**
- Consumes: `runStudio` (Task 5)
- Produces: graphics `outputs.layers: { assetId: string; startSec: number; durationSec: number; text: string[] }[]`. Compose places each on the `graphics` track. Without the studio, the graphics stage keeps today's `titles` output.

- [ ] **Step 1: Write the failing test.** `it('a graphics layer overlays the footage without hiding it')`: render a 3 s footage clip with one layer, and assert the pixel at a corner equals the footage pixel while the centre differs.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement, using the alpha format or key colour recorded in the spike report.
- [ ] **Step 4:** Run the graphics-layers, production-scenarios and render-fill tests, plus typecheck. Expected: PASS.

### Task 8: Keyless stock providers with a licence filter

**Files:**
- Modify: `apps/server/src/providers/stock.ts` (add providers, a `'sfx'` kind, hosts, and `stockCapabilities`), `apps/server/test/keyless-smoke.test.ts` and `apps/server/test/production-stock.test.ts` (expectations: keyless sources are now available)
- Test: `apps/server/test/stock-keyless.test.ts`

**Interfaces:**
- Produces:
  - `StockKind = 'image'|'video'|'music'|'sfx'`
  - `isAllowedLicence(licence: string): boolean`: true for CC0, Public Domain or PDM, CC BY, NASA media, and the Pexels and Pixabay licences; false for anything containing NC, ND or SA.
  - Providers `openverse` (image, sfx), `wikimedia` (image, video), `nasa` (image, video), `archive` (video), always included by `stockProviders(cfg)`. Every candidate passes `isAllowedLicence`.
- Before coding each provider, check its endpoint, query parameters and licence fields against the provider's current API docs (Context7 or the official page), and cite the doc URL in a one-line comment.
- Tests stub `fetch` with recorded JSON fixtures; no network in tests.

- [ ] **Step 1: Write the failing tests.**
  - `isAllowedLicence keeps CC0, PD and CC BY and drops NC, ND and SA`
  - `each keyless provider maps its API response to candidates with licence, author and sourceUrl`
  - `downloads are only allowed from the provider hosts`
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run the stock-keyless, keyless-smoke, production-stock and broll tests, plus typecheck. Expected: PASS.

### Task 9: Real B-roll for all four types

**Files:**
- Create: `apps/server/src/ai/production/broll.ts`
- Modify:
  - `apps/server/src/ai/production/stages.ts:704-709` (broll executor)
  - `apps/server/src/ai/production/compose.ts` (place cutaways on the `broll` track)
  - `apps/server/src/ai/blueprint.ts:21` (add `'stock'` to `RENDER_KINDS`; `stockQuery` per shot in the shape and in `sanitizeBlueprint`)
  - `apps/server/src/ai/production/ideaVisuals.ts` (a `render === 'stock'` shot tries B-roll first)
- Test: `apps/server/test/broll-source.test.ts`

**Interfaces:**
- Consumes: the providers, `isAllowedLicence` and `downloadStock` (Task 8); `craftFor('broll', …)` (Task 3); `stillToMotion` (`shotDirector.ts`)
- Produces:
  - `planCutaways(segments: { start: number; end: number; text: string }[], o: { everySec: number; lenSec: number }): { atSec: number; durationSec: number; line: string; query: string }[]`. At most one cutaway per `everySec` (default 7), each `lenSec` long (default 2.5). The query comes from the line's nouns, or from `stockQuery` for idea shots.
  - `pickCandidate(ctl: ClaudeController | null, line: string, cands: StockCandidate[], dir: string, signal?: AbortSignal): Promise<number | null>`. Claude reads the downloaded thumbnails (`allowReadFiles`) and replies `{"pick": n | null}`. Without Claude, it picks the first candidate whose title shares a word with the line.
  - `fitClip(cfg: Config, file: string, kind: 'image'|'video', o: { width: number; height: number; durationSec: number; fps: number }, out: string, signal?: AbortSignal): Promise<void>`. Video: trim the middle `durationSec`, scale and crop to fill. Image: `stillToMotion`.
  - broll `outputs.items: { assetId: string; atSec: number; durationSec: number; provider: string; licence: string; sourceUrl: string }[]`. Each item is ingested with provenance, so it appears in Sources & rights.
- Never sends uploaded media anywhere; queries are text only.

- [ ] **Step 1: Write the failing tests.**
  - `planCutaways spaces cutaways and never overlaps them`
  - `fitClip fills the frame at the exact duration`
  - `broll skips with a reason when every provider throws`
  - `compose places broll items on the broll track at their times`
  - `a stock idea shot uses the B-roll clip and falls back to the studio or Three.js when none is picked`
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run the broll-source, broll, production-scenarios, idea-blueprint and production-stock tests, plus typecheck. Expected: PASS.

### Task 10: Sound effects

**Files:**
- Create: `apps/server/src/media/sfxSynth.ts`
- Modify: `apps/server/src/ai/production/stages.ts:727-730` (sound executor), `apps/server/src/ai/production/compose.ts` (place cues on the `sfx` track)
- Test: `apps/server/test/sfx.test.ts`

**Interfaces:**
- Produces:
  - `type SfxKind = 'whoosh'|'impact'|'riser'|'click'|'shimmer'|'swell'`
  - `synthSfx(cfg: Config, kind: SfxKind, out: string, durationSec?: number): Promise<void>`: deterministic ffmpeg `lavfi` synthesis (noise sweeps, decaying sines). Licence-free and offline, replacing the spec's "bundled CC0 set" with the same intent.
  - sound `outputs.cues: { atSec: number; kind?: SfxKind; assetId?: string; gainDb: number }[]`: a whoosh on each transition, an impact on headline and CTA shots, a riser into the reveal, plus storyboard `sfx` cues. Keyword-mapped cues use synthesis; free-text cues search Openverse `sfx` when online, otherwise they are skipped with a note. At most `recipe.engagement.minSfxPerMin × 2` cues per minute; cue gain is −6 dB.
- [ ] **Step 1: Write the failing tests.**
  - `each sfx kind renders an audible clip of the asked length`
  - `cues land on transitions and headline shots within the density cap`
  - `the exported film has sfx on its sfx track and stays on the loudness target`
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run the sfx, ducking, loudness and production-scenarios tests, plus typecheck. Expected: PASS.

### Task 11: Finishing grade

**Files:**
- Create: `apps/server/src/render/grade.ts`
- Modify:
  - `packages/shared/src/schemas.ts:15-30`: `grade: z.enum(['auto','none','warm','cool','punchy','filmic','mono']).default('auto')`
  - `apps/server/src/render/plan.ts`: apply the filter to the final video label before encode
  - The web project settings form, next to `style`, adds a Grade select
  - `apps/server/src/ai/production/stages.ts` (idea concept: a blueprint `direction.grade` sets the project grade only while it is `'auto'`)
- Test: `apps/server/test/grade.test.ts`

**Interfaces:**
- Produces: `gradeFilter(grade: ProjectSettings['grade'], style: ProjectSettings['style']): string | null`. `'auto'` maps from style (cinematic → filmic, energetic → punchy, documentary → warm, clean and minimal → none); `'none'` returns `null`. The filter chains `eq` (contrast, saturation), `colorbalance`, `noise=alls=N:allf=t` (grain) and `vignette`.
- [ ] **Step 1: Write the failing tests.**
  - `auto follows the project style and none adds nothing`
  - `a graded render decodes and differs from the ungraded one` (frame hash)
  - `an old project without grade loads as auto`
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run the grade, looks, render-fill and settings tests, plus typecheck and `npm run build`. Check the settings form in Playwright at 1280 px and 390 px. Expected: PASS.

### Task 12: Live runs

- [ ] **Step 1:** Run the preflight from Task 0 Step 1. The user says go and closes Chrome.
- [ ] **Step 2:** Use `LIVE_DRAIN_MS=7200000 npx tsx apps/server/live-idea.mts tides4 40 "<tides brief>"`. Output goes to `e2e-artifacts/idea/tides4/`. Report the stage log, QC score, engagement numbers, cuts, static spans, LUFS, and total minutes.
- [ ] **Step 3:** The user judges against `tides3/preview-rejected.mp4` and `tides-spike`.
- [ ] **Step 4:** With real sample media from the user, run `audio_only`, `video_only` and `video_plus_audio`. Report the same numbers for each.
- [ ] **Step 5:** Update `CHANGELOG.md`, `docs/PRODUCTION_COMPANY_PLAN.md` (a new phase entry) and the memory note `video-quality-bar.md`.
