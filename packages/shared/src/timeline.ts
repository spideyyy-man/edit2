import { z } from 'zod';

// ---------- Canonical timeline document ----------
// Persisted as one validated JSON document per project (see ARCHITECTURE.md, "Timeline storage").

export const TRACK_KINDS = ['video', 'broll', 'graphics', 'caption', 'dialogue', 'music', 'sfx'] as const;
export type TrackKind = (typeof TRACK_KINDS)[number];
export const VISUAL_KINDS: readonly TrackKind[] = ['video', 'broll', 'graphics', 'caption'];
export const isAudioTrack = (k: TrackKind) => k === 'dialogue' || k === 'music' || k === 'sfx';

export const GRAPHIC_TEMPLATES = ['title', 'lowerThird', 'callout', 'kinetic', 'highlight', 'caption', 'plain'] as const;
export const ANIMATIONS = ['none', 'fade', 'slideUp', 'pop', 'typewriter', 'wordByWord'] as const;

const frames = z.number().int().min(0);

export const TextStyleSchema = z.object({
  font: z.string().max(80).regex(/^[\w \-]+$/).default('Arial'),
  size: z.number().min(8).max(400).default(64),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/).default('#FFFFFF'),
  accent: z.string().regex(/^#[0-9a-fA-F]{6}$/).default('#F5C542'),
  background: z.string().regex(/^#[0-9a-fA-F]{6}$/).nullable().default(null),
  backgroundOpacity: z.number().min(0).max(1).default(0.6),
  outline: z.number().min(0).max(20).default(2),
  bold: z.boolean().default(true),
  /** Vertical anchor: 0 = top, 1 = bottom (fraction of frame height). */
  y: z.number().min(0).max(1).default(0.85),
  x: z.number().min(0).max(1).default(0.5),
  align: z.enum(['left', 'center', 'right']).default('center'),
});
export type TextStyle = z.infer<typeof TextStyleSchema>;

export const TransformSchema = z.object({
  x: z.number().min(-1).max(2).default(0.5),
  y: z.number().min(-1).max(2).default(0.5),
  scale: z.number().min(0.05).max(10).default(1),
  opacity: z.number().min(0).max(1).default(1),
});

export const EqSchema = z.object({
  low: z.number().min(-24).max(24).default(0),
  mid: z.number().min(-24).max(24).default(0),
  high: z.number().min(-24).max(24).default(0),
});

export const ClipSchema = z.object({
  id: z.string().min(1).max(64),
  type: z.enum(['media', 'text', 'shape']),
  assetId: z.string().nullable().default(null),
  /** Timeline position, frames. */
  start: frames,
  duration: z.number().int().min(1),
  /** Offset into the source, frames at timeline fps. */
  sourceIn: frames.default(0),
  label: z.string().max(200).default(''),
  volume: z.number().min(0).max(4).default(1),
  fadeIn: frames.default(0),
  fadeOut: frames.default(0),
  /** Cross-dissolve from the clip this one touches before it on the same picture track. */
  dissolve: frames.default(0),
  eq: EqSchema.optional(),
  denoise: z.boolean().default(false),
  transform: TransformSchema.default({}),
  /** Fill the frame and crop at this point, as CSS object-position (0..1 per axis); transform.scale then zooms in. Unset: fit inside. */
  focus: z.object({ x: z.number().min(0).max(1), y: z.number().min(0).max(1) }).optional(),
  text: z.string().max(2000).optional(),
  template: z.enum(GRAPHIC_TEMPLATES).optional(),
  animation: z.enum(ANIMATIONS).default('none'),
  style: TextStyleSchema.partial().optional(),
  /** For words-with-timing captions (frames relative to clip start). */
  words: z.array(z.object({ text: z.string(), start: frames, end: frames })).optional(),
  shape: z.object({ color: z.string().regex(/^#[0-9a-fA-F]{6}$/), w: z.number().min(0).max(1), h: z.number().min(0).max(1) }).optional(),
  origin: z.enum(['manual', 'ai', 'rule']).default('manual'),
  suggestionId: z.string().nullable().default(null),
});
export type Clip = z.infer<typeof ClipSchema>;
export type ClipInput = z.input<typeof ClipSchema>;

export const TrackSchema = z.object({
  id: z.string().min(1).max(64),
  kind: z.enum(TRACK_KINDS),
  name: z.string().max(80),
  muted: z.boolean().default(false),
  hidden: z.boolean().default(false),
  solo: z.boolean().default(false),
  volume: z.number().min(0).max(4).default(1),
  /** Music/sfx: lower this track while dialogue is present. */
  duck: z.boolean().default(false),
  clips: z.array(ClipSchema).default([]),
});
export type Track = z.infer<typeof TrackSchema>;

export const TimelineSchema = z.object({
  schemaVersion: z.literal(1).default(1),
  fps: z.number().positive().max(120),
  width: z.number().int().min(16).max(7680),
  height: z.number().int().min(16).max(4320),
  tracks: z.array(TrackSchema).max(32),
  captionStyle: TextStyleSchema.default({}),
});
export type Timeline = z.infer<typeof TimelineSchema>;

/** Per-template style defaults. Shared so the browser preview and the renderer lay text out identically. */
export const TEMPLATE_DEFAULTS: Record<string, Partial<TextStyle>> = {
  title: { size: 110, y: 0.5, x: 0.5, align: 'center' },
  lowerThird: { size: 54, y: 0.86, x: 0.06, align: 'left', background: '#111111', backgroundOpacity: 0.75 },
  callout: { size: 48, y: 0.25, x: 0.5, background: '#F5C542', color: '#111111', backgroundOpacity: 0.95 },
  kinetic: { size: 96, y: 0.5, x: 0.5 },
  highlight: { size: 72, y: 0.5, x: 0.5 },
  plain: { size: 64 },
  caption: {},
};

export function resolveTextStyle(tl: Pick<Timeline, 'captionStyle'>, c: Pick<Clip, 'template' | 'style'>): TextStyle {
  const base = c.template === 'caption' ? tl.captionStyle : TextStyleSchema.parse({});
  return TextStyleSchema.parse({ ...base, ...TEMPLATE_DEFAULTS[c.template ?? 'plain'], ...(c.style ?? {}) });
}

// ---------- Construction ----------

let counter = 0;
export function newId(prefix = 'c'): string {
  counter = (counter + 1) % 1e6;
  return `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}${counter.toString(36)}`;
}

export function makeClip(input: Omit<ClipInput, 'id'> & { id?: string }): Clip {
  return ClipSchema.parse({ id: input.id ?? newId('c'), ...input });
}

export function emptyTimeline(fps: number, width: number, height: number): Timeline {
  const t = (id: string, kind: TrackKind, name: string, extra: Partial<Track> = {}) =>
    TrackSchema.parse({ id, kind, name, ...extra });
  return TimelineSchema.parse({
    fps,
    width,
    height,
    tracks: [
      t('v1', 'video', 'Main video'),
      t('v2', 'broll', 'B-roll'),
      t('g1', 'graphics', 'Graphics'),
      t('c1', 'caption', 'Captions'),
      t('a1', 'dialogue', 'Dialogue'),
      t('a2', 'music', 'Music', { duck: true, volume: 0.5 }),
      t('a3', 'sfx', 'Sound effects'),
    ],
  });
}

// ---------- Queries ----------

export const clipEnd = (c: Pick<Clip, 'start' | 'duration'>) => c.start + c.duration;

export function timelineDuration(tl: Timeline): number {
  let end = 0;
  for (const t of tl.tracks) for (const c of t.clips) end = Math.max(end, clipEnd(c));
  return end;
}

export function findClip(tl: Timeline, clipId: string): { track: Track; clip: Clip } | null {
  for (const track of tl.tracks) {
    const clip = track.clips.find((c) => c.id === clipId);
    if (clip) return { track, clip };
  }
  return null;
}

export function overlaps(a: Pick<Clip, 'start' | 'duration'>, b: Pick<Clip, 'start' | 'duration'>): boolean {
  return a.start < clipEnd(b) && b.start < clipEnd(a);
}

/** Returns the id of a clip on `track` that would overlap `candidate`, ignoring `candidate.id` itself. */
export function collision(track: Track, candidate: Pick<Clip, 'id' | 'start' | 'duration'>): string | null {
  return track.clips.find((c) => c.id !== candidate.id && overlaps(c, candidate))?.id ?? null;
}

/** Validates structural invariants the schema can't express. Returns human-readable problems. */
export function validateTimeline(tl: Timeline): string[] {
  const problems: string[] = [];
  const ids = new Set<string>();
  for (const track of tl.tracks) {
    const sorted = [...track.clips].sort((a, b) => a.start - b.start);
    for (let i = 0; i < sorted.length; i++) {
      const c = sorted[i]!;
      if (ids.has(c.id)) problems.push(`Duplicate clip id ${c.id}`);
      ids.add(c.id);
      const next = sorted[i + 1];
      if (next && overlaps(c, next)) problems.push(`Clips ${c.id} and ${next.id} overlap on track ${track.name}`);
      if (c.type === 'media' && !c.assetId) problems.push(`Media clip ${c.id} has no asset`);
      if (c.fadeIn + c.fadeOut > c.duration) problems.push(`Fades on ${c.id} are longer than the clip`);
    }
  }
  return problems;
}

/**
 * A clip as its picture plays: it fades in over the clip it dissolves from (the one it touches before), and stays on screen
 * under the clip that dissolves in after it. Its sound keeps the clip's own cut. Other clips come back as they are.
 */
export function pictureOf(track: Track, clip: Clip): Clip {
  if (isAudioTrack(track.kind) || clip.type !== 'media') return clip;
  const media = track.clips.filter((c) => c.type === 'media');
  const next = media.find((c) => c.start === clipEnd(clip));
  const into = media.some((c) => clipEnd(c) === clip.start) ? Math.min(clip.dissolve, clip.duration) : 0;
  const tail = next ? Math.min(next.dissolve, next.duration) : 0;
  return { ...clip, duration: clip.duration + tail, fadeIn: into || clip.fadeIn, fadeOut: tail ? 0 : clip.fadeOut };
}

// ---------- Pure edit operations (return a new timeline; never mutate) ----------

export class EditError extends Error {}

function mapTracks(tl: Timeline, fn: (t: Track) => Track): Timeline {
  return { ...tl, tracks: tl.tracks.map(fn) };
}

function sortClips(clips: Clip[]): Clip[] {
  return [...clips].sort((a, b) => a.start - b.start);
}

/** Fades that no longer fit a shortened clip shrink together, so neither edge loses its fade. */
function fitFades<T extends Pick<Clip, 'duration' | 'fadeIn' | 'fadeOut'>>(c: T): T {
  const total = c.fadeIn + c.fadeOut;
  if (total <= c.duration) return c;
  const k = c.duration / total;
  return { ...c, fadeIn: Math.floor(c.fadeIn * k), fadeOut: Math.floor(c.fadeOut * k) };
}

export function addClip(tl: Timeline, trackId: string, clip: Clip): Timeline {
  const track = tl.tracks.find((t) => t.id === trackId);
  if (!track) throw new EditError(`No track ${trackId}`);
  const hit = collision(track, clip);
  if (hit) throw new EditError(`Clip would overlap ${hit}`);
  return mapTracks(tl, (t) => (t.id === trackId ? { ...t, clips: sortClips([...t.clips, clip]) } : t));
}

export function updateClip(tl: Timeline, clipId: string, patch: Partial<Omit<Clip, 'id'>>): Timeline {
  const found = findClip(tl, clipId);
  if (!found) throw new EditError(`No clip ${clipId}`);
  const next = fitFades(ClipSchema.parse({ ...found.clip, ...patch, id: clipId }));
  const hit = collision(found.track, next);
  if (hit) throw new EditError(`Clip would overlap ${hit}`);
  return mapTracks(tl, (t) =>
    t.id === found.track.id ? { ...t, clips: sortClips(t.clips.map((c) => (c.id === clipId ? next : c))) } : t,
  );
}

export function removeClip(tl: Timeline, clipId: string): Timeline {
  if (!findClip(tl, clipId)) throw new EditError(`No clip ${clipId}`);
  return mapTracks(tl, (t) => ({ ...t, clips: t.clips.filter((c) => c.id !== clipId) }));
}

/** Moves a clip to `start` (and optionally another track). Rejects overlaps. */
export function moveClip(tl: Timeline, clipId: string, start: number, toTrackId?: string): Timeline {
  const found = findClip(tl, clipId);
  if (!found) throw new EditError(`No clip ${clipId}`);
  const target = toTrackId ? tl.tracks.find((t) => t.id === toTrackId) : found.track;
  if (!target) throw new EditError(`No track ${toTrackId}`);
  if (isAudioTrack(target.kind) !== isAudioTrack(found.track.kind)) throw new EditError('Cannot move between audio and visual tracks');
  const moved = { ...found.clip, start: Math.max(0, Math.round(start)) };
  const hit = collision(target, moved);
  if (hit) throw new EditError(`Clip would overlap ${hit}`);
  const without = removeClip(tl, clipId);
  return addClip(without, target.id, moved);
}

/**
 * Trims an edge. `edge: 'start'` moves the in-point (and sourceIn) — `edge: 'end'` changes duration.
 * `newFrame` is a timeline frame. Clamped to keep at least 1 frame and sourceIn >= 0.
 */
export function trimClip(tl: Timeline, clipId: string, edge: 'start' | 'end', newFrame: number): Timeline {
  const found = findClip(tl, clipId);
  if (!found) throw new EditError(`No clip ${clipId}`);
  const c = found.clip;
  const end = clipEnd(c);
  if (edge === 'end') {
    const newEnd = Math.max(c.start + 1, Math.round(newFrame));
    return updateClip(tl, clipId, { duration: newEnd - c.start });
  }
  // A media clip can't start before its source begins.
  const minStart = c.type === 'media' ? c.start - c.sourceIn : 0;
  const newStart = Math.min(end - 1, Math.max(minStart, 0, Math.round(newFrame)));
  const delta = newStart - c.start;
  return updateClip(tl, clipId, {
    start: newStart,
    duration: end - newStart,
    sourceIn: c.type === 'media' ? c.sourceIn + delta : c.sourceIn,
    // Word times count from the clip's start, so they move the other way to stay on the speech.
    ...(c.words ? { words: c.words.map((w) => ({ ...w, start: Math.max(0, w.start - delta), end: Math.max(0, w.end - delta) })) } : {}),
  });
}

/** Splits a clip at timeline frame `at`. Returns the timeline and the id of the right-hand piece. */
export function splitClip(tl: Timeline, clipId: string, at: number): { timeline: Timeline; rightId: string } {
  const found = findClip(tl, clipId);
  if (!found) throw new EditError(`No clip ${clipId}`);
  const c = found.clip;
  const f = Math.round(at);
  if (f <= c.start || f >= clipEnd(c)) throw new EditError('Split point must be inside the clip');
  const leftDur = f - c.start;
  const left: Clip = { ...c, duration: leftDur, fadeOut: 0 };
  const right: Clip = {
    ...c,
    id: newId('c'),
    start: f,
    duration: c.duration - leftDur,
    sourceIn: c.type === 'media' ? c.sourceIn + leftDur : c.sourceIn,
    fadeIn: 0,
    dissolve: 0,
    words: c.words?.filter((w) => w.start >= leftDur).map((w) => ({ ...w, start: w.start - leftDur, end: w.end - leftDur })),
  };
  if (left.words) left.words = left.words.filter((w) => w.start < leftDur).map((w) => ({ ...w, end: Math.min(w.end, leftDur) }));
  const timeline = mapTracks(tl, (t) =>
    t.id === found.track.id ? { ...t, clips: sortClips([...t.clips.filter((x) => x.id !== clipId), fitFades(left), fitFades(right)]) } : t,
  );
  return { timeline, rightId: right.id };
}

/** Snaps `frame` to the nearest point within `threshold` frames, else returns it unchanged. */
export function snap(frame: number, points: number[], threshold: number): number {
  let best = frame;
  let bestDist = threshold + 1;
  for (const p of points) {
    const d = Math.abs(p - frame);
    if (d <= threshold && d < bestDist) {
      best = p;
      bestDist = d;
    }
  }
  return best;
}

/** Clip edges + playhead + zero, excluding the clip being dragged. */
export function snapPoints(tl: Timeline, excludeClipId?: string, playhead?: number): number[] {
  const pts = [0];
  if (playhead !== undefined) pts.push(playhead);
  for (const t of tl.tracks) for (const c of t.clips) if (c.id !== excludeClipId) pts.push(c.start, clipEnd(c));
  return pts;
}

/** Converts every frame value to a new fps (project frame-rate change). */
export function rescaleTimeline(tl: Timeline, fps: number): Timeline {
  const r = (f: number) => Math.round((f * fps) / tl.fps);
  // Both edges are rounded, never the length, so clips that touched still touch and none overlap.
  const rescaled = (clips: Clip[]): Clip[] => {
    let free = 0;
    return sortClips(clips).map((c) => {
      const start = Math.max(free, r(c.start));
      free = Math.max(start + 1, r(clipEnd(c)));
      return fitFades({
        ...c,
        start,
        duration: free - start,
        sourceIn: r(c.sourceIn),
        fadeIn: r(c.fadeIn),
        fadeOut: r(c.fadeOut),
        dissolve: r(c.dissolve),
        words: c.words?.map((w) => ({ ...w, start: r(w.start), end: r(w.end) })),
      });
    });
  };
  return {
    ...tl,
    fps,
    tracks: tl.tracks.map((t) => ({ ...t, clips: rescaled(t.clips) })),
  };
}

/** Clips active at `frame` on visible/unmuted tracks, in compositing order (bottom first). */
export function activeClipsAt(tl: Timeline, frame: number): { track: Track; clip: Clip }[] {
  const out: { track: Track; clip: Clip }[] = [];
  for (const track of tl.tracks)
    for (const clip of track.clips) if (frame >= clip.start && frame < clipEnd(clip)) out.push({ track, clip });
  return out;
}
