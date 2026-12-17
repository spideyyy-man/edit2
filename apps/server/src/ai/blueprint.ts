import type { ClaudeController } from '../claude/controller';
import type { ProjectSettings } from '@cutroom/shared';
import { craftFor } from './craft';
import { DEFAULT_PRESET, FRAME_PRESETS, presetMenu, type FilmMode } from './design';
import { queryFrom } from './production/broll';
import { SHOT_KIT_NAMES } from './skills';
import { briefBlock, sanitizeScenes, type BrandContext, type CreativeConcept, type CreativeResult, type StoryboardScene } from './creative';

/**
 * Idea-only production blueprint: the creative contract between "an idea" and the production stages.
 *
 * One Claude call plays creative director, writer, storyboard artist, art director and
 * cinematographer, in that order, and returns ONE structured plan: idea analysis, art direction,
 * script and a shot-level storyboard. The plan is told what the machine can actually render, so it
 * never describes footage the production cannot make. The result is validated (enums, timing, text
 * discipline, placeholder copy) and, if it fails, sent back once with the specific problems.
 *
 * Stored as the concept stage's output (and carried by script → storyboard), so the existing
 * approvals, revisions and stage history version it; no separate table.
 */

export const SHOT_SIZES = ['extreme-wide', 'wide', 'medium', 'close-up', 'extreme-close-up', 'macro', 'overhead', 'pov'] as const;
export const CAMERA_MOVES = ['static', 'push-in', 'pull-back', 'pan-left', 'pan-right', 'tilt-up', 'tilt-down', 'orbit', 'crane-up', 'crane-down', 'tracking', 'handheld'] as const;
export const TEXT_ROLES = ['none', 'caption', 'headline', 'cta'] as const;
export const RENDER_KINDS = ['scene3d', 'motion2d', 'still', 'stock'] as const;
export const TRANSITIONS = ['cut', 'dissolve', 'fade'] as const;
/** Fonts the renderer (libass on Windows) and the editor both have. */
export const BLUEPRINT_FONTS = ['Segoe UI', 'Bahnschrift', 'Georgia', 'Palatino Linotype', 'Impact', 'Trebuchet MS', 'Verdana', 'Arial'] as const;

export interface IdeaAnalysis {
  subject: string;
  message: string;
  audience: string;
  objective: string;
  emotion: string;
  format: string;
  platform: string;
  /** Things the plan assumed because the brief did not say. */
  assumptions: string[];
  /** Claims the video must not make without a source (statistics, specs, endorsements). */
  avoidClaims: string[];
}

export interface ArtDirection {
  /** 3–5 hex colours; the first is the dominant background tone, the last the accent. */
  palette: string[];
  typeface: string;
  lighting: string;
  motionLanguage: string;
  editingLanguage: string;
  rationale: string;
  /** Finishing colour grade; applied to the project while its own grade is 'auto'. */
  grade: ProjectSettings['grade'];
  /** The HyperFrames frame preset the film's design.md is built from (one of FRAME_PRESETS). */
  preset: string;
  /** A short phrase plus default easing and speed, shared by every shot. */
  motionPersonality: string;
  /** Surface treatment: grain, paper, glow, halftone… or none. */
  texture: string;
}

const GRADES = ['auto', 'none', 'warm', 'cool', 'punchy', 'filmic', 'mono'] as const;
const MODES = ['explainer', 'promo'] as const satisfies readonly FilmMode[];

export interface ShotSpec {
  size: (typeof SHOT_SIZES)[number];
  camera: (typeof CAMERA_MOVES)[number];
  subjectMotion: string;
  composition: string;
  lighting: string;
}

/** What the production can make on this machine right now; the plan is written against it. */
export interface Capabilities {
  /** Claude-authored animated scenes rendered offline in Chromium. */
  motionScenes: boolean;
  /** Generated still images of arbitrary subjects (API or local diffusion). */
  stills: string | null;
  /** Stock footage search. */
  stock: string | null;
  /** Text to speech. */
  tts: string | null;
}

export const NARRATION_WPS = 2.3; // comfortable narration pace, words per second

const PLACEHOLDER_RE = /\b(here is the big idea|the big idea|lorem ipsum|placeholder|your (brand|product|company) (name )?here|insert (text|logo|name)|why it matters)\b/i;

export function isPlaceholderCopy(text: string | undefined | null): boolean {
  return !!text && PLACEHOLDER_RE.test(text);
}

