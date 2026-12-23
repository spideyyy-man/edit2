import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import type { ClaudeController } from '../claude/controller';
import type { Config } from '../config';
import { ffmpeg, SAFE_INPUT } from '../media/ffmpeg';
import { validateSceneCode } from './sceneCode';
import type { ArtDirection, ShotSpec } from './blueprint';
import { craftFor } from './craft';
import type { Scenario } from './intake';

/**
 * Idea-only shot direction: Claude authors ONE shot of the blueprint as deterministic code (a
 * Three.js scene or a 2D canvas motion graphic), with the cinematographer's spec and the art
 * direction in hand; then a reviewer looks at frames of the actual render and either accepts the
 * shot or returns concrete notes for one rewrite. The code contract is the same as sceneCode.ts
 * (window.__createScene(THREE, stage, W, H) -> { seek(t) }), so the same harness and offline renderer
 * are used and the same forbidden-pattern validation applies.
 */

export interface ShotBrief {
  index: number;
  total: number;
  durationSec: number;
  render: 'scene3d' | 'motion2d' | 'still';
  purpose?: string;
  visual: string;
  imagePrompt?: string;
  mood?: string;
  shot?: ShotSpec;
  /** Where on-screen typography will sit, so the shot leaves room for it. */
  textRole?: string;
  concept: string;
  direction?: ArtDirection;
  /** The creation type, so the shot carries that recipe's craft rules (default idea_only). */
  scenario?: Scenario;
}

const CAMERA_HOW: Record<string, string> = {
  'static': 'a locked-off camera; the life comes from motion inside the frame',
  'push-in': 'the camera pushes toward the subject (dolly in), a clearly visible move that eases out at the end',
  'pull-back': 'the camera starts close and pulls back to reveal the wider scene, ease-in-out',
  'pan-left': 'the camera pans right-to-left across the scene at a rate that reads clearly within the shot',
  'pan-right': 'the camera pans left-to-right across the scene at a rate that reads clearly within the shot',
  'tilt-up': 'the camera tilts upward, revealing what is above',
  'tilt-down': 'the camera tilts downward onto the subject',
  'orbit': 'the camera orbits around the subject by about 40-70 degrees, keeping it centred',
  'crane-up': 'the camera rises vertically while looking at the subject (crane up)',
  'crane-down': 'the camera descends toward the subject (crane down)',
  'tracking': 'the camera travels sideways alongside the subject (tracking shot)',
  'handheld': 'a subtle, organic handheld drift (low-amplitude noise on position and rotation)',
};

function textZone(role?: string): string {
  if (role === 'headline' || role === 'cta') return 'A large headline will be set in the CENTRE of the frame: keep the centre calm and darker (no busy detail or bright highlights behind it); put the subject\'s detail around it or behind it softly.';
  if (role === 'caption') return 'Captions will sit in the bottom 20% of the frame: keep that band uncluttered and not too bright.';
  return 'No text will be added: the whole frame is yours.';
}

