import type { FastifyInstance, FastifyRequest } from 'fastify';
import {
  ApprovalPresetSchema, ApprovalSchema, CreateProductionSchema, emptyTimeline, frameSize, ProductionScenarioSchema, ProjectSettingsSchema,
  StageModeSchema, StageReviewSchema, type ApprovalPreset, type ProductionScenario,
} from '@cutroom/shared';
import { audit, HttpError, parse, requireProject, requireUser, uuidParam, type Ctx } from '../http';
import { providersFor, type Providers } from '../providers';
import { cloudRoute } from '../render/cloud';
import { mediaCapabilities } from '../providers/media';
import {
  cancelProduction, consumingStages, createProductionRecord, decideStage, enqueueStage, firstApplicableStage, getProduction,
  getStages, invalidateStages, isDepartment, logEvent, maybeAdvance, plannedSkip, resetFrom, restoreStageVersion, resumeProduction, reviewStage, setStageMode, stageVersions, type ProductionRow, type StageRow,
} from '../ai/production/engine';
import { CREW_RECORDING_STAGES } from '../ai/production/recipes';
import { crewCannotFilm, intakeForProject, planProductionStages, regenerateSceneVisual, sceneBeingRemade } from '../ai/production/stages';
import { changeItem, type ItemChange } from '../ai/production/itemActions';
import { SFX_KINDS } from '../media/sfxSynth';
import { aspectForFootage } from '../ai/intake';
import { ingestGenerated } from '../ai/production/compose';
import { signStockRef, stockSignKey, verifyStockRef } from '../ai/production/stocktoken';
import { loadKey } from '../settings';
import { selectTtsProvider, ttsVoices, withVoice } from '../providers/media';
import { downloadStock, providersForKind, readCapped, safeStockFetch, stockCapabilities, type StockKind } from '../providers/stock';
import { clientWorkspace, requireUsableClient, writableWorkspace } from './clients';
import { z } from 'zod';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

type Params = { pid: string; key?: string };

const ItemChangeSchema = z.union([
  z.object({ action: z.enum(['approve', 'remove', 'restore']) }).strict(),
  z.object({ action: z.literal('swap'), assetId: z.string().uuid() }).strict(),
  z.object({ action: z.literal('swap'), ref: z.string().max(8192) }).strict(),
  z.object({ action: z.literal('swap'), effect: z.enum(SFX_KINDS) }).strict(),
  z.object({ action: z.literal('redo'), query: z.string().trim().min(1).max(200).optional() }).strict(),
]);

export async function requireProduction(ctx: Ctx, req: FastifyRequest, pid: string, mode: 'read' | 'write'): Promise<ProductionRow> {
  const production = await getProduction(ctx, uuidParam(pid, 'production'));
  if (!production) throw new HttpError(404, 'Production not found', 'not_found');
  await requireProject(ctx, req, production.project_id, mode); // enforces membership + write access
  return production;
}

/** Full production view: core row, stages, recent events, media capabilities and generated assets. */
async function productionView(ctx: Ctx, providers: Providers, production: ProductionRow) {
  // The page polls this, so on a remote database the queries share one round trip's wait.
  const [stages, events, producedAssets, approvals, [client], [proj], capabilities] = await Promise.all([
    getStages(ctx, production.id),
    ctx.db.query('SELECT stage_key, level, message, at FROM production_events WHERE production_id=$1 ORDER BY id DESC LIMIT 100', [production.id]),
    ctx.db.query(
      `SELECT pa.stage_key, pa.provider, pa.source, pa.meta, pa.created_at, a.id AS asset_id, a.name, a.kind
         FROM production_assets pa LEFT JOIN assets a ON a.id=pa.asset_id WHERE pa.production_id=$1 ORDER BY pa.created_at`, [production.id]),
    ctx.db.query(
      `SELECT s.stage_key, ap.decision, ap.feedback, ap.stage_version, ap.created_at
       FROM production_approvals ap JOIN production_stages s ON s.id=ap.stage_id WHERE s.production_id=$1 ORDER BY ap.created_at DESC LIMIT 100`, [production.id]),
    ctx.db.query<{ id: string; name: string }>('SELECT id, name FROM clients WHERE id=$1', [production.client_id]),
    ctx.db.query<{ workspace_id: string }>('SELECT workspace_id FROM projects WHERE id=$1', [production.project_id]),
    providersFor(providers, production.created_by).then((p) => mediaCapabilities(ctx.cfg, p)),
  ]);
  return {
    production, workspaceId: proj?.workspace_id ?? null, client: client ?? null, events, producedAssets, approvals, capabilities,
    stages: stages.map((s) => ({ ...s, mode_locked: s.approval_mode !== null && !isDepartment(s) })),
    reviewCount: stages.filter((s) => s.needs_review).length,
  };
}

