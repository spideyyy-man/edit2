# Idea-Only pipeline — forensic audit (phase 1)

Date: 2026-11-28. Scope: the `idea_only` path only. Evidence: the code paths named below, contact
sheets of `e2e-artifacts/idea-only.mp4`, `live-idea-only.mp4` and `world.mp4`, and the provider
capability probe on this machine.

## 1. Why `e2e-artifacts/idea-only.mp4` looks the way it does

It is a **test fixture, not a production**. `apps/server/test/production-e2e.test.ts`:

- replaces Claude with `fakeClaude()`, which returns a hard-coded 2-scene storyboard whose copy is
  literally "Here is the big idea." / "And here is why it matters." — the "placeholder copy";
- forces `VISUAL_ENGINE=image` with no image API key, so every scene is the procedural
  `local:cosmic-card` (dark noise + glowing orb) — the "generic dark background / orb";
- voices the two lines with Piper; narration is the duration spine, so the video is ~3.6 s;
- asserts only that an MP4 exists, has video, and matches the timeline length.

It was accepted because nothing in the test or the pipeline judges *quality*: the test proves the
plumbing, and the pipeline's QC (below) only warns about placeholder visuals.

The real-Claude run (`live-idea-only.mp4`, brief "why focus beats willpower") is the honest baseline.
It has a real script, but the picture is flat gradients and simple 2D shapes, the same words appear
two or three times on screen at once, and the title collides with itself. That is the output to fix.

## 2. Stage-by-stage trace (real path)

| # | Stage | In | Processing / model | Out (stored in `production_stages.outputs`) | Consumed by | On failure | Verifiable by |
|---|---|---|---|---|---|---|---|
| 1 | Intake / classify | project settings, assets | `ai/intake.ts`, deterministic | scenario `idea_only` | stage planner | n/a | unit tests (four-case) |
| 2 | concept | brief + settings | `ai/creative.ts proposeConcept`, **one** Sonnet call | concept, narrative, tone, scenes[] | script, storyboard, visuals, voiceover, compose | stage FAILED, honest reason | approval UI |
| 3 | script | concept scenes | passthrough unless feedback → `reviseScenes` | scenes with narration | voiceover, compose | FAILED | approval |
| 4 | storyboard | script scenes | passthrough unless feedback | scenes | visuals, compose | FAILED | approval |
| 5 | visuals | storyboard | per scene: Claude writes Three.js code (`ai/sceneCode.ts`) → Chromium renders (`providers/sceneRender.ts`); else image provider; else `local:cosmic-card` | items[] {assetId, kind, fallback} + `production_assets` | compose, QC | per-scene silent-ish fallback, logged as warn | provenance table |
| 6 | voiceover | all narration joined | Piper (local) or OpenAI TTS | **one** narration file | compose | skip | asset exists |
| 7 | music / sound | concept | Jamendo stock (needs key) else skip | music asset or none | compose | skip | — |
| 8 | compose | scenes, visuals, voiceover | `production/compose.ts` | canonical Timeline | captions, QC, export | FAILED | timeline JSON |
| 9 | qc | timeline | `productionFindings` + `projectQc` (timeline-only rules) | issues[] | export gate (errors only) | n/a | — |
| 10 | export | timeline | `render/render.ts` ffmpeg + loudness mastering | MP4 + probe + qc | user | job retry ×2 | probe, R128 |

## 3. Root causes (ordered by impact on the finished video)

1. **No real image, video or stock source on this machine.** The capability probe shows
   `OPENAI_API_KEY`, `PEXELS_API_KEY` unset and `MEDIA_REMOTE_ENABLED=false`. The only visual
   sources are Claude-authored Three.js scenes (capped at `SCENE_RENDER_MAX=4` scenes, 45 s hardware /
   90 s software budget each) and the procedural cosmic card. Anything past 4 scenes, or any render
   that misses its budget, becomes a gradient card. *Not a renderer bug: a capability gap that the
   plan never accounts for.* A local Stable Diffusion engine exists on the machine (`sd-cli.exe`,
   DreamShaper 8, CPU, ~3–5 min per 512 px image) and is not wired in.
2. **The plan describes footage the system cannot make.** `proposeConcept` asks for photographic
   `imagePrompt`s regardless of which engines are available, so the storyboard says "close-up of a
   perfume bottle on wet marble" and the renderer, which can only draw procedural 3D, produces
   abstract shapes. Creative intent and production capability are never reconciled.
3. **Scene code is authored blind.** Claude writes Three.js from a one-line subject with no art
   direction (palette, typography, composition, camera move) and never sees the frame it produced.
   There is no look-at-the-frame-and-revise step, so weak scenes ship.
