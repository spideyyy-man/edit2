import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { ASPECT_PRESETS, clipEnd, DELIVERY_PROFILES, frameSize, isAudioTrack, LOUDNESS_TARGETS, TimelineSchema, type Aspect, type ExportSettings, type ProjectSettings, type Timeline } from '@cutroom/shared';
import { FONTS_DIR } from '../ai/design';
import { gradeFilter } from './grade';
import type { AssetRow, Ctx } from '../http';
import { PermanentError, type Handler } from '../jobs';
import { classify, detectQuality, ffmpeg, filterScriptArgs, measureLoudnessR128, probe, SAFE_INPUT } from '../media/ffmpeg';
import { cloudRender } from './cloud';
import { retarget } from './framing';
import { buildRenderPlan, QUALITY, type RenderAsset } from './plan';
import { audible, limiterLevel, loudnessScore, masteringGainDb, needsMastering, onTarget } from './revise';
import { exportKey } from '../storage';
import { ensureRenderRoom } from '../routes/assets';

export async function renderAssets(ctx: Ctx, projectId: string): Promise<Map<string, RenderAsset>> {
  const rows = await ctx.db.query<AssetRow>(`SELECT * FROM assets WHERE project_id=$1 AND deleted_at IS NULL AND status='ready'`, [projectId]);
  return new Map(rows.map((a) => [a.id, {
    id: a.id, path: a.storage_key, kind: a.kind, hasVideo: !!a.metadata.hasVideo, hasAudio: !!a.metadata.hasAudio, duration: Number(a.metadata.duration ?? 0),
  }]));
}

/** Seconds where no visible video/image clip covers the frame (intentional black). */
export function uncovered(tl: Timeline): { start: number; end: number }[] {
  const spans = tl.tracks.filter((t) => !t.hidden && !isAudioTrack(t.kind) && t.kind !== 'caption')
    .flatMap((t) => t.clips.filter((c) => c.type === 'media').map((c) => [c.start, clipEnd(c)] as const)).sort((a, b) => a[0] - b[0]);
  const end = Math.max(0, ...tl.tracks.flatMap((t) => t.clips.map(clipEnd)));
  const out: { start: number; end: number }[] = [];
  let cur = 0;
  for (const [s, e] of spans) {
    if (s > cur) out.push({ start: cur / tl.fps, end: s / tl.fps });
    cur = Math.max(cur, e);
  }
  if (cur < end) out.push({ start: cur / tl.fps, end: end / tl.fps });
  return out;
}

