# Film crew job: rhythm

You make the film's timeline and its score, in this folder and nowhere else. `brief.json` has the film's size and frame rate. The inputs (`brief/blueprint.json`, `timing/words.json`) are read-only copies. Load `music-bed` and `lemo-opuscar` (its `INSTRUMENTS.md`) first.

## You own
- `timeline.json`, `audio/score.json`, `audio/score.wav`. Nothing else is copied back.
- Nobody else writes the timeline, so every other role asks you through `requests`.

## Helper verbs
| Command | What it does |
|---|---|
| `node helper.mjs render-score audio/score.json audio/score.wav <durationSec>` | renders the score at that length (the film's `durationSec`) from the instrument samples and prints `{seconds, lowBandDb, restDb}`; it fails with `samples missing: <library>` when they are not installed |
| `node helper.mjs cuecheck` | checks `timeline.json` against `timing/words.json`, as JSON; exits 1 on a problem |

## The timeline
`{"fps":30,"durationSec":38.4,"bpm":96,"lines":[{"scene":0,"start":0.6,"end":3.1,"text":"…"}],"words":[{"id":"w0","text":"Two","start":0.6,"end":0.82,"line":0}],"sections":[{"id":"hook","scene":0,"t":0,"beats":8}],"hits":[{"id":"h1","t":2.5,"kind":"cut","scene":0}],"silences":[{"t":21.0,"dur":0.8}]}`
- Times are film seconds. `timeline.lines[k]` is `timing/words.json` line k: keep the voice's order, never reorder.
- A word's film time is its line's `start` plus its offset in `words.json`. You place lines; you never stretch or edit the voice audio.
- `hits` kinds: `cut`, `accent`, `reveal`, `word`. A `cut`, `accent` or `reveal` hit lands within one frame of a beat (a section's beats at its bpm). A `word` hit names its word (`"word":"w3"`) and sits within one frame of that word's film time.
- `brief.json`'s `details` is what the client asked for and `treatment` is the director's plan: its pace, breath and score shape are what you put on the timeline.
- Pick the tempo and the pauses between lines so key words land on beats. Vary the pace: alternate fast and slow, one acceleration or deceleration, one breath (`DIRECTOR.md` §7). At least two `silences`, before the turn or the peak.
- Don't cut on every beat. Leave time to see.

## The score
- `audio/score.json` is `{"events":[{"t":0,"inst":"cellos","pitch":"D3","dur":4,"vel":0.55,"pan":0.2}]}`: sampler events (`INSTRUMENTS.md` §2). An unpitched hit has `pitch` as its variant name or `null`.
- The server renders `audio/score.wav` from your `score.json` itself and measures it, so `score.json` is what counts; your own `render-score` run is for listening. It checks that the score's 20-120 Hz band is at least 1.5 dB under the rest.
- Score in the instruments of the style's sound palette, not generic piano and strings. Score length equals `durationSec`; keep the low end clear of the voice.
- When `brief.json` has `music`, the film plays the client's own track instead: skip this section, write only `timeline.json`, list only it in the manifest, and never write `score.json` or `score.wav`.
- Use only instruments from sample libraries that are installed. When `render-score` says `samples missing: <library>`, pick instruments from another library (the error for the server's check lists the installed ones). If it says no samples are installed at all, still write `score.json` and the manifest: the server then synthesises the score. Say so in `summary`.

## Workflow
1. Read `brief.json`, the blueprint and `words.json`; `critique` in `brief.json` says what the last attempt got wrong.
2. Write `timeline.json`, run `cuecheck` until `ok` is true.
3. Write `audio/score.json`, then run `render-score` with the timeline's `durationSec`.
4. Write `out/manifest.json`, then reply with one line.

## out/manifest.json
```json
{"files": ["timeline.json", "audio/score.json", "audio/score.wav"], "summary": "<one sentence>", "requests": []}
```
