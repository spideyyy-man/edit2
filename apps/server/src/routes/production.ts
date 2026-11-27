import type { FastifyInstance, FastifyRequest } from 'fastify';
import {
  ApprovalSchema, CreateProductionSchema, emptyTimeline, frameSize, ProductionScenarioSchema, ProjectSettingsSchema,
  type ProductionScenario,
} from '@cutroom/shared';
import { audit, HttpError, parse, requireProject, requireUser, uuidParam, type Ctx } from '../http';
import type { Providers } from '../providers';
import { mediaCapabilities } from '../providers/media';
import {
  cancelProduction, consumingStages, createProductionRecord, decideStage, enqueueStage, firstApplicableStage, getProduction,
  getStages, invalidateStages, maybeAdvance, resetFrom, type ProductionRow, type StageRow,
} from '../ai/production/engine';
import { intakeForProject, planProductionStages, regenerateSceneVisual } from '../ai/production/stages';
import { aspectForFootage } from '../ai/intake';
import { ingestGenerated } from '../ai/production/compose';
import { signStockRef, stockSignKey, verifyStockRef } from '../ai/production/stocktoken';
import { loadKey } from '../settings';
import { selectTtsProvider, TTS_VOICES } from '../providers/media';
import { downloadStock, providersForKind, safeStockFetch, stockCapabilities, type StockKind } from '../providers/stock';
import { z } from 'zod';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

type Params = { pid: string; key?: string };

async function requireProduction(ctx: Ctx, req: FastifyRequest, pid: string, mode: 'read' | 'write'): Promise<ProductionRow> {
  const production = await getProduction(ctx, uuidParam(pid, 'production'));
  if (!production) throw new HttpError(404, 'Production not found', 'not_found');
  await requireProject(ctx, req, production.project_id, mode); // enforces membership + write access
  return production;
}

/** Full production view: core row, stages, recent events, media capabilities and generated assets. */
async function productionView(ctx: Ctx, providers: Providers, production: ProductionRow) {
  const stages = await getStages(ctx, production.id);
  const events = await ctx.db.query('SELECT stage_key, level, message, at FROM production_events WHERE production_id=$1 ORDER BY id DESC LIMIT 100', [production.id]);
  const producedAssets = await ctx.db.query(
    `SELECT pa.stage_key, pa.provider, pa.source, pa.meta, pa.created_at, a.id AS asset_id, a.name, a.kind
       FROM production_assets pa LEFT JOIN assets a ON a.id=pa.asset_id WHERE pa.production_id=$1 ORDER BY pa.created_at`, [production.id]);
  const approvals = await ctx.db.query(
    `SELECT s.stage_key, ap.decision, ap.feedback, ap.stage_version, ap.created_at
       FROM production_approvals ap JOIN production_stages s ON s.id=ap.stage_id WHERE s.production_id=$1 ORDER BY ap.created_at DESC LIMIT 100`, [production.id]);
  return { production, stages, events, producedAssets, approvals, capabilities: await mediaCapabilities(ctx.cfg, providers) };
}

