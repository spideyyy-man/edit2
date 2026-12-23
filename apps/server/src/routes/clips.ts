import crypto from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { DELIVERY_PROFILES, ExportSettingsSchema, ProjectSettingsSchema } from '@cutroom/shared';
import { clipTimeline, enqueueRun, REEL_KEY, type ClipRow, type ClipRun } from '../ai/clips/job';
import { audit, HttpError, parse, requireAsset, requireProject, requireUser, uuidParam, type Ctx } from '../http';
import { enqueue, PermanentError } from '../jobs';
import { providersFor, type Providers } from '../providers';
import { parseSource, SourceError, ytDlpCommand } from '../providers/sourceVideo';
import { ensureDiskRoom } from './assets';
import { createProject, loadTimeline, saveTimeline } from './projects';

/** Clips: reels cut from one long video (spec 2026-12-19 §2). Every run has a project of its own, and access goes through it. */

// A run whose job is gone (a crash, a time limit) is reported as failed, so it never looks busy for ever.
const RUN = `SELECT r.*, p.name, (r.status IN ('importing','transcribing','finding') AND NOT EXISTS (
    SELECT 1 FROM jobs j WHERE j.type='clips' AND j.status IN ('queued','running') AND j.payload->>'runId'=r.id::text)) AS stalled
  FROM clip_runs r JOIN projects p ON p.id=r.project_id`;
type Row = ClipRun & { name: string; stalled: boolean };
const shown = ({ stalled, created_by: _c, ...r }: Row) => (stalled ? { ...r, status: 'failed', error: 'Finding clips stopped before it finished. Try again.' } : r);

const LinkSchema = z.object({ url: z.string().trim().min(1).max(2000).optional(), name: z.string().trim().min(1).max(120).optional(), rights: z.literal(true, { errorMap: () => ({ message: 'Confirm that you may use this video.' }) }) });
const EditSchema = z.object({
  status: z.enum(['proposed', 'approved', 'dismissed']), title: z.string().trim().min(1).max(80), hook: z.string().trim().max(80), showHook: z.boolean(),
  startSec: z.number().min(0), endSec: z.number().positive(),
}).partial();