/** Share of b's words that also appear in a (case- and punctuation-insensitive). */
export function textOverlap(a: string, b: string): number {
  const words = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter((w) => w.length > 2);
  const A = new Set(words(a)); const B = words(b);
  if (!B.length) return 0;
  return B.filter((w) => A.has(w)).length / B.length;
}

function capabilityBlock(c: Capabilities): string {
  const lines = ['WHAT THIS PRODUCTION CAN ACTUALLY RENDER (plan every shot within this):'];
  if (c.motionScenes) lines.push(
    '- scene3d: an animated real-time 3D scene (Three.js) built from code — geometric and stylised objects made of',
    '  primitives (bottles, spheres, cubes, rings, terrains, waves, particles, crystals, globes, cityscapes of blocks,',
    '  abstract organic forms), physically-based materials (glass, metal, liquid-like gloss), lights, fog, glow, and a',
    '  real camera move. Stylised and premium, not photographic.',
    '- motion2d: 2D motion graphics drawn on a canvas — diagrams, flows, charts with honest data, icons, shapes,',
    '  maps, timelines, split screens, abstract graphic compositions.');
  if (c.stills) lines.push(`- still: a generated image of any subject (${c.stills}), given a camera move.`);
  if (c.stock) lines.push(`- stock: real footage or photos found by a search (${c.stock}); give a "stockQuery" of 2-4 concrete words (subject + setting).`,
    '  Use it for real-world subjects (places, nature, people at work) a viewer must believe. If nothing fits, the shot is rendered as scene3d.');
  lines.push(
    `${c.stock ? 'Apart from stock shots, it' : 'It'} CANNOT render: photoreal people or faces, real brand logos, real places as photographs, or readable text inside`,
    'the picture. All words on screen are added by the editor as typography, never drawn inside a shot.',
    c.stills ? '' : 'There is NO photographic image source: translate real-world subjects into evocative stylised imagery',
    c.stills ? '' : '(a perfume becomes a sculpted glass bottle refracting light inside drifting mist; ocean pollution becomes a',
    c.stills ? '' : 'dark wave surface with slowly sinking fragments). Make that translation an intentional art direction.',
    c.tts ? `Narration will be voiced by ${c.tts}.` : 'There is no voice: if the piece needs words, carry them as typography.',
  );
  return lines.filter(Boolean).join('\n');
}

export const SHAPE = `{
  "analysis": { "subject": "", "message": "<the one thing the viewer should take away>", "audience": "", "objective": "",
    "emotion": "<the feeling arc, e.g. curiosity -> awe -> desire>", "format": "<ad|documentary|explainer|launch|brand film|promo|other>",
    "platform": "", "assumptions": ["<what you assumed>"], "avoidClaims": ["<claims not to make without a source>"] },
  "mode": "<explainer|promo: explainer teaches, promo sells or launches>",
  "concept": "<the central creative premise in 1-2 sentences>",
  "narrative": "<hook -> development -> climax/reveal -> ending, in one paragraph>",
  "toneAndStyle": "<visual + audio tone in one line>",
  "direction": { "palette": ["#rrggbb", "... 3-5 colours, dominant first, accent last"], "typeface": "<one of: ${BLUEPRINT_FONTS.join(', ')}>",
    "lighting": "", "motionLanguage": "<how things move: pace, easing, energy>", "editingLanguage": "<cut rhythm, when to hold, transitions>",
    "rationale": "<why this direction fits this idea and audience>", "grade": "<finishing colour grade, one of: warm, cool, punchy, filmic, mono, none>",
    "preset": "<one of the design presets listed above>", "motionPersonality": "<a short phrase plus default easing and speed, e.g. confident and precise: ease-out 0.4 s entrances, 0.2 s exits>",
    "texture": "<surface treatment: fine film grain, paper, soft glow, halftone, or none>" },
  "needsVoiceover": true,
  "musicDirection": "<genre, tempo, instrumentation, and how it builds>",
  "score": { "tempo": 72, "key": "<C|C#|D|Eb|E|F|F#|G|Ab|A|Bb|B>", "mode": "<major|minor|dorian|lydian>", "progression": ["<4 roman numerals, one chord per bar, e.g. i VI III VII>"],
    "instruments": ["<from: pad, bass, pluck, strings, pulse — what the synthesised score should play>"] },
  "scenes": [ {
    "index": 0, "durationSec": 4, "purpose": "<hook|context|problem|mechanism|evidence|reveal|demonstration|emotion|resolution|cta>",
    "narration": "<the spoken line for this shot, or empty>",
    "textRole": "<${TEXT_ROLES.join('|')}>", "onScreenText": "<only for headline/cta: <= 6 words, NOT a repeat of the narration>",
    "render": "<${RENDER_KINDS.join('|')}>", "stockQuery": "<only for render stock: 2-4 words to search>",
    "kit": "<only for scene3d or motion2d, the skill kit its motion designer needs: kinetic-type (animated words), diagram (a mechanism or flow), data (a chart or numbers), ui (a product screen), illustration (a drawn scene), or base>",
    "visual": "<what the viewer sees, concretely: subject, setting, action, in one or two sentences>",
    "imagePrompt": "<a self-contained description of the frame for the renderer: subject, materials, colours from the palette, lighting, depth>",
    "shot": { "size": "<${SHOT_SIZES.join('|')}>", "camera": "<${CAMERA_MOVES.join('|')}>",
      "subjectMotion": "<what moves inside the frame and how>", "composition": "<where the subject sits, negative space for text>", "lighting": "" },
    "energy": <0.0-1.0: how hard the music drives under this shot>, "mood": "", "transition": "<${TRANSITIONS.join('|')}: the cut INTO this shot>", "sfx": "<a sound cue or empty>"
  } ]
}`;

