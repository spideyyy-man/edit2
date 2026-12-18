import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  addClip, emptyTimeline, frameSize, makeClip, ProjectSettingsSchema, secondsToFrames, TextStyleSchema, timelineDuration, TimelineSchema,
  type Clip, type ProductionScenario, type ProjectSettings, type TextStyle, type Timeline, type Track,
} from '@cutroom/shared';
import type { AssetRow, Ctx } from '../../http';
import { assetKey } from '../../storage';
import { classify, probe } from '../../media/ffmpeg';
import { buildRoughCut, captionClips, timelineWords, type TranscriptSeg } from '../../editing';
import { loadTimeline, saveTimeline } from '../../routes/projects';
import { ideaShotTimings, type NarrationLine } from './ideaTiming';
import { brandOverride } from './brand';

/** A copy of `file` in the temp folder, which storage may move. */
export async function copyToTmp(ctx: Ctx, file: string): Promise<string> {
  await fsp.mkdir(ctx.cfg.tmpDir, { recursive: true });
  const copy = path.join(ctx.cfg.tmpDir, `ingest-${crypto.randomUUID()}${path.extname(file)}`);
  await fsp.copyFile(file, copy);
  return copy;
}

/**
 * Turns a generated media file into a first-class, render-ready asset. The renderer only reads
 * assets with status='ready', so generated media is inserted ready. Dedupes by content hash like
 * uploads do. Returns the asset id (existing one on dupe). Storage takes the file by moving it; `keep` ingests a
 * copy instead, for a file that lives in a film folder and must stay there.
 */
export async function ingestGenerated(
  ctx: Ctx, projectId: string, tmpPath: string, displayName: string, role: string, keep = false,
): Promise<{ assetId: string; duplicate: boolean }> {
  const buf = await fsp.readFile(tmpPath);
  const sha = crypto.createHash('sha256').update(buf).digest('hex');
  const [dupe] = await ctx.db.query<{ id: string }>('SELECT id FROM assets WHERE project_id=$1 AND sha256=$2 AND deleted_at IS NULL', [projectId, sha]);
  if (dupe) return { assetId: dupe.id, duplicate: true };
  const meta = classify(await probe(ctx.cfg, tmpPath));
  const id = crypto.randomUUID();
  const key = assetKey(projectId, id, `original.${meta.ext}`);
  await ctx.storage.putFile(key, keep ? await copyToTmp(ctx, tmpPath) : tmpPath);
  await ctx.db.query(
    `INSERT INTO assets(id, project_id, kind, role, name, original_name, storage_key, size, sha256, mime, status, metadata)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'ready',$11)`,
    [id, projectId, meta.kind, role, displayName, displayName, key, buf.length, sha, meta.mime, JSON.stringify(meta)],
  );
  return { assetId: id, duplicate: false };
}

export interface ComposeScene {
  index: number;
  durationSec: number;
  onScreenText?: string;
  narration?: string;
  title?: boolean;
  /** Idea-only blueprint: which single text this shot carries. Absent = earlier layering (title + captions). */
  textRole?: 'none' | 'caption' | 'headline' | 'cta';
  /** Idea-only blueprint: the cut into this shot (cut | dissolve | fade). */
  transition?: string;
}

export interface VisualItem {
  sceneIndex: number;
  assetId: string;
  kind: 'image' | 'video';
  durationSec: number;
  /** Generator that produced it (e.g. openai:dall-e-3, pollinations:flux, local:gradient-card). */
  provider?: string;
  /** True when this is the LOCAL gradient fallback, not a real generated image. */
  fallback?: boolean;
  /** The image prompt used (for regeneration / transparency). */
  prompt?: string;
}

