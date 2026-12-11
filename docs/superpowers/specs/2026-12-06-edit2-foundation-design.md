# EDIT2 production foundation

Status: **DRAFT for approval.** Written 2026-12-06. Companion: `2026-12-06-edit2-capability-map.md` (what to use, what is parked).

## 1. Intent

EDIT2 is a video production company in a box. A person brings an idea, an audio file, footage, or footage plus clean audio. They approve each stage, and get a finished, editable video. The goal is seven creation types; today there are four: `idea_only`, `audio_only`, `video_only`, `video_plus_audio`. The other three are not defined yet.

The output must hold a short-attention audience: a hook in the first 3 seconds, varied pace, constant purposeful motion, colour and texture, sound design, and B-roll the app finds itself. Today it does not. The first idea video was judged a "2015 beginner edit", and the second was rejected by QC.

**Why it falls short (diagnosed 2026-12-05):**
- The app starts Claude with skills, settings and MCP off: `--disable-slash-commands`, `--setting-sources ''` and `--strict-mcp-config` in `claude/controller.ts`.
- It asks Claude to write each shot blind, in one reply.
- Its prompts ask for slow, restrained shots.
- The idea path never searches stock, adds no sound effects, no grade, no texture.
- The reviewer sees 3 still frames per shot.

The user has collected the craft as skills on this machine (`C:\Users\GOD\.agents\skills`), but nothing reaches the app.

## 2. Goals, non-goals, anti-goals

**Goals**
- One shared foundation all four types use: craft knowledge, a tool-using studio worker, media sourcing, a finishing look, and engagement QC.
- Adding a type later means adding one recipe and only the stage work that is new to it.
- Prove it on `idea_only` first, then carry it to the other three.

**Non-goals**
- Defining or building the three future types.
- GPU or paid generative video, paid voices, deployment, SaaS.
- Rewriting the timeline, editor, or job engine.
- Blender.

**Anti-goals** (failure even if it "works")
- A video that renders but is static, slow or silent of texture.
- A placeholder presented as finished work.
- Losing stage approvals or the ability to edit the result in the timeline.
- Spending paid credits, signing in to services, or uploading the person's media without asking.
- A worker that can read or change files outside its job folder.

## 3. Constraints

- Windows laptop, 4 cores, 16 GB RAM, often only 1 to 2 GB free; integrated GPU only.
- Claude runs through the signed-in CLI (subscription, no API key). `--bare` is unusable because it requires an API key.
- Claude CLI 2.1.337 offers `--setting-sources user,project,local`, `--tools`, `--allowedTools`, `--disallowedTools`, `--permission-mode`, `--add-dir`, `--strict-mcp-config`.
- Node 22, FFmpeg, Piper and Chromium are present. HyperFrames 0.8.193 is in the npx cache; the installed skills reference 0.9.19.
- EDIT2's isolation guard (`isolation.ts`) stops it touching the sibling projects EDIT and EDIT1. OpenMontage is not covered; EDIT2 stays self-contained by choice (§5.4).
- Each Claude call uses the person's Claude limit; tool-using runs use much more than single replies.

## 4. Approaches

| Option | What happens | Trade-off |
|---|---|---|
| A. Rules only | Short craft rules added to today's prompts | Cheap and safe; shots still written blind |
| B. One agent makes the whole video | A tool-using Claude runs OpenMontage or HyperFrames end to end | Highest ceiling; loses stage approvals, editability, control |
| **C. By stage (chosen)** | Rules everywhere; a tool-using worker only where pixels are made; plain code for sourcing, finishing, QC | More wiring; keeps the editor, approvals and honest checks |

C was recommended on 2026-12-05. The person handed over the "how" on 2026-12-06 ("think the vision, then create the foundation"), so C is the builder's call on record.

## 5. Design

Six parts. Parts 1 and 2 shape every stage, 3 makes pictures, and 4 to 6 are shared by all four types.

### 5.1 Recipes: one place that defines each creation type

A recipe holds, per type:
- the stage order;
- which stages apply, and why not;
- which craft packs each stage uses;
- which visual engines are allowed;
- the engagement bar (thresholds for part 5.6).

This replaces `ORDER` and the `applies()` switch in `ai/production/stages.ts`. A new type is a new recipe.

The first move is behaviour-preserving: the existing four-scenario e2e test must pass unchanged. Executors may keep their own scenario branches; moving them is not required.

### 5.2 Craft packs: the skills, as rules every prompt carries

