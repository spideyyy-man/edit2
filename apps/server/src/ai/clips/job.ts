import fsp from 'node:fs/promises';
import path from 'node:path';
import { CLIP_MIN_SEC, type ExportSettings, type ProjectSettings, type Timeline } from '@cutroom/shared';
import { HttpError, type AssetRow, type Ctx } from '../../http';
import { enqueue, PermanentError, type Handler, type JobContext } from '../../jobs';
import type { TranscriptSeg } from '../../editing';
import { MediaError } from '../../media/ffmpeg';
import { detectFaces, faceCenter, transcribeHandler } from '../../processing';
import { ClaudeRefusedError } from '../../claude/controller';
import { providersFor, type Providers } from '../../providers';
import { downloadLink, downloadYoutube, MAX_SOURCE_SEC, parseSource, SourceError } from '../../providers/sourceVideo';
import { ingestFile } from '../../routes/assets';
import { sha256File } from '../../routes/uploads';
import { findClips } from './find';
import { reelRanges, reelTimeline, type Face } from './reel';

/** The work behind a clip run (spec 2026-12-19 §2). One job walks a run forward; each step is skipped when its result is there, so a restart carries on. */
export interface ClipRun {
  id: string; project_id: string; source_url: string | null; asset_id: string | null; status: 'waiting' | 'importing' | 'transcribing' | 'finding' | 'ready' | 'failed';
  method: string | null; note: string | null; error: string | null; created_by: string; created_at: string;
}
export interface ClipRow {
  id: string; run_id: string; start_sec: number; end_sec: number; title: string; hook: string; reason: string; score: number; show_hook: boolean;
  status: 'proposed' | 'approved' | 'dismissed'; export_id: string | null;
}

export const enqueueRun = (ctx: Ctx, run: Pick<ClipRun, 'id' | 'project_id' | 'asset_id' | 'created_by'>, o: { runAfter?: Date; timeoutMs?: number; dedupeKey?: string } = {}) =>
  enqueue(ctx, 'clips', { projectId: run.project_id, userId: run.created_by, assetId: run.asset_id ?? undefined, payload: { runId: run.id }, ...o });

/** Everything of clip `c`, its run `r` and project `p` that shows in its reel, as SQL text. */
export const REEL_KEY = `concat_ws('|', c.start_sec, c.end_sec, CASE WHEN c.show_hook THEN coalesce(nullif(c.hook,''), c.title) END,
  r.asset_id, p.settings->>'aspect', p.settings->>'resolution', p.settings->>'fps', p.settings->>'style',
  (SELECT extract(epoch FROM t.updated_at) FROM transcripts t WHERE t.asset_id=r.asset_id))`;

export const clipsHandler = (providers: Providers): Handler => async (jc) => {
  const { runId, clipId, exportId } = jc.job.payload as { runId?: string; clipId?: string; exportId?: string };
  return clipId ? makeReel(jc, clipId, exportId!) : walkRun(jc, providers, runId!);
};

