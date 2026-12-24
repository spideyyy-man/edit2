import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  CreateProjectSchema, emptyTimeline, frameSize, ProjectSettingsSchema, rescaleTimeline, TimelineSchema,
  timelineDuration, UpdateProjectSchema, validateTimeline, type Timeline, type ProjectSettings,
} from '@cutroom/shared';
import { audit, HttpError, parse, requireProject, requireUser, uuidParam, type Ctx } from '../http';
import { settleExport } from '../jobs';
import { cancelProduction } from '../ai/production/engine';

export async function loadTimeline(ctx: Ctx, projectId: string): Promise<{ revision: number; data: Timeline }> {
  const [row] = await ctx.db.query<{ revision: number; data: Timeline }>('SELECT revision, data FROM timelines WHERE project_id=$1', [projectId]);
  if (!row) throw new HttpError(404, 'Timeline not found', 'not_found');
  return { revision: row.revision, data: TimelineSchema.parse(row.data) };
}

/** Stops everything a project has queued or running, so a deleted one uses no more Claude, memory or disk. */
async function stopProjectWork(ctx: Ctx, app: { worker?: { cancel(id: string): void } }, projectId: string) {
  // Read first: a stopped stage may be marked failed before it is reached below.
  const productions = await ctx.db.query<{ id: string }>(
    `SELECT id FROM productions p WHERE project_id=$1 AND (status='paused' OR EXISTS (SELECT 1 FROM production_stages s WHERE s.production_id=p.id AND s.status='PROCESSING'))`, [projectId]);
  const jobs = await ctx.db.query<{ id: string; type: string; asset_id: string | null }>(
    `UPDATE jobs SET status='cancelled', finished_at=now() WHERE project_id=$1 AND status IN ('queued','running') RETURNING id, type, asset_id`, [projectId]);
  for (const j of jobs) app.worker?.cancel(j.id);
  // What waited for those jobs says so if the project is restored, instead of looking busy for ever.
  await ctx.db.query(`UPDATE assets SET status='failed', error='Stopped when the project was deleted.', updated_at=now() WHERE id = ANY($1::uuid[]) AND status<>'ready'`,
    [jobs.filter((j) => j.type === 'probe' && j.asset_id).map((j) => j.asset_id)]);
  const exports = await ctx.db.query<{ id: string }>(
    `UPDATE exports SET status='failed', error='Cancelled.', finished_at=now() WHERE project_id=$1 AND status IN ('queued','rendering') RETURNING id`, [projectId]);
  for (const e of exports) await settleExport(ctx.db, e.id, 'Cancelled.');
  for (const p of productions) await cancelProduction(ctx, app, p.id);
}

/** A project with its empty timeline, in the user's own workspace unless another one they can edit is named. */
export async function createProject(ctx: Ctx, userId: string, body: { name: string; settings: ProjectSettings }, workspaceId?: string): Promise<{ id: string }> {
  const [ws] = await ctx.db.query<{ workspace_id: string }>(
    `SELECT m.workspace_id FROM workspace_members m JOIN workspaces w ON w.id = m.workspace_id
      WHERE m.user_id=$1 AND m.role IN ('owner','editor') AND ($2::uuid IS NULL OR m.workspace_id = $2)
      ORDER BY (w.owner_id = $1) DESC, w.created_at LIMIT 1`, [userId, workspaceId ?? null]);
  if (!ws) throw new HttpError(403, 'No writable workspace', 'forbidden');
  const { width, height } = frameSize(body.settings);
  const project = await ctx.db.tx(async (t) => {
    const [p] = await t.query<{ id: string }>(`INSERT INTO projects(workspace_id, name, settings) VALUES ($1,$2,$3) RETURNING *`, [
      ws.workspace_id, body.name, JSON.stringify(body.settings),
    ]);
    await t.query('INSERT INTO timelines(project_id, data) VALUES ($1,$2)', [p!.id, JSON.stringify(emptyTimeline(body.settings.fps, width, height))]);
    return p!;
  });
  await audit(ctx, userId, project.id, 'project.create');
  return project;
}

/** The label of the version kept each time EDIT2 puts the film together, so a person can go back to it after editing by hand. */
export const AUTOMATIC_FILM = 'Automatic film';

/**
 * Writes a new timeline revision. `baseRevision` gives optimistic concurrency (409 on conflict);
 * `snapshotLabel` stores the *previous* state as a restorable version first; `keepAs` stores the new one too.
 */