Short markdown rule sets live in the repo (`apps/server/craft/`). Each is derived from named device skills and carries a provenance header: source skill, file hash, date.

| Pack | Derived from |
|---|---|
| story-and-hook | `hyperframes-creative` (story-spine, beat-direction, prompt-expansion), `edit2-autonomous-video-production` |
| pacing-and-edit | `hyperframes-creative` (beat-direction), `general-video`, Lemo `DIRECTOR.md` §7 (rhythm) |
| motion | `hyperframes-animation` (rules and blueprint indexes), `motion-graphics`, `hyperframes-keyframes` |
| type-and-captions | `hyperframes-creative` (typography), registry caption styles |
| sound | `hyperframes-audio`, `media-use` (free sources only), Lemo `DIRECTOR.md` §6 |
| colour-and-texture | `media-use` (media-treatments), `ffmpeg-skill` |
| broll | `edit2-autonomous-video-production`, `general-video` |
| qc-bar | `edit2-autonomous-video-production` checklist, Lemo `DIRECTOR.md` §11 |

`craftFor(stage, recipe)` returns the text a stage appends to its prompt: concept, blueprint, script, storyboard, rough cut and reviewers, for all four types.

The packs are in the repo, not read from the device at runtime, so runs are reproducible and testable. A test checks each pack has provenance and stays under a size cap. The prompts' "slow, restrained" wording is replaced by the packs.

### 5.3 Studio worker: a tool-using Claude, confined to one job folder

