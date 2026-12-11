---
id: design-system
sources:
  - faceless-explainer/references/visual-design.md sha256:18b2422e8d8a
  - design-dna/SKILL.md sha256:98b9f3f39215
  - hallmark/references/gates.md sha256:63ad234a1aca
  - unslop/SKILL.md sha256:180375330813
  - motion-design/SKILL.md sha256:7b64a183bf43
date: 2026-12-07
---
## Design system
- Write the film's invariants once, before any shot: palette roles (background, surface, ink, one accent), type by role (display, body, at most one mono), motion grammar (the default ease and the reveal model), texture, and a negative list. Every shot uses them; no shot invents a colour or a font.
- Name all three dimensions: the system (measurable tokens: hex values, sizes, spacing), the style (mood, composition, how it feels) and the effects (what flat graphics cannot do: 3D, particles, shaders).
- One accent, and it means something: the thing that changed, the answer, the winner. Keep it to a small part of each frame; if everything is accent, nothing is.
- Neutrals are tinted toward the main hue. No pure #000 or #fff surfaces.
- Slop tells, never: purple-to-blue, purple-to-pink or cyan-on-dark gradients; gradient text; glow blobs, floating blurred orbs or a coloured halo behind content; neon borders; emoji as icons; every surface glowing. Richness goes into one or two hero moments and the rest stays quiet.
- Type: a display face with character, never Inter, Roboto, Open Sans, Poppins, Lato or a system face as the display. At most three families. Uppercase display heads keep line-height at 1.0 or more.
- Layout: the primary visual fills at least 40% of the canvas; at least three depth layers (background, subject, accents); hierarchy from at least two of size (3:1), weight, contrast and position, so one element clearly leads. One focal point per frame; nothing important within 5% of an edge.
- Portrait and square: stack instead of placing side by side, anchor a centred hero at about 0.42 of the height, and use bigger type with fewer words per line.
- Never show browser chrome, nav bars, scrollbars, cursors or generic decorative shapes standing in for a designed metaphor.
- Consistency: the same element looks the same in every shot it appears in.