export function blueprintPrompt(settings: ProjectSettings, caps: Capabilities, brand: BrandContext | null | undefined, feedback: string[]): string {
  const target = settings.targetDurationSec > 0 ? settings.targetDurationSec : 30;
  const words = Math.round(target * NARRATION_WPS);
  return [
    'You are the creative team of a professional video production company, working as one: executive creative director,',
    'researcher, scriptwriter, storyboard director, art director and cinematographer. Turn this idea into a production',
    'blueprint that a renderer and an editor will execute literally. The finished video is judged on whether it',
    'communicates the idea, holds attention and looks intentional — not on whether it contains images and text.',
    '',
    `Format: ${settings.aspect} ${settings.resolution} @ ${settings.fps}fps. Target duration: ${target} seconds. Language: ${settings.language}.`,
    briefBlock(settings, brand),
    '',
    capabilityBlock(caps),
    '',
    'WORK IN THIS ORDER, and let each step constrain the next:',
    '1. Analyse the idea: subject, the single message, audience, objective, the emotional arc, the format it calls for.',
    '   Separate what the brief says from what you assume. Do not invent statistics, prices, specifications,',
    '   testimonials or endorsements; if the idea needs a fact you do not know, phrase around it and list it in avoidClaims.',
    '2. Choose the creative approach the FORMAT calls for — different ideas must not look alike:',
    '   ad / promo: sensory hero imagery, bold reveals on the beat, very little copy, end on the product and one tagline.',
    '   documentary: establish the world, show the stakes and the evidence, measured narration, a reflective close.',
    '   explainer: a question or problem, then the mechanism shown visually step by step (diagrams, metaphors), one takeaway.',
    '   launch: tension of the problem, the reveal, two or three benefit beats, a clear call to action.',
    '   brand film: emotion and metaphor over information, a manifesto line at the end.',
    '3. Write the script like a professional copywriter: specific, concrete, spoken-aloud natural, no clichés',
    `   ("imagine a world", "in today's fast-paced world", "here is the big idea", "game-changer", "unlock"). About ${words}`,
    `   words in total (${NARRATION_WPS} words per second of screen time); each shot's line must fit its duration.`,
    '   Some shots may have no narration when the image should breathe.',
    '4. Storyboard it shot by shot: 4 to 10 shots, each 3 to 8 seconds, durations summing to the target. Every shot',
    '   has a purpose and shows something new: vary shot size and camera move with intent (a push-in for emphasis, a',
    '   pull-back for a reveal, static for a statement); never the same framing twice in a row. Keep visual continuity',
    '   through the palette, the lighting and recurring motifs.',
    '5. Art-direct it: a palette of 3 to 5 colours that fits the subject and emotion, one typeface, lighting, how things',
    '   move and how the edit breathes. Use the palette inside every imagePrompt.',
    '6. Set the mode: "explainer" when the film teaches, "promo" when it sells or launches; follow that director\'s rules below.',
    '7. Pick the design preset whose look fits the idea (its fonts and layout atoms are kept; your palette is mapped onto it),',
    '   then name the motion personality and the texture every shot will share. Design presets:',
    presetMenu(),
    '',
    'TEXT DISCIPLINE (one message on screen at a time):',
    '- The narration is shown as captions automatically for shots with textRole "caption". Never repeat narration words in onScreenText.',
    '- "headline": a short, punchy line (max 6 words) shown big INSTEAD of captions for that shot. Use for the hook, a key',
    '  turn or the reveal: at most a third of the shots.',
    '- "cta": the final call to action or tagline (max 6 words). "none": the image speaks alone.',
    '',
    craftFor('concept', 'idea_only'),
    '',
    feedback.length ? ['A previous draft was rejected. Fix ALL of these problems:', ...feedback.map((f, i) => `${i + 1}. ${f}`), ''].join('\n') : '',
    'Reply with ONLY a JSON object, no markdown fences, of exactly this shape:',
    SHAPE,
  ].join('\n');
}