/** Everything compose needs; the executor gathers it so compose stays pure timeline assembly. */
export interface ComposeInput {
  scenario: ProductionScenario;
  scenes: ComposeScene[];
  visuals: VisualItem[];
  footage: AssetRow[];
  /** Rough-cut keep ranges (seconds, source time) for the primary footage. */
  footageSegments?: { assetId: string; start: number; end: number }[];
  /** Where each footage clip's speaker's face sits (fractions of the picture), from the face analysis. */
  faces?: Record<string, { x: number; y: number }>;
  /** audio_only: the primary uploaded audio asset to preserve. */
  primaryAudio?: AssetRow | null;
  /** audio_only: true for narration/podcast/mixed, false for music-only. */
  audioIsSpeech?: boolean;
  /** video_plus_audio: approved alignment of the separate clean audio to the primary video. */
  sync?: { audioAsset: AssetRow; offsetSec: number } | null;
  /** Spoken narration (uploaded voiceover or generated TTS) to lay on the dialogue track. */
  voiceover?: AssetRow | null;
  /** Uploaded music to score the piece. */
  music?: AssetRow | null;
  /** Source-time transcripts by asset id; captions are mapped onto the assembled timeline. */
  transcripts?: Map<string, TranscriptSeg[]>;
  /** Captions stage applied and approved — build transcript captions when a transcript is available. */
  wantCaptions: boolean;
  /** When there is no transcript, caption from scene narration text (idea/audio speech only). */
  addCaptionsFromNarration: boolean;
  /** idea_only: where each storyboard line sits in the joined narration file (voiceover stage). */
  narrationLines?: NarrationLine[];
  /** idea_only: the blueprint's art direction for typography. */
  direction?: { typeface: string; palette: string[] };
  /** The client's brand colours and fonts; they override the style's look for titles and captions. */
  brand?: { colors?: string[]; fonts?: string[] } | null;
  /** Footage types: sourced B-roll cutaways, timeline seconds (broll stage). */
  cutaways?: { assetId: string; atSec: number; durationSec: number }[];
  /** Sound-effect cues, timeline seconds (sound stage). */
  sfxCues?: { assetId: string; atSec: number; durationSec: number; gainDb: number; label?: string }[];
}

export interface ComposeResult {
  revision: number;
  durationFrames: number;
  clipCount: number;
  hasAudio: boolean;
  /** True only when spoken audio (dialogue/voiceover/clean-audio or audio-only speech) is actually placed. */
  narrated: boolean;
  audioTracks: string[];
  warnings: string[];
}

/**
 * Where a scene's on-screen title graphic goes, so it never collides with bottom captions.
 * Scene 0 is a centred title card; later scenes are lower-thirds — but when captions occupy the
 * bottom of the frame, the lower-third is raised to the upper third instead of overlapping them.
 */
export function titleGraphicPlacement(
  sceneIndex: number, bottomCaptions: boolean,
): { template: 'title' | 'lowerThird'; style?: { y: number } } {
  if (sceneIndex === 0) return { template: 'title' };
  return bottomCaptions ? { template: 'lowerThird', style: { y: 0.16 } } : { template: 'lowerThird' };
}

type Anim = 'fade' | 'pop' | 'wordByWord';
export interface Look { title: Partial<TextStyle>; caption: Partial<TextStyle>; titleAnimation: Anim; captionAnimation: Anim }

/**
 * Type and motion for each style a person can pick, so productions don't all share one look. Fonts
 * are the app's bundled open fonts (skills-assets/fonts), so a render looks the same on Windows and on the
 * Linux server; a missing font silently falls back (see looks.test.ts). A client's brand colours and font
 * override these (see brandedLook).
 */
export const LOOKS: Record<ProjectSettings['style'], Look> = {
  clean: {
    title: { font: 'Inter', bold: true, color: '#FFFFFF', accent: '#7CC4FF' },
    caption: { font: 'Inter', bold: true, color: '#FFFFFF', accent: '#7CC4FF', outline: 2 },
    titleAnimation: 'fade', captionAnimation: 'wordByWord',
  },
  energetic: {
    title: { font: 'Bebas Neue', bold: false, color: '#FFFFFF', accent: '#FFD23F', outline: 3 },
    caption: { font: 'Bebas Neue', bold: false, color: '#FFFFFF', accent: '#FFD23F', outline: 3 },
    titleAnimation: 'pop', captionAnimation: 'wordByWord',
  },
  cinematic: {
    title: { font: 'EB Garamond', bold: false, color: '#F2E8D5', accent: '#D9B26F', outline: 1 },
    caption: { font: 'EB Garamond', bold: false, color: '#F2E8D5', accent: '#D9B26F', outline: 1.5 },
    titleAnimation: 'fade', captionAnimation: 'fade',
  },
  minimal: {
    title: { font: 'Barlow', bold: false, color: '#FFFFFF', accent: '#FFFFFF', outline: 1 },
    caption: { font: 'Barlow', bold: false, color: '#FFFFFF', accent: '#FFFFFF', outline: 1.5 },
    titleAnimation: 'fade', captionAnimation: 'fade',
  },
  documentary: {
    title: { font: 'Source Serif 4', bold: false, color: '#FFFFFF', accent: '#E8C27A', outline: 2 },
    caption: { font: 'Source Serif 4', bold: false, color: '#FFFFFF', accent: '#E8C27A', outline: 2 },
    titleAnimation: 'fade', captionAnimation: 'fade',
  },
};

