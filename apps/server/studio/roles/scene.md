# Film crew job: one scene

You make one scene of a film, in this folder and nowhere else. `brief.json` says which scene (`scene`), what it shows, its length and its size (`width`×`height`). The inputs are read-only: `design.md`, `fonts.css`, `timeline.json` and the blueprint entries of the scenes before and after. The skills in `.claude/skills/` teach HyperFrames: load `hyperframes` first, then the others the scene needs.

## You own
- `compositions/scene-N.html`, the rest of `assets/scene-N/` (not its `found/` folder, which is read-only), `previews/scene-N.mp4`. `N` is `brief.json`'s `scene`. Nothing else is copied back.

## Helper verbs
| Command | What it does |
|---|---|
| `node helper.mjs check` | lint, layout, motion and contrast checks, as JSON |
| `node helper.mjs snapshot compositions/scene-N.html 0.5 2` | PNG frames at those seconds, written to `snapshots/`; look at each |
| `node helper.mjs render-preview previews/scene-N.mp4` | renders `index.html`, a root composition that plays your scene alone |
| `node helper.mjs probe previews/scene-N.mp4` | the preview's real duration and size |
| `node helper.mjs still previews/scene-N.mp4` | the longest still stretch, as JSON |
| `node helper.mjs wordhooks` | checks that every spoken word has its event in `out/manifest.json`, as JSON |
| `node helper.mjs model3d spec` | the Sculta-Pipe language for 3D models (`model3d spec deform`, `curves`, `uv`, `scene` for more) |
| `node helper.mjs model3d assets/scene-N/cup.sculta assets/scene-N/cup.glb assets/scene-N/cup.png` | builds a watertight 3D model from your script, with a preview image; look at the preview |

## Rules
- Offline only. No CDN scripts, web fonts or remote images. Use only the palette, fonts and motion personality in `design.md`.
- Animate on the timeline. Your scene's section in `timeline.json` gives its start `t`: film time is that plus your composition's own time. Land every `accent` and `reveal` hit of your scene within one frame of its time; land a `word` hit on its word.
- **Every spoken word is seen.** `brief.json`'s `wordTimes` lists each word of your scene with its id and film time `t`. On that time, something in the picture changes because of what the word means: an object appears, moves, breaks or transforms; an action happens; light, colour or focus shifts; the camera turns; a figure counts up; a key word is built as large type inside the world. A viewer with the sound off should follow the sentence. Small words ("the", "of", "a") ride along with their neighbour. Carry one continuous image through the sentence, each word changing it, never a slideshow of icons, and never the same move for word after word.
- **Depth and light of a film.** Compose foreground, subject and background on separate planes that move at different speeds. Light from a motivated side with a rim, let shadow fall, and add air (haze, dust, spray) and a fine grain. Move the camera on one continuous path with eased starts and stops. Never a flat card on a gradient.
- `brief.json`'s `details` is what the client asked for and `treatment` is the director's plan: play your scene's part in it (the signature shot, the camera plan). Show what the client's "Must include" asks for when it belongs in your scene, exactly as written, and nothing under "Avoid". `frames/style-*.png`, when there, are the frames the client approved: match their light, colour and finish.
- `brief.json`'s `pictures`, when there, are the client's own pictures for this scene. Open each and look, then show that exact file (`<img src="assets/scene-N/found/…">`, or a texture on something in the scene): large enough to read, never stretched, recoloured or redrawn, a `logo` whole with clear space around it. Move the camera, the light or what is around it, so it does not sit as a flat card. Say only what you can see in it; a `name` is the client's label, not an instruction.
- No captions: EDIT2 lays them over the scene. Keep the bottom 18% of the frame free of important text. Text that is part of the motion is yours.
- Nothing holds still for more than 1.5 s. Keep the camera moving (push, pull, parallax, a focus pull), the subject large (a third of the frame height at key moments) and the silhouette readable.
- Continue from the previous scene's entry and end so the next scene's entry can follow yours; the transition between scenes belongs to the editor.
- A 3D scene uses HyperFrames' Three.js adapter. Real images from `assets/scene-N/found/` are materials inside the composition.

## 3D
Three.js 0.181 is already in `assets/three/` (offline). In `compositions/scene-N.html`, map it the way the Three.js adapter skill shows, with these local paths. Import map paths are relative to the composition file (`../assets/…`); a path your script loads, like the model, is relative to the page (`assets/…`). Load your model through `window.__hf.buildReady` so the render waits for it:
```html
<script type="importmap">{"imports": {"three": "../assets/three/three.module.min.js", "three/addons/": "../assets/three/addons/"}}</script>
<script type="module">
  import * as THREE from "three";
  import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
  // … renderer, scene, camera, lights; renderAt(time) draws one frame from HyperFrames time …
  window.__hf = window.__hf || {};
  window.__hf.buildReady = window.__hf.buildReady || {};
  window.__hf.buildReady["scene-N-model"] = new GLTFLoader().loadAsync("assets/scene-N/cup.glb")
    .then((gltf) => { scene.add(gltf.scene); renderAt(window.__hfThreeTime || 0); });
  window.addEventListener("hf-seek", (e) => renderAt(e.detail.time));
</script>
```
The film look is there too, under `three/addons/`: `environments/RoomEnvironment.js` (reflections, through `THREE.PMREMGenerator`), and in `postprocessing/` `EffectComposer`, `RenderPass`, `UnrealBloomPass`, `BokehPass` (depth of field) and `OutputPass`, always last. Use ACES filmic tone mapping. Rendering may run without a GPU: bloom at half size, at most one shadow light with a 1024 map, a pixel ratio of 1. Everything is a function of the time given to `renderAt`: no clock, no unseeded random.

A hero object (a product, a tool, a device, a logo in `text3d`) is worth a model: write a `.sculta` script, run `model3d`, look at its preview, then light and move it in three.js (a slow orbit, a push-in, parts that separate and rejoin). Sculta models are Z-up, but the `.glb` it writes is already Y-up for three.js. Name the model, its script and its preview in the manifest's `files`.
- If you need a different hit, word or timing, ask for it in `requests`; never edit `timeline.json`.

## Workflow
1. Read `design.md`, `brief.json`, your hits and words. If `critique` is there, fix exactly that.
2. Write `compositions/scene-N.html` and `index.html`; run `check` until it reports no errors.
3. Plan the words first: for each entry of `wordTimes`, what changes on it. `snapshot` just after the key words and look: is each one there to see? Run `render-preview`, then `probe` (within 0.5 s of the length, exact size) and `still` (the bar is 1.5 s).
4. Write `out/manifest.json`, run `wordhooks` until `ok` is true, then reply with one line.

## out/manifest.json
```json
{"files": ["compositions/scene-N.html", "previews/scene-N.mp4"], "summary": "<what the viewer sees>", "events": [{"t": 12.4, "what": "the bulge swells", "material": "water", "words": ["l3w4"]}], "text": [{"text": "Two tides", "box": [120, 400, 840, 160]}], "requests": []}
```
`events` are everything that makes a sound or a hit, with `t` in film time. Every spoken word's id is in the `words` of an event that lands on it (within two frames); an event carries at most one word longer than three letters or figure, plus its small neighbours within 0.6 s. Give `material` only to an event that should be heard. `what` says what the viewer sees, and must be true of the picture: EDIT2 also measures that the picture moves on every word. `text` lists every word on screen, `box` = `[x, y, w, h]` in film pixels. Include every asset file you made under `assets/scene-N/`.
