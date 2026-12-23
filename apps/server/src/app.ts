import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import Fastify, { LogController, type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import multipart from '@fastify/multipart';
import rateLimit from '@fastify/rate-limit';
import fastifyStatic from '@fastify/static';
import { z, ZodError } from 'zod';
import type { Config } from './config';
import { migrate, openDb } from './db';
import { HttpError, type Ctx } from './http';
import { evictCache, makeStorage } from './storage';
import { backupDatabase } from './backup';
import { ensureSetupCode, purgeExpiredSessions, registerAuth, setupCodeFile } from './auth';
import { registerProjectRoutes } from './routes/projects';
import { registerAssetRoutes } from './routes/assets';
import { registerEditingRoutes } from './routes/editing';
import { registerUploadRoutes } from './routes/uploads';
import { registerTeamRoutes } from './routes/team';
import { registerSettingsRoutes, SettingsService } from './settings';
import { registerAiRoutes } from './routes/ai';
import { registerOwnClaudeRoutes } from './routes/ownClaude';
import { registerProductionRoutes } from './routes/production';
import { registerReviewRoutes } from './routes/review';
import { registerClipRoutes } from './routes/clips';
import { clipsHandler } from './ai/clips/job';
import { registerClientRoutes } from './routes/clients';
import { registerTemplateRoutes } from './routes/templates';
import { Worker } from './jobs';
import { buildHandlers } from './processing';
import { renderHandler } from './render/render';
import { buildProductionHandler, buildProductionResumeHandler } from './ai/production/handler';
import { ClaudeRefusedError, UsageLimitError } from './claude/controller';
import { ClaudeConnections } from './claude/connections';
import { detectProviders, type Providers } from './providers';

export interface App {
  app: FastifyInstance;
  ctx: Ctx;
  worker: Worker | null;
  providers: Providers;
  connections: ClaudeConnections;
  close(): Promise<void>;
}

export async function buildApp(cfg: Config, opts: { startWorker?: boolean } = {}): Promise<App> {
  fs.mkdirSync(cfg.tmpDir, { recursive: true });
  const db = await openDb(cfg.databaseUrl, cfg.dataDir);
  await migrate(db);
  const storage = makeStorage(cfg);
  const ctx: Ctx = { cfg, db, storage };
  const providers = await detectProviders(cfg);
  const connections = new ClaudeConnections(ctx);
  providers.forUser = (base, userId) => connections.forUser(base, userId);
  const settings = new SettingsService(ctx, providers);
  await settings.refresh(true); // admin settings from the DB override environment variables

  const app = Fastify({
    logger: cfg.env === 'test' ? false : { level: 'info', redact: ['req.headers.cookie', 'req.headers.authorization'] },
    logController: new LogController({ disableRequestLogging: true }), // the hook below logs them, without the pages' polling
    bodyLimit: 1024 * 1024,
    // Trust only the configured proxy hops: X-Forwarded-For entries beyond them are the client's to forge.
    trustProxy: cfg.trustProxyHops > 0 ? (_addr: string, hop: number) => hop < cfg.trustProxyHops : false,
  });
  app.addHook('onResponse', async (req, reply) => {
    const quiet = req.method === 'GET' && reply.statusCode < 400;
    req.log[quiet ? 'debug' : 'info']({ method: req.method, url: req.url, status: reply.statusCode, ms: Math.round(reply.elapsedTime) }, 'request');
  });
  await app.register(cookie);
  await app.register(rateLimit, { max: 600, timeWindow: '1 minute' });
  // Oversized files are reported per file (truncated flag) while the rest of the batch continues.
  await app.register(multipart, { throwFileSizeLimit: false });
  // wildcard (default) serves files created after startup, e.g. a rebuilt bundle.
  await app.register(fastifyStatic, { root: fs.existsSync(cfg.webDist) ? cfg.webDist : cfg.storageDir, serve: fs.existsSync(cfg.webDist) });

  // Media may be served from signed S3 URLs (redirects), so that origin is allowed for media only.
  const mediaSrc = ["'self'", 'blob:', storage.publicOrigin ?? ''].join(' ').trim();
  app.addHook('onSend', async (_req, reply) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('X-Frame-Options', 'DENY');
    reply.header('Referrer-Policy', 'same-origin');
    reply.header('Content-Security-Policy',
      `default-src 'self'; img-src 'self' blob: data:; media-src ${mediaSrc}; style-src 'self' 'unsafe-inline'; font-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'`);
  });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof HttpError) return reply.status(err.status).send({ error: err.message, code: err.code });
    // Claude's usage limit: calls fail until it resets, so say when rather than 500.
    if (err instanceof UsageLimitError)
      return reply.status(429).header('Retry-After', Math.max(1, Math.ceil((err.resetsAt.getTime() - Date.now()) / 1000))).send({ error: err.message, code: 'usage_limit', resetsAt: err.resetsAt.toISOString() });
    if (err instanceof ClaudeRefusedError) return reply.status(409).send({ error: err.message, code: 'claude_refused' });
    if (err instanceof ZodError) return reply.status(400).send({ error: err.issues.map((i) => i.message).join('; '), code: 'validation' });
    const status = (err as { statusCode?: number }).statusCode;
    if (status && status < 500) return reply.status(status).send({ error: (err as Error).message, code: (err as { code?: string }).code ?? 'error' });
    req.log.error(err);
    return reply.status(500).send({ error: 'Internal error', code: 'internal' });
  });

  app.get('/api/health', async () => {
    await db.query('SELECT 1');
    // Public, so it says only what the launcher needs: no paths, versions or credential dates.
    return { ok: true, db: db.kind, worker: !!worker, providers: { claude: { available: providers.status.claude.available } } };
  });

  if (await ensureSetupCode(ctx)) app.log.warn(`No accounts yet: the first one (the administrator) needs the one-time code in ${setupCodeFile(cfg.dataDir)}.`);
  registerAuth(app, ctx);
  registerProjectRoutes(app, ctx);
  registerAssetRoutes(app, ctx);
  registerEditingRoutes(app, ctx, providers);
  registerUploadRoutes(app, ctx);
  registerTeamRoutes(app, ctx);
  registerSettingsRoutes(app, ctx, settings);
  registerAiRoutes(app, ctx, providers);
  registerOwnClaudeRoutes(app, ctx, providers, connections);
  registerClientRoutes(app, ctx);
  registerTemplateRoutes(app, ctx);
  registerProductionRoutes(app, ctx, providers);
  registerReviewRoutes(app, ctx);
  registerClipRoutes(app, ctx, providers);

  // SPA fallback for client-side routes.
  app.setNotFoundHandler((req, reply) => {
    if (req.method === 'GET' && !req.url.startsWith('/api/') && !req.url.startsWith('/assets/') && fs.existsSync(path.join(cfg.webDist, 'index.html')))
      return reply.sendFile('index.html');
    return reply.status(404).send({ error: 'Not found', code: 'not_found' });
  });

  let worker: Worker | null = null;
  if (opts.startWorker ?? cfg.inlineWorker) {
    worker = new Worker(ctx, buildHandlers(providers, { render: renderHandler, clips: clipsHandler(providers), production_stage: buildProductionHandler(providers), production_resume: buildProductionResumeHandler(providers) }), cfg.workerConcurrency, () => settings.refresh());
    await worker.start({ recoverAll: db.kind === 'pglite' });
    (app as unknown as { worker: Worker }).worker = worker;
  }

  const backup = () => void backupDatabase(ctx).catch((e) => app.log.error(e));
  const sweep = setInterval(() => { void maintenance(ctx).catch((e) => app.log.error(e)); backup(); }, 60 * 60_000);
  void maintenance(ctx).catch((e) => app.log.error(e));
  const firstBackup = setTimeout(backup, 5 * 60_000); // not while the computer is still starting everything

  return {
    app, ctx, worker, providers, connections,
    async close() {
      clearInterval(sweep);
      clearTimeout(firstBackup);
      await worker?.stop();
      await app.close();
      await db.close();
    },
  };
}