/** Renders the timeline snapshot stored in the job payload, then validates the file it produced. */
export const renderHandler: Handler = async (jc) => {
  const { exportId, settings, timeline } = jc.job.payload as { exportId: string; settings: ExportSettings; timeline: unknown };
  let tl = TimelineSchema.parse(timeline);
  const [project] = await jc.db.query<{ settings: { aspect: Aspect; resolution: '1080p'; style?: ProjectSettings['style']; grade?: ProjectSettings['grade'] } }>('SELECT settings FROM projects WHERE id=$1', [jc.job.project_id]);
  if (!project) throw new PermanentError('Project deleted');
  const grade = gradeFilter(project.settings.grade ?? 'auto', project.settings.style ?? 'clean', !settings.preview);
  // A delivery profile can ask for another shape: the timeline is retargeted to it (footage reframed around the speaker).
  const profile = DELIVERY_PROFILES[settings.profile ?? 'project'];
  const aspect = profile.aspect ?? project.settings.aspect;
  if (aspect !== project.settings.aspect) {
    const videos = await jc.db.query<AssetRow>(`SELECT * FROM assets WHERE project_id=$1 AND deleted_at IS NULL AND status='ready' AND kind='video'`, [jc.job.project_id]);
    const faces = await jc.db.query<{ asset_id: string; data: { center: { x: number; y: number } | null } }>(
      `SELECT asset_id, data FROM analysis_results WHERE kind='faces' AND source='real' AND asset_id = ANY($1::uuid[])`, [videos.map((v) => v.id)]);
    const shape = ASPECT_PRESETS[aspect];
    tl = retarget(tl, shape.width / shape.height, new Map(videos.map((v) => [v.id, v])), Object.fromEntries(faces.filter((f) => f.data?.center).map((f) => [f.asset_id, f.data.center!])));
    await jc.log(`Delivering for ${profile.label}: the ${project.settings.aspect} timeline retargeted to ${aspect}.`);
  }
  let { width, height } = frameSize({ aspect, resolution: settings.resolution });
  if (settings.preview) [width, height] = [Math.round((width * 540) / height / 2) * 2, 540];
  const fps = settings.fps ?? tl.fps;
  const assets = await renderAssets(jc, jc.job.project_id);
  // ffmpeg reads relative keys from the storage root; make sure every used file is there (S3: download to cache).
  for (const id of new Set(tl.tracks.flatMap((t) => t.clips.map((c) => c.assetId)))) {
    const a = id ? assets.get(id) : undefined;
    if (a) await jc.storage.ensureLocal(a.path);
  }
  const workRel = `_render/${jc.job.id}-${crypto.randomBytes(3).toString('hex')}`;
  const workAbs = jc.storage.pathFor(workRel);
  await fsp.mkdir(workAbs, { recursive: true });
  const q = settings.preview ? QUALITY.draft : QUALITY[settings.quality];
  const expectedBlack = uncovered(tl);
  const tol = 2 / fps + 0.05;

  const target = LOUDNESS_TARGETS[settings.loudness ?? 'web']; // exports queued before phase 8 have no field
  let planDuration = 0;

  /** Validates the ACTUAL file: decodable, duration, size, audio, black/frozen picture, loudness. */
  async function verify(outAbs: string, warnings: string[]) {
    const meta = classify(await probe(jc.cfg, outAbs, jc.signal));
    const quality = await detectQuality(jc.cfg, outAbs, true, jc.signal);
    const loud = await measureLoudnessR128(jc.cfg, outAbs, jc.signal);
    const unexpectedBlack = quality.black.filter((b) => !expectedBlack.some((e) => b.start >= e.start - 0.5 && Math.min(b.end, planDuration) <= e.end + 0.5));
    const checks = [
      { id: 'decodable', ok: meta.kind === 'video', detail: `${meta.videoCodec}/${meta.audioCodec}` },
      { id: 'duration', ok: Math.abs(meta.duration - planDuration) <= tol, detail: `${meta.duration.toFixed(3)} s (expected ${planDuration.toFixed(3)} s)` },
      { id: 'resolution', ok: meta.width === width && meta.height === height, detail: `${meta.width}x${meta.height}` },
      { id: 'audio', ok: meta.hasAudio, detail: meta.hasAudio ? `${meta.audioChannels} ch ${meta.sampleRate} Hz` : 'missing' },
      { id: 'black_frames', ok: unexpectedBlack.length === 0, detail: unexpectedBlack.length ? unexpectedBlack.map((b) => `${b.start.toFixed(1)}-${b.end.toFixed(1)}s`).join(', ') : 'none unexpected' },
      { id: 'frozen_frames', ok: true, warn: quality.frozen.length > 0, detail: quality.frozen.length ? quality.frozen.map((b) => `${b.start.toFixed(1)}-${Math.min(b.end, planDuration).toFixed(1)}s`).join(', ') : 'none' },
      ...(profile.maxSec ? [{ id: 'length', ok: true, warn: meta.duration > profile.maxSec, detail: `${meta.duration.toFixed(1)} s (${profile.label} takes up to ${profile.maxSec} s)` }] : []),
      {
        id: 'loudness', ok: true, warn: audible(loud) && !onTarget(loud, target),
        detail: audible(loud)
          ? `${loud.lufs} LUFS, true peak ${loud.truePeakDb} dBTP (target ${target.lufs} LUFS, peak ≤ ${target.truePeakDb} dBTP)`
          : 'no audible audio to level',
      },
    ];
    const blocking = checks.filter((c) => !c.ok && ['decodable', 'duration', 'resolution'].includes(c.id));
    return { outAbs, meta, loud, checks, blocking, warnings };
  }

  /** Renders the timeline once and verifies the file it produced. */
  async function renderPass(outName: string) {
    const rel = `${workRel}/${outName}`;
    const look = { width, height, fps, ...q, audioKbps: settings.audioBitrateKbps, burnCaptions: settings.burnCaptions, grade };
    const plan = buildRenderPlan(tl, assets, { ...look, assPath: `${workRel}/overlay.ass`, fontsDir: path.join(FONTS_DIR, 'ttf'), output: rel });
    planDuration = plan.duration;
    if (settings.where === 'cloud') {
      const warnings = await cloudRender(jc, tl, assets, look, jc.storage.pathFor(rel));
      // A retry would spend the person's plan again on the same film.
      return verify(jc.storage.pathFor(rel), warnings).catch((e: Error) => { throw jc.signal.aborted ? e : new PermanentError(`The film from the cloud could not be checked: ${e.message}`); });
    }
    await fsp.writeFile(path.join(workAbs, 'overlay.ass'), plan.ass, 'utf8');
    await fsp.writeFile(path.join(workAbs, 'graph.txt'), plan.filter, 'utf8');
    await ffmpeg(jc.cfg, ['-protocol_whitelist', 'file', ...plan.inputs, ...(await filterScriptArgs(jc.cfg, `${workRel}/graph.txt`)), '-progress', 'pipe:1', '-nostats', ...plan.outputArgs], {
      cwd: jc.storage.root, signal: jc.signal, timeoutMs: jc.job.timeout_ms,
      onLine: (l) => { const m = /^out_time_us=(\d+)/.exec(l); if (m) void jc.progress(0.9 * Math.min(1, Number(m[1]) / 1e6 / plan.duration)); },
    });
    return verify(jc.storage.pathFor(rel), plan.warnings);
  }

  /** Audio-only mastering: video stream copied bit-for-bit, whole-mix gain then a peak limiter. */
  async function masterPass(src: Awaited<ReturnType<typeof renderPass>>, gainDb: number, outName: string) {
    const outAbs = path.join(workAbs, outName);
    await ffmpeg(jc.cfg, [...SAFE_INPUT, '-i', src.outAbs, '-map', '0:v:0', '-map', '0:a:0', '-c:v', 'copy',
      '-af', `volume=${gainDb.toFixed(2)}dB,alimiter=limit=${limiterLevel(target).toFixed(4)}:level=disabled:latency=1`,
      '-c:a', 'aac', '-b:a', `${settings.audioBitrateKbps}k`, '-ar', '48000', '-movflags', '+faststart', '-y', outAbs], { signal: jc.signal, timeoutMs: jc.job.timeout_ms });
    return verify(outAbs, src.warnings);
  }

  try {
    if (settings.where !== 'cloud') await ensureRenderRoom(jc).catch((e: Error) => { throw new PermanentError(e.message); });
    await jc.db.query(`UPDATE exports SET status='rendering' WHERE id=$1`, [exportId]);
    await jc.log(`Rendering at ${width}x${height} ${fps} fps…`);
    let best = await renderPass('out.mp4');
    for (const w of best.warnings) await jc.log(w, 'warn');
    if (best.blocking.length) throw new (settings.where === 'cloud' ? PermanentError : Error)(`Output validation failed: ${best.blocking.map((c) => `${c.id} ${c.detail}`).join('; ')}`);

    // ---- Audio post: master the measured mix to the delivery loudness target. Each round is an
    // audio-only pass (seconds, not a re-render) and is kept only if it measures closer to target.
    // Bounded by QC_REVISE_ROUNDS. Previews are mastered too: QC judges the preview, and an unmastered
    // one was rejected for loudness the export would have fixed. The passes are audio-only and cheap.
    const rounds = jc.cfg.qcReviseRounds;
    const revisions: { round: number; gainDb: number; lufs: number | null; truePeakDb: number | null; kept: boolean }[] = [];
    let masterGainDb = 0;
    for (let r = 1; r <= rounds; r++) {
      if (!needsMastering(best.loud, target)) break;
      const gainDb = masteringGainDb(best.loud, target);
      await jc.log(`Mastering ${r}: ${best.loud.lufs} LUFS, true peak ${best.loud.truePeakDb} dBTP → ${gainDb >= 0 ? '+' : ''}${gainDb.toFixed(1)} dB with a limiter (target ${target.lufs} LUFS).`);
      let cand: Awaited<ReturnType<typeof renderPass>>;
      try { cand = await masterPass(best, gainDb, `master${r}.mp4`); }
      catch (e) { await jc.log(`Mastering ${r} failed (${(e as Error).message}); keeping the previous version.`, 'warn'); break; }
      const improved = cand.blocking.length === 0 && loudnessScore(cand.loud, target) + 0.25 < loudnessScore(best.loud, target);
      revisions.push({ round: r, gainDb, lufs: cand.loud.lufs, truePeakDb: cand.loud.truePeakDb, kept: improved });
      if (!improved) { await jc.log(`Mastering ${r} did not get closer to target; kept the previous version.`); break; }
      best = cand; masterGainDb += gainDb;
    }

    const key = exportKey(jc.job.project_id, exportId);
    await jc.storage.putFile(key, best.outAbs);
    const size = (await fsp.stat(jc.storage.pathFor(key))).size;
    await jc.db.query(`UPDATE exports SET status='succeeded', storage_key=$2, size=$3, probe=$4, qc=$5, finished_at=now() WHERE id=$1`, [
      exportId, key, size, JSON.stringify(best.meta), JSON.stringify({ checks: best.checks, warnings: best.warnings, revisions, masterGainDb, loudness: { target: settings.loudness ?? 'web', ...target, measured: best.loud } }),
    ]);
    return { exportId, size, duration: best.meta.duration, checks: best.checks, revisions };
  } finally {
    await fsp.rm(workAbs, { recursive: true, force: true });
  }
};
