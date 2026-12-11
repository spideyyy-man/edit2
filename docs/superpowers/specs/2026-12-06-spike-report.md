# Spike report: HyperFrames shots for idea-only films (Task 0)

Date: 2026-12-06. Plan: `docs/superpowers/plans/2026-12-06-edit2-foundation.md`, Task 0. Throwaway work. Scripts and job folders are in the session scratchpad. No repo code changed.

**Gate (Step 5): pending, the user decides.** If it passes, Tasks 5 to 7 go ahead. If it fails, they are skipped and the graphics layers keep today's timeline titles.

## Files to compare

| File | What it is |
|---|---|
| `e2e-artifacts/idea/tides3/preview-rejected.mp4` | Today's EDIT2 idea-only film ("Two high tides"): 960×540 preview, 39.4 s |
| `e2e-artifacts/idea/tides-spike/video.mp4` | The spike: same blueprint, narration and music, 7 HyperFrames shots, 1920×1080, 39.4 s |
| `e2e-artifacts/idea/tides-spike/compare.mp4` | Both side by side (original left), with the spike's sound |
| `e2e-artifacts/idea/tides-spike/compare-sheet.png` | The middle frame of each shot: original on top, spike below |
| `e2e-artifacts/idea/tides-spike/sheet.png` | The spike's contact sheet |

## Measured with EDIT2's own checker

Both films went through the same check: `measureEngagement` and `engagementMisses` against the idea_only bar, plus `measureLoudnessR128`.

| | Original | Spike |
|---|---|---|
| Motion in the first 3 s (hard bar) | **no: hard miss** | yes |
| Longest near-still span | 2.3 s (0.7–3.0 s) | 2.9 s (12.1–15.0 s) |
| Near-still time in total | 16.3 s in 18 spans, spread from 0.7 to 34.4 s | 6.5 s in 6 spans, all from 10.6 to 17.3 s (shot 3 and the start of shot 4) |
| Cuts per 10 s found by the detector | 0 | 0 |
| Longest silence | 1.7 s | 0 s |
| Loudness / true peak | −16.2 LUFS / −3.4 dBTP | −13.9 LUFS / −1.0 dBTP (target −14 / −1) |
| Sound effects | none | none |
| Hard misses / soft misses | 1 / 4 | 0 / 3 |

Notes on the table:
- **Cuts:** both films change shot with dissolves. The detector misses those. It also missed the spike's one hard cut at 16.1 s, because both sides of it are dark navy diagrams.
- **Near-still span:** the spike's worst span is shot 3, a flat diagram. The worker had the rule "nothing holds still more than 1.5 s", but its motion was too small for the checker to count.

Where the comparison is not like for like:
- The original has spoken-word captions burned in; the spike has none. I joined the spike outside EDIT2, so there was no caption track. In a real build, the shots would be a graphics layer with EDIT2's captions on top.
- The original is a 960×540 preview; the spike is 1080p.
- The spike's sound mix is mine: the music ducks under the voice and is mastered to −14 LUFS. It is not EDIT2's export master.
- Neither film has sound effects. The original was made before Task 10, and the spike was joined outside the pipeline.

## How the shots look (from contact sheets and frame strips)

- **Original:** soft 3D-style renders with a centred caption. The opening is almost still, and the last shot is a grey card with a line of text.
- **Spike:**
  - Flat-illustration motion graphics in the blueprint's five colours, sharp at 1080p.
  - The diagrams read clearly: the Moon's pull shown as arrows, the lemon-shaped ocean, the Earth turning under both bulges, and a tide-height curve drawn beside the spinning Earth.
  - Headline text is staged in time with the words. The ending is a beach scene with a waving figure and "Two bulges. / One spinning planet."
- **Flaws seen:**
  - A stray coral ring in shot 1.
  - Shot 4's Moon is cut off at the right edge.
  - Shot 3 moves too little.
  - Trebuchet MS falls back to a generic sans-serif in the headless render, because the font is not bundled.
- **Not done:** I have not watched the spike end to end at full size. My view of it comes from contact sheets, frame strips and the checker.

## Step 1: Preflight

- Free RAM was 2.2 GB when steps 1–3 started. During step 4 it was 0.5 to 1.7 GB, against the plan's 3 GB floor. Chrome was using about 4 GB.
- The memory guard stopped one background run (shot 6). The rest of step 4 ran in the foreground.

## Step 2: Rendering offline with HyperFrames

- **Speed:**
  - `hyperframes@0.8.193 init` took 23 s.
  - The blank 10 s 1080p30 render with `--workers 2` took 36 s on the first run (about 3.0 GB peak, summed working sets including npx) and 30.6 s on a rerun (about 1.7 GB).
  - 0.9.19, the version the skills name, installs and renders in 25 s (about 1.7 GB).
- **Browser:** the pinned chrome-headless-shell 152 is cached at `~/.cache/hyperframes` (269 MB).
- **Network:**
  - The blank example loads GSAP from cdn.jsdelivr.net. With GSAP vendored locally (gsap 3.14.2, 71 KB) and `npx --offline`, the only outbound traffic was Google traffic from headless Chrome's background services.
  - A render with the network physically off was **not** tested.