async function walkRun(jc: JobContext, providers: Providers, runId: string) {
  const [run] = await jc.db.query<ClipRun>('SELECT * FROM clip_runs WHERE id=$1', [runId]);
  if (!run || run.status === 'ready' || run.status === 'failed') return { done: true };
  const to = (status: ClipRun['status'], more: { error?: string; method?: string; note?: string } = {}) => jc.db.query(
    'UPDATE clip_runs SET status=$2, error=$3, method=$4, note=$5, updated_at=now() WHERE id=$1', [run.id, status, more.error ?? null, more.method ?? null, more.note ?? null]);
  try {
    if (!run.asset_id) {
      await to('importing');
      run.asset_id = await importLink(jc, run);
      await jc.db.query('UPDATE clip_runs SET asset_id=$2 WHERE id=$1', [run.id, run.asset_id]);
    }
    const [asset] = await jc.db.query<AssetRow & { error: string | null }>('SELECT * FROM assets WHERE id=$1 AND deleted_at IS NULL', [run.asset_id]);
    if (!asset) throw new PermanentError('The video was deleted.');
    if (asset.status === 'failed') throw new PermanentError(asset.error ?? 'The video could not be read.');
    const [busy] = await jc.db.query(`SELECT 1 FROM jobs WHERE asset_id=$1 AND type IN ('probe','analyze') AND status IN ('queued','running') LIMIT 1`, [asset.id]);
    const duration = Number(asset.metadata.duration ?? 0);
    const mine = jc.job.asset_id === asset.id;
    // The import's own jobs come first, and the transcriber reads this job's asset: step aside and come back, without holding a worker.
    if (asset.status === 'processing' || busy || !mine) {
      await enqueueRun(jc, run, { runAfter: new Date(Date.now() + (asset.status === 'processing' || busy ? 3000 : 0)), timeoutMs: Math.max(jc.cfg.jobTimeoutMs, duration * 1500) });
      return { waiting: true };
    }
    if (asset.kind !== 'video') throw new PermanentError('That file is not a video.');
    if (!asset.metadata.hasAudio) throw new PermanentError('That video has no sound. Clips are chosen from what is said.');
    if (duration > MAX_SOURCE_SEC) throw new PermanentError(`That video is longer than ${MAX_SOURCE_SEC / 3600} hours.`);
    let segs = await transcriptOf(jc, asset.id);
    if (!segs) {
      await to('transcribing');
      await jc.progress(0.1);
      await transcribeHandler(providers)(jc);
      segs = await transcriptOf(jc, asset.id);
    }
    if (!segs?.length) throw new PermanentError('No speech was heard in that video. Clips are chosen from what is said.');
    await to('finding');
    await jc.progress(0.8);
    const { claude, connect } = await providersFor(providers, run.created_by);
    const found = await findClips(claude, segs, duration, jc.signal, connect && 'Your Claude is not connected (you can connect it in Settings, under "Your Claude")');
    if (!found.ideas.length) throw new PermanentError(`No stretch of speech is at least ${CLIP_MIN_SEC} seconds long.`);
    await jc.db.tx(async (t) => {
      // Finding again replaces only what nobody has decided on or changed.
      await t.query(`DELETE FROM clips WHERE run_id=$1 AND status='proposed' AND export_id IS NULL AND NOT edited`, [run.id]);
      const kept = await t.query<ClipRow>('SELECT * FROM clips WHERE run_id=$1', [run.id]);
      for (const i of found.ideas.filter((x) => !kept.some((k) => x.start < k.end_sec && x.end > k.start_sec)))
        await t.query('INSERT INTO clips(run_id, start_sec, end_sec, title, hook, reason, score) VALUES ($1,$2,$3,$4,$5,$6,$7)', [run.id, i.start, i.end, i.title, i.hook, i.reason, i.score]);
      await t.query(`UPDATE clip_runs SET status='ready', error=NULL, method=$2, note=$3, updated_at=now() WHERE id=$1`, [run.id, found.method, found.note]);
    });
    return { clips: found.ideas.length, method: found.method };
  } catch (e) {
    if (jc.signal.aborted) throw e; // a stopped server: the job runs again
    const known = e instanceof PermanentError || e instanceof MediaError || e instanceof SourceError || e instanceof HttpError || e instanceof ClaudeRefusedError;
    if (!known) await jc.log((e as Error).stack ?? String(e), 'error');
    await to('failed', { error: known ? (e as Error).message : 'Something went wrong while finding clips. The server log has the details.' });
    throw new PermanentError((e as Error).message);
  }
}

async function transcriptOf(ctx: Pick<Ctx, 'db'>, assetId: string): Promise<TranscriptSeg[] | null> {
  const [t] = await ctx.db.query<{ segments: TranscriptSeg[] }>('SELECT segments FROM transcripts WHERE asset_id=$1', [assetId]);
  return t?.segments ?? null;
}