export function registerClipRoutes(app: FastifyInstance, ctx: Ctx, providers: Providers) {
  async function requireRun(req: FastifyRequest, mode: 'read' | 'write'): Promise<Row> {
    requireUser(req);
    const [run] = await ctx.db.query<Row>(`${RUN} WHERE r.id=$1`, [uuidParam((req.params as { id: string }).id, 'clip run')]);
    if (!run) throw new HttpError(404, 'Clips not found', 'not_found');
    await requireProject(ctx, req, run.project_id, mode);
    return run;
  }
  async function requireClip(req: FastifyRequest, mode: 'read' | 'write'): Promise<{ run: Row; clip: ClipRow }> {
    const run = await requireRun(req, mode);
    const [clip] = await ctx.db.query<ClipRow>('SELECT * FROM clips WHERE id=$1 AND run_id=$2', [uuidParam((req.params as { cid: string }).cid, 'clip'), run.id]);
    if (!clip) throw new HttpError(404, 'Clip not found', 'not_found');
    return { run, clip };
  }
  async function view(id: string) {
    const [run] = await ctx.db.query<Row>(`${RUN} WHERE r.id=$1`, [id]);
    const [asset] = run!.asset_id ? await ctx.db.query<{ id: string; name: string; status: string; duration: number }>(
      `SELECT id, name, status, (metadata->>'duration')::float8 AS duration FROM assets WHERE id=$1 AND deleted_at IS NULL`, [run!.asset_id]) : [];
    const clips = await ctx.db.query(
      `SELECT c.*, CASE WHEN e.id IS NULL THEN NULL ELSE json_build_object('id', e.id, 'status', e.status, 'error', e.error, 'size', e.size, 'progress', j.progress) END AS export,
              coalesce(c.export_id IS NOT NULL AND c.reel_key <> ${REEL_KEY}, false) AS reel_stale
         FROM clips c JOIN clip_runs r ON r.id=c.run_id JOIN projects p ON p.id=r.project_id LEFT JOIN exports e ON e.id=c.export_id LEFT JOIN jobs j ON j.id=e.job_id WHERE c.run_id=$1 ORDER BY c.score DESC, c.start_sec`, [id]);
    return { run: shown(run!), asset: asset ?? null, clips };
  }

  app.get('/api/clips', async (req) => {
    const user = requireUser(req);
    const runs = await ctx.db.query<Row & { clips: number; reels: number }>(
      `${RUN.replace('SELECT r.*,', `SELECT r.*, (SELECT count(*)::int FROM clips c WHERE c.run_id=r.id AND c.status<>'dismissed') AS clips,
         (SELECT count(*)::int FROM clips c JOIN exports e ON e.id=c.export_id WHERE c.run_id=r.id AND e.status='succeeded') AS reels,`)}
       JOIN workspace_members m ON m.workspace_id=p.workspace_id AND m.user_id=$1 WHERE p.deleted_at IS NULL ORDER BY r.created_at DESC LIMIT 100`, [user.id]);
    const mine = await providersFor(providers, user.id);
    const s = mine.status;
    return {
      runs: runs.map(shown),
      can: {
        youtube: { available: !!(await ytDlpCommand(ctx.cfg)), reason: 'YouTube links need yt-dlp on this computer. Uploads and direct video links work without it.' },
        transcribe: { available: !!providers.transcription, reason: s.transcription.reason },
        claude: { available: !!mine.claude, reason: s.claude.reason },
      },
    };
  });

  app.post('/api/clips', { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (req, reply) => {
    const user = requireUser(req);
    const b = parse(LinkSchema, req.body);
    if (!providers.transcription) throw new HttpError(409, providers.status.transcription.reason, 'unavailable');
    let source: ReturnType<typeof parseSource> | null = null;
    if (b.url) {
      try { source = parseSource(b.url); } catch (e) { if (e instanceof SourceError) throw new HttpError(400, e.message, 'validation'); throw e; }
      if (source.kind === 'youtube' && !(await ytDlpCommand(ctx.cfg))) throw new HttpError(409, 'YouTube links need yt-dlp on this computer. Install it, or upload the video file instead.', 'unavailable');
      await ensureDiskRoom(ctx, 1024 * 1024 * 1024); // the size is unknown until it arrives; the download itself is capped
    }
    const name = b.name ?? (source?.kind === 'link' ? new URL(source.url).hostname : source ? 'YouTube video' : 'Clips');
    const project = await createProject(ctx, user.id, { name, settings: ProjectSettingsSchema.parse({ aspect: '9:16', style: 'energetic' }) });
    const [run] = await ctx.db.query<ClipRun>(
      `INSERT INTO clip_runs(project_id, source_url, status, created_by) VALUES ($1,$2,$3,$4) RETURNING *`,
      [project.id, source ? (source.kind === 'youtube' ? `https://www.youtube.com/watch?v=${source.id}` : source.url) : null, source ? 'importing' : 'waiting', user.id]);
    if (source) await enqueueRun(ctx, run!, { dedupeKey: `clips:${run!.id}` });
    await audit(ctx, user.id, project.id, 'clips.create', { runId: run!.id, source: source?.kind ?? 'upload', rightsConfirmed: true });
    return reply.status(201).send(await view(run!.id));
  });

  app.get('/api/clips/:id', async (req) => view((await requireRun(req, 'read')).id));

  /** Starts after an upload (with its asset), or finds clips again. */
  app.post('/api/clips/:id/find', { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (req) => {
    const run = await requireRun(req, 'write');
    const b = parse(z.object({ assetId: z.string().uuid().optional() }), req.body ?? {});
    if (b.assetId) {
      const { asset } = await requireAsset(ctx, req, b.assetId, 'write');
      if (asset.project_id !== run.project_id) throw new HttpError(404, 'Asset not found', 'not_found');
      if (asset.kind !== 'video') throw new HttpError(400, 'That file is not a video.', 'validation');
    } else if (!run.asset_id && !run.source_url) throw new HttpError(409, 'Upload the video first.', 'conflict');
    if (['importing', 'transcribing', 'finding'].includes(run.status) && !run.stalled) throw new HttpError(409, 'Clips are already being found.', 'conflict');
    const [next] = await ctx.db.query<ClipRun>(`UPDATE clip_runs SET status='importing', error=NULL, asset_id=coalesce($2, asset_id), updated_at=now() WHERE id=$1 RETURNING *`, [run.id, b.assetId ?? null]);
    await enqueueRun(ctx, next!, { dedupeKey: `clips:${run.id}` });
    return view(run.id);
  });

  app.patch('/api/clips/:id/clips/:cid', async (req) => {
    const { run, clip } = await requireClip(req, 'write');
    const b = parse(EditSchema, req.body);
    const start = b.startSec ?? clip.start_sec, end = b.endSec ?? clip.end_sec;
    const [asset] = await ctx.db.query<{ duration: number }>(`SELECT (metadata->>'duration')::float8 AS duration FROM assets WHERE id=$1`, [run.asset_id]);
    const longest = DELIVERY_PROFILES.reels.maxSec;
    if (end - start < 3 || end - start > longest) throw new HttpError(400, `A clip is between 3 and ${longest} seconds long.`, 'validation');
    if (end > (asset?.duration ?? 0) + 0.05) throw new HttpError(400, 'That is past the end of the video.', 'validation');
    await ctx.db.query(
      `UPDATE clips SET status=coalesce($2,status), title=coalesce($3,title), hook=coalesce($4,hook), show_hook=coalesce($5,show_hook), start_sec=$6, end_sec=$7,
         edited = edited OR title<>coalesce($3,title) OR hook<>coalesce($4,hook) OR show_hook<>coalesce($5,show_hook) OR start_sec<>$6 OR end_sec<>$7 WHERE id=$1`,
      [clip.id, b.status ?? null, b.title ?? null, b.hook ?? null, b.showHook ?? null, start, end]);
    return view(run.id);
  });

  /** Makes the reel. It renders from the clip's own timeline, so the project's timeline is never touched. */
  app.post('/api/clips/:id/clips/:cid/make', { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (req) => {
    const { run, clip } = await requireClip(req, 'write');
    const settings = ExportSettingsSchema.parse({ ...parse(ExportSettingsSchema.partial(), req.body ?? {}), profile: 'reels', burnCaptions: true });
    if (clip.status === 'dismissed') throw new HttpError(409, 'Bring this clip back before you make its reel.', 'conflict');
    const exportId = crypto.randomUUID();
    const { revision } = await loadTimeline(ctx, run.project_id);
    await ctx.db.tx(async (t) => {
      const [busy] = await t.query(`SELECT 1 FROM clips c JOIN exports e ON e.id=c.export_id WHERE c.id=$1 AND e.status IN ('queued','rendering') FOR UPDATE OF c`, [clip.id]);
      if (busy) throw new HttpError(409, 'This reel is already being made.', 'conflict');
      await t.query('INSERT INTO exports(id, project_id, settings, timeline_revision) VALUES ($1,$2,$3,$4)', [exportId, run.project_id, JSON.stringify(settings), revision]);
      await t.query(`UPDATE clips SET export_id=$2, status='approved', reel_key=NULL WHERE id=$1`, [clip.id, exportId]);
    });
    // Belongs to whoever pressed Make: a cloud render runs on that person's task, and making a reel needs no Claude.
    const job = await enqueue(ctx, 'clips', { projectId: run.project_id, userId: req.user!.id, payload: { clipId: clip.id, exportId } });
    await ctx.db.query('UPDATE exports SET job_id=$2 WHERE id=$1 AND job_id IS NULL', [exportId, job.id]);
    await audit(ctx, req.user!.id, run.project_id, 'clips.make', { clipId: clip.id, exportId });
    return view(run.id);
  });

  /** Puts the clip on the project's timeline for hand editing. What was there stays in the timeline's history. */
  app.post('/api/clips/:id/clips/:cid/edit', { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (req) => {
    const { run, clip } = await requireClip(req, 'write');
    const current = await loadTimeline(ctx, run.project_id);
    const { timeline } = await clipTimeline({ ...ctx, signal: AbortSignal.timeout(120_000) }, clip.id)
      .catch((e: Error) => { throw e instanceof PermanentError ? new HttpError(409, e.message, 'conflict') : e; });
    await saveTimeline(ctx, run.project_id, timeline, { baseRevision: current.revision, snapshotLabel: `Before the clip "${clip.title}"`.slice(0, 120), userId: req.user!.id });
    return { projectId: run.project_id };
  });
}