export function shotPrompt(b: ShotBrief, width: number, height: number, critique?: { notes: string; previous: string }): string {
  const d = b.direction;
  const s = b.shot;
  const twoD = b.render === 'motion2d';
  return [
    `You are a senior ${twoD ? 'motion designer' : '3D motion designer and cinematographer'} producing shot ${b.index + 1} of ${b.total} of a professional video.`,
    `The film: ${b.concept}`,
    `This shot's purpose: ${b.purpose || 'story beat'}. Duration: exactly ${b.durationSec.toFixed(1)} seconds. Frame: ${width}x${height}.`,
    '',
    'WHAT THE VIEWER SEES:',
    b.visual,
    b.imagePrompt ? `Frame description: ${b.imagePrompt}` : '',
    b.mood ? `Mood: ${b.mood}.` : '',
    '',
    'CINEMATOGRAPHY:',
    s ? `- Shot size: ${s.size}. Camera: ${CAMERA_HOW[s.camera] ?? s.camera}.` : '- A considered composition with a clear, motivated camera move that reads within the shot.',
    s?.subjectMotion ? `- Motion inside the frame: ${s.subjectMotion}` : '',
    s?.composition ? `- Composition: ${s.composition}` : '',
    s?.lighting || d?.lighting ? `- Lighting: ${s?.lighting || d?.lighting}` : '',
    `- ${textZone(b.textRole)}`,
    '',
    'ART DIRECTION (shared by every shot of this film; stay inside it):',
    d ? `- Palette: ${d.palette.join(', ')} — the first is the dominant/background tone, the last is the accent. Use these colours, not defaults.` : '',
    d?.motionLanguage ? `- Motion language: ${d.motionLanguage}` : '',
    '',
    'CRAFT BAR — this must look like a frame from a premium commercial, not a demo:',
    twoD
      ? '- Draw with a 2D canvas you create: var c=document.createElement("canvas"); c.width=W; c.height=H; stage.appendChild(c); var ctx=c.getContext("2d"). THREE is available but not needed.'
      : '- Three.js r160 (the THREE argument). Use MeshPhysicalMaterial / MeshStandardMaterial with considered roughness/metalness (transmission + ior for glass), at least a key, a fill and a rim light, renderer.toneMapping = THREE.ACESFilmicToneMapping, outputColorSpace sRGB, antialias.',
    '- Depth and atmosphere: a graded background (gradient or fog), foreground/midground/background layers, soft falloff. Never a flat solid backdrop, never default grey primitives.',
    '- Motion: everything driven by t with ease-in-out (smoothstep) curves; continuous over the full duration; no loops that visibly reset, no jitter, no random flicker. Seeded pseudo-random only (e.g. a hash of an index), never Math.random.',
    '- One clear subject with a readable silhouette, set in layered depth with accents; every element has a job.',
    '- NO text, letters, numbers, logos or UI labels drawn anywhere in the frame (typography is added later by the editor).',
    '',
    critique ? ['A REVIEWER LOOKED AT FRAMES OF YOUR PREVIOUS RENDER OF THIS SHOT AND SENT IT BACK:', critique.notes,
      'Rewrite the shot to fix every note. Previous code (for reference):', critique.previous.slice(0, 12_000), ''].join('\n') : '',
    craftFor('shot', b.scenario ?? 'idea_only'),
    '',
    'Output ONLY JavaScript (no prose, no markdown fence, no HTML) that assigns exactly this global:',
    '  window.__createScene = function (THREE, stage, W, H) {',
    '    // build the scene, appending your renderer canvas to `stage`',
    '    return { seek: function (t) { /* set EVERYTHING from t (seconds), then draw exactly once */ } };',
    '  };',
    'Hard rules: no import/require/fetch/URLs/fonts/images/eval/storage; deterministic from t; no requestAnimationFrame; no try/catch that hides errors.',
  ].filter(Boolean).join('\n');
}

export async function authorShot(
  ctl: ClaudeController | null, b: ShotBrief, width: number, height: number, signal: AbortSignal, critique?: { notes: string; previous: string },
): Promise<{ ok: boolean; code: string | null; reason: string }> {
  if (!ctl) return { ok: false, code: null, reason: 'Local Claude Code is not available.' };
  const r = await ctl.run(shotPrompt(b, width, height, critique), { timeoutMs: 240_000, signal });
  if (!r.ok || !r.text) return { ok: false, code: null, reason: r.error || 'Claude returned no shot code.' };
  const v = validateSceneCode(r.text);
  return v.ok ? { ok: true, code: v.code!, reason: 'ok' } : { ok: false, code: null, reason: `shot code rejected: ${v.reason}` };
}

export interface ShotReview { score: number; accept: boolean; notes: string; textInFrame: boolean }

/** Extracts `count` JPEG frames spread across a rendered clip (avoiding the very first/last frame). */
export async function sampleFrames(cfg: Config, video: string, durationSec: number, dir: string, count = 3): Promise<{ file: string; time: number }[]> {
  await fsp.mkdir(dir, { recursive: true });
  const out: { file: string; time: number }[] = [];
  for (let k = 0; k < count; k++) {
    const time = Math.max(0.1, Math.min(durationSec - 0.1, durationSec * ((k + 0.5) / count)));
    const file = path.join(dir, `f${k}-${crypto.randomBytes(3).toString('hex')}.jpg`);
    await ffmpeg(cfg, [...SAFE_INPUT, '-ss', time.toFixed(2), '-i', video, '-frames:v', '1', '-vf', 'scale=640:-2', '-q:v', '3', file], { timeoutMs: 30_000 });
    out.push({ file, time });
  }
  return out;
}

/**
 * A reviewer that did not write the shot judges frames of the real render against the brief.
 * Returns a 1-10 score and concrete notes; `accept` is false below 6 or when text leaked into frame.
 */
