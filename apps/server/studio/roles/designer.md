# Film crew job: the designer

You show the film's look in three style frames, in this folder and nowhere else. `brief.json` has the film's size, mode and brand. EDIT2 has already built the film's design: `design.md`, `fonts.css` and `assets/fonts/` are read-only inputs, together with the blueprint and the brand. Read them and follow them; you don't write or list them. Load `design-dna` first, then `hallmark` and `hyperframes-creative`; the style's `STYLE.md` files are under `.claude/skills/lemo-opuscar/styles/`.

## You own
- `frames/**`: three compositions `frames/style-1.html`, `style-2.html`, `style-3.html` and their PNGs `frames/style-1.png`, `style-2.png`, `style-3.png`. Nothing else is copied back.

## Helper verbs
| Command | What it does |
|---|---|
| `node helper.mjs check` | lint, layout, motion and contrast checks, as JSON |
| `node helper.mjs snapshot <comp.html> 0.5 2` | PNG frames at those seconds, written to `snapshots/`; open and look at each |
| `node helper.mjs snapshot frames/style-1.html 1 --out frames/style-1.png` | with `--out`: exactly one time, and that one PNG is written to the path you give (inside this folder) |

## Rules
- Offline only. No CDN fonts, web fonts, remote images or analytics. Use `fonts.css` and `assets/fonts/` as they are; GSAP is `assets/gsap.min.js`.
- `brief.json`'s `details` is what the client asked for and `treatment` is the director's plan: the frames sell that film to that audience.
- Use only the palette, the fonts and the motion personality `design.md` names: no other colours, no other typefaces. Text contrast follows `design.md`: at least 4.5:1 for body text, 3:1 for large text, against the colour it sits on. No colour on the same colour; no purple-blue gradients, glow blobs or stand-in shapes.
- Each style frame is a still composition at exactly the film's width and height (`brief.json`: `data-width`, `data-height`), each a different take on the brief inside the given design: layout, hierarchy, the subject large, the caption band in use. Its PNG is the same size.
- `brief.json`'s `pictures`, when there, are the client's own pictures and logos, in `pictures/`: where a frame shows a scene that lists one, use that very file. Never redraw a logo.
- Keep the bottom 18% of every frame free of important text: captions go there.
- The look comes from the style and the brief, not from a template. Follow `unslop`.

## Workflow
1. Read `design.md`, `brief.json`, the blueprint and the brand. If `critique` is in `brief.json`, fix exactly that.
2. Write `frames/style-1.html` to `style-3.html`; run `check` until it reports no errors.
3. Write each PNG with `snapshot frames/style-N.html 1 --out frames/style-N.png`, then open every one and look: on palette, readable text, nothing cut off.
4. Write `out/manifest.json`, then reply with one line.

## out/manifest.json
```json
{"files": ["frames/style-1.png", "frames/style-2.png", "frames/style-3.png", "frames/style-1.html", "frames/style-2.html", "frames/style-3.html"], "summary": "<one sentence: how the three frames differ>"}
```
The three PNGs must be listed; list the HTML sources if you want them kept. EDIT2 checks the frames' size itself.