export async function saveTimeline(
  ctx: Ctx, projectId: string, data: Timeline, opts: { baseRevision?: number; snapshotLabel?: string; keepAs?: string; userId?: string },
): Promise<{ revision: number }> {
  const parsed = TimelineSchema.parse(data);
  const problems = validateTimeline(parsed);
  if (problems.length) throw new HttpError(422, problems.slice(0, 5).join('; '), 'invalid_timeline');
  return ctx.db.tx(async (t) => {
    const [cur] = await t.query<{ revision: number; data: Timeline }>('SELECT revision, data FROM timelines WHERE project_id=$1 FOR UPDATE', [projectId]);
    if (!cur) throw new HttpError(404, 'Timeline not found', 'not_found');
    if (opts.baseRevision !== undefined && opts.baseRevision !== cur.revision)
      throw new HttpError(409, `Timeline changed elsewhere (server revision ${cur.revision})`, 'conflict');
    const revision = cur.revision + 1;
    const keep = (rev: number, label: string, doc: Timeline) =>
      t.query('INSERT INTO project_versions(project_id, revision, label, data, created_by) VALUES ($1,$2,$3,$4,$5)', [projectId, rev, label, JSON.stringify(doc), opts.userId ?? null]);
    if (opts.snapshotLabel) await keep(cur.revision, opts.snapshotLabel, cur.data);
    if (opts.keepAs) await keep(revision, opts.keepAs, parsed);
    await t.query('UPDATE timelines SET data=$2, revision=$3, updated_at=now() WHERE project_id=$1', [projectId, JSON.stringify(parsed), revision]);
    await t.query('UPDATE projects SET updated_at=now() WHERE id=$1', [projectId]);
    return { revision };
  });
}

const STAGES = ['brief', 'import', 'analysis', 'sync', 'roughcut', 'broll', 'graphics', 'captions', 'sound', 'timeline', 'qc', 'export'] as const;