export function registerProductionRoutes(app: FastifyInstance, ctx: Ctx, providers: Providers) {
  // HMAC key for signing stock selection refs (derived from the app settings key).
  const stockKey = stockSignKey(loadKey(ctx.cfg.dataDir));
  // Media provider capability discovery (what can actually be generated/sourced, with setup help).
  app.get('/api/media/capabilities', async (req) => {
    return await mediaCapabilities(ctx.cfg, await providersFor(providers, requireUser(req).id));
  });

  // List the current user's productions (across every project they can access).
  app.get('/api/productions', async (req) => {
    const user = requireUser(req);
    const { clientId } = parse(z.object({ clientId: z.string().uuid().optional() }), req.query);
    return ctx.db.query(
      `SELECT pr.id, pr.title, pr.scenario, pr.status, pr.current_stage, pr.project_id, pr.client_id, pr.created_at, pr.updated_at,
              CASE WHEN c.id IS NULL THEN NULL ELSE json_build_object('id', c.id, 'name', c.name) END AS client,
              (SELECT count(*)::int FROM production_stages s WHERE s.production_id=pr.id AND s.status='APPROVED') AS approved_stages,
              (SELECT count(*)::int FROM production_stages s WHERE s.production_id=pr.id AND s.status NOT IN ('SKIPPED')) AS active_stages,
              (SELECT s.title FROM production_stages s WHERE s.production_id=pr.id AND s.status='FAILED' ORDER BY s.seq LIMIT 1) AS failed_stage,
              (SELECT s.title FROM production_stages s WHERE s.production_id=pr.id AND s.status='AWAITING_APPROVAL' ORDER BY s.seq LIMIT 1) AS waiting_stage
         FROM productions pr
         JOIN projects p ON p.id=pr.project_id AND p.deleted_at IS NULL
         JOIN workspace_members m ON m.workspace_id=p.workspace_id AND m.user_id=$1
         LEFT JOIN clients c ON c.id=pr.client_id
        WHERE ($2::uuid IS NULL OR pr.client_id=$2)
        ORDER BY pr.updated_at DESC LIMIT 100`, [user.id, clientId ?? null]);
  });

  // Create a brand-new project AND its production in one step (the usual entry point from the UI).
  app.post('/api/productions', async (req) => {
    const user = requireUser(req);
    const body = parse(CreateProductionSchema, req.body);
    const settings = ProjectSettingsSchema.parse({ ...body.settings, brief: body.idea || body.settings.brief || '' });
    const workspaceId = body.clientId ? await clientWorkspace(ctx, body.clientId, user.id) : await writableWorkspace(ctx, user.id);
    if (body.clientId) await requireUsableClient(ctx, body.clientId, workspaceId);
    const { width, height } = frameSize(settings);
    const projectId = await ctx.db.tx(async (t) => {
      const [p] = await t.query<{ id: string }>('INSERT INTO projects(workspace_id, name, settings, stage) VALUES ($1,$2,$3,$4) RETURNING id', [
        workspaceId, body.name, JSON.stringify(settings), 'brief']);
      await t.query('INSERT INTO timelines(project_id, data) VALUES ($1,$2)', [p!.id, JSON.stringify(emptyTimeline(settings.fps, width, height))]);
      return p!.id;
    });
    const production = await startProduction(projectId, body.idea, user.id, body.scenario, body.approvalPreset, body.clientId);
    await audit(ctx, user.id, projectId, 'production.create', { productionId: production.id, scenario: production.scenario, preset: production.approval_preset, clientId: body.clientId });
    return production;
  });

  // Create a production for an EXISTING project (uses its uploaded media + brief for intake).
  app.post('/api/projects/:id/productions', async (req) => {
    const p = await requireProject(ctx, req, (req.params as { id: string }).id, 'write');
    const settings = ProjectSettingsSchema.parse(p.settings ?? {});
    const body = parse(z.object({ scenario: ProductionScenarioSchema.optional(), approvalPreset: ApprovalPresetSchema.optional(), clientId: z.string().uuid().optional() }).default({}), req.body ?? {});
    if (body.clientId) await requireUsableClient(ctx, body.clientId, p.workspace_id);
    const production = await startProduction(p.id, settings.brief, req.user!.id, body.scenario, body.approvalPreset, body.clientId);
    await audit(ctx, req.user!.id, p.id, 'production.create', { productionId: production.id, scenario: production.scenario, preset: production.approval_preset, clientId: body.clientId });
    return production;
  });

  // The page asks for this every few seconds, so an answer it already has is not sent again. Checked and made for this person first.
  app.get('/api/productions/:pid', async (req, reply) => {
    const production = await requireProduction(ctx, req, (req.params as Params).pid, 'read');
    const body = JSON.stringify(await productionView(ctx, providers, production));
    const etag = `"${crypto.createHash('sha256').update(body).digest('base64url')}"`;
    reply.header('Cache-Control', 'private, no-cache').header('ETag', etag);
    if (req.headers['if-none-match']?.replace(/^W\//, '') === etag) return reply.status(304).send();
    return reply.type('application/json; charset=utf-8').send(body);
  });

  // Its final video renders on its creator's task, whoever asks.
  app.get('/api/productions/:pid/cloud-render', { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (req) =>
    cloudRoute(ctx, (await requireProduction(ctx, req, (req.params as Params).pid, 'read')).created_by));

  // Change which client's brand shapes the film: only while the next concept will be made from scratch (not started, or
  // its run failed and made nothing), since the concept plans from the brand.
  app.patch('/api/productions/:pid', async (req) => {
    const production = await requireProduction(ctx, req, (req.params as Params).pid, 'write');
    const { clientId } = parse(z.object({ clientId: z.string().uuid().nullable() }), req.body);
    const concept = (await getStages(ctx, production.id)).find((s) => s.stage_key === 'concept');
    if (concept && concept.status !== 'NOT_STARTED' && concept.status !== 'FAILED')
      throw new HttpError(409, 'The concept has already been made from the current brand, so the client can no longer change.', 'conflict');
    if (clientId) await requireUsableClient(ctx, clientId, (await requireProject(ctx, req, production.project_id, 'write')).workspace_id);
    await ctx.db.query('UPDATE productions SET client_id=$2, updated_at=now() WHERE id=$1', [production.id, clientId]);
    await audit(ctx, req.user!.id, production.project_id, 'production.client', { productionId: production.id, clientId });
    return productionView(ctx, providers, (await getProduction(ctx, production.id))!);
  });

  app.get('/api/productions/:pid/events', async (req) => {
    const production = await requireProduction(ctx, req, (req.params as Params).pid, 'read');
    return ctx.db.query('SELECT stage_key, level, message, at FROM production_events WHERE production_id=$1 ORDER BY id DESC LIMIT 200', [production.id]);
  });

  // (Re)start the chain: advance to the next runnable stage.
  app.post('/api/productions/:pid/start', async (req) => {
    const production = await requireProduction(ctx, req, (req.params as Params).pid, 'write');
    if (production.status === 'paused') throw new HttpError(409, `${production.pause_reason ?? 'The production is paused.'} Use Resume to carry on now.`, 'conflict');
    if (production.status === 'cancelled' || production.status === 'completed')
      await ctx.db.query(`UPDATE productions SET status='active' WHERE id=$1`, [production.id]);
    await maybeAdvance(ctx, providers, { ...production, status: 'active' });
    return productionView(ctx, providers, (await getProduction(ctx, production.id))!);
  });

  // Resume a production paused on Claude's usage limit now, instead of at the reset time. Not paused: nothing to do.
  app.post('/api/productions/:pid/resume', async (req) => {
    const production = await requireProduction(ctx, req, (req.params as Params).pid, 'write');
    if (production.status === 'paused') {
      (await providersFor(providers, production.created_by)).claude?.clearUsageLimit();
      if (await resumeProduction(ctx, providers, production.id, 'by user'))
        await audit(ctx, req.user!.id, production.project_id, 'production.resume', { productionId: production.id });
    }
    return productionView(ctx, providers, (await getProduction(ctx, production.id))!);
  });

  // Run (or re-run) a specific stage. Re-running an approved stage invalidates downstream stages.
  app.post('/api/productions/:pid/stages/:key/run', async (req) => {
    const params = req.params as Params;
    const production = await requireProduction(ctx, req, params.pid, 'write');
    if (sceneBeingRemade(production.id)) throw new HttpError(409, 'Something in this production is being re-made; wait for it to finish.', 'conflict');
    const res = await enqueueStage(ctx, production, String(params.key));
    if (!res.ok) throw new HttpError(409, res.reason ?? 'Cannot run this stage', 'conflict');
    return productionView(ctx, providers, (await getProduction(ctx, production.id))!);
  });

  // Persist a creative approval decision (approve / reject / request changes). Users only — never Claude.
  app.post('/api/productions/:pid/stages/:key/decision', async (req) => {
    const params = req.params as Params;
    const production = await requireProduction(ctx, req, params.pid, 'write');
    if (sceneBeingRemade(production.id)) throw new HttpError(409, 'Something in this production is being re-made; wait for it to finish.', 'conflict');
    const body = parse(ApprovalSchema, req.body);
    const res = await decideStage(ctx, providers, production.id, String(params.key), body.decision, body.feedback, req.user!.id, body.remember);
    if (!res.ok) throw new HttpError(409, res.reason ?? 'Cannot record decision', 'conflict');
    await audit(ctx, req.user!.id, production.project_id, 'production.decision', { productionId: production.id, stage: params.key, decision: body.decision });
    return productionView(ctx, providers, (await getProduction(ctx, production.id))!);
  });

  // Change a department's approval mode (decide / review / trust). Film-level and technical stages refuse.
  app.post('/api/productions/:pid/stages/:key/mode', async (req) => {
    const params = req.params as Params;
    const production = await requireProduction(ctx, req, params.pid, 'write');
    const body = parse(StageModeSchema, req.body);
    const res = await setStageMode(ctx, providers, production.id, String(params.key), body.mode, req.user!.id);
    if (!res.ok) throw new HttpError(409, res.reason ?? 'Cannot change the approval mode', 'conflict');
    await audit(ctx, req.user!.id, production.project_id, 'production.mode', { productionId: production.id, stage: params.key, mode: body.mode });
    return productionView(ctx, providers, (await getProduction(ctx, production.id))!);
  });

  // The person's verdict on a "Show me" stage: looks good, or request changes (re-runs the stage).
  app.post('/api/productions/:pid/stages/:key/review', async (req) => {
    const params = req.params as Params;
    const production = await requireProduction(ctx, req, params.pid, 'write');
    if (sceneBeingRemade(production.id)) throw new HttpError(409, 'Something in this production is being re-made; wait for it to finish.', 'conflict');
    const body = parse(StageReviewSchema, req.body);
    const res = await reviewStage(ctx, providers, production.id, String(params.key), body.decision, body.feedback, req.user!.id, body.remember);
    if (!res.ok) throw new HttpError(409, res.reason ?? 'Cannot review this stage', 'conflict');
    await audit(ctx, req.user!.id, production.project_id, 'production.review', { productionId: production.id, stage: params.key, decision: body.decision });
    return productionView(ctx, providers, (await getProduction(ctx, production.id))!);
  });

  // Revision history (spec §4, M5): a stage's earlier versions, and bringing one back.
  app.get('/api/productions/:pid/stages/:key/versions', async (req) => {
    const params = req.params as Params;
    const production = await requireProduction(ctx, req, params.pid, 'read');
    const v = await stageVersions(ctx, production.id, String(params.key));
    if (!v) throw new HttpError(404, 'Stage not found', 'not_found');
    return v;
  });

  app.post('/api/productions/:pid/stages/:key/versions/:version/restore', async (req) => {
    const params = req.params as Params & { version: string };
    const production = await requireProduction(ctx, req, params.pid, 'write');
    if (sceneBeingRemade(production.id)) throw new HttpError(409, 'Something in this production is being re-made; wait for it to finish.', 'conflict');
    const version = Number(params.version);
    if (!Number.isInteger(version) || version < 1) throw new HttpError(400, 'Invalid version', 'validation');
    const res = await restoreStageVersion(ctx, providers, production.id, String(params.key), version, req.user!.id);
    if (!res.ok) throw new HttpError(409, res.reason ?? 'Cannot restore this version', 'conflict');
    await audit(ctx, req.user!.id, production.project_id, 'production.restore', { productionId: production.id, stage: params.key, version });
    return productionView(ctx, providers, (await getProduction(ctx, production.id))!);
  });

  app.post('/api/productions/:pid/cancel', async (req) => {
    const production = await requireProduction(ctx, req, (req.params as Params).pid, 'write');
    await cancelProduction(ctx, app as unknown as { worker?: { cancel(id: string): void } }, production.id);
    return productionView(ctx, providers, (await getProduction(ctx, production.id))!);
  });

  // Regenerate a single scene's visual (a fresh candidate; previous kept as an alternate). A crew production takes an optional note for that scene.
  app.post('/api/productions/:pid/scenes/:index/regenerate', { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (req) => {
    const params = req.params as Params & { index: string };
    const production = await requireProduction(ctx, req, params.pid, 'write');
    const index = z.coerce.number().int().min(0).max(200).parse(params.index);
    const { note } = parse(z.object({ note: z.string().trim().min(1).max(500).optional() }), req.body ?? {});
    const res = await regenerateSceneVisual(ctx, production, index, await providersFor(providers, production.created_by), note);
    if (!res.ok) throw new HttpError(409, res.reason, 'conflict');
    return productionView(ctx, providers, (await getProduction(ctx, production.id))!);
  });

  // ----- Stock-media sourcing (genuine search + licence-tracked retrieval) -----

  // One cutaway, music track or sound effect: approve, remove, put back, swap or make again.
  app.post('/api/productions/:pid/stages/:key/items/:item', { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (req) => {
    const params = req.params as Params & { item: string };
    const production = await requireProduction(ctx, req, params.pid, 'write');
    const body = parse(ItemChangeSchema, req.body);
    let change = body as ItemChange;
    if ('ref' in body) {
      const ref = verifyStockRef(stockKey, body.ref);
      if (!ref) throw new HttpError(409, 'This selection is invalid or has expired — search again.', 'bad_ref');
      change = { action: 'swap', ref };
    }
    const res = await changeItem(ctx, await providersFor(providers, production.created_by), production, String(params.key), String(params.item), change);
    if (!res.ok) throw new HttpError(409, res.reason, 'conflict');
    await audit(ctx, req.user!.id, production.project_id, 'production.item', { productionId: production.id, stage: params.key, item: params.item, action: body.action });
    return productionView(ctx, providers, (await getProduction(ctx, production.id))!);
  });

  app.get('/api/media/stock/capabilities', async (req) => {
    requireUser(req);
    return stockCapabilities(ctx.cfg);
  });

  // Search licensed stock images/video/music by scene context. Each result carries a signed `ref`;
  // the client never sees raw provider URLs, and select/preview accept only that ref.
  app.get('/api/productions/:pid/stock', { config: { rateLimit: { max: 40, timeWindow: '1 minute' } } }, async (req) => {
    await requireProduction(ctx, req, (req.params as Params).pid, 'read');
    const q = parse(z.object({ q: z.string().trim().min(1).max(200), kind: z.enum(['image', 'video', 'music']), limit: z.coerce.number().int().min(1).max(24).default(12) }), req.query);
    const ps = providersForKind(ctx.cfg, q.kind as StockKind);
    if (!ps.length) throw new HttpError(409, `No ${q.kind} stock provider configured (set PEXELS_API_KEY / JAMENDO_CLIENT_ID).`, 'unavailable');
    const errors: { provider: string; message: string }[] = [];
    const settled = await Promise.all(ps.map(async (p) => {
      try { return await p.search(q.q, q.kind as StockKind, AbortSignal.timeout(25_000), q.limit); }
      catch (e) { errors.push({ provider: p.name, message: (e as Error).message }); return []; } // surfaced, not swallowed
    }));
    const results = settled.flat().map((c) => ({
      provider: c.provider, kind: c.kind, title: c.title, author: c.author, authorUrl: c.authorUrl, sourceUrl: c.sourceUrl,
      license: c.license, width: c.width, height: c.height, durationSec: c.durationSec, hasPreview: !!c.previewUrl,
      ref: signStockRef(stockKey, {
        provider: c.provider, kind: c.kind, downloadUrl: c.downloadUrl, previewUrl: c.previewUrl, thumbUrl: c.thumbUrl,
        title: c.title, author: c.author, authorUrl: c.authorUrl, sourceUrl: c.sourceUrl, license: c.license,
        width: c.width, height: c.height, durationSec: c.durationSec,
      }),
    }));
    return { query: q.q, kind: q.kind, results, errors };
  });

  // Proxy a stock preview (thumbnail or playback) same-origin so the strict CSP holds and only
  // server-signed URLs are ever fetched. `ref` must be a signed search result.
  app.get('/api/productions/:pid/stock/preview', { config: { rateLimit: { max: 120, timeWindow: '1 minute' } } }, async (req, reply) => {
    await requireProduction(ctx, req, (req.params as Params).pid, 'read');
    const q = parse(z.object({ ref: z.string().max(8192), what: z.enum(['thumb', 'media']).default('thumb') }), req.query);
    const ref = verifyStockRef(stockKey, q.ref);
    if (!ref) throw new HttpError(400, 'Invalid or expired stock reference', 'bad_ref');
    const url = q.what === 'media' ? ref.previewUrl : ref.thumbUrl;
    if (!url) throw new HttpError(404, 'No preview available for this item', 'no_preview');
    const res = await safeStockFetch(ctx.cfg, url, AbortSignal.timeout(60_000));
    const ct = res.headers.get('content-type') ?? '';
    if (!/^(image|video|audio)\//i.test(ct)) throw new HttpError(502, 'Upstream did not return previewable media', 'bad_upstream');
    const buf = await readCapped(res, 64 * 1024 * 1024).catch((e) => { throw e instanceof RangeError ? new HttpError(413, 'Preview too large', 'too_large') : e; });
    reply.header('Content-Type', ct).header('Cache-Control', 'private, max-age=600').header('X-Content-Type-Options', 'nosniff');
    return reply.send(buf);
  });

  // Download a selected stock asset (identified by a signed ref) into the production's project,
  // recording the TRUSTED provider/author/licence from the ref — never client-submitted values.
  app.post('/api/productions/:pid/stock/select', { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (req) => {
    const production = await requireProduction(ctx, req, (req.params as Params).pid, 'write');
    const b = parse(z.object({ ref: z.string().max(8192), role: z.enum(['broll', 'music', 'sfx', 'aroll', 'voiceover']).optional() }), req.body);
    const ref = verifyStockRef(stockKey, b.ref);
    if (!ref) throw new HttpError(409, 'This selection is invalid or has expired — search again.', 'bad_ref');
    const dir = path.join(ctx.cfg.tmpDir, `stock-${crypto.randomBytes(4).toString('hex')}`);
    try {
      const tmp = await downloadStock(ctx.cfg, ref.downloadUrl, dir); // ref.downloadUrl is server-trusted
      const role = b.role ?? (ref.kind === 'music' ? 'music' : 'broll');
      const name = (ref.title || `${ref.provider} ${ref.kind}`).slice(0, 120);
      const ing = await ingestGenerated(ctx, production.project_id, tmp, name, role);
      await ctx.db.query('INSERT INTO production_assets(production_id, stage_key, asset_id, provider, source, meta) VALUES ($1,$2,$3,$4,$5,$6)', [
        production.id, 'stock', ing.assetId, ref.provider, 'real',
        JSON.stringify({ kind: ref.kind, title: ref.title, author: ref.author, sourceUrl: ref.sourceUrl, license: ref.license })]);
      await ctx.db.query('UPDATE assets SET description=$2, tags=$3 WHERE id=$1', [
        ing.assetId, `${ref.title ?? ''}${ref.author ? ` — ${ref.author}` : ''} (${ref.license})`.slice(0, 2000), [ref.provider, 'stock']]);
      await audit(ctx, req.user!.id, production.project_id, 'production.stock.select', { productionId: production.id, provider: ref.provider, kind: ref.kind, assetId: ing.assetId });
      return { assetId: ing.assetId, duplicate: ing.duplicate, role, provider: ref.provider, author: ref.author ?? null, license: ref.license };
    } finally {
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  // ----- Post-start media management: dependency-aware re-run after inputs change -----

  // What a reset would invalidate, WITHOUT executing it — so the UI can explain it first.
  const planReset = (stages: StageRow[], role?: string, stageKey?: string): { reset: string[]; from: string | null } => {
    const applicable = new Set(stages.filter((s) => !plannedSkip(s)).map((s) => s.stage_key));
    const progressed = (k: string) => stages.find((s) => s.stage_key === k && !plannedSkip(s) && s.status !== 'NOT_STARTED');
    if (role) {
      const keys = consumingStages(role).filter((k) => applicable.has(k) && progressed(k));
      return { reset: keys, from: null };
    }
    const from = stageKey ?? firstApplicableStage(stages);
    if (!from) return { reset: [], from: null };
    const start = stages.find((s) => s.stage_key === from);
    const reset = stages.filter((s) => start && s.seq >= start.seq && !plannedSkip(s) && s.status !== 'NOT_STARTED').map((s) => s.stage_key);
    return { reset, from };
  };

  app.get('/api/productions/:pid/reset/plan', async (req) => {
    const production = await requireProduction(ctx, req, (req.params as Params).pid, 'read');
    const q = parse(z.object({ role: z.string().max(40).optional(), stageKey: z.string().max(40).optional() }), req.query);
    const stages = await getStages(ctx, production.id);
    const titles = new Map(stages.map((s) => [s.stage_key, s.title]));
    const { reset, from } = planReset(stages, q.role, q.stageKey);
    return { from, reset, willRegenerate: reset.map((k) => titles.get(k) ?? k) };
  });

  app.post('/api/productions/:pid/reset', async (req) => {
    const production = await requireProduction(ctx, req, (req.params as Params).pid, 'write');
    const stages = await getStages(ctx, production.id);
    const b = parse(z.object({ stageKey: z.string().max(40).optional(), role: z.string().max(40).optional(), advance: z.boolean().default(false) }).default({}), req.body ?? {});
    let reset: string[];
    if (b.role) {
      const keys = consumingStages(b.role).filter((k) => stages.some((s) => s.stage_key === k && !plannedSkip(s)));
      reset = await invalidateStages(ctx, production.id, keys, `Changed ${b.role} media`);
    } else {
      const from = b.stageKey ?? firstApplicableStage(stages);
      if (!from) throw new HttpError(409, 'No applicable stage to reset.', 'conflict');
      reset = await resetFrom(ctx, production.id, from);
    }
    if (b.advance) await maybeAdvance(ctx, providers, (await getProduction(ctx, production.id))!);
    await audit(ctx, req.user!.id, production.project_id, 'production.reset', { productionId: production.id, role: b.role, stageKey: b.stageKey, reset });
    return productionView(ctx, providers, (await getProduction(ctx, production.id))!);
  });

  // Available TTS voices and whether narration can be voiced (for voice selection + previews).
  app.get('/api/media/voices', async (req) => {
    requireUser(req);
    const tts = selectTtsProvider(ctx.cfg);
    return { available: !!tts, provider: tts?.name ?? null, ...ttsVoices(ctx.cfg) };
  });

  // Synthesize a short spoken sample to preview a voice before committing to a production.
  app.post('/api/media/tts/preview', { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (req, reply) => {
    requireUser(req);
    if (!selectTtsProvider(ctx.cfg)) throw new HttpError(409, 'No text-to-speech is set up on this computer.', 'unavailable');
    const b = parse(z.object({ voice: z.string().max(80).refine((v) => ttsVoices(ctx.cfg).voices.includes(v), 'Unknown voice').optional(), text: z.string().trim().min(1).max(300).optional() }).default({}), req.body ?? {});
    const cfg = withVoice(ctx.cfg, b.voice ?? '');
    const dir = path.join(cfg.tmpDir, `ttsprev-${crypto.randomBytes(4).toString('hex')}`);
    await fsp.mkdir(dir, { recursive: true });
    try {
      const out = path.join(dir, 'preview.mp3');
      await selectTtsProvider(cfg)!.synthesize({ text: b.text ?? 'This is a preview of the selected narration voice.', voice: cfg.ttsVoice }, out, cfg, AbortSignal.timeout(60_000));
      reply.header('Content-Type', 'audio/mpeg').header('Cache-Control', 'no-store');
      return reply.send(await fsp.readFile(out));
    } finally {
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  /** Classifies intake for a project, persists the stage plan, and advances to the first stage. */
  async function startProduction(projectId: string, idea: string, userId: string, forceScenario?: ProductionScenario, approvalPreset?: ApprovalPreset, clientId?: string): Promise<ProductionRow> {
    const intake = await intakeForProject(ctx, projectId, idea, forceScenario);
    if (intake.scenario === 'empty')
      throw new HttpError(400, 'Nothing to produce yet — add media or describe an idea first.', 'empty_intake');
    // Editorial framing: for footage scenarios, match the canvas aspect to the footage orientation so a
    // vertical reel renders full-frame instead of being pillarboxed (the blurred fill is only a fallback).
    if (intake.scenario === 'video_only' || intake.scenario === 'video_plus_audio') {
      const vids = await ctx.db.query<{ metadata: { width?: number; height?: number; rotation?: number } }>(
        `SELECT metadata FROM assets WHERE project_id=$1 AND kind='video' AND deleted_at IS NULL`, [projectId]);
      const want = aspectForFootage(vids.map(({ metadata: m }) => {
        const width = Number(m?.width) || 0, height = Number(m?.height) || 0;
        return Math.abs(Number(m?.rotation) || 0) % 180 === 90 ? { width: height, height: width } : { width, height }; // a phone held upright stores a sideways picture
      }));
      if (want) {
        const [p] = await ctx.db.query<{ settings: unknown }>('SELECT settings FROM projects WHERE id=$1', [projectId]);
        const cur = ProjectSettingsSchema.parse(p?.settings ?? {});
        if (cur.aspect !== want) {
          await ctx.db.query('UPDATE projects SET settings=$2 WHERE id=$1', [projectId, JSON.stringify({ ...cur, aspect: want })]);
          await audit(ctx, userId, projectId, 'production.autoAspect', { from: cur.aspect, to: want });
        }
      }
    }
    // The crew also films a finished recording; what it cannot (a long talk, several files, the person's own music) goes the editable-timeline way.
    const talk = intake.scenario === 'audio_only' && intake.audioContent !== 'music';
    const cannot = talk ? await crewCannotFilm(ctx, providers, projectId) : null;
    const recording = talk && !cannot;
    const stages = planProductionStages(intake, recording ? CREW_RECORDING_STAGES : undefined);
    const [proj] = await ctx.db.query<{ name: string }>('SELECT name FROM projects WHERE id=$1', [projectId]);
    const production = await createProductionRecord(ctx, {
      projectId, title: proj?.name ?? 'Production', scenario: intake.scenario,
      config: { intake, options: {}, ...(intake.scenario === 'idea_only' || recording ? { engine: 'crew' } : {}) }, inputs: { idea }, userId, stages, approvalPreset, clientId,
    });
    if (cannot) await logEvent(ctx, production.id, null, 'warn', `The film crew does not make this one: ${cannot}. It becomes an editable timeline with captions and fewer animated scenes instead.`);
    await maybeAdvance(ctx, providers, production);
    return (await getProduction(ctx, production.id)) ?? production;
  }
}
