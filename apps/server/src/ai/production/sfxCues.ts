import { SFX_LENGTH, type SfxKind } from '../../media/sfxSynth';

/** A shot as the sound designer sees it: where it sits on the cut and what it carries. */
export interface CueShot { start: number; length: number; textRole?: string; purpose?: string; transition?: string; sfx?: string }
/** A planned effect: synthesised (`kind`) or searched (`query`, a storyboard cue no synth matches). */
export interface SfxCue { atSec: number; durationSec: number; kind?: SfxKind; query?: string; gainDb: number; priority: number }

const GAIN_DB = -6;
const MAP: [RegExp, SfxKind][] = [
  [/whoosh|swoosh|swish|swipe/i, 'whoosh'], [/impact|hit|boom|thud|slam|drop/i, 'impact'], [/rise|riser|build|tension/i, 'riser'],
  [/click|tick|tap|pop/i, 'click'], [/shimmer|sparkle|chime|twinkle|glint|ding/i, 'shimmer'], [/swell|bloom|pad|drone/i, 'swell'],
];

/** The synthesised effect a free-text storyboard cue asks for, or null. */
export function sfxKindFor(text: string): SfxKind | null {
  return MAP.find(([re]) => re.test(text))?.[1] ?? null;
}

const cue = (atSec: number, kind: SfxKind, priority: number): SfxCue => ({ atSec: Math.max(0, atSec), durationSec: SFX_LENGTH[kind], kind, gainDb: GAIN_DB, priority });

/**
 * Cues on the cut: an impact on headline and CTA shots, a riser ending on the reveal, a whoosh ending
 * on every other cut, and the storyboard's own cues. One sfx track, so a cue overlapping a stronger one
 * is dropped; then at most `maxPerMin` per minute survive, strongest first.
 */
export function planSfxCues(shots: CueShot[], o: { maxPerMin: number; durationSec?: number }): SfxCue[] {
  const all: SfxCue[] = [];
  shots.forEach((s, i) => {
    if (s.textRole === 'headline' || s.textRole === 'cta') all.push(cue(s.start, 'impact', 4));
    if (s.purpose === 'reveal' && i > 0) all.push(cue(s.start - SFX_LENGTH.riser, 'riser', 3));
    if (s.sfx?.trim()) {
      const k = sfxKindFor(s.sfx);
      all.push(k ? cue(s.start, k, 2) : { atSec: s.start, durationSec: 1.5, query: s.sfx.trim().slice(0, 80), gainDb: GAIN_DB, priority: 2 });
    }
    if (i > 0) all.push(cue(s.start - SFX_LENGTH.whoosh, 'whoosh', 1));
  });
  const kept: SfxCue[] = [];
  const overlaps = (a: SfxCue, b: SfxCue) => a.atSec < b.atSec + b.durationSec - 1e-9 && b.atSec < a.atSec + a.durationSec - 1e-9;
  for (const c of [...all].sort((a, b) => b.priority - a.priority || a.atSec - b.atSec)) if (!kept.some((k) => overlaps(k, c))) kept.push(c);
  const total = o.durationSec ?? Math.max(0, ...shots.map((s) => s.start + s.length));
  const cap = Math.max(1, Math.floor((o.maxPerMin * total) / 60));
  return kept.slice(0, cap).sort((a, b) => a.atSec - b.atSec);
}