/** Retention: expired sessions, abandoned temp files (>24 h), media of projects deleted >30 days ago. */
export async function maintenance(ctx: Ctx) {
  await purgeExpiredSessions(ctx);
  await evictCache(ctx.storage, ctx.cfg.cacheDays);
  // Resumable uploads idle for a day are abandoned; their .part files go with the temp sweep below.
  await ctx.db.query(`UPDATE uploads SET status='aborted' WHERE status='open' AND updated_at < now() - interval '24 hours'`);
  const cutoff = Date.now() - 24 * 3600_000;
  for (const dir of [ctx.cfg.tmpDir, path.join(ctx.storage.root, '_render')]) {
    const entries = await fsp.readdir(dir).catch(() => [] as string[]);
    for (const e of entries) {
      const p = path.join(dir, e);
      const st = await fsp.stat(p).catch(() => null);
      if (st && st.mtimeMs < cutoff) await fsp.rm(p, { recursive: true, force: true });
    }
  }
  const purge = await ctx.db.query<{ id: string }>(`SELECT id FROM projects WHERE deleted_at < now() - interval '30 days'`);
  for (const { id } of purge) {
    // Keep files still referenced by another project's live asset rows (duplicates share keys).
    const keys = await ctx.db.query<{ storage_key: string }>(
      `SELECT a.storage_key FROM assets a WHERE a.project_id=$1 AND NOT EXISTS (SELECT 1 FROM assets b WHERE b.storage_key=a.storage_key AND b.project_id<>$1 AND b.deleted_at IS NULL)`, [id]);
    for (const k of keys) await ctx.storage.remove(path.posix.dirname(k.storage_key));
    await ctx.storage.remove(`projects/${id}/exports`);
    // The films' own working folders live outside the project's. Read before the rows go with the project.
    const films = await ctx.db.query<{ id: string }>('SELECT id FROM productions WHERE project_id=$1', [id]);
    for (const f of films) if (z.string().uuid().safeParse(f.id).success) await ctx.storage.remove(`productions/${f.id}`);
    await ctx.db.query('DELETE FROM projects WHERE id=$1', [id]);
  }
}
