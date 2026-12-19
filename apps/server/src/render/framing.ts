import type { Timeline } from '@cutroom/shared';
import type { AssetRow } from '../http';

// Framing of footage in the frame: shared by compose (the project's frame) and delivery exports (another aspect).

type Clip = Timeline['tracks'][number]['clips'][number];
type Face = { x: number; y: number };

/** CSS object-position (0..1) that centres `face` (fractions of the source) in a frame-sized crop of the source scaled to cover the frame × `zoom`. */
export function coverFocus(src: { w: number; h: number }, frame: { w: number; h: number }, zoom: number, face: { x: number; y: number }) {
  const s = Math.max(frame.w / src.w, frame.h / src.h) * zoom;
  const along = (f: number, img: number, win: number) => (img - win < 1 ? 0.5 : Math.max(0, Math.min(1, (f * img - win / 2) / (img - win))));
  return { x: along(face.x, src.w * s, frame.w), y: along(face.y, src.h * s, frame.h) };
}

const PUNCH_IN = 1.15;

/**
 * Framing for footage on the video track. A clip shaped unlike the frame (a landscape talking head in a vertical film)
 * fills it, cropped around the speaker's face; with no face found it keeps the blurred-fill look. At each jump cut inside
 * a clip that fills the frame the framing alternates wide and tight (a punch-in on the face), so the cut reads as a
 * camera change. A segment under 0.8 s, or one after such a segment, keeps the framing it follows.
 */
export function frameFootage(tl: Timeline, clips: Map<string, AssetRow>, faces: Record<string, Face>): Timeline {
  const short = 0.8 * tl.fps;
  return { ...tl, tracks: tl.tracks.map((t) => {
    if (t.kind !== 'video') return t;
    let prev: Clip | undefined, tight = false;
    return { ...t, clips: t.clips.map((c) => {
      const a = c.assetId ? clips.get(c.assetId) : undefined;
      if (!a) return c;
      const turned = Math.abs(Number(a.metadata.rotation ?? 0)) % 180 === 90;
      const w = Number((turned ? a.metadata.height : a.metadata.width) ?? 0), h = Number((turned ? a.metadata.width : a.metadata.height) ?? 0);
      const face = faces[c.id] ?? faces[a.id]; // a clip's own face first: a recording with several speakers has one per shot
      const reshaped = Math.abs(w / h - tl.width / tl.height) > 0.15 * (tl.width / tl.height);
      const fills = w > 0 && h > 0 && (!reshaped || !!face);
      if (prev?.assetId !== c.assetId) tight = false;
      else if (fills && c.sourceIn !== prev.sourceIn + prev.duration && c.duration >= short && prev.duration >= short) tight = !tight;
      prev = c;
      if (!fills || (!reshaped && !tight)) return c;
      const zoom = tight ? PUNCH_IN : 1;
      return { ...c, focus: coverFocus({ w, h }, { w: tl.width, h: tl.height }, zoom, face ?? { x: 0.5, y: 0.4 }), transform: { ...c.transform, scale: zoom } };
    }) };
  }) };
}

/**
 * The same timeline in another aspect, for a delivery profile. The short side stays as it is, so every text size (absolute,
 * tuned to that side) and position still fits; footage framing is worked out again for the new shape (a crop around the
 * speaker, punch-ins), and anything else keeps fitting inside the frame over its blurred fill.
 */
export function retarget(tl: Timeline, aspect: number, clips: Map<string, AssetRow>, faces: Record<string, Face>): Timeline {
  const side = Math.min(tl.width, tl.height), even = (x: number) => Math.round(x / 2) * 2;
  const [width, height] = aspect >= 1 ? [even(side * aspect), side] : [side, even(side / aspect)];
  if (width === tl.width && height === tl.height) return tl;
  // Framing made for the old shape goes (focus, and the punch-in zoom that came with it) before it is worked out again.
  const plain = { ...tl, width, height, tracks: tl.tracks.map((t) => (t.kind !== 'video' ? t : {
    ...t, clips: t.clips.map((c) => (c.focus && c.assetId && clips.has(c.assetId) ? { ...c, focus: undefined, transform: { ...c.transform, scale: 1 } } : c)),
  })) };
  return frameFootage(plain, clips, faces);
}
