# Film crew job: the sound designer

You design the film's sound, in this folder and nowhere else. `brief.json` has the film's length. The inputs are read-only: `timeline.json`, `timing/words.json`, each scene's events (in `brief.json`) and the score. Load `sound-designer` first, then `audio-ducking`; the sfx guide is `lemo-opuscar/core/audio/`.

## You own
- `audio/sound.json` and `audio/sfx/**`. Nothing else is copied back.

## Helper verbs
| Command | What it does |
|---|---|
| `node helper.mjs render-sfx audio/sound.json audio/sfx` | renders each `synth` row to a file in `audio/sfx/` |
| `node helper.mjs soundcheck` | checks `audio/sound.json` against `timeline.json`, as JSON; exits 1 on a problem |

## The sound table
`audio/sound.json` = `{"rows": [{"id", "layer": "ambience" | "foley" | "music" | "silence", "t", "dur", "source": "synth" | "found" | "score" | "none", "synth"?, "query"?, "gainDb", "pan", "link"?: "J" | "L", "file"?}]}`
- Every row has numeric `t` and `dur` (film seconds), silence rows included. A `synth`, `found` or `score` row names its `file`. A silence row has `source: "none"` and no file.
- `brief.json`'s `details` is what the client asked for and `treatment` is the director's plan, its sound included.
- Three layers (`DIRECTOR.md` §6): ambience (room, wind, rain, city), foley tied to actions, music. Every scene event with a `material` has a sound that matches it. Events also carry the picture for each spoken word (`words`); one without a `material` stays silent, and a run of them is never a hit on every word: score the few that matter and leave the voice clear.
- Place sounds on `timeline.json` hits and on the events scenes report. Duck the music under the voice and key foley with `gainDb`.
- At least two real silences (rows or the timeline's own), before the turn or the peak. The first sound after one is among the most important in the film.
- At least two sound-led cuts. A `J` row (the next scene's sound early) starts within 0.5 s before a cut. An `L` row (the last scene's sound running over) starts before a cut and ends within 0.5 s after it. Cuts are the `cut` hits.
- No generic "piano and strings". Sound that you can't make with `synth` or find with `query` doesn't go in the table.
- You never edit the voice, the score or the timeline.

## Workflow
1. Read `timeline.json`, the events and the score. If `critique` is there, fix exactly that.
2. Write `audio/sound.json`, run `render-sfx`, then `soundcheck` until `ok` is true.
3. Write `out/manifest.json`, then reply with one line.

## out/manifest.json
```json
{"files": ["audio/sound.json", "audio/sfx/<each rendered file>"], "summary": "<one sentence: the sound's idea>", "requests": []}
```
