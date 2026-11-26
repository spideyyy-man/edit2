import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { clipEnd, frameSize, isAudioTrack, TimelineSchema, type ExportSettings, type Timeline } from '@cutroom/shared';
import type { AssetRow, Ctx } from '../http';
import { PermanentError, type Handler } from '../jobs';
import { classify, detectQuality, ffmpeg, filterScriptArgs, measureLoudness, probe } from '../media/ffmpeg';
import { buildRenderPlan, QUALITY, type RenderAsset } from './plan';
import { audioNeedsRevision, loudnessScore, planMasterGain } from './revise';
import { exportKey } from '../storage';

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
  const tl = TimelineSchema.parse(timeline);
  const [project] = await jc.db.query<{ settings: { aspect: '16:9'; resolution: '1080p' } }>('SELECT settings FROM projects WHERE id=$1', [jc.job.project_id]);
  if (!project) throw new PermanentError('Project deleted');
  let { width, height } = frameSize({ aspect: project.settings.aspect, resolution: settings.resolution });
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

  /** Renders one pass at a given master gain and measures the ACTUAL output file it produced. */
  async function renderPass(masterGain: number, outName: string) {
    const rel = `${workRel}/${outName}`;
    const plan = buildRenderPlan(tl, assets, {
      width, height, fps, ...q, audioKbps: settings.audioBitrateKbps, burnCaptions: settings.burnCaptions,
      assPath: `${workRel}/overlay.ass`, output: rel, masterGain,
    });
    await fsp.writeFile(path.join(workAbs, 'overlay.ass'), plan.ass, 'utf8');
    await fsp.writeFile(path.join(workAbs, 'graph.txt'), plan.filter, 'utf8');
    await ffmpeg(jc.cfg, ['-protocol_whitelist', 'file', ...plan.inputs, ...(await filterScriptArgs(jc.cfg, `${workRel}/graph.txt`)), '-progress', 'pipe:1', '-nostats', ...plan.outputArgs], {
      cwd: jc.storage.root, signal: jc.signal, timeoutMs: jc.job.timeout_ms,
      onLine: (l) => { const m = /^out_time_us=(\d+)/.exec(l); if (m) void jc.progress(0.9 * Math.min(1, Number(m[1]) / 1e6 / plan.duration)); },
    });
    const outAbs = jc.storage.pathFor(rel);
    const meta = classify(await probe(jc.cfg, outAbs, jc.signal));
    const quality = await detectQuality(jc.cfg, outAbs, true, jc.signal);
    const loud = await measureLoudness(jc.cfg, outAbs, jc.signal);
    const unexpectedBlack = quality.black.filter((b) => !expectedBlack.some((e) => b.start >= e.start - 0.5 && Math.min(b.end, plan.duration) <= e.end + 0.5));
    const checks = [
      { id: 'decodable', ok: meta.kind === 'video', detail: `${meta.videoCodec}/${meta.audioCodec}` },
      { id: 'duration', ok: Math.abs(meta.duration - plan.duration) <= tol, detail: `${meta.duration.toFixed(3)} s (expected ${plan.duration.toFixed(3)} s)` },
      { id: 'resolution', ok: meta.width === width && meta.height === height, detail: `${meta.width}x${meta.height}` },
      { id: 'audio', ok: meta.hasAudio, detail: meta.hasAudio ? `${meta.audioChannels} ch ${meta.sampleRate} Hz` : 'missing' },
      { id: 'black_frames', ok: unexpectedBlack.length === 0, detail: unexpectedBlack.length ? unexpectedBlack.map((b) => `${b.start.toFixed(1)}-${b.end.toFixed(1)}s`).join(', ') : 'none unexpected' },
      { id: 'frozen_frames', ok: true, warn: quality.frozen.length > 0, detail: quality.frozen.length ? quality.frozen.map((b) => `${b.start.toFixed(1)}-${Math.min(b.end, plan.duration).toFixed(1)}s`).join(', ') : 'none' },
      { id: 'audio_clipping', ok: !loud.clipping, detail: `peak ${loud.maxDb} dB, mean ${loud.meanDb} dB` },
    ];
    const blocking = checks.filter((c) => !c.ok && ['decodable', 'duration', 'resolution'].includes(c.id));
    return { outAbs, meta, loud, checks, blocking, warnings: plan.warnings };
  }

  try {
    await jc.db.query(`UPDATE exports SET status='rendering' WHERE id=$1`, [exportId]);
    await jc.log(`Rendering at ${width}x${height} ${fps} fps…`);
    let best = await renderPass(1, 'out.mp4');
    for (const w of best.warnings) await jc.log(w, 'warn');
    if (best.blocking.length) throw new Error(`Output validation failed: ${best.blocking.map((c) => `${c.id} ${c.detail}`).join('; ')}`);

    // ---- Autonomous QC revision: correct a too-quiet / clipping mix measured on the REAL output.
    // Re-render at a computed master gain and keep the version objectively closer to target loudness;
    // never finalise a worse one. Bounded by QC_REVISE_ROUNDS; skipped for preview renders.
    const rounds = settings.preview ? 0 : jc.cfg.qcReviseRounds;
    const target = jc.cfg.qcTargetDb;
    const revisions: { round: number; gain: number; meanDb: number; maxDb: number; clipping: boolean; kept: boolean }[] = [];
    let appliedGain = 1;
    for (let r = 1; r <= rounds; r++) {
      if (!audioNeedsRevision(best.loud, target)) break;
      const gain = Math.max(0.1, Math.min(8, appliedGain * planMasterGain(best.loud, target)));
      if (Math.abs(gain - appliedGain) < 0.03) break;
      await jc.log(`QC revision ${r}: mix mean ${best.loud.meanDb} dB${best.loud.clipping ? ' (clipping)' : ''} → re-rendering at ${gain.toFixed(2)}× (target ${target} dB).`, 'warn');
      let cand: Awaited<ReturnType<typeof renderPass>>;
      try { cand = await renderPass(gain, `rev${r}.mp4`); }
      catch (e) { await jc.log(`QC revision ${r} render failed (${(e as Error).message}); keeping the previous version.`, 'warn'); break; }
      const improved = cand.blocking.length === 0 && loudnessScore(cand.loud, target) + 0.25 < loudnessScore(best.loud, target);
      revisions.push({ round: r, gain, meanDb: cand.loud.meanDb, maxDb: cand.loud.maxDb, clipping: cand.loud.clipping, kept: improved });
      if (!improved) { await jc.log(`QC revision ${r} did not improve loudness; kept the previous version.`); break; }
      best = cand; appliedGain = gain;
    }

    const key = exportKey(jc.job.project_id, exportId);
    await jc.storage.putFile(key, best.outAbs);
    const size = (await fsp.stat(jc.storage.pathFor(key))).size;
    await jc.db.query(`UPDATE exports SET status='succeeded', storage_key=$2, size=$3, probe=$4, qc=$5, finished_at=now() WHERE id=$1`, [
      exportId, key, size, JSON.stringify(best.meta), JSON.stringify({ checks: best.checks, warnings: best.warnings, revisions, masterGain: appliedGain }),
    ]);
    return { exportId, size, duration: best.meta.duration, checks: best.checks, revisions };
  } finally {
    await fsp.rm(workAbs, { recursive: true, force: true });
  }
};
