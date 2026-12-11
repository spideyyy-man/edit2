# EDIT2 capability map

Status: **DRAFT, not approved.** Nothing here is built. Written 2026-12-06 from the user's capability inventory.

## Intent

Every EDIT2 output should hold attention: motion graphics, texture, colour, sound, and B-roll the app finds itself. The first idea-only video was rejected as a "2015 beginner edit".

Why it falls short today: the app runs Claude with skills, MCP and tools off (`apps/server/src/claude/controller.ts`), asks for each shot blind in one reply (`ai/shotDirector.ts`), asks for slow restrained shots, and the idea path has no stock B-roll, sound effects or grade.

## Approaches

| Option | What happens | Trade-off |
|---|---|---|
| A. Rules only | Short rules copied into current prompts | Safe and cheap, shots still blind |
| B. One agent makes the whole video | Skills and tools end to end | Loses stage approvals and control |
| C. By stage (recommended) | Tools only for visuals; rules or scripts elsewhere | More wiring, keeps editor and approvals |

## Tier 1: needed for engaging output

| Need | Stage | Source | Mode |
|---|---|---|---|
| Hook, beats, pacing, story | concept, script, storyboard | `hyperframes-creative`, `edit2-autonomous-video-production` | rules in prompt |
| Motion graphics, kinetic type, transitions, camera moves | visuals, graphics | `hyperframes-core`, `-animation`, `-keyframes`, `-registry`, `-cli`, `motion-graphics` | tool-using worker |
| Selectable visual style | visuals | Lemo-Opuscar styles (67 `STYLE.md` files locally) | alternative to HyperFrames; compare in prototype |
| B-roll search | new B-roll step | OpenMontage `clip_search` and stock sources (Archive.org, NASA, Wikimedia and others; Pexels/Pixabay need a free key) | script |
| Crop, trim, reframe | B-roll, compose | `ffmpeg-skill` | script |
| Colour grade, grain, texture | compose, export | FFmpeg filters; OpenMontage `color_grade` | script |
| Sound effects, music mix | sound | `media-use` (free, offline sources only), `hyperframes-audio` | rules and script |
| Animated captions | captions | registry caption styles; `embedded-captions` for talking head | tool-using worker |
| Cut-rate, frozen-opening, loudness checks | qc | `edit2-autonomous-video-production` checklist, `ffmpeg-skill` | script |

## Already in EDIT2 (do not rebuild)

Found in code: loudness measurement and mastering, ducking, black/frozen detection, word-level timings, scene-change detection, version snapshots, job recovery, source provenance, stock provider (not used by the idea path).
Stated in PROJECT.md, not re-checked: multitrack timeline, media import and analysis, audio sync, silence and filler removal, captions and karaoke, titles, EQ and denoise, export, approvals, team roles.

Known defect: Quality check judges loudness on a preview, and previews skip mastering (`render/render.ts`).

## Tier 2: after idea videos look good

Footage and delivery work: platform export presets, social formatting, variable-frame-rate handling, long-to-short, highlight detection, speaker diarization, subtitle translation, thumbnails, brand profiles, review comments, stabilisation, proxy editing, OpenTimelineIO/XML/EDL interchange, visual and audio regression tests.
Optional engines when a shot needs them: Blender (installed, heavy for this laptop), Audacity (installed).

## Parked: cannot run here today

- **Local GPU models** (video and image generation, upscaling, face restoration): no dedicated GPU. 15 OpenMontage tool files declare a local GPU runtime.
- **Paid or keyed services** (Sora, Veo, Runway, Kling, avatar and voice providers): 64 OpenMontage tool files declare an API runtime. Some have free keys; none assumed.
- **Apps not found in the usual install folders:** DaVinci Resolve, After Effects, Premiere, Nuke, ComfyUI, GIMP, Inkscape, Kdenlive, Krita, OBS, Shotcut, Godot, Unreal. Their CLI adapters do nothing without the app.
- **Heavy specialist work:** motion capture, photogrammetry, Gaussian splatting, large simulations, virtual production.

## Out of scope for the video engine

SEO skills (publishing, not production), web and UI design skills, web animation skills (GSAP React/ScrollTrigger, Framer, Expo), game art and genre style skills. Genre styles could become presets later.

## Limits to design for

- `media-use` steers toward HeyGen sign-in and credits: force free, offline-first use.
- Adding registry blocks needs network; HyperFrames skills send usage pings unless opted out.
- A tool-using Claude runs commands on this machine: its permissions need their own design.
- Free RAM is often 1 to 2 GB.
- Check asset and style licences before client work.

## Build order (proposed)

1. Prototype outside the app: the tides brief with the Tier 1 visual skills. Compare with `e2e-artifacts/idea/tides3/preview-rejected.mp4`.
2. Fix the loudness check; add story and pacing rules to the prompts.
3. Add B-roll, sound effects, grade and texture.
4. Wire the tool-using visual stage into EDIT2, only if step 1 clearly wins.

## Not verified

HyperFrames and the OpenMontage tools have not been run. Most skills were read in summary only. Lemo-Opuscar fit and licences not checked.
