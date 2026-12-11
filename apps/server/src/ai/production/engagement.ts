import type { Timeline } from '@cutroom/shared';
import type { Config } from '../../config';
import { classify, detectScenes, detectSilence, ffmpeg, parseQuality, probe, SAFE_INPUT } from '../../media/ffmpeg';
import type { EngagementBar } from './recipes';

/**
 * Engagement QC: measures the real render the way a short-attention viewer experiences it (frozen
 * stretches, a dead opening, cut rate, silence, effect density) and compares it with the recipe's bar.
 * Whether a miss may block delivery is the recipe's call (only films EDIT2 generates).
 */

export interface EngagementReport {
  durationSec: number;
  cutsPer10s: number;
  staticSpans: { start: number; end: number }[];
  longestStaticSec: number;
  hookHasMotion: boolean;
  /** Share of the running time with text on screen (captions, titles, graphics). */
  textShare: number;
  longestSilenceSec: number;
  sfxPerMin: number;
}

/** Below this the eye reads a span as "frozen"; ffmpeg's freezedetect noise floor tuned for subtle camera moves. */
const FREEZE_MIN_SEC = 0.5;
/** A closing card may hold this long (a title card needs about 4 s to read) without counting as frozen. */
export const END_CARD_SEC = 4.5;

function spanSum(spans: { start: number; end: number }[], from: number, to: number): number {
  return spans.reduce((s, x) => s + Math.max(0, Math.min(x.end, to) - Math.max(x.start, from)), 0);
}

async function freezeSpans(cfg: Config, file: string, durationSec: number, signal?: AbortSignal): Promise<{ start: number; end: number }[]> {
  const q = await ffmpeg(cfg, [...SAFE_INPUT, '-i', file, '-an', '-vf', `scale=320:-2,freezedetect=n=0.003:d=${FREEZE_MIN_SEC}`, '-f', 'null', '-'], { timeoutMs: cfg.jobTimeoutMs, signal });
  return parseQuality(q.stderr).frozen.map((s) => ({ start: s.start, end: Number.isFinite(s.end) ? s.end : durationSec }));
}

/** The longest near-still stretch of one clip, measured exactly as engagement QC measures the film. */
export async function longestStaticSpan(cfg: Config, file: string, signal?: AbortSignal): Promise<{ sec: number; spans: { start: number; end: number }[] }> {
  const spans = await freezeSpans(cfg, file, classify(await probe(cfg, file, signal)).duration || 0, signal);
  return { sec: Math.max(0, ...spans.map((s) => s.end - s.start)), spans };
}

export async function measureEngagement(cfg: Config, file: string, tl: Timeline, hookSec: number, signal?: AbortSignal): Promise<EngagementReport> {
  const meta = classify(await probe(cfg, file, signal));
  const durationSec = meta.duration || 0;
  const staticSpans = await freezeSpans(cfg, file, durationSec, signal);
  const cuts = (await detectScenes(cfg, file, 0.3, signal)).filter((c) => c.time > 0.2 && c.time < durationSec - 0.2);
  let longestSilenceSec = durationSec;
  if (meta.hasAudio) {
    const silences = await detectSilence(cfg, file, -45, 0.4, signal);
    longestSilenceSec = Math.max(0, ...silences.map((s) => (Number.isFinite(s.end) ? s.end : durationSec) - s.start));
  }
  const fps = tl.fps || 30;
  // Scene detection misses dissolves, so a shot starting on the timeline counts as a change too.
  const shotStarts = new Set(tl.tracks.filter((t) => t.kind === 'video' || t.kind === 'broll').flatMap((t) => t.clips)
    .map((c) => c.start / fps).filter((s) => s > 0.2 && s < durationSec - 0.2));
  const changes = Math.max(cuts.length, shotStarts.size);
  const textClips = tl.tracks.flatMap((t) => (t.kind === 'caption' || t.kind === 'graphics') ? t.clips : t.clips.filter((c) => !!c.text));
  const textSpans = textClips.map((c) => ({ start: c.start / fps, end: (c.start + c.duration) / fps }));
  const textSec = Math.min(durationSec, spanSum(mergeSpans(textSpans), 0, durationSec));
  const sfx = tl.tracks.filter((t) => t.kind === 'sfx').flatMap((t) => t.clips).length;
  const hook = Math.min(hookSec, durationSec);
  return {
    durationSec,
    cutsPer10s: durationSec > 0 ? (changes / durationSec) * 10 : 0,
    staticSpans,
    longestStaticSec: Math.max(0, ...staticSpans.map((s) => s.end - s.start)),
    // The opening "moves" when less than half of it is frozen.
    hookHasMotion: hook > 0 ? spanSum(staticSpans, 0, hook) < hook * 0.5 : false,
    textShare: durationSec > 0 ? textSec / durationSec : 0,
    longestSilenceSec,
    sfxPerMin: durationSec > 0 ? sfx / (durationSec / 60) : 0,
  };
}

