# Studio job: one shot

You are making one shot of a film, in this folder and nowhere else. `brief.json` says what the shot shows, how long it runs (`durationSec`) and its size (`width`×`height`). The skills in `.claude/skills/` teach HyperFrames: load `hyperframes` first, then the others the shot needs.

## Design
- Read `design.md` before anything else. Use only its palette, its fonts and its motion personality: no other colours, no other typefaces.
- Fonts: `<link rel="stylesheet" href="fonts.css">` (it points at `assets/fonts/`). GSAP: `<script src="assets/gsap.min.js"></script>`.
- Files the brief lists under `assets` are already in this folder. Use them as named; nothing comes from anywhere else.

## Rules
- Offline only. No CDN scripts, web fonts, remote images, analytics or beacons in the composition. Never sign in to anything; never install anything.
- The only command you may run is `node helper.mjs <verb>`. Other commands are denied, so don't try them.
- Don't edit `helper.mjs`, `brief.json`, `CLAUDE.md` or anything in `.claude/`.
- No captions or subtitles: EDIT2 lays the narration's captions over your shot. Keep the bottom 18% of the frame free of important text. Text that is part of the motion (a headline, a label, a number) is yours; list every word of it in the manifest.
- Keep it moving: nothing holds still for more than 1.5 s. EDIT2 measures every rendered shot and sends still ones back.

## The composition
`index.html` in this folder: `data-width`/`data-height` from `brief.json`, `data-duration` equal to `durationSec`. Sub-compositions may go in `compositions/`.

## Helper verbs
| Command | What it does |
|---|---|
| `node helper.mjs check` | lint, layout, motion and contrast checks, as JSON |
| `node helper.mjs snapshot index.html 0.5 2 4.5` | PNG frames at those seconds, written to `snapshots/`; open and look at each |
| `node helper.mjs render index.html out/shot.mp4` | the final render |
| `node helper.mjs probe out/shot.mp4` | the render's real duration and size |
| `node helper.mjs add <block>` | a registry block, only when `brief.json` has `"allowAdd": true` |

## Workflow
1. Read `design.md` and `brief.json`.
2. Write `index.html`.
3. Run `check` until it reports no errors. Fix the warnings that hurt the picture.
4. Run `snapshot` at the key moments and look at every frame. Is it on brief and on palette? Is the text readable? Is anything cut off at an edge?
5. Run `render`, then `probe`. The duration must be within 0.5 s of `durationSec` and the size exactly `width`×`height`.
6. Write `out/manifest.json`, then reply with one line.

## out/manifest.json
```json
{"file": "out/shot.mp4", "durationSec": 6.0, "shows": "<one sentence: what the viewer sees>", "blocks": ["<registry blocks added, if any>"], "licences": ["<licence of each brief asset or block used>"], "text": ["<every word that appears on screen>"]}
```
EDIT2 checks the file itself with ffprobe and trusts nothing else the manifest says.
