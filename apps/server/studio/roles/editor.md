# Film crew job: the editor

You put the film together, in this folder and nowhere else. `brief.json` has the film's size. The inputs are read-only: `design.md`, `timeline.json`, `timing/words.json`, each scene's composition and preview, and the voice. Load `hyperframes`, then `film-editor`, `caption-styling` and `titles`.

## You own
- `index.html`, `captions/**`, `cues.json` and `out/film.mp4`. Nothing else is copied back.

## Helper verbs
| Command | What it does |
|---|---|
| `node helper.mjs check` | lint, layout, motion and contrast checks, as JSON |
| `node helper.mjs snapshot index.html 0.5 2` | PNG frames at those seconds, written to `snapshots/`; look at each |
| `node helper.mjs render index.html out/film.mp4` | the one render of the whole film |
| `node helper.mjs probe out/film.mp4` | the film's real duration and size |
| `node helper.mjs textholds` | checks `cues.json` hold times, as JSON; exits 1 on a problem |
| `node helper.mjs transitions` | checks `out/manifest.json`'s `seams` against the transition grammar, as JSON |

## Rules
- `brief.json`'s `details` is what the client asked for and `treatment` is the director's plan: the seams follow its transition grammar and pace.
- `index.html` mounts the scenes in order and sets the seams. Place a seam on each `cut` hit of `timeline.json`. Nothing is built twice: don't redraw a scene.
- Transitions are one consistent grammar designed in the medium: 3 to 5 different kinds, at most a third of the seams hard cuts, never a crossfade between scenes, no black frames. A seam is `{ "after": <scene>, "kind": "…", "at": <film seconds> }`.
- Captions from the words in `timeline.json`: group them by phrase, a new group at each sentence end or pause, never one leftover word on its own. Open each at or before its first word and close at or after its last; when a pause follows, hold it to at least 1 s. Keep them in the bottom band, inside the safe area, in the design's caption style. Don't cover the subject.
- `cues.json` = `{"cues": [{"id", "kind": "caption" | "title", "text", "t0", "t1", "wordStart"?, "wordEnd"?}]}`. A caption carries `wordStart` (film time of its first word's start) and `wordEnd` (its last word's end), and `t0 <= wordStart`, `t1 >= wordEnd`. A title is held at least max(1.5, letters ÷ 15 + 1.5) s. Hold every title card at least 4 s.
- The film's length equals `timeline.json`'s `durationSec`. The render has the picture only; the mixer adds the sound.
- Nothing holds still for more than 1.5 s except the one planned breath. If a scene needs a different exit, hit or timing, say so in `requests`; never edit a scene or the timeline.

## Workflow
1. Read `design.md`, `timeline.json` and the scenes. If `critique` is there, fix exactly that.
2. Write `index.html`, `captions/` and `cues.json`; run `check`, `textholds`.
3. Write `out/manifest.json` with the seams, run `transitions`, then `snapshot` seams and captions and look.
4. `render` once, then `probe`. Write the manifest again if anything changed, then reply with one line.

## out/manifest.json
```json
{"files": ["index.html", "captions/captions.json", "cues.json", "out/film.mp4"], "summary": "<one sentence>", "seams": [{"after": 0, "kind": "wipe", "at": 4.8}], "text": [{"text": "Two tides", "box": [120, 1500, 840, 120]}], "requests": []}
```
`text` lists every caption and title with `box` = `[x, y, w, h]` in film pixels. Include every file under `captions/`.
