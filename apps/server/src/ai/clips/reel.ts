import {
  addClip, emptyTimeline, frameSize, makeClip, TextStyleSchema, TimelineSchema, type ProjectSettings, type Timeline, type Track,
} from '@cutroom/shared';
import type { AssetRow } from '../../http';
import { buildRoughCut, captionClips, keepRanges, proposeCuts, timelineWords, type Range, type TranscriptSeg } from '../../editing';
import { frameFootage } from '../../render/framing';
import { LOOKS } from '../production/compose';

/** One clip as a vertical reel (spec 2026-12-19 §2): pauses and fillers out, framed on whoever speaks, captioned word by word. */

const MIN_PIECE = 0.5;

/** The parts of start..end that stay: no long pauses, fillers or false starts, and a new piece at every shot change so each can be framed on its own. */
export function reelRanges(clip: Range, duration: number, silences: Range[], segs: TranscriptSeg[], shots: number[]): Range[] {
  const words = segs.flatMap((s) => s.words ?? []).filter((w) => w.end > clip.start && w.start < clip.end);
  const cuts = proposeCuts(duration, silences, { minSilence: 0.6, padding: 0.12, removeFillers: true, pacing: { maxHold: 0.4 } }, words);
  return keepRanges(duration, cuts)
    .map((r) => ({ start: Math.max(r.start, clip.start), end: Math.min(r.end, clip.end) }))
    .filter((r) => r.end - r.start >= 0.2)
    .flatMap((r) => {
      const out: Range[] = [];
      let start = r.start;
      for (const s of shots) if (s - start >= MIN_PIECE && r.end - s >= MIN_PIECE) { out.push({ start, end: s }); start = s; }
      return [...out, { start, end: r.end }];
    });
}

export type Face = { x: number; y: number };

/** `faces` holds one face per kept range (null = none found there); `anyone` stands in for a range without one. */
export function reelTimeline(o: {
  asset: AssetRow; keep: Range[]; faces: (Face | null)[]; anyone: Face | null; transcript: TranscriptSeg[]; settings: ProjectSettings; hook: string | null;
}): Timeline {
  const { width, height } = frameSize(o.settings);
  const look = LOOKS[o.settings.style];
  const base = emptyTimeline(o.settings.fps, width, height);
  const id = (kind: Track['kind']) => base.tracks.find((t) => t.kind === kind)!.id;
  let tl: Timeline = { ...base, captionStyle: TextStyleSchema.parse({ ...base.captionStyle, ...look.caption }) };
  tl = buildRoughCut(tl, o.asset.id, o.keep, null);
  const footage = tl.tracks.find((t) => t.id === id('video'))!.clips;
  if (!footage.length) throw new Error('Nothing is left of this clip once its pauses are cut.');
  // buildRoughCut makes one clip per range, in order, and drops none here: every range is longer than a frame.
  const faces = Object.fromEntries(footage.map((c, i) => [c.id, o.faces[i] ?? o.anyone] as const).filter((f): f is [string, Face] => !!f[1]));
  tl = frameFootage(tl, new Map([[o.asset.id, o.asset]]), faces);
  tl = { ...tl, tracks: tl.tracks.map((t) => (t.kind === 'video' ? { ...t, clips: t.clips.map((c) => ({ ...c, denoise: true, origin: 'ai' as const })) } : t)) };
  const captions = captionClips(tl, timelineWords(tl, new Map([[o.asset.id, o.transcript]])), 24, look.captionAnimation);
  tl = { ...tl, tracks: tl.tracks.map((t) => (t.id === id('caption') ? { ...t, clips: captions } : t)) };
  if (o.hook) {
    const end = footage.at(-1)!.start + footage.at(-1)!.duration;
    tl = addClip(tl, id('graphics'), makeClip({
      type: 'text', template: 'title', start: 0, duration: Math.min(end, Math.round(2.6 * tl.fps)), text: o.hook, animation: look.titleAnimation, origin: 'ai',
      style: { ...look.title, size: Math.round(width * 0.085), x: 0.5, y: 0.2 },
    }));
  }
  return TimelineSchema.parse(tl);
}