/** A look with a client's brand over it (brandOverride says which fields). No brand: the look itself. */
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
export function frameFootage(tl: Timeline, clips: Map<string, AssetRow>, faces: Record<string, { x: number; y: number }>): Timeline {
  const short = 0.8 * tl.fps;
  return { ...tl, tracks: tl.tracks.map((t) => {
    if (t.kind !== 'video') return t;
    let prev: Clip | undefined, tight = false;
    return { ...t, clips: t.clips.map((c) => {
      const a = c.assetId ? clips.get(c.assetId) : undefined;
      if (!a) return c;
      const turned = Math.abs(Number(a.metadata.rotation ?? 0)) % 180 === 90;
      const w = Number((turned ? a.metadata.height : a.metadata.width) ?? 0), h = Number((turned ? a.metadata.width : a.metadata.height) ?? 0);
      const face = faces[a.id];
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

export function brandedLook(look: Look, brand: ComposeInput['brand']): Look {
  return brand ? { ...look, title: { ...look.title, ...brandOverride(brand, look.title, true) }, caption: { ...look.caption, ...brandOverride(brand, look.caption, false) } } : look;
}

/** Splits a line into caption phrases of at most `maxWords` words, timed by length across `spanFrames`. */
export function phrases(text: string, spanFrames: number, maxWords: number): { text: string; start: number; dur: number; words: { text: string; start: number; end: number }[] }[] {
  const toks = text.split(/\s+/).filter(Boolean);
  const groups: string[][] = [];
  for (let i = 0; i < toks.length; i += maxWords) groups.push(toks.slice(i, i + maxWords));
  // Rebalance a dangling short last phrase ("... the way.") with the one before it.
  if (groups.length > 1 && groups[groups.length - 1]!.length < 3) {
    const both = [...groups[groups.length - 2]!, ...groups.pop()!];
    const half = Math.ceil(both.length / 2);
    groups[groups.length - 1] = both.slice(0, half); groups.push(both.slice(half));
  }
  const weight = (w: string) => w.length + 1;
  const total = toks.reduce((s, w) => s + weight(w), 0) || 1;
  let at = 0;
  return groups.map((g, gi) => {
    const gw = g.reduce((s, w) => s + weight(w), 0);
    const len = gi === groups.length - 1 ? Math.max(1, spanFrames - at) : Math.max(1, Math.round((gw / total) * spanFrames));
    let w0 = 0;
    const words = g.map((w) => { const st = Math.round((w0 / gw) * len); w0 += weight(w); return { text: w, start: st, end: Math.round((w0 / gw) * len) }; });
    const out = { text: g.join(' '), start: at, dur: len, words };
    at += len;
    return out;
  });
}

export async function projectFrame(ctx: Ctx, projectId: string): Promise<{ settings: ProjectSettings; width: number; height: number }> {
  const [row] = await ctx.db.query<{ settings: unknown }>('SELECT settings FROM projects WHERE id=$1', [projectId]);
  const settings = ProjectSettingsSchema.parse(row?.settings ?? {});
  return { settings, ...frameSize(settings) };
}

/**
 * Assembles a canonical timeline for a production and writes it as a new revision of the project's
 * single timeline (reusing saveTimeline and the shared edit ops — no duplicated timeline/render
 * logic). The scenario decides how audio is handled so the exported MP4 always carries the correct
 * original audio:
 *   - audio_only        → the uploaded audio is placed full-length (dialogue for speech, music track
 *                          for music-only) and visuals are laid across its exact duration.
 *   - video_plus_audio  → buildRoughCut applies the approved sync offset, mutes the video's embedded
 *                          scratch audio and uses the clean audio as dialogue (no double dialogue).
 *   - video_only        → the footage keeps its original embedded audio; uploaded music/voiceover add.
 *   - idea_only         → generated/uploaded narration + music when present; otherwise honestly silent.
 */
export async function composeProductionTimeline(
  ctx: Ctx, projectId: string, userId: string | null, input: ComposeInput,
): Promise<ComposeResult> {
  const { settings, width, height } = await projectFrame(ctx, projectId);
  const fps = settings.fps;
  const sec = (s: number) => secondsToFrames(s, fps);
  const base = emptyTimeline(fps, width, height);
  const trackId = (k: Track['kind']) => base.tracks.find((t) => t.kind === k)!.id;
  const fade = Math.round(fps * 0.25);
  const warnings: string[] = [];
  const audioTracks = new Set<string>();
  let narrated = false;
  let clipCount = 0;

  const look = brandedLook(LOOKS[settings.style], input.brand);
  let tl: Timeline = { ...base, captionStyle: TextStyleSchema.parse({ ...base.captionStyle, ...look.caption }) };

  if (input.scenario === 'video_plus_audio' || input.scenario === 'video_only') {
    // ---- Footage-based scenarios ----
    const clips = new Map(input.footage.filter((a) => a.kind === 'video').map((a) => [a.id, a]));
    // The cut: the rough cut's ranges in order (possibly over several clips), else every clip whole.
    const cut = (input.footageSegments?.length ? input.footageSegments : [...clips.values()].map((v) => ({ assetId: v.id, start: 0, end: Number(v.metadata.duration ?? 0) })))
      .filter((s) => clips.has(s.assetId));
    const video = clips.get(cut[0]?.assetId ?? '');
    if (!video) throw new Error('No footage to compose.');
    // Clean audio is synced to one clip, so that path keeps only the first clip's ranges.
    const keep = cut.filter((s) => s.assetId === video.id).map((s) => ({ start: s.start, end: s.end }));

    if (input.scenario === 'video_plus_audio' && input.sync) {
      // Correct sync: video audio muted, clean audio placed at the aligned offset.
      tl = buildRoughCut(base, video.id, keep, {
        audioAssetId: input.sync.audioAsset.id, offsetSec: input.sync.offsetSec,
        audioDuration: Number(input.sync.audioAsset.metadata.duration ?? 0),
      });
      tl = { ...tl, tracks: tl.tracks.map((t) => (t.kind === 'dialogue' ? { ...t, clips: t.clips.map((c) => ({ ...c, denoise: true })) } : t)) };
      audioTracks.add('dialogue');
      narrated = true;
      clipCount += tl.tracks.flatMap((t) => t.clips).length;
    } else {
      // video_only (or video_plus_audio with no approved sync): keep the footage's embedded audio.
      if (input.scenario === 'video_plus_audio') warnings.push('No approved sync record — using the footage’s embedded audio instead of the clean audio.');
      let cursor = 0;
      for (const [i, r] of cut.entries()) {
        const v = clips.get(r.assetId)!;
        const dur = sec(Math.max(0, r.end - r.start));
        if (dur <= 0) continue;
        tl = addClip(tl, trackId('video'), makeClip({
          type: 'media', assetId: v.id, start: cursor, duration: dur, sourceIn: sec(r.start),
          volume: 1, fadeIn: i ? fade : 0, label: v.name, origin: 'ai', denoise: !!v.metadata.hasAudio,
        }));
        clipCount++;
        cursor += dur;
      }
      if (cut.some((r) => clips.get(r.assetId)!.metadata.hasAudio)) { audioTracks.add('dialogue'); narrated = true; }
      // Extra uploaded voiceover (narration) over footage, if provided.
      if (input.voiceover) {
        const vDur = Number(input.voiceover.metadata.duration ?? 0);
        if (vDur > 0) {
          tl = addClip(tl, trackId('dialogue'), makeClip({
            type: 'media', assetId: input.voiceover.id, start: 0, duration: Math.min(timelineDuration(tl) || sec(vDur), sec(vDur)),
            sourceIn: 0, volume: 1, label: input.voiceover.name, origin: 'ai', denoise: true,
          }));
          clipCount++; audioTracks.add('dialogue'); narrated = true;
        }
      }
    }
    tl = frameFootage(tl, clips, input.faces ?? {});
  } else if (input.scenario === 'idea_only' && (input.narrationLines?.length || (!input.voiceover && input.scenes.some((s) => s.textRole)))) {
    // ---- Idea-only: the blueprint's shot list, cut on the measured narration ----
    const timings = ideaShotTimings(input.scenes, input.narrationLines ?? []);
    const n = timings.length;
    const visualsByScene = new Map(input.visuals.map((v) => [v.sceneIndex, v]));
    // A shot whose visual failed holds the nearest real neighbour instead of leaving a black hole.
    const cover: (VisualItem | undefined)[] = input.scenes.map((s) => visualsByScene.get(s.index));
    let coverageRepairs = 0;
    for (let i = 0; i < n; i++) if (!cover[i]) { const nb = cover.slice(0, i).reverse().find(Boolean) ?? cover.slice(i + 1).find(Boolean); if (nb) { cover[i] = nb; coverageRepairs++; } }
    const videoTrack = trackId('video'), brollTrack = trackId('broll');
    const dir = input.direction;
    for (const [i, scene] of input.scenes.entries()) {
      const t = timings[i]!;
      const start = sec(t.start), dur = Math.max(1, sec(t.length));
      const last = i === n - 1;
      const nextOverlap = last ? 0 : sec(timings[i + 1]!.overlap);
      // Dissolves alternate shots between the video (bottom) and b-roll (top) tracks: a top shot fades
      // in over the one below and later fades out to reveal the next. A hard cut is an overlap of 0.
      const top = i % 2 === 1;
      const fadeIn = top ? sec(t.overlap) : i === 0 ? sec(0.6) : 0;
      const fadeOut = last ? sec(0.9) : top ? nextOverlap : 0;
      const vis = cover[i];
      if (vis) {
        const held = !visualsByScene.get(scene.index);
        tl = addClip(tl, top ? brollTrack : videoTrack, makeClip({
          type: 'media', assetId: vis.assetId, start, duration: dur, sourceIn: 0, volume: 0, fadeIn, fadeOut,
          label: `Shot ${scene.index + 1}${held ? ' (held)' : ''}`, origin: 'ai',
        }));
        clipCount++;
      }
      // Narration: one dialogue clip per shot, cut from the joined narration file at the line's offset.
      if (input.voiceover && t.speech) {
        tl = addClip(tl, trackId('dialogue'), makeClip({
          type: 'media', assetId: input.voiceover.id, start: sec(t.speech.start), duration: Math.max(1, Math.ceil(t.speech.duration * fps)),
          sourceIn: Math.floor(t.speech.offset * fps), volume: 1, label: `Line ${scene.index + 1}`, origin: 'ai',
        }));
        clipCount++; audioTracks.add('dialogue'); narrated = true;
      }
      // Text: the blueprint's textRole picks ONE message per shot. Scenes without a role (no blueprint)
      // keep the earlier layering: a title graphic plus narration captions.
      const role = scene.textRole;
      const headline = role === 'headline' || role === 'cta' || (!role && !!scene.onScreenText?.trim());
      if (headline && scene.onScreenText?.trim()) {
        const tStart = start + sec(t.overlap) + sec(0.2);
        const tDur = Math.max(fps, start + dur - nextOverlap - sec(0.2) - tStart);
        const legacy = !role ? titleGraphicPlacement(i, !!input.addCaptionsFromNarration) : null;
        const style = role
          ? { ...look.title, ...(dir ? { font: dir.typeface, accent: dir.palette[dir.palette.length - 1], ...brandOverride(input.brand, look.title, true) } : {}), size: Math.round(height * (role === 'cta' ? 0.075 : 0.09)), x: 0.5, y: role === 'cta' ? 0.55 : 0.5, align: 'center' as const, outline: 0, background: null }
          : { ...look.title, ...(legacy!.style ?? {}) };
        tl = addClip(tl, trackId('graphics'), makeClip({
          type: 'text', start: tStart, duration: tDur, text: scene.onScreenText.trim(),
          template: role ? 'title' : legacy!.template, style, animation: role ? (role === 'cta' ? 'fade' : 'slideUp') : look.titleAnimation, origin: 'ai',
        }));
        clipCount++;
      }
      const captioned = role === 'caption' || !role;
      if (input.addCaptionsFromNarration && captioned && scene.narration?.trim()) {
        // Caption the spoken span (or, unvoiced, the shot's core), in short phrases that never wrap twice.
        const span = t.speech
          ? { start: sec(t.speech.start), dur: Math.max(fps, Math.round(t.speech.duration * fps)) }
          : { start: start + sec(t.overlap), dur: Math.max(fps, dur - sec(t.overlap) - nextOverlap) };
        for (const ph of phrases(scene.narration.trim().slice(0, 400), span.dur, role ? 7 : 400)) {
          tl = addClip(tl, trackId('caption'), makeClip({
            type: 'text', template: 'caption', animation: look.captionAnimation, words: ph.words, start: span.start + ph.start, duration: ph.dur, text: ph.text, origin: 'ai',
          }));
          clipCount++;
        }
      }
    }
    if (!n) warnings.push('No shots were planned; the video will show a black background.');
    else if (coverageRepairs > 0) warnings.push(`${coverageRepairs} shot(s) had no visual of their own; each holds the nearest real shot so there is no black gap.`);
  } else {
    // ---- Card-based scenarios (audio_only, and idea_only with an uploaded voiceover) ----
    // Decide the spine: a primary spoken/music audio drives total length; otherwise scene durations do.
    const primary = input.scenario === 'audio_only' ? input.primaryAudio ?? null : input.voiceover ?? null;
    const primaryDur = primary ? Number(primary.metadata.duration ?? 0) : 0;
    const sceneTotal = input.scenes.reduce((s, sc) => s + Math.max(1, sc.durationSec || 3), 0) || 1;
    const totalFrames = primary && primaryDur > 0 ? sec(primaryDur) : sec(sceneTotal);

    // Will captions occupy the bottom of the frame? If so, scene titles are raised to avoid overlap.
    const musicOnly = input.scenario === 'audio_only' && !input.audioIsSpeech;
    const hasTranscriptCaps = !!(input.wantCaptions && input.transcripts && input.transcripts.size);
    const bottomCaptions = hasTranscriptCaps || (input.addCaptionsFromNarration && !musicOnly);

    // Lay visuals with TRUE CROSS-DISSOLVES. The timeline forbids same-track overlap, so consecutive
    // scenes alternate between the video (bottom) and b-roll (top) tracks and overlap by `fade`. The
    // render draws b-roll over video, so: a b-roll scene fades IN (dissolves over the video scene
    // beneath) and later fades OUT (revealing the next video scene underneath). Video scenes carry no
    // fades of their own (they are revealed/covered by the b-roll clip above), except the first opens
    // from black and the last closes to black. Result: smooth dissolves, no dip-to-black, no overlap error.
    const visualsByScene = new Map(input.visuals.map((v) => [v.sceneIndex, v]));
    const n = input.scenes.length;
    const hasAudioSpine = !!primary && primaryDur > 0;
    const lens = input.scenes.map((scene) => Math.max(fps, Math.round(totalFrames * (Math.max(1, scene.durationSec || 3) / sceneTotal))));
    const placed: { start: number; dur: number }[] = [];
    let c = 0;
    for (let i = 0; i < n; i++) {
      const start = i === 0 ? 0 : c - fade; // overlap the previous scene by one transition
      placed.push({ start, dur: lens[i]! });
      c = start + lens[i]!;
    }
    // With an audio spine, hold the last visual so the visuals cover the whole audio track.
    if (hasAudioSpine && placed.length) placed[n - 1]!.dur = Math.max(fps, totalFrames - placed[n - 1]!.start);

    // Visual-coverage repair. A scene whose own visual failed to generate would leave its slot with NO
    // clip — a black hole. Worse, an uncovered span is treated as *intentional* black downstream, so it
    // would never even be flagged. Guarantee every slot is covered: use the scene's own visual, else the
    // nearest adjacent REAL visual (held via the render's last-frame fill). This reuses real adjacent
    // pixels and never fabricates footage; the only honest keyless alternative to a black gap.
    const cover: (VisualItem | undefined)[] = input.scenes.map((s) => visualsByScene.get(s.index));
    let coverageRepairs = 0;
    {
      let prev: VisualItem | undefined;
      for (let i = 0; i < n; i++) { if (cover[i]) prev = cover[i]; else if (prev) { cover[i] = prev; coverageRepairs++; } }
      let next: VisualItem | undefined;
      for (let i = n - 1; i >= 0; i--) {
        const own = visualsByScene.get(input.scenes[i]!.index);
        if (own) next = own; else if (!cover[i] && next) { cover[i] = next; coverageRepairs++; }
      }
    }

    const videoTrack = trackId('video'), brollTrack = trackId('broll');
    for (const [i, scene] of input.scenes.entries()) {
      const { start, dur } = placed[i]!;
      const last = i === n - 1;
      const top = i % 2 === 1;                 // odd scenes ride the b-roll track (drawn on top)
      let fadeIn = 0, fadeOut = 0;
      if (top) { fadeIn = fade; fadeOut = fade; }        // dissolve in over, then out to reveal, the neighbour
      else { if (i === 0) fadeIn = fade; if (last) fadeOut = fade; } // bottom: only open/close to black
      const vis = cover[i];
      const held = !!vis && !visualsByScene.get(scene.index); // covered by a neighbour, not its own visual
      if (vis) {
        tl = addClip(tl, top ? brollTrack : videoTrack, makeClip({
          type: 'media', assetId: vis.assetId, start, duration: dur, sourceIn: 0,
          volume: 0, fadeIn, fadeOut, label: `Scene ${scene.index + 1}${held ? ' (held)' : ''}`, origin: 'ai',
        }));
        clipCount++;
      }
      if (scene.onScreenText?.trim()) {
        const place = titleGraphicPlacement(i, bottomCaptions);
        tl = addClip(tl, trackId('graphics'), makeClip({
          type: 'text', start: start + fade, duration: Math.max(fps, dur - fade * 2), text: scene.onScreenText.trim(),
          template: place.template, style: { ...look.title, ...(place.style ?? {}) }, animation: look.titleAnimation, origin: 'ai',
        }));
        clipCount++;
      }
    }
    if (!placed.length) warnings.push('No visuals were produced; the video will show a black background.');
    else if (coverageRepairs > 0) warnings.push(`${coverageRepairs} scene(s) had no generated visual; covered by holding the adjacent shot so there is no black gap.`);

    // Place the primary audio.
    if (input.scenario === 'audio_only' && input.primaryAudio) {
      const track: Track['kind'] = input.audioIsSpeech ? 'dialogue' : 'music';
      tl = addClip(tl, trackId(track), makeClip({
        type: 'media', assetId: input.primaryAudio.id, start: 0, duration: Math.max(1, totalFrames),
        sourceIn: 0, volume: track === 'music' ? 0.9 : 1, label: input.primaryAudio.name, origin: 'ai', denoise: track === 'dialogue',
      }));
      clipCount++; audioTracks.add(track);
      if (input.audioIsSpeech) narrated = true;
    } else if (input.scenario === 'idea_only' && input.voiceover) { // uploaded voiceover, no line timings
      tl = addClip(tl, trackId('dialogue'), makeClip({
        type: 'media', assetId: input.voiceover.id, start: 0, duration: Math.max(1, Math.min(totalFrames, sec(primaryDur))),
        sourceIn: 0, volume: 1, label: input.voiceover.name, origin: 'ai', denoise: true,
      }));
      clipCount++; audioTracks.add('dialogue'); narrated = true;
    }

    // Scene-narration captions when there is NO transcript (and not music-only).
    const hasTranscript = !!(input.wantCaptions && input.transcripts && input.transcripts.size);
    if (input.addCaptionsFromNarration && !hasTranscript && !(input.scenario === 'audio_only' && !input.audioIsSpeech)) {
      for (const [i, scene] of input.scenes.entries()) {
        const { start, dur } = placed[i]!;
        // Inset to the scene core so consecutive captions don't overlap on the single caption track
        // (scene clips themselves overlap by `fade` for the dissolve).
        if (scene.narration?.trim()) {
          const text = scene.narration.trim().slice(0, 200);
          const dcap = Math.max(fps, dur - fade * 2);
          const toks = text.split(/\s+/).filter(Boolean);
          // Even per-word timings (frames, relative to clip start) so idea-only captions highlight
          // word-by-word even without a spoken transcript — approximate, matched to the caption's span.
          const words = toks.map((w, k) => ({ text: w, start: Math.round((k * dcap) / toks.length), end: Math.round(((k + 1) * dcap) / toks.length) }));
          tl = addClip(tl, trackId('caption'), makeClip({
            type: 'text', template: 'caption', animation: look.captionAnimation, words, start: start + fade, duration: dcap, text, origin: 'ai',
          }));
          clipCount++;
        }
      }
    }
  }

  // ---- Shared: uploaded music bed (any scenario) and transcript captions ----
  const total = timelineDuration(tl);
  // B-roll cutaways over the cut at their planned times; one that would start past the end is dropped.
  for (const c of input.cutaways ?? []) {
    const start = sec(c.atSec);
    const duration = Math.min(sec(c.durationSec), total - start);
    if (duration < 1) continue;
    tl = addClip(tl, trackId('broll'), makeClip({ type: 'media', assetId: c.assetId, start, duration, sourceIn: 0, volume: 0, label: 'B-roll', origin: 'ai' }));
    clipCount++;
  }
  // Sound effects on the sfx track at their cue gain; one track, so a cue that would overlap the last is skipped.
  let sfxEnd = 0;
  for (const c of [...(input.sfxCues ?? [])].sort((a, b) => a.atSec - b.atSec)) {
    const start = sec(c.atSec);
    const duration = Math.min(sec(c.durationSec), total - start);
    if (duration < 1 || start < sfxEnd) continue;
    tl = addClip(tl, trackId('sfx'), makeClip({ type: 'media', assetId: c.assetId, start, duration, sourceIn: 0, volume: 10 ** (c.gainDb / 20), label: c.label ?? 'SFX', origin: 'ai' }));
    sfxEnd = start + duration;
    clipCount++; audioTracks.add('sfx');
  }
  if (input.music && total > 0 && !(input.scenario === 'audio_only' && !input.audioIsSpeech)) {
    const mDur = Number(input.music.metadata.duration ?? 0);
    if (mDur > 0) {
      // A bed under dialogue sits low (0.35); when music is the ONLY audio (e.g. a silent idea video),
      // it carries the piece, so place it up front (0.8). Final level is normalised by the loudness QC.
      const soleAudio = !audioTracks.has('dialogue');
      tl = addClip(tl, trackId('music'), makeClip({
        type: 'media', assetId: input.music.id, start: 0, duration: Math.min(total, sec(mDur)),
        sourceIn: 0, volume: soleAudio ? 0.8 : 0.35, fadeOut: fps, label: input.music.name, origin: 'ai',
      }));
      clipCount++; audioTracks.add('music');
    }
  }
  // Transcript captions: map the source-time transcript onto the assembled timeline (real words).
  if (input.wantCaptions && input.transcripts && input.transcripts.size) {
    const words = timelineWords(tl, input.transcripts);
    if (words.length) {
      // AI-Production captions animate word-by-word (karaoke highlight); the manual route stays plain.
      const clips = captionClips(tl, words, 42, look.captionAnimation).filter((c) => c.start < total);
      const capTrack = trackId('caption');
      tl = { ...tl, tracks: tl.tracks.map((t) => (t.id === capTrack ? { ...t, clips } : t)) };
      clipCount += clips.length;
    } else warnings.push('Captions were requested but no transcript word covers the timeline.');
  }

  if (timelineDuration(tl) === 0) throw new Error('Nothing to compose: no visuals, footage or audio were produced.');

  const current = await loadTimeline(ctx, projectId);
  const saved = await saveTimeline(ctx, projectId, TimelineSchema.parse(tl), {
    baseRevision: current.revision, snapshotLabel: 'Before AI composition', userId: userId ?? undefined,
  });
  return {
    revision: saved.revision, durationFrames: timelineDuration(tl), clipCount,
    hasAudio: audioTracks.size > 0, narrated, audioTracks: [...audioTracks], warnings,
  };
}

/**
 * The film crew's editable timeline: the editor's picture and the mixer's three stems, nothing else. The picture
 * carries the captions, so there is no caption track. Each stem is one clip at its gain (dB); the music's ducking is
 * already in its stem, so its track does not duck again. Written as a new revision like `composeProductionTimeline`.
 */
export async function composeCrewTimeline(
  ctx: Ctx, projectId: string, userId: string | null,
  o: { pictureAssetId: string; stems: { voice: string; music: string; sfx: string }; gains: { voice: number; music: number; sfx: number } },
): Promise<{ timelineVersion: number }> {
  const { settings, width, height } = await projectFrame(ctx, projectId);
  const ids = [o.pictureAssetId, o.stems.voice, o.stems.music, o.stems.sfx];
  const rows = await ctx.db.query<{ id: string; metadata: { duration?: number } | null }>('SELECT id, metadata FROM assets WHERE project_id=$1 AND id = ANY($2::uuid[])', [projectId, ids]);
  const frames = (id: string) => {
    const seconds = Number(rows.find((r) => r.id === id)?.metadata?.duration ?? 0);
    if (!(seconds > 0)) throw new Error(`Asset ${id} has no duration, so it cannot be placed on the timeline.`);
    return secondsToFrames(seconds, settings.fps);
  };
  const base = emptyTimeline(settings.fps, width, height);
  const audio: [Track['kind'], string, string, number][] = [['dialogue', 'Voice', o.stems.voice, o.gains.voice], ['music', 'Music', o.stems.music, o.gains.music], ['sfx', 'Effects', o.stems.sfx, o.gains.sfx]];
  let tl: Timeline = {
    ...base,
    tracks: base.tracks.filter((t) => t.kind !== 'caption').map((t) => {
      const a = audio.find(([kind]) => kind === t.kind);
      return a ? { ...t, name: a[1], duck: false, volume: 1 } : t;
    }),
  };
  const track = (kind: Track['kind']) => tl.tracks.find((t) => t.kind === kind)!.id;
  tl = addClip(tl, track('video'), makeClip({ type: 'media', assetId: o.pictureAssetId, start: 0, duration: frames(o.pictureAssetId), sourceIn: 0, volume: 0, label: 'Film', origin: 'ai' }));
  for (const [kind, name, assetId, gainDb] of audio)
    tl = addClip(tl, track(kind), makeClip({ type: 'media', assetId, start: 0, duration: frames(assetId), sourceIn: 0, volume: 10 ** (gainDb / 20), label: name, origin: 'ai' }));
  const current = await loadTimeline(ctx, projectId);
  const saved = await saveTimeline(ctx, projectId, TimelineSchema.parse(tl), { baseRevision: current.revision, snapshotLabel: 'Before the film crew mix', userId: userId ?? undefined });
  return { timelineVersion: saved.revision };
}