4. **Text is stacked.** Each scene can carry three text layers at once: the storyboard's
   `onScreenText` (title / lower-third), captions generated from the narration, and Claude tends to
   write `onScreenText` as a paraphrase of the narration. Scene 0 also gets a centred title card, which
   is what collided ("Willpower" over "Willpower?"). Nothing enforces one message per moment.
5. **Picture and speech are not synchronised.** Narration is synthesised as **one** file from all
   lines joined. Scenes are laid out proportionally to the storyboard's `durationSec`, not to when each
   line is actually spoken, and narration captions get evenly spaced word timings. Visual changes drift
   away from the words they illustrate.
6. **Stills are frozen.** An image scene is placed as a static frame for its whole duration; the
   renderer has no camera move (no push-in / pan) for stills. Long static holds read as "slideshow".
7. **Shallow creative reasoning.** One Sonnet call goes straight from brief to scenes. There is no
   idea analysis (subject, audience, objective, claims to avoid), no art direction, no shot spec
   (shot size, camera move, motion purpose), and the transition vocabulary is `cut|fade|dissolve|slide`.
   Different ideas therefore converge on the same "title + gradient + caption" shape.
8. **QC cannot reject a bad video.** QC inspects the timeline, not the render. Placeholder visuals are
   a *warning*; there are no hard-reject conditions (placeholder copy, all-fallback visuals, missing
   narration that the plan required, duration far from target). The export stage only blocks on
   timeline *errors*. A successful ffmpeg run is effectively the acceptance criterion.
9. **Duration is narration-driven, target is advisory.** With narration present, the narration length
   is the timeline length; the requested target only produces an `info` finding when the result is
   under 50 % of it.

What is *not* broken: the timeline model, the render path (dissolves, fills, audio mix, R128 mastering),
provenance recording, approvals/revisions, and job recovery all behave as designed and are covered by
tests. The failure is upstream (plan ↔ capability, art direction, sync) and at the gate (QC).

## 4. Repair plan (mapped to the directive's phases)

| Directive phase | Change |
|---|---|
| 2 Blueprint | Extend the stored storyboard into a versioned **production blueprint**: idea analysis, art direction (palette, type, motion language), per-scene shots with shot size, camera move, motion purpose, text role, transition; validated with zod, stored as the storyboard stage output (no new table needed). |
| 3–4 Creative + storyboard | Two-step Claude reasoning (analyse idea → direct + script + storyboard) told **which engines exist**, with one-message-per-moment text rules and genre-specific direction. |
| 5 Assets | Capability-aware engine choice per shot: Claude-authored motion scene (default, keyless), local SD still (opt-in, slow), API image/stock when keys exist; fallbacks recorded, never disguised. |
| 6 Motion | Scene authoring gets art direction + camera move + a self-review loop (render a frame, Claude looks, revises once). Stills get a planned camera move in the renderer. |
| 7 Audio | Narration synthesised **per scene**; scene length = spoken length + breath; captions use real per-line timing. |
| 8–9 Editorial / render | Timeline built from the blueprint's shot list and measured narration; text-layer discipline; transition per shot. |
| 10 QC | Render-level QC: sample frames, Claude vision review against the blueprint, hard-reject rules, targeted scene re-generation, bounded rounds. |
| 11 UX | Show the blueprint (direction, shots, provenance, QC frames) in the production view. |
| 12 Acceptance | Five unrelated briefs rendered live with real Claude; contact sheets inspected and documented. |

Isolation: every change is gated on `scenario === 'idea_only'` or lives in idea-only code paths;
the four-case, production-e2e and production-scenarios suites are the regression evidence for the
other three scenarios.

## 5. Capability on this machine (probe, 2026-11-28)

| Capability | Available | Provider |
|---|---|---|
| LLM reasoning | yes | local Claude Code CLI |
| Animated visuals | yes | Claude-authored Three.js / canvas, rendered offline in Playwright Chromium |
| Image generation | slow | local stable-diffusion.cpp (DreamShaper 8, CPU) — not yet wired |
| Image generation (API) | no | `OPENAI_API_KEY` unset, `MEDIA_REMOTE_ENABLED=false` |
| Stock footage | no | `PEXELS_API_KEY` unset |
| Video generation | no | none configured |
| TTS | yes | Piper (`en_US-lessac-medium`, local) |
| Music | no | Jamendo needs a key; no generator |

The biggest single quality gain for real-world subjects (perfume, chocolate, ocean) would be a free
Pexels key for stock footage. It is the user's call; the pipeline will report its absence, not hide it.