`claude/studio.ts` runs Claude Code in a fresh folder under the project's tmp directory. The folder holds:
- `brief.json` (the shot or scene list, art direction, timings, text zones);
- the assets it may use;
- the chosen skills, copied into `.claude/skills/` (from the capability map's first-priority list: `hyperframes-core`, `-animation`, `-keyframes`, `-registry`, `-cli`, `motion-graphics`, adapted `media-use`);
- `.claude/settings.json` with its permissions.

**No general shell.** The worker may read and write files in its folder, and run one server-provided helper with fixed verbs: check, snapshot (frames to look at), render, add (a registry block), probe. The helper refuses any path outside the job folder. Composition code the worker writes runs only inside headless Chromium during render.

Command line: `claude -p --setting-sources project --strict-mcp-config`, file tools plus Bash limited to the helper, with a timeout and a turn limit. It is non-interactive: a denied command fails, it never waits. The spike must show that reads and writes outside the folder are refused.

**Where things come from.** The chosen skills are vendored into the repo (`apps/server/studio/skills/`), each with its source path, hash and date, and refreshed by a script when the person updates their skills. HyperFrames becomes a pinned server dependency, at the version the spike validates; renders then work offline, and only `add` needs the network.

**Contract.** The worker writes `out/*.mp4` and `out/manifest.json` (per shot: file, duration, what it shows, blocks used, licences). The server checks everything with ffprobe and its own checks, and trusts nothing the worker says.

**Use by type.**

| Type | What the worker makes |
|---|---|
| `idea_only` | every shot |
| `audio_only` | shots over the narration or music |
| `video_only`, `video_plus_audio` | titles, overlays, callouts and animated captions, as transparent or keyed layers |

**Fallback chain:** studio worker → today's Three.js author → labelled card.

**Guards**
- One studio run at a time.
- A memory preflight refuses to start below a free-RAM floor and says so.
- HyperFrames usage beacons are not run.
- No HeyGen sign-in; `media-use` is adapted to free and offline sources only.
- Registry `add` and stock downloads need the network; nothing the person uploaded leaves the machine.

### 5.4 Media sourcing: B-roll and sound effects for all types

Extend `providers/stock.ts`. It already has signed references, SSRF-hardened downloads and licence tracking.

- **Keyless sources:** Openverse (images, audio), Wikimedia Commons, NASA, Archive.org (video).
- **With a free key:** Pexels, Pixabay.

They are ported to TypeScript rather than called from OpenMontage (a Python project with its own environment), so EDIT2 runs on its own.

The `broll` stage becomes real:
1. a query per scene, from the storyboard or the transcript;
2. candidates fetched;
3. Claude ranks the candidates against the line, using thumbnails;
4. ffmpeg trims and reframes the pick;
5. it is placed on the B-roll track, with licence and attribution in Sources & rights.

Sound effects come from Openverse audio plus a small bundled CC0 set, timed by the `sound` stage from the storyboard's `sfx` cues and the cut points.

### 5.5 Finishing look: colour and texture for all types

A `look` on the project:
- a grade (contrast, saturation, colour balance, curves);
- grain;
- vignette;
- optional letterbox.

The concept stage picks it from the art direction (idea and audio), or from the footage (video types). The render plan applies it as an FFmpeg filter, and the editor can change it.

The timeline schema gains an optional field, so old projects are unchanged.

### 5.6 Engagement QC: measured on the render, for all types

`qc/engagement.ts` measures the real output:
- cuts per 10 seconds;
- longest static span;
- motion in the first 3 seconds;
- share of time with text on screen;
- silence gaps;
- sound-effect density;
- loudness on the **mastered** audio.

Today previews skip mastering (`render/render.ts:119`) and QC judges the preview: a bug to fix first.

Thresholds come from the recipe (a reel differs from a documentary). Misses become hard rejects or reviewer input. This generalises the hard-reject logic in `ideaQc.ts` to all four types. The reviewer sees a contact sheet plus motion strips, not 3 stills.

## 6. How the four types use the foundation

| Part | Idea | Audio only | Video only | Audio + video |
|---|---|---|---|---|
| Craft packs | blueprint, script, shots | concept from transcript | concept or edit from speech | rough-cut hook and pacing |
| Studio worker | all shots | shots | graphics layers | graphics layers |
| B-roll | mixed with motion shots | mixed with motion shots | cutaways | cutaways |
| Sound effects | yes | yes | yes | yes |
| Look | from art direction | from art direction | from footage | from footage |
| Engagement QC | yes | yes | yes | yes |

## 7. Order of work

Each step ends verified: tests, typecheck, and a look at the output.

0. **Spike (throwaway).**
   - Verify HyperFrames renders offline at the cached version.
   - Verify a project-scoped worker loads its skills and is confined to its folder.
   - Make the tides brief with it, and compare with `e2e-artifacts/idea/tides3/preview-rejected.mp4`.
   - **Gate:** if the worker does not clearly beat it, drop 5.3 and continue with rules plus the Three.js path.
1. Recipes (behaviour-preserving) and the loudness-on-preview fix.
2. Craft packs, wired into all four types' prompts.
3. Engagement QC for all four types.
4. Studio worker as the visual engine for `idea_only`, then `audio_only`, then the graphics layers.
5. Media sourcing: B-roll and sound effects.
6. Finishing look.
7. Live test `idea_only` end to end, then the other three.

## 8. Decisions after the builder review (builder's calls, open to correction)

- **Spike gate.** The person watches the spike film and `preview-rejected.mp4` side by side and decides. Engagement numbers (measured by a throwaway script) are shown alongside, as evidence, not as the verdict. If the gate fails, the video types' graphics layers keep today's timeline titles and captions.
- **Editability.** The worker renders the picture plus any text that is part of the motion (kinetic type, callouts). The manifest records that text per shot, and editing it re-renders that one shot (minutes). Captions, subtitles and lower thirds stay timeline text, editable instantly, as today.
- **One worker run per shot.** This matches per-shot regeneration (`regenerateSceneVisual`) and the fallback chain, bounds RAM, and stops one bad shot sinking the rest. A shared art-direction file in every run keeps the look consistent. Cost: more Claude runs per film.
- **Confinement.** Permission rules are not a sandbox, so the worker gets no general shell (§5.3). A real OS boundary (separate Windows user, job object) is not built now; revisit before anyone else's media or prompts reach the worker.
- **On a failed engagement check.** Mechanical problems are fixed automatically once: re-master the loudness, re-render a frozen or failed shot. Creative misses go to the person at the QC approval, with the measured numbers, as today. There are no unlimited loops.
- **Licences.** Built for the person's own use and client work. Sourced assets are limited to public domain, CC0 and CC BY, with attribution recorded in Sources & rights; non-commercial licences are skipped. Vendored skills keep their licence files. Review everything before EDIT2 itself is sold or shared.
- **Live runs.** Each live run starts only when the person says go, after closing heavy apps. Expect about one at the spike, then one per type at step 7.

## 9. Left to the builder

- File and module names.
- Exact thresholds, the RAM floor, timeouts.
- The rule text in each pack.
- The B-roll ranking method.
- How far to move scenario branches out of executors.
- Which model the worker uses (compare in the spike).

## 10. Not verified yet

- HyperFrames has not been run here.
- Project-scoped skill loading and confinement under `-p` are untested.
- Keyless stock APIs not called.
- Skill and asset licences not reviewed for use beyond personal work.
