// Standalone worker for production (API runs with INLINE_WORKER=false). Requires DATABASE_URL (shared Postgres).
import { loadConfig } from './config';
import { migrate, openDb } from './db';
import { makeStorage } from './storage';
import { Worker } from './jobs';
import { buildHandlers } from './processing';
import { clipsHandler } from './ai/clips/job';
import { buildProductionHandler, buildProductionResumeHandler } from './ai/production/handler';
import { renderHandler } from './render/render';
import { detectProviders } from './providers';
import { ClaudeConnections } from './claude/connections';
import { SettingsService } from './settings';

const cfg = loadConfig();
if (!cfg.databaseUrl) throw new Error('A separate worker needs DATABASE_URL (embedded PGlite is single-process)');
const db = await openDb(cfg.databaseUrl, cfg.dataDir);
await migrate(db);
const ctx = { cfg, db, storage: makeStorage(cfg) };
const providers = await detectProviders(cfg);
const connections = new ClaudeConnections(ctx);
providers.forUser = (base, userId) => connections.forUser(base, userId);
const settings = new SettingsService(ctx, providers);
await settings.refresh(true);
const worker = new Worker(ctx, buildHandlers(providers, { render: renderHandler, clips: clipsHandler(providers), production_stage: buildProductionHandler(providers), production_resume: buildProductionResumeHandler(providers) }), cfg.workerConcurrency, () => settings.refresh());
await worker.start();
console.log(`worker ${worker.id} started, concurrency ${cfg.workerConcurrency}`);
for (const sig of ['SIGINT', 'SIGTERM'] as const)
  process.on(sig, () => void worker.stop().then(() => db.close()).finally(() => process.exit(0)));
