import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import {
  addClip, emptyTimeline, frameSize, makeClip, ProjectSettingsSchema, secondsToFrames, TextStyleSchema, timelineDuration, TimelineSchema,
  type ProductionScenario, type ProjectSettings, type TextStyle, type Timeline, type Track,
} from '@cutroom/shared';
import type { AssetRow, Ctx } from '../../http';
import { assetKey } from '../../storage';
import { classify, probe } from '../../media/ffmpeg';
import { buildRoughCut, captionClips, timelineWords, type TranscriptSeg } from '../../editing';
import { loadTimeline, saveTimeline } from '../../routes/projects';

/**
 * Turns a generated media file into a first-class, render-ready asset. The renderer only reads
 * assets with status='ready', so generated media is inserted ready. Dedupes by content hash like
 * uploads do. Returns the asset id (existing one on dupe).
 */
export async function ingestGenerated(
  ctx: Ctx, projectId: string, tmpPath: string, displayName: string, role: string,
): Promise<{ assetId: string; duplicate: boolean }> {
  const buf = await fsp.readFile(tmpPath);
  const sha = crypto.createHash('sha256').update(buf).digest('hex');
  const [dupe] = await ctx.db.query<{ id: string }>('SELECT id FROM assets WHERE project_id=$1 AND sha256=$2 AND deleted_at IS NULL', [projectId, sha]);
  if (dupe) return { assetId: dupe.id, duplicate: true };
  const meta = classify(await probe(ctx.cfg, tmpPath));
  const id = crypto.randomUUID();
  const key = assetKey(projectId, id, `original.${meta.ext}`);
  await ctx.storage.putFile(key, tmpPath);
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
 * are standard Windows fonts checked to render through libass (a missing font silently falls back to
 * Arial; see looks.test.ts). Brand fonts and colours from a client profile override these later.
 */
export const LOOKS: Record<ProjectSettings['style'], Look> = {
  clean: {
    title: { font: 'Segoe UI', bold: true, color: '#FFFFFF', accent: '#7CC4FF' },
    caption: { font: 'Segoe UI', bold: true, color: '#FFFFFF', accent: '#7CC4FF', outline: 2 },
    titleAnimation: 'fade', captionAnimation: 'wordByWord',
  },
  energetic: {
    title: { font: 'Impact', bold: false, color: '#FFFFFF', accent: '#FFD23F', outline: 3 },
    caption: { font: 'Impact', bold: false, color: '#FFFFFF', accent: '#FFD23F', outline: 3 },
    titleAnimation: 'pop', captionAnimation: 'wordByWord',
  },
  cinematic: {
    title: { font: 'Palatino Linotype', bold: false, color: '#F2E8D5', accent: '#D9B26F', outline: 1 },
    caption: { font: 'Palatino Linotype', bold: false, color: '#F2E8D5', accent: '#D9B26F', outline: 1.5 },
    titleAnimation: 'fade', captionAnimation: 'fade',
  },
  minimal: {
    title: { font: 'Bahnschrift', bold: false, color: '#FFFFFF', accent: '#FFFFFF', outline: 1 },
    caption: { font: 'Bahnschrift', bold: false, color: '#FFFFFF', accent: '#FFFFFF', outline: 1.5 },
    titleAnimation: 'fade', captionAnimation: 'fade',
  },
  documentary: {
    title: { font: 'Georgia', bold: false, color: '#FFFFFF', accent: '#E8C27A', outline: 2 },
    caption: { font: 'Georgia', bold: false, color: '#FFFFFF', accent: '#E8C27A', outline: 2 },
    titleAnimation: 'fade', captionAnimation: 'fade',
  },
};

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

  const look = LOOKS[settings.style];
  let tl: Timeline = { ...base, captionStyle: TextStyleSchema.parse({ ...base.captionStyle, ...look.caption }) };

  if (input.scenario === 'video_plus_audio' || input.scenario === 'video_only') {
    // ---- Footage-based scenarios ----
    const video = input.footage.find((a) => a.kind === 'video') ?? input.footage[0];
    if (!video) throw new Error('No footage to compose.');
    const srcDur = Number(video.metadata.duration ?? 0);
    const keep = input.footageSegments?.length
      ? input.footageSegments.filter((s) => s.assetId === video.id).map((s) => ({ start: s.start, end: s.end }))
      : [{ start: 0, end: srcDur }];

    if (input.scenario === 'video_plus_audio' && input.sync) {
      // Correct sync: video audio muted, clean audio placed at the aligned offset.
      tl = buildRoughCut(base, video.id, keep, {
        audioAssetId: input.sync.audioAsset.id, offsetSec: input.sync.offsetSec,
        audioDuration: Number(input.sync.audioAsset.metadata.duration ?? 0),
      });
      audioTracks.add('dialogue');
      narrated = true;
      clipCount += tl.tracks.flatMap((t) => t.clips).length;
    } else {
      // video_only (or video_plus_audio with no approved sync): keep the footage's embedded audio.
      if (input.scenario === 'video_plus_audio') warnings.push('No approved sync record — using the footage’s embedded audio instead of the clean audio.');
      let cursor = 0;
      for (const [i, r] of keep.entries()) {
        const len = Math.max(0, r.end - r.start);
        const dur = sec(len);
        if (dur <= 0) continue;
        tl = addClip(tl, trackId('video'), makeClip({
          type: 'media', assetId: video.id, start: cursor, duration: dur, sourceIn: sec(r.start),
          volume: 1, fadeIn: i ? fade : 0, label: video.name, origin: 'ai',
        }));
        clipCount++;
        cursor += dur;
      }
      if (video.metadata.hasAudio) { audioTracks.add('dialogue'); narrated = true; }
      // Extra uploaded voiceover (narration) over footage, if provided.
      if (input.voiceover) {
        const vDur = Number(input.voiceover.metadata.duration ?? 0);
        if (vDur > 0) {
          tl = addClip(tl, trackId('dialogue'), makeClip({
            type: 'media', assetId: input.voiceover.id, start: 0, duration: Math.min(timelineDuration(tl) || sec(vDur), sec(vDur)),
            sourceIn: 0, volume: 1, label: input.voiceover.name, origin: 'ai',
          }));
          clipCount++; audioTracks.add('dialogue'); narrated = true;
        }
      }
    }
  } else {
    // ---- Card-based scenarios (audio_only, idea_only) ----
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
        sourceIn: 0, volume: track === 'music' ? 0.9 : 1, label: input.primaryAudio.name, origin: 'ai',
      }));
      clipCount++; audioTracks.add(track);
      if (input.audioIsSpeech) narrated = true;
    } else if (input.scenario === 'idea_only' && input.voiceover) {
      tl = addClip(tl, trackId('dialogue'), makeClip({
        type: 'media', assetId: input.voiceover.id, start: 0, duration: Math.max(1, Math.min(totalFrames, sec(primaryDur))),
        sourceIn: 0, volume: 1, label: input.voiceover.name, origin: 'ai',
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