const pick = <T extends readonly string[]>(list: T, v: unknown, dflt: T[number]): T[number] =>
  (list as readonly string[]).includes(String(v)) ? (String(v) as T[number]) : dflt;
const str = (v: unknown, n: number) => String(v ?? '').trim().slice(0, n);
const strList = (v: unknown, n = 8) => (Array.isArray(v) ? v.map((x) => str(x, 200)).filter(Boolean).slice(0, n) : []);
const HEX = /^#[0-9a-fA-F]{6}$/;

/** Normalises a model-written blueprint into the stored shape. Unknown enums fall back to safe defaults. */
export function sanitizeBlueprint(data: any): CreativeConcept {
  const scenes = sanitizeScenes(Array.isArray(data?.scenes) ? data.scenes : []).map((s, i): StoryboardScene => {
    const raw = data.scenes[i] ?? {};
    const textRole = pick(TEXT_ROLES, raw.textRole, s.narration ? 'caption' : 'none');
    const render = pick(RENDER_KINDS, raw.render, 'scene3d');
    return {
      ...s,
      index: i, // re-index: the storyboard order is the truth, never a model-written index
      durationSec: Math.max(2, Math.min(12, s.durationSec || 4)),
      textRole,
      onScreenText: textRole === 'headline' || textRole === 'cta' ? s.onScreenText : undefined,
      render,
      ...(raw.render === 'stock' ? { stockQuery: str(raw.stockQuery, 80) || queryFrom(String(s.visual ?? '')) } : {}),
      kit: render === 'scene3d' || render === 'motion2d' ? pick(SHOT_KIT_NAMES, raw.kit, 'base') : undefined,
      energy: Math.max(0, Math.min(1, Number(raw.energy ?? 0.5) || 0)),
      transition: pick(TRANSITIONS, raw.transition, i === 0 ? 'fade' : 'dissolve'),
      shot: {
        size: pick(SHOT_SIZES, raw.shot?.size, 'medium'),
        camera: pick(CAMERA_MOVES, raw.shot?.camera, 'push-in'),
        subjectMotion: str(raw.shot?.subjectMotion, 300),
        composition: str(raw.shot?.composition, 300),
        lighting: str(raw.shot?.lighting, 200),
      },
    };
  });
  const palette = strList(data?.direction?.palette, 5).filter((c) => HEX.test(c));
  return {
    mode: pick(MODES, data?.mode, 'explainer'),
    concept: str(data?.concept, 1000),
    narrative: str(data?.narrative, 4000),
    toneAndStyle: str(data?.toneAndStyle, 1000),
    musicDirection: str(data?.musicDirection, 1000),
    needsVoiceover: data?.needsVoiceover !== false,
    ...(data?.score && typeof data.score === 'object' ? { score: data.score } : {}),
    scenes,
    analysis: {
      subject: str(data?.analysis?.subject, 300), message: str(data?.analysis?.message, 500),
      audience: str(data?.analysis?.audience, 300), objective: str(data?.analysis?.objective, 300),
      emotion: str(data?.analysis?.emotion, 300), format: str(data?.analysis?.format, 60),
      platform: str(data?.analysis?.platform, 100),
      assumptions: strList(data?.analysis?.assumptions), avoidClaims: strList(data?.analysis?.avoidClaims),
    },
    direction: {
      palette: palette.length >= 2 ? palette : ['#0B1020', '#1E2A4A', '#E8EEF8', '#4FC3F7'],
      typeface: pick(BLUEPRINT_FONTS, data?.direction?.typeface, 'Segoe UI'),
      lighting: str(data?.direction?.lighting, 300), motionLanguage: str(data?.direction?.motionLanguage, 300),
      editingLanguage: str(data?.direction?.editingLanguage, 300), rationale: str(data?.direction?.rationale, 600),
      grade: pick(GRADES, data?.direction?.grade, 'auto'),
      preset: FRAME_PRESETS.includes(String(data?.direction?.preset)) ? String(data.direction.preset) : DEFAULT_PRESET,
      motionPersonality: str(data?.direction?.motionPersonality, 300), texture: str(data?.direction?.texture, 200),
    },
  };
}