export function registerProjectRoutes(app: FastifyInstance, ctx: Ctx) {
  app.get('/api/projects', async (req) => {
    const user = requireUser(req);
    const q = req.query as { search?: string; status?: string };
    const search = typeof q.search === 'string' ? q.search.slice(0, 100) : '';
    const archived = q.status === 'archived';
    return ctx.db.query(
      `SELECT p.id, p.name, p.settings, p.stage, p.archived_at, p.created_at, p.updated_at, p.thumbnail_asset_id, m.role,
              (SELECT CASE WHEN w.owner_id = $1 THEN NULL ELSE u.email END FROM workspaces w JOIN users u ON u.id = w.owner_id WHERE w.id = p.workspace_id) AS shared_by,
              (SELECT count(*)::int FROM assets a WHERE a.project_id = p.id AND a.deleted_at IS NULL) AS asset_count,
              (SELECT revision FROM timelines t WHERE t.project_id = p.id) AS revision,
              (SELECT count(*)::int FROM jobs j WHERE j.project_id = p.id AND j.status IN ('queued','running')) AS active_jobs,
              (SELECT pr.id FROM productions pr WHERE pr.project_id = p.id ORDER BY pr.created_at DESC LIMIT 1) AS production_id
         FROM projects p JOIN workspace_members m ON m.workspace_id = p.workspace_id AND m.user_id = $1
        WHERE p.deleted_at IS NULL AND (p.archived_at IS NOT NULL) = $2
          AND ($3 = '' OR p.name ILIKE '%' || $3 || '%')
        ORDER BY p.updated_at DESC LIMIT 200`,
      [user.id, archived, search.replace(/[%_\\]/g, (c) => '\\' + c)],
    );
  });

  app.post('/api/projects', async (req) => {
    const user = requireUser(req);
    const body = parse(CreateProjectSchema, req.body);
    const { workspaceId } = parse(z.object({ workspaceId: z.string().uuid().optional() }).passthrough(), req.body);
    return createProject(ctx, user.id, body, workspaceId);
  });

  app.get('/api/projects/:id', async (req) => {
    const p = await requireProject(ctx, req, (req.params as { id: string }).id, 'read');
    const [full] = await ctx.db.query(
      `SELECT p.*, (SELECT pr.id FROM productions pr WHERE pr.project_id = p.id ORDER BY pr.created_at DESC LIMIT 1) AS production_id
         FROM projects p WHERE p.id=$1`, [p.id]);
    return { ...full, role: p.role };
  });

  app.patch('/api/projects/:id', async (req) => {
    const p = await requireProject(ctx, req, (req.params as { id: string }).id, 'write');
    const body = parse(UpdateProjectSchema, req.body);
    const settings = body.settings ? ProjectSettingsSchema.parse({ ...p.settings, ...body.settings }) : p.settings;
    // Format changes rescale the timeline so edits stay aligned.
    if (body.settings && (body.settings.fps || body.settings.aspect || body.settings.resolution)) {
      const s = settings as z.infer<typeof ProjectSettingsSchema>;
      const tl = await loadTimeline(ctx, p.id);
      const rescaled = tl.data.fps === s.fps ? tl.data : rescaleTimeline(tl.data, s.fps);
      await saveTimeline(ctx, p.id, { ...rescaled, ...frameSize(s) }, { snapshotLabel: 'Before format change', userId: req.user!.id });
    }
    const [row] = await ctx.db.query(
      `UPDATE projects SET name=coalesce($2,name), settings=$3,
         archived_at = CASE WHEN $4::boolean IS NULL THEN archived_at WHEN $4 THEN coalesce(archived_at, now()) ELSE NULL END,
         updated_at=now() WHERE id=$1 RETURNING *`,
      [p.id, body.name ?? null, JSON.stringify(settings), body.archived ?? null],
    );
    await audit(ctx, req.user!.id, p.id, 'project.update', { fields: Object.keys(body) });
    return row;
  });

  app.put('/api/projects/:id/stage', async (req) => {
    const p = await requireProject(ctx, req, (req.params as { id: string }).id, 'write');
    const { stage } = parse(z.object({ stage: z.enum(STAGES) }), req.body);
    await ctx.db.query('UPDATE projects SET stage=$2 WHERE id=$1', [p.id, stage]);
    return { ok: true };
  });

  // Soft delete: recoverable via /restore; media is purged by the retention sweep.
  app.delete('/api/projects/:id', async (req) => {
    const p = await requireProject(ctx, req, (req.params as { id: string }).id, 'write');
    if (p.role !== 'owner') throw new HttpError(403, 'Only the owner can delete a project', 'forbidden');
    await ctx.db.query('UPDATE projects SET deleted_at=now() WHERE id=$1', [p.id]);
    await stopProjectWork(ctx, app as unknown as { worker?: { cancel(id: string): void } }, p.id);
    await audit(ctx, req.user!.id, p.id, 'project.delete');
    return { ok: true };
  });

  app.post('/api/projects/:id/restore', async (req) => {
    const user = requireUser(req);
    const id = uuidParam((req.params as { id: string }).id);
    const rows = await ctx.db.query(
      `UPDATE projects p SET deleted_at=NULL FROM workspace_members m
        WHERE p.id=$1 AND m.workspace_id=p.workspace_id AND m.user_id=$2 AND m.role='owner' AND p.deleted_at IS NOT NULL RETURNING p.id`,
      [id, user.id],
    );
    if (!rows.length) throw new HttpError(404, 'Project not found', 'not_found');
    await audit(ctx, user.id, id, 'project.restore');
    return { ok: true };
  });

  app.get('/api/projects-trash', async (req) => {
    const user = requireUser(req);
    return ctx.db.query(
      `SELECT p.id, p.name, p.deleted_at FROM projects p JOIN workspace_members m ON m.workspace_id=p.workspace_id AND m.user_id=$1 AND m.role='owner'
        WHERE p.deleted_at IS NOT NULL ORDER BY p.deleted_at DESC LIMIT 100`, [user.id]);
  });

  // Duplicate shares the immutable source media by copying asset rows that point at the same storage keys.
  app.post('/api/projects/:id/duplicate', async (req) => {
    const p = await requireProject(ctx, req, (req.params as { id: string }).id, 'write'); // the copy lands in the same workspace
    const tl = await loadTimeline(ctx, p.id);
    const copy = await ctx.db.tx(async (t) => {
      const [np] = await t.query<{ id: string }>(
        `INSERT INTO projects(workspace_id, name, settings, stage) SELECT workspace_id, name || ' (copy)', settings, stage FROM projects WHERE id=$1 RETURNING *`, [p.id]);
      const assets = await t.query<{ id: string }>('SELECT id FROM assets WHERE project_id=$1 AND deleted_at IS NULL', [p.id]);
      const map = new Map<string, string>();
      for (const a of assets) {
        const [na] = await t.query<{ id: string }>(
          `INSERT INTO assets(project_id, kind, role, name, original_name, storage_key, size, sha256, mime, status, metadata, description, tags)
           SELECT $2, kind, role, name, original_name, storage_key, size, sha256, mime, status, metadata, description, tags FROM assets WHERE id=$1 RETURNING id`,
          [a.id, np!.id]);
        map.set(a.id, na!.id);
        await t.query(`INSERT INTO analysis_results(asset_id, kind, method, provider, source, data, error, approval)
                       SELECT $2, kind, method, provider, source, data, error, approval FROM analysis_results WHERE asset_id=$1`, [a.id, na!.id]);
        await t.query(`INSERT INTO transcripts(asset_id, provider, source, language, text, segments)
                       SELECT $2, provider, source, language, text, segments FROM transcripts WHERE asset_id=$1`, [a.id, na!.id]);
      }
      const remapped = JSON.parse(JSON.stringify(tl.data), (k, v) => (k === 'assetId' && typeof v === 'string' ? map.get(v) ?? v : v));
      await t.query('INSERT INTO timelines(project_id, data) VALUES ($1,$2)', [np!.id, JSON.stringify(remapped)]);
      await t.query(
        `INSERT INTO sync_records(project_id, video_asset_id, audio_asset_id, offset_ms, confidence, method, detail, approved)
         SELECT $2, v.new, a.new, s.offset_ms, s.confidence, s.method, s.detail, s.approved FROM sync_records s
           JOIN (SELECT * FROM jsonb_each_text($3::jsonb)) v(old, new) ON v.old::uuid = s.video_asset_id
           JOIN (SELECT * FROM jsonb_each_text($3::jsonb)) a(old, new) ON a.old::uuid = s.audio_asset_id
          WHERE s.project_id=$1`,
        [p.id, np!.id, JSON.stringify(Object.fromEntries(map))]);
      return np!;
    });
    // Duplicated asset rows share storage keys; deletion must not remove shared files (see assets delete).
    await audit(ctx, req.user!.id, copy.id, 'project.duplicate', { from: p.id });
    return copy;
  });

  // ----- Timeline -----

  app.get('/api/projects/:id/timeline', async (req) => {
    const p = await requireProject(ctx, req, (req.params as { id: string }).id, 'read');
    const tl = await loadTimeline(ctx, p.id);
    return { ...tl, duration: timelineDuration(tl.data) };
  });

  app.put('/api/projects/:id/timeline', { bodyLimit: 5 * 1024 * 1024 }, async (req) => {
    const p = await requireProject(ctx, req, (req.params as { id: string }).id, 'write');
    const body = parse(z.object({ baseRevision: z.number().int(), data: TimelineSchema, snapshotLabel: z.string().max(120).optional() }), req.body);
    return saveTimeline(ctx, p.id, body.data, { baseRevision: body.baseRevision, snapshotLabel: body.snapshotLabel, userId: req.user!.id });
  });

  app.get('/api/projects/:id/versions', async (req) => {
    const p = await requireProject(ctx, req, (req.params as { id: string }).id, 'read');
    return ctx.db.query('SELECT id, revision, label, created_at FROM project_versions WHERE project_id=$1 ORDER BY created_at DESC LIMIT 100', [p.id]);
  });

  // The film as EDIT2 last put it together, and whether the timeline still is that film. Null when it never has.
  app.get('/api/projects/:id/automatic-film', async (req) => {
    const p = await requireProject(ctx, req, (req.params as { id: string }).id, 'read');
    const [v] = await ctx.db.query(
      `SELECT v.id, v.created_at, v.data = t.data AS current FROM project_versions v JOIN timelines t ON t.project_id = v.project_id
        WHERE v.project_id=$1 AND v.label=$2 ORDER BY v.created_at DESC LIMIT 1`, [p.id, AUTOMATIC_FILM]);
    return { version: v ?? null };
  });

  app.post('/api/projects/:id/versions', async (req) => {
    const p = await requireProject(ctx, req, (req.params as { id: string }).id, 'write');
    const { label } = parse(z.object({ label: z.string().trim().min(1).max(120) }), req.body);
    const tl = await loadTimeline(ctx, p.id);
    const [v] = await ctx.db.query('INSERT INTO project_versions(project_id, revision, label, data, created_by) VALUES ($1,$2,$3,$4,$5) RETURNING id, revision, label, created_at', [
      p.id, tl.revision, label, JSON.stringify(tl.data), req.user!.id,
    ]);
    return v;
  });

  app.post('/api/projects/:id/versions/:vid/restore', async (req) => {
    const params = req.params as { id: string; vid: string };
    const p = await requireProject(ctx, req, params.id, 'write');
    const [v] = await ctx.db.query<{ data: Timeline; label: string }>('SELECT data, label FROM project_versions WHERE id=$1 AND project_id=$2', [
      uuidParam(params.vid, 'version'), p.id,
    ]);
    if (!v) throw new HttpError(404, 'Version not found', 'not_found');
    return saveTimeline(ctx, p.id, v.data, { snapshotLabel: `Before restoring "${v.label}"`, userId: req.user!.id });
  });
}
