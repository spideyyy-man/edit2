/**
 * LIVE idea->video driver (not a test): generates an immersive-world motion-graphics video through the
 * real idea_only pipeline with real providers (local Claude authors concept/storyboard + a Three.js
 * scene per shot; Chromium renders each offline; compose lays title/lower-third overlays + captions).
 * Writes the final MP4 + sample frames to e2e-artifacts/. Usage: npx tsx apps/server/live-world.mts
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildApp, type App } from './src/app';
import { ensureSetupCode } from './src/auth';
import { loadConfig } from './src/config';
import { getProduction, getStages, decideStage } from './src/ai/production/engine';
import { ffmpeg } from './src/media/ffmpeg';

const ARTIFACTS = path.resolve(process.cwd(), 'e2e-artifacts');
const H = { 'x-requested-with': 'cutroom' };
const DRAIN_MS = Number(process.env.LIVE_DRAIN_MS) || 1_500_000;
let A: App;

const BRIEF = [
  'GENESIS — Birth of an Immersive World. A ~15 second cinematic motion-graphics journey from a black',
  'void to a living digital world. Dark-to-light arc, volumetric depth, a teal-and-amber colour grade,',
  'continuous cinematic camera motion (push-in, orbit, crane, fly-through), particle systems, glowing',
  'wireframe terrain, crystalline monoliths, a light portal, bloom, fog, and bold modern kinetic titles.',
  'Scenes: (1) void with a single igniting point of light; (2) the point bursts into a swirling particle',
  'nebula; (3) a glowing wireframe landscape unfolds with rising mountains; (4) crystalline towers emerge',
  'with rim light; (5) the camera flies through a portal of light with energy streaks; (6) a calm gradient',
  'end-card. Tone: awe-inspiring, premium, tech-brand. On-screen titles: "In the beginning, there was',
  'nothing." / "Then — a world was rendered." / "Built entirely by code." / "Imagine it. Render it. Publish it."',
].join(' ');

async function inject(method: string, url: string, payload?: unknown, cookie?: string) {
  const res = await A.app.inject({ method: method as 'GET', url, headers: { ...H, ...(cookie ? { cookie } : {}) }, payload: payload as object });
  const body = res.headers['content-type']?.toString().includes('json') ? res.json() : res.body;
  return { status: res.statusCode, body, setCookie: String(res.headers['set-cookie'] ?? '') };
}

async function main() {
  fs.mkdirSync(ARTIFACTS, { recursive: true });
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edit2-world-'));
  A = await buildApp(loadConfig({ env: 'development', databaseUrl: '', dataDir, storageDir: path.join(dataDir, 'storage'), tmpDir: path.join(dataDir, 'tmp'), visualEngine: 'auto' }), { startWorker: true });
  console.log('providers:', JSON.stringify({ claude: A.providers.status.claude.available, vision: A.providers.status.vision.name }));

  const u = await inject('POST', '/api/auth/register', { email: `world-${Date.now()}@example.com`, password: 'correct horse battery', setupCode: await ensureSetupCode(A.ctx) });
  const cookie = `sid=${/sid=([^;]+)/.exec(u.setCookie)?.[1]}`;
  const userId = (u.body as { id: string }).id;
  const p = await inject('POST', '/api/projects', { name: 'GENESIS immersive world', settings: { aspect: '16:9', resolution: '720p', fps: 30, targetDurationSec: 15, style: 'cinematic', brief: BRIEF } }, cookie);
  const projectId = (p.body as { id: string }).id;

  const prod = await inject('POST', `/api/projects/${projectId}/productions`, { scenario: 'idea_only' }, cookie);
  if (prod.status !== 200) throw new Error(`start failed: ${JSON.stringify(prod.body)}`);
  const productionId = (prod.body as { id: string }).id;
  console.log('production started (idea_only)');

  for (let i = 0; i < 100; i++) {
    await A.worker!.drain(DRAIN_MS);
    const stages = await getStages(A.ctx, productionId);
    const failed = stages.filter((s) => s.status === 'FAILED');
    if (failed.length) throw new Error(`stage failed: ${failed.map((f) => `${f.stage_key}: ${f.error}`).join(' | ')}`);
    const awaiting = stages.filter((s) => s.status === 'AWAITING_APPROVAL');
    if (awaiting.length) {
      for (const s of awaiting) {
        console.log(`   ${s.stage_key}: ${String(s.reasoning).slice(0, 130)}`);
        await decideStage(A.ctx, A.providers, productionId, s.stage_key, 'approved', undefined, userId);
      }
      continue;
    }
    const pr = await getProduction(A.ctx, productionId);
    if (pr?.status === 'completed') break;
    if (!stages.some((s) => !['APPROVED', 'SKIPPED'].includes(s.status))) break;
  }

  await A.worker!.drain(DRAIN_MS);
  const [ex] = await getStages(A.ctx, productionId).then((ss) => ss.filter((s) => s.stage_key === 'export'));
  const exportId = ex?.outputs?.exportId as string;
  const [row] = await A.ctx.db.query<{ status: string; storage_key: string | null; error: string | null; probe: any; qc: any }>(
    'SELECT status, storage_key, error, probe, qc FROM exports WHERE id=$1', [exportId]);
  if (!row || row.status !== 'succeeded') throw new Error(`export ${row?.status}: ${row?.error}`);
  const dest = path.join(ARTIFACTS, 'world.mp4');
  fs.copyFileSync(A.ctx.storage.pathFor(row.storage_key!), dest);
  const dur = Number(row.probe.duration) || 15;
  for (const t of [1, Math.round(dur * 0.35), Math.round(dur * 0.65), Math.max(1, dur - 2)]) {
    await ffmpeg(A.ctx.cfg, ['-ss', String(t), '-i', dest, '-frames:v', '1', path.join(ARTIFACTS, `world-${t}s.png`)], { timeoutMs: 60_000 }).catch(() => {});
  }
  const v = (await getStages(A.ctx, productionId)).find((s) => s.stage_key === 'visuals');
  console.log(`\n✓ world: ${row.probe.width}x${row.probe.height} ${dur}s v=${row.probe.hasVideo} a=${row.probe.hasAudio}`);
  console.log('visuals:', v?.reasoning);
  console.log('qc:', JSON.stringify(row.qc?.revisions ?? []));
  console.log(`→ ${dest}`);
  await A.close();
  process.exit(0);
}

main().catch((e) => { console.error('FATAL', e); process.exit(2); });