async function importLink(jc: JobContext, run: ClipRun): Promise<string> {
  const src = parseSource(run.source_url ?? '');
  await fsp.mkdir(jc.cfg.tmpDir, { recursive: true });
  const dir = await fsp.mkdtemp(path.join(jc.cfg.tmpDir, 'source-'));
  try {
    let file = path.join(dir, 'source.bin'), title = 'Linked video';
    if (src.kind === 'youtube') ({ file, title } = await downloadYoutube(jc.cfg, src.id, dir, jc.cfg.maxUploadBytes, jc.signal));
    else await downloadLink(src.url, file, jc.cfg.maxUploadBytes, jc.signal);
    const name = `${title.replace(/[\u0000-\u001f\\/]/g, '_').slice(0, 150)}.mp4`;
    const { size } = await fsp.stat(file);
    const row = await ingestFile(jc, run.project_id, run.created_by, file, name, size, await sha256File(file), 'aroll') as { id?: string; duplicateOf?: string };
    if (src.kind === 'youtube') await jc.db.query('UPDATE projects SET name=$2, updated_at=now() WHERE id=$1', [run.project_id, title.slice(0, 120)]);
    return row.id ?? row.duplicateOf!;
  } finally {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

const MAX_FACE_FRAMES = 40;

/** The clip's own timeline: what the render job carries, and what "Open in editor" copies. */
export async function clipTimeline(jc: Pick<JobContext, 'db' | 'cfg' | 'storage' | 'signal'>, clipId: string): Promise<{ timeline: Timeline; projectId: string }> {
  const [c] = await jc.db.query<ClipRow & { project_id: string; asset_id: string | null; settings: ProjectSettings }>(
    'SELECT c.*, r.project_id, r.asset_id, p.settings FROM clips c JOIN clip_runs r ON r.id=c.run_id JOIN projects p ON p.id=r.project_id WHERE c.id=$1', [clipId]);
  const [asset] = c?.asset_id ? await jc.db.query<AssetRow>(`SELECT * FROM assets WHERE id=$1 AND deleted_at IS NULL AND status='ready'`, [c.asset_id]) : [];
  if (!c || !asset) throw new PermanentError('The video of this clip was deleted.');
  const transcript = await transcriptOf(jc, asset.id) ?? [];
  const found = new Map((await jc.db.query<{ kind: string; data: any }>(`SELECT kind, data FROM analysis_results WHERE asset_id=$1 AND source='real' AND kind IN ('silence','scenes','faces')`, [asset.id])).map((r) => [r.kind, r.data]));
  const shots = ((found.get('scenes')?.shots ?? []) as { start: number }[]).map((s) => s.start);
  const keep = reelRanges({ start: c.start_sec, end: c.end_sec }, Number(asset.metadata.duration), found.get('silence')?.silences ?? [], transcript, shots);
  let faces: (Face | null)[] = [];
  if (jc.cfg.whisperPython && keep.length) {
    // Up to three looks per piece, so one blink or turned head does not lose the speaker.
    const per = Math.max(1, Math.min(3, Math.floor(MAX_FACE_FRAMES / keep.length)));
    const times = keep.flatMap((r) => Array.from({ length: per }, (_, i) => r.start + ((r.end - r.start) * (i + 0.5)) / per));
    const dets = await detectFaces(jc, await jc.storage.ensureLocal(asset.storage_key), times.slice(0, MAX_FACE_FRAMES)).catch(() => null); // framing then uses the whole video's face
    if (dets) faces = keep.map((_, i) => faceCenter(dets.slice(i * per, (i + 1) * per)));
  }
  const anyone = faceCenterOf(faces) ?? found.get('faces')?.center ?? null;
  return { projectId: c.project_id, timeline: reelTimeline({ asset, keep, faces, anyone, transcript, settings: c.settings, hook: c.show_hook ? c.hook || c.title : null }) };
}

const faceCenterOf = (faces: (Face | null)[]): Face | null => {
  const f = faces.filter((x): x is Face => !!x).sort((a, b) => a.x - b.x);
  return f[Math.floor(f.length / 2)] ?? null;
};

async function makeReel(jc: JobContext, clipId: string, exportId: string) {
  try {
    const [e] = await jc.db.query<{ settings: ExportSettings; project_id: string }>('SELECT settings, project_id FROM exports WHERE id=$1', [exportId]);
    if (!e) return { gone: true };
    await jc.db.query(`UPDATE clips c SET reel_key=${REEL_KEY} FROM clip_runs r JOIN projects p ON p.id=r.project_id WHERE r.id=c.run_id AND c.id=$1`, [clipId]);
    const { timeline } = await clipTimeline(jc, clipId);
    const job = await enqueue(jc, 'render', { projectId: e.project_id, payload: { exportId, settings: e.settings, timeline }, maxAttempts: 2, dedupeKey: `reel:${exportId}` });
    await jc.db.query('UPDATE exports SET job_id=$2 WHERE id=$1', [exportId, job.id]);
    return { render: job.id };
  } catch (err) {
    if (jc.signal.aborted) throw err;
    await jc.db.query(`UPDATE exports SET status='failed', error=$2, finished_at=now() WHERE id=$1`, [exportId, (err as Error).message.slice(0, 500)]);
    throw new PermanentError((err as Error).message);
  }
}