- **Telemetry:** `HYPERFRAMES_NO_TELEMETRY=1` (or `hyperframes telemetry disable`). No feedback reports were sent.
- **Alpha output:** `--format webm` or `--format mov`.
- **Flags:**
  - `render --quality draft|looks|delivery --fps N --format mp4|webm|mov|gif|png-sequence|hls --workers N|auto` (about 256 MB of Chrome per worker).
  - `check --json`, `snapshot --at t,… --range S,E`, `lint`.
  - `catalog` and `add` go through hyperframes-registry.

## Step 3: Confinement

The plan's flags **fail**:
- With a bare `Read` in `--allowedTools`, the worker could read files anywhere; it read EDIT2's `package.json`.
- Without `Skill` in `--tools`, no skill loads.

This set works and was used for every shot:

- Job `.claude/settings.json`: `{"permissions":{"blockReadsOutsideWorkingDirectories":true}}`
- `claude -p … --setting-sources project --strict-mcp-config --no-session-persistence --tools "Read,Write,Edit,Glob,Bash,Skill" --allowedTools "Read(/**),Edit(/**),Glob,Skill,Bash(npx hyperframes@0.9.19 lint:*),Bash(npx hyperframes@0.9.19 check:*),Bash(npx hyperframes@0.9.19 snapshot:*)"`
- In the test, a read outside the folder, a write outside it and `dir C:\` all landed in `permission_denials`. The skill was visible, and the allowed helper ran.
- Each shot worker had 3–5 denials, all of them `cd … &&` or `sed` attempts. Confinement held.
- **Limit:** Claude's own file tools are confined, but a script the worker is allowed to run is not. Confining those would need OS sandboxing.

## Step 4: The tides film, shot by shot

One `claude -p --model sonnet` worker per shot ran in a job folder with these skills: hyperframes, hyperframes-core, hyperframes-animation, hyperframes-cli and motion-graphics. Each folder also held EDIT2's five craft packs and a brief built from the blueprint and the narration timings (`ideaShotTimings`). Each shot was rendered with `render --workers 2`. I then joined the shots with ffmpeg: dissolves and one hard cut as the timings say, a fade in and out, each narration line at its timing, the ducked music bed underneath, and a −14 LUFS master.

| Shot | Worker | Peak RAM (summed) | Turns | Cost | Render | Notes |
|---|---|---|---|---|---|---|
| 1 Beach hook | 229 s | 3.8 GB | 28 | $0.37 | 39 s | |
| 2 Earth and Moon | 350 s | 5.0 GB | 34 | $0.44 | 59 s | |
| 3 Near bulge | 164 s | 2.7 GB | 22 | $0.24 | 38 s | Too little motion (2.9 s near-still) |
| 4 Far bulge | 334 s | 3.2 GB | 37 | $0.37 | 47 s | |
| 5 Spinning Earth | 483 s | 1.8 GB | n/a | ≥ $0.07 | 219 s | Try 1 was stopped by the Claude usage limit after 7 turns ($0.067). Try 2 hit the 480 s cap at 0.5 GB free; its work was usable. |
| 6 Tide curve | 505 s | 3.7 GB | 22 | $0.33 | 207 s | A first run was stopped by the memory guard and redone |
| 7 End card | 424 s | 2.7 GB | 36 | $0.42 | 72 s | |

- **Totals:**
  - About 41 min of worker time plus 11 min of rendering, run one at a time, for a 40 s film.
  - $2.23 of recorded usage. Shot 5's second try is missing, because it timed out before reporting its cost.
- **RAM:** the peak figures overcount shared pages. Renders peaked at about 2.3–2.4 GB. Renders at 0.5–1.5 GB free took 207–219 s; the same kind of shot at about 2 GB free took 38–59 s.
- **Network from workers:**
  - The Claude API.
  - Some Cloudflare and Google Cloud addresses I did not identify. They are probably npm registry lookups, because the workers' `npx` calls run without `--offline`. Not verified.
- **Checks left open:** every worker finished with 0 check errors. Most left warnings: suggestions to split into sub-compositions, and one deliberate overflow.
- **A join-script bug found and fixed:** `apad=whole_dur` after a multi-input `amix` did not pad, so the first join's sound stopped at 37.7 s. A full-length silent input in the mix fixed it, and the track now runs the full 39.4 s.

## If the gate passes: what Tasks 5–7 need from this

- Use the confinement set above, not the plan's flags.
- Vendor GSAP into every job folder.
- Allow `npx --offline hyperframes@<pinned> …` only.
- Run one worker at a time and give each a cap of about 9 min; the 8 min cap was too tight at low RAM.
- Add a per-shot motion check with EDIT2's static-span measure before accepting a shot. The worker's own "nothing still for 1.5 s" rule was not enough for shot 3.
- Keep captions on EDIT2's caption track, over the graphics.
- Bundle the typeface or pick a font the headless browser has.
- Expect about 6–8 min and $0.30–0.45 per shot at today's free RAM.