export async function reviewShot(
  ctl: ClaudeController | null, b: ShotBrief, frames: { file: string; time: number }[], dir: string, signal: AbortSignal,
): Promise<ShotReview | null> {
  if (!ctl || !frames.length) return null;
  const prompt = [
    'You are the quality director of a video production company. Read each JPEG frame (they are from ONE rendered shot,',
    'in time order) and judge the shot against its brief as a demanding professional would. Be specific and honest.',
    '',
    `Frames:\n${frames.map((f) => `- ${f.file} (t=${f.time.toFixed(1)}s)`).join('\n')}`,
    '',
    `Brief — purpose: ${b.purpose || '-'}; what the viewer should see: ${b.visual}`,
    b.shot ? `Shot: ${b.shot.size}, camera ${b.shot.camera}. ${b.shot.subjectMotion}` : '',
    b.direction ? `Palette: ${b.direction.palette.join(', ')}.` : '',
    '',
    'Score 1-10: 9-10 premium commercial quality; 7-8 good and on brief; 5-6 acceptable but generic or partly off brief;',
    '1-4 broken, empty, placeholder-like, unreadable subject, or does not depict the brief.',
    'Check: is the intended subject recognisable? Is there depth, lighting and a considered composition? Does it follow',
    'the palette? Is anything broken (black frame, clipping, artefacts, frozen, a default grey/blue demo look)? Is any',
    'text, letters or numbers visible in the frame (that is a defect: typography is added later)?',
    '',
    craftFor('shot-review', b.scenario ?? 'idea_only'),
    '',
    'Reply with ONLY JSON, no fences: {"score": <1-10>, "textInFrame": <true|false>, "notes": "<the 2-4 most important concrete fixes, or \\"ok\\">"}',
  ].filter(Boolean).join('\n');
  const { data } = await ctl.runJson<{ score?: unknown; notes?: unknown; textInFrame?: unknown }>(prompt, {
    allowReadFiles: true, addDirs: [dir], cwd: dir, model: 'claude-sonnet-5-6', timeoutMs: 180_000, signal,
  });
  if (!data) return null;
  const score = Math.max(1, Math.min(10, Number(data.score) || 1));
  const textInFrame = data.textInFrame === true;
  return { score, textInFrame, accept: score >= 6 && !textInFrame, notes: String(data.notes ?? '').slice(0, 1200) };
}

/**
 * A still becomes a moving shot: the planned camera move applied with zoompan on an oversampled
 * frame (oversampling removes zoompan's integer-pixel jitter). Static gets a barely-there push so a
 * still never reads as a frozen frame.
 */
export async function stillToMotion(
  cfg: Config, image: string, out: string, o: { width: number; height: number; fps: number; durationSec: number; camera?: string }, signal?: AbortSignal,
): Promise<void> {
  const N = Math.max(2, Math.round(o.durationSec * o.fps));
  const W = o.width, H = o.height;
  const p = `(on/${N - 1})`; // 0 → 1 over the shot
  const e = `(${p}*${p}*(3-2*${p}))`; // smoothstep easing
  const moves: Record<string, { z: string; x: string; y: string }> = {
    'push-in': { z: `1+0.14*${e}`, x: 'iw/2-(iw/zoom/2)', y: 'ih/2-(ih/zoom/2)' },
    'pull-back': { z: `1.14-0.14*${e}`, x: 'iw/2-(iw/zoom/2)', y: 'ih/2-(ih/zoom/2)' },
    'pan-left': { z: '1.12', x: `(iw-iw/zoom)*(1-${e})`, y: 'ih/2-(ih/zoom/2)' },
    'pan-right': { z: '1.12', x: `(iw-iw/zoom)*${e}`, y: 'ih/2-(ih/zoom/2)' },
    'tilt-up': { z: '1.12', x: 'iw/2-(iw/zoom/2)', y: `(ih-ih/zoom)*(1-${e})` },
    'tilt-down': { z: '1.12', x: 'iw/2-(iw/zoom/2)', y: `(ih-ih/zoom)*${e}` },
    'static': { z: `1+0.04*${e}`, x: 'iw/2-(iw/zoom/2)', y: 'ih/2-(ih/zoom/2)' },
  };
  const m = moves[o.camera ?? ''] ?? moves['push-in']!;
  const vf = `scale=${W * 3}:${H * 3}:force_original_aspect_ratio=increase,crop=${W * 3}:${H * 3},zoompan=z='${m.z}':x='${m.x}':y='${m.y}':d=${N}:s=${W}x${H}:fps=${o.fps},format=yuv420p`;
  await ffmpeg(cfg, [...SAFE_INPUT, '-loop', '1', '-i', image, '-vf', vf, '-frames:v', String(N), '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-movflags', '+faststart', out], { signal, timeoutMs: 300_000 });
}