function mergeSpans(spans: { start: number; end: number }[]): { start: number; end: number }[] {
  const out: { start: number; end: number }[] = [];
  for (const s of [...spans].sort((a, b) => a.start - b.start)) {
    const last = out[out.length - 1];
    if (last && s.start <= last.end) last.end = Math.max(last.end, s.end);
    else out.push({ ...s });
  }
  return out;
}

const fmt = (n: number) => n.toFixed(1);

/** Frozen stretches longer than the bar, longest first. A closing card held up to END_CARD_SEC is not one. */
export function frozenSpans(r: EngagementReport, bar: EngagementBar): { start: number; end: number }[] {
  const isEndCard = (s: { start: number; end: number }) => s.end >= r.durationSec - 0.2 && s.end - s.start <= END_CARD_SEC;
  return r.staticSpans.filter((s) => !isEndCard(s) && s.end - s.start > bar.maxStaticSec).sort((a, b) => (b.end - b.start) - (a.end - a.start));
}

/** Hard misses (a frozen stretch past twice the bar, a dead opening) and soft ones (everything else under the bar). */
export function engagementMisses(r: EngagementReport, bar: EngagementBar): { hard: string[]; soft: string[] } {
  const hard: string[] = [];
  const soft: string[] = [];
  const worst = frozenSpans(r, bar)[0];
  if (worst) {
    const msg = `The picture is frozen for ${fmt(worst.end - worst.start)} s (${fmt(worst.start)}-${fmt(worst.end)} s); the bar is ${bar.maxStaticSec} s.`;
    (worst.end - worst.start > bar.maxStaticSec * 2 ? hard : soft).push(msg);
  }
  if (!r.hookHasMotion) hard.push(`Nothing moves in the first ${bar.hookSec} s: the opening loses the viewer.`);
  if (r.cutsPer10s < bar.minCutsPer10s) soft.push(`Only ${fmt(r.cutsPer10s)} visual changes per 10 s; the bar is ${bar.minCutsPer10s}.`);
  if (r.longestSilenceSec > bar.maxSilenceSec) soft.push(`A ${fmt(r.longestSilenceSec)} s silence; the bar is ${bar.maxSilenceSec} s.`);
  if (r.sfxPerMin < bar.minSfxPerMin) soft.push(`${fmt(r.sfxPerMin)} sound effects per minute; the bar is ${bar.minSfxPerMin}.`);
  return { hard, soft };
}

/** QC issues for the misses: hard ones block delivery only when the recipe allows it. */
export function engagementIssues(m: { hard: string[]; soft: string[] }, blocks: boolean): { severity: 'error' | 'warning'; code: string; message: string }[] {
  return [
    ...m.hard.map((message) => ({ severity: blocks ? 'error' as const : 'warning' as const, code: 'engagement', message })),
    ...m.soft.map((message) => ({ severity: 'warning' as const, code: 'engagement', message })),
  ];
}