/** Problems that make a blueprint unfit to produce; each phrased as an instruction for the rewrite. */
export function blueprintProblems(c: CreativeConcept, targetSec: number, caps: Capabilities): string[] {
  const out: string[] = [];
  const n = c.scenes.length;
  if (n < 3) out.push(`Only ${n} shot(s): plan 4 to 10 shots.`);
  const total = c.scenes.reduce((s, x) => s + x.durationSec, 0);
  if (targetSec > 0 && (total < targetSec * 0.7 || total > targetSec * 1.3))
    out.push(`Shot durations sum to ${total.toFixed(0)}s but the target is ${targetSec}s.`);
  const copy = [c.concept, c.narrative, ...c.scenes.flatMap((s) => [s.narration, s.onScreenText])];
  if (copy.some(isPlaceholderCopy)) out.push('Placeholder copy found (e.g. "the big idea", "why it matters"): write the real script.');
  if (c.needsVoiceover && caps.tts && !c.scenes.some((s) => s.narration?.trim())) out.push('needsVoiceover is true but no shot has narration.');
  for (const s of c.scenes) {
    const words = (s.narration ?? '').split(/\s+/).filter(Boolean).length;
    if (words > s.durationSec * NARRATION_WPS * 1.35)
      out.push(`Shot ${s.index + 1}: ${words} words cannot be spoken in ${s.durationSec}s; shorten the line or lengthen the shot.`);
    if (s.onScreenText && s.narration && textOverlap(s.narration, s.onScreenText) > 0.6)
      out.push(`Shot ${s.index + 1}: onScreenText repeats the narration; make it a distinct headline or use textRole "caption".`);
    if (s.onScreenText && s.onScreenText.split(/\s+/).length > 8) out.push(`Shot ${s.index + 1}: on-screen text is too long (max 6 words).`);
    if (s.render === 'still' && !caps.stills) out.push(`Shot ${s.index + 1}: render "still" is not available here; use scene3d or motion2d.`);
    if (s.render === 'stock' && !caps.stock) out.push(`Shot ${s.index + 1}: render "stock" is not available here; use scene3d or motion2d.`);
  }
  for (let i = 1; i < n; i++) {
    const a = c.scenes[i - 1]!.shot, b = c.scenes[i]!.shot;
    if (a && b && a.size === b.size && a.camera === b.camera) out.push(`Shots ${i} and ${i + 1} repeat the same framing and camera move.`);
  }
  return out;
}

const CREATIVE_MODEL = 'claude-opus-5-5';

/**
 * Plans an idea-only production. One rewrite is allowed when the first draft breaks the contract;
 * a second failure is returned as-is with its problems so the person sees them at approval.
 */
export async function proposeIdeaBlueprint(
  ctl: ClaudeController | null,
  input: { settings: ProjectSettings; caps: Capabilities; brand?: BrandContext | null; feedback?: string[] },
  signal?: AbortSignal,
): Promise<CreativeResult & { problems: string[] }> {
  if (!ctl) return { ok: false, reason: 'Local Claude Code is not available. Install/sign in to Claude Code to use AI Production.', concept: null, model: null, costUsd: null, problems: [] };
  const target = input.settings.targetDurationSec > 0 ? input.settings.targetDurationSec : 30;
  let feedback = [...(input.feedback ?? [])];
  let cost = 0, model: string | null = null, best: CreativeConcept | null = null, problems: string[] = [];
  for (let attempt = 1; attempt <= 2; attempt++) {
    const { data, result } = await ctl.runJson<any>(blueprintPrompt(input.settings, input.caps, input.brand, feedback), { model: CREATIVE_MODEL, timeoutMs: 300_000, signal });
    cost += result.costUsd ?? 0; model = result.model ?? model;
    if (!data || !Array.isArray(data.scenes)) {
      if (attempt === 2 && !best) return { ok: false, reason: result.error || 'Claude Code returned no usable blueprint JSON.', concept: null, model, costUsd: cost, problems };
      feedback = [...(input.feedback ?? []), 'The reply was not the JSON object requested.'];
      continue;
    }
    best = sanitizeBlueprint(data);
    problems = blueprintProblems(best, target, input.caps);
    if (!problems.length) break;
    feedback = [...(input.feedback ?? []), ...problems];
  }
  return {
    ok: true,
    reason: `Blueprint by local Claude Code (${model ?? CREATIVE_MODEL})${problems.length ? ` — ${problems.length} issue(s) remain after one rewrite: ${problems.slice(0, 3).join(' ')}` : ''}.`,
    concept: best, model, costUsd: cost, problems,
  };
}