export function registerProductionRoutes(app: FastifyInstance, ctx: Ctx, providers: Providers) {
  // HMAC key for signing stock selection refs (derived from the app settings key).
  const stockKey = stockSignKey(loadKey(ctx.cfg.dataDir));
  // Media provider capability discovery (what can actually be generated/sourced, with setup help).
  app.get('/api/media/capabilities', async (req) => {
    requireUser(req);
    return await mediaCapabilities(ctx.cfg, providers);
  });

  // List the current user's productions (across every project they can access).
  app.get('/api/productions', async (req) => {
    const user = requireUser(req);
    return ctx.db.query(
      `SELECT pr.id, pr.title, pr.scenario, pr.status, pr.current_stage, pr.project_id, pr.created_at, pr.updated_at,
              (SELECT count(*)::int FROM production_stages s WHERE s.production_id=pr.id AND s.status='APPROVED') AS approved_stages,
              (SELECT count(*)::int FROM production_stages s WHERE s.production_id=pr.id AND s.status NOT IN ('SKIPPED')) AS active_stages
         FROM productions pr
         JOIN projects p ON p.id=pr.project_id AND p.deleted_at IS NULL
         JOIN workspace_members m ON m.workspace_id=p.workspace_id AND m.user_id=$1
        ORDER BY pr.updated_at DESC LIMIT 100`, [user.id]);
  });

  // Create a brand-new project AND its production in one step (the usual entry point from the UI).
  app.post('/api/productions', async (req) => {
    const user = requireUser(req);
    const body = parse(CreateProductionSchema, req.body);
    const settings = ProjectSettingsSchema.parse({ ...body.settings, brief: body.idea || body.settings.brief || '' });
    const [ws] = await ctx.db.query<{ workspace_id: string }>(
      `SELECT m.workspace_id FROM workspace_members m JOIN workspaces w ON w.id=m.workspace_id
        WHERE m.user_id=$1 AND m.role IN ('owner','editor') ORDER BY (w.owner_id=$1) DESC, w.created_at LIMIT 1`, [user.id]);
    if (!ws) throw new HttpError(403, 'No writable workspace', 'forbidden');
    const { width, height } = frameSize(settings);
    const projectId = await ctx.db.tx(async (t) => {
      const [p] = await t.query<{ id: string }>('INSERT INTO projects(workspace_id, name, settings, stage) VALUES ($1,$2,$3,$4) RETURNING id', [
        ws.workspace_id, body.name, JSON.stringify(settings), 'brief']);
      await t.query('INSERT INTO timelines(project_id, data) VALUES ($1,$2)', [p!.id, JSON.stringify(emptyTimeline(settings.fps, width, height))]);
      return p!.id;
    });
    const production = await startProduction(projectId, body.idea, user.id, body.scenario);
    await audit(ctx, user.id, projectId, 'production.create', { productionId: production.id, scenario: production.scenario });
    return production;
  });

  // Create a production for an EXISTING project (uses its uploaded media + brief for intake).
  app.post('/api/projects/:id/productions', async (req) => {
    const p = await requireProject(ctx, req, (req.params as { id: string }).id, 'write');
    const settings = ProjectSettingsSchema.parse(p.settings ?? {});
    const body = parse(z.object({ scenario: ProductionScenarioSchema.optional() }).default({}), req.body ?? {});
    const production = await startProduction(p.id, settings.brief, req.user!.id, body.scenario);
    await audit(ctx, req.user!.id, p.id, 'production.create', { productionId: production.id, scenario: production.scenario });
    return production;
  });

  app.get('/api/productions/:pid', async (req) => {
    const production = await requireProduction(ctx, req, (req.params as Params).pid, 'read');
    return productionView(ctx, providers, production);
  });

  app.get('/api/productions/:pid/events', async (req) => {
    const production = await requireProduction(ctx, req, (req.params as Params).pid, 'read');
    return ctx.db.query('SELECT stage_key, level, message, at FROM production_events WHERE production_id=$1 ORDER BY id DESC LIMIT 200', [production.id]);
  });

  // (Re)start the chain: advance to the next runnable stage.
  app.post('/api/productions/:pid/start', async (req) => {
    const production = await requireProduction(ctx, req, (req.params as Params).pid, 'write');
    if (production.status === 'cancelled' || production.status === 'completed')
      await ctx.db.query(`UPDATE productions SET status='active' WHERE id=$1`, [production.id]);
    await maybeAdvance(ctx, providers, { ...production, status: 'active' });
    return productionView(ctx, providers, (await getProduction(ctx, production.id))!);
  });

  // Run (or re-run) a specific stage. Re-running an approved stage invalidates downstream stages.
  app.post('/api/productions/:pid/stages/:key/run', async (req) => {
    const params = req.params as Params;
    const production = await requireProduction(ctx, req, params.pid, 'write');
    const res = await enqueueStage(ctx, production, String(params.key));
    if (!res.ok) throw new HttpError(409, res.reason ?? 'Cannot run this stage', 'conflict');
    return productionView(ctx, providers, (await getProduction(ctx, production.id))!);
  });

  // Persist a creative approval decision (approve / reject / request changes). Users only — never Claude.
  app.post('/api/productions/:pid/stages/:key/decision', async (req) => {
    const params = req.params as Params;
    const production = await requireProduction(ctx, req, params.pid, 'write');
    const body = parse(ApprovalSchema, req.body);
    const res = await decideStage(ctx, providers, production.id, String(params.key), body.decision, body.feedback, req.user!.id);
    if (!res.ok) throw new HttpError(409, res.reason ?? 'Cannot record decision', 'conflict');
    await audit(ctx, req.user!.id, production.project_id, 'production.decision', { productionId: production.id, stage: params.key, decision: body.decision });
    return productionView(ctx, providers, (await getProduction(ctx, production.id))!);
  });

  app.post('/api/productions/:pid/cancel', async (req) => {
    const production = await requireProduction(ctx, req, (req.params as Params).pid, 'write');
    await cancelProduction(ctx, app as unknown as { worker?: { cancel(id: string): void } }, production.id);
    return productionView(ctx, providers, (await getProduction(ctx, production.id))!);
  });

  // Regenerate a single scene's visual (a fresh candidate; previous kept as an alternate).
  app.post('/api/productions/:pid/scenes/:index/regenerate', { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (req) => {
    const params = req.params as Params & { index: string };
    const production = await requireProduction(ctx, req, params.pid, 'write');
    const index = z.coerce.number().int().min(0).max(200).parse(params.index);
    const res = await regenerateSceneVisual(ctx, production, index, providers);
    if (!res.ok) throw new HttpError(409, res.reason, 'conflict');
    return productionView(ctx, providers, (await getProduction(ctx, production.id))!);
  });

  // ----- Stock-media sourcing (genuine search + licence-tracked retrieval) -----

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
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > 64 * 1024 * 1024) throw new HttpError(413, 'Preview too large', 'too_large');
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
    const applicable = new Set(stages.filter((s) => s.status !== 'SKIPPED').map((s) => s.stage_key));
    const progressed = (k: string) => stages.find((s) => s.stage_key === k && s.status !== 'SKIPPED' && s.status !== 'NOT_STARTED');
    if (role) {
      const keys = consumingStages(role).filter((k) => applicable.has(k) && progressed(k));
      return { reset: keys, from: null };
    }
    const from = stageKey ?? firstApplicableStage(stages);
    if (!from) return { reset: [], from: null };
    const start = stages.find((s) => s.stage_key === from);
    const reset = stages.filter((s) => start && s.seq >= start.seq && s.status !== 'SKIPPED' && s.status !== 'NOT_STARTED').map((s) => s.stage_key);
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
      const keys = consumingStages(b.role).filter((k) => stages.some((s) => s.stage_key === k && s.status !== 'SKIPPED'));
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
    return { available: !!tts, provider: tts?.name ?? null, selected: ctx.cfg.ttsVoice, voices: TTS_VOICES };
  });

  // Synthesize a short spoken sample to preview a voice before committing to a production.
  app.post('/api/media/tts/preview', { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (req, reply) => {
    requireUser(req);
    const tts = selectTtsProvider(ctx.cfg);
    if (!tts) throw new HttpError(409, 'No text-to-speech provider configured (set OPENAI_API_KEY).', 'unavailable');
    const b = parse(z.object({ voice: z.enum(TTS_VOICES).optional(), text: z.string().trim().min(1).max(300).optional() }).default({}), req.body ?? {});
    const dir = path.join(ctx.cfg.tmpDir, `ttsprev-${crypto.randomBytes(4).toString('hex')}`);
    await fsp.mkdir(dir, { recursive: true });
    try {
      const out = path.join(dir, 'preview.mp3');
      await tts.synthesize({ text: b.text ?? 'This is a preview of the selected narration voice.', voice: b.voice ?? ctx.cfg.ttsVoice }, out, ctx.cfg, AbortSignal.timeout(60_000));
      reply.header('Content-Type', 'audio/mpeg').header('Cache-Control', 'no-store');
      return reply.send(await fsp.readFile(out));
    } finally {
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  /** Classifies intake for a project, persists the stage plan, and advances to the first stage. */
  async function startProduction(projectId: string, idea: string, userId: string, forceScenario?: ProductionScenario): Promise<ProductionRow> {
    const intake = await intakeForProject(ctx, projectId, idea, forceScenario);
    if (intake.scenario === 'empty')
      throw new HttpError(400, 'Nothing to produce yet — add media or describe an idea first.', 'empty_intake');
    // Editorial framing: for footage scenarios, match the canvas aspect to the footage orientation so a
    // vertical reel renders full-frame instead of being pillarboxed (the blurred fill is only a fallback).
    if (intake.scenario === 'video_only' || intake.scenario === 'video_plus_audio') {
      const vids = await ctx.db.query<{ metadata: { width?: number; height?: number } }>(
        `SELECT metadata FROM assets WHERE project_id=$1 AND kind='video' AND deleted_at IS NULL`, [projectId]);
      const want = aspectForFootage(vids.map((v) => ({ width: Number(v.metadata?.width) || 0, height: Number(v.metadata?.height) || 0 })));
      if (want) {
        const [p] = await ctx.db.query<{ settings: unknown }>('SELECT settings FROM projects WHERE id=$1', [projectId]);
        const cur = ProjectSettingsSchema.parse(p?.settings ?? {});
        if (cur.aspect !== want) {
          await ctx.db.query('UPDATE projects SET settings=$2 WHERE id=$1', [projectId, JSON.stringify({ ...cur, aspect: want })]);
          await audit(ctx, userId, projectId, 'production.autoAspect', { from: cur.aspect, to: want });
        }
      }
    }
    const stages = planProductionStages(intake);
    const [proj] = await ctx.db.query<{ name: string }>('SELECT name FROM projects WHERE id=$1', [projectId]);
    const production = await createProductionRecord(ctx, {
      projectId, title: proj?.name ?? 'Production', scenario: intake.scenario,
      config: { intake, options: {} }, inputs: { idea }, userId, stages,
    });
    await maybeAdvance(ctx, providers, production);
    return (await getProduction(ctx, production.id)) ?? production;
  }
}
