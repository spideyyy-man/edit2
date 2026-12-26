/**
 * LIVE idea-only driver (not a test): runs the real idea_only pipeline with the real local providers
 * (Claude Code for the blueprint, shot code and frame review; Chromium for rendering; Piper for voice)
 * on one brief, approving every stage, and writes to e2e-artifacts/idea/<label>/:
 *   video.mp4, blueprint.json (concept stage output), stages.txt (every stage's reasoning), sheet.png.
 * Usage: npx tsx apps/server/live-idea.mts <label> <targetSeconds> "<brief>"
 * Resume a stopped run: set LIVE_RESUME_DIR to its %TEMP%/edit2-idea-* folder and pass only <label>.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildApp, type App } from './src/app';
import { ensureSetupCode } from './src/auth';
import { loadConfig } from './src/config';
import { enqueueStage, getProduction, getStages, decideStage } from './src/ai/production/engine';
import { ffmpeg } from './src/media/ffmpeg';

const [label = 'idea', target = '30', brief = ''] = process.argv.slice(2);
const RESUME = process.env.LIVE_RESUME_DIR;
if (RESUME && !fs.existsSync(path.join(RESUME, 'pglite'))) { console.error(`no saved run in ${RESUME}`); process.exit(2); }
if (!brief && !RESUME) { console.error('usage: live-idea.mts <label> <targetSeconds> "<brief>"'); process.exit(2); }
const OUT = path.resolve(process.cwd(), 'e2e-artifacts', 'idea', label.replace(/[^\w-]/g, '_'));
const H = { 'x-requested-with': 'cutroom' };
const DRAIN_MS = Number(process.env.LIVE_DRAIN_MS) || 3_600_000;
let A: App;

async function inject(method: string, url: string, payload?: unknown, cookie?: string) {
  const res = await A.app.inject({ method: method as 'GET', url, headers: { ...H, ...(cookie ? { cookie } : {}) }, payload: payload as object });
  const body = res.headers['content-type']?.toString().includes('json') ? res.json() : res.body;
  return { status: res.statusCode, body, setCookie: String(res.headers['set-cookie'] ?? '') };
}

async function startRun() {
  const u = await inject('POST', '/api/auth/register', { email: `idea-${Date.now()}@example.com`, password: 'correct horse battery', setupCode: await ensureSetupCode(A.ctx) });
  const cookie = `sid=${/sid=([^;]+)/.exec(u.setCookie)?.[1]}`;
  const userId = (u.body as { id: string }).id;
  const p = await inject('POST', '/api/projects', { name: `Idea ${label}`, settings: { aspect: '16:9', resolution: '720p', fps: 30, targetDurationSec: Number(target), brief } }, cookie);
  const projectId = (p.body as { id: string }).id;
  const prod = await inject('POST', `/api/projects/${projectId}/productions`, { scenario: 'idea_only' }, cookie);
  if (prod.status !== 200) throw new Error(`start failed: ${JSON.stringify(prod.body)}`);
  return { userId, productionId: (prod.body as { id: string }).id };
}

async function savedRun() {
  const [u] = await A.ctx.db.query<{ id: string }>('SELECT id FROM users');
  const [p] = await A.ctx.db.query<{ id: string }>('SELECT id FROM productions');
  if (!u || !p) throw new Error('saved run has no user or production');
  return { userId: u.id, productionId: p.id };
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const dataDir = RESUME ?? fs.mkdtempSync(path.join(os.tmpdir(), 'edit2-idea-'));
  // The worker re-queues the interrupted job on start (PGlite recoverAll), so resuming needs nothing else.
  A =await buildApp(loadConfig({ env: 'development', databaseUrl: '', dataDir, storageDir: path.join(dataDir, 'storage'), tmpDir: path.join(dataDir, 'tmp'), visualEngine: 'auto' }), { startWorker: true });
  if (!A.providers.status.claude.available) throw new Error(`Claude unavailable: ${A.providers.status.claude.reason}`);
  const { userId, productionId } = RESUME ? await savedRun() : await startRun();
  if (RESUME) for (const s of (await getStages(A.ctx, productionId)).filter((x) => x.status === 'FAILED')) {
    const r = await enqueueStage(A.ctx, (await getProduction(A.ctx, productionId))!, s.stage_key);
    if (!r.ok) throw new Error(`retry ${s.stage_key}: ${r.reason}`);
  }
  const t0 = Date.now();
  const log: string[] = [];
  for (let i = 0; i < 80; i++) {
    await A.worker!.drain(DRAIN_MS);
    const stages = await getStages(A.ctx, productionId);
    const failed = stages.filter((s) => s.status === 'FAILED');
    if (failed.length) throw new Error(`stage failed: ${failed.map((f) => `${f.stage_key}: ${f.error}`).join(' | ')}`);
    const awaiting = stages.filter((s) => s.status === 'AWAITING_APPROVAL');
    for (const s of awaiting) {
      const line = `[${((Date.now() - t0) / 1000).toFixed(0)}s] ${s.stage_key}: ${String(s.reasoning)}`;
      console.log(line.slice(0, 400)); log.push(line);
      if (s.stage_key === 'concept') fs.writeFileSync(path.join(OUT, 'blueprint.json'), JSON.stringify(s.outputs, null, 2));
      const r = await decideStage(A.ctx, A.providers, productionId, s.stage_key, 'approved', undefined, userId);
      if (!r.ok) throw new Error(`approve ${s.stage_key}: ${r.reason}`);
    }
    if (awaiting.length) continue;
    if ((await getProduction(A.ctx, productionId))?.status === 'completed') break;
    if (!stages.some((s) => !['APPROVED', 'SKIPPED'].includes(s.status))) break;
  }
  await A.worker!.drain(DRAIN_MS);
  const ev = await A.ctx.db.query<{ stage_key: string | null; level: string; message: string }>('SELECT stage_key, level, message FROM production_events WHERE production_id=$1 ORDER BY id', [productionId]);
  log.push('', '--- events ---', ...ev.map((e) => `${e.level} ${e.stage_key ?? '-'}: ${e.message}`));
  const [ex] = (await getStages(A.ctx, productionId)).filter((s) => s.stage_key === 'export');
  const [row] = await A.ctx.db.query<{ status: string; storage_key: string | null; error: string | null; probe: any; qc: any }>('SELECT status, storage_key, error, probe, qc FROM exports WHERE id=$1', [ex?.outputs?.exportId]);
  if (!row || row.status !== 'succeeded') throw new Error(`export ${row?.status}: ${row?.error}`);
  const video = path.join(OUT, 'video.mp4');
  fs.copyFileSync(A.ctx.storage.pathFor(row.storage_key!), video);
  const d = Number(row.probe.duration);
  await ffmpeg(A.ctx.cfg, ['-i', video, '-vf', `fps=${(12 / d).toFixed(4)},scale=480:-1,tile=4x3`, '-frames:v', '1', path.join(OUT, 'sheet.png')], { timeoutMs: 120_000 });
  log.push('', `export: ${d.toFixed(2)}s ${row.probe.width}x${row.probe.height} loudness ${JSON.stringify(row.qc?.loudness?.measured ?? null)}`, `total ${((Date.now() - t0) / 60000).toFixed(1)} min`);
  fs.writeFileSync(path.join(OUT, 'stages.txt'), log.join('\n'));
  console.log(`done: ${video} (${d.toFixed(1)}s) in ${((Date.now() - t0) / 60000).toFixed(1)} min`);
  await A.close();
  process.exit(0);
}

main().catch(async (e) => { console.error('FATAL', e); process.exit(1); });
