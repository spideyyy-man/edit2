/**
 * LIVE end-to-end driver (NOT a test): runs the real AI Production pipeline with the REAL providers
 * — local Claude Code (concept/storyboard/scene code), faster-whisper (captions) and the offline
 * Three.js render engine (Chromium) — for all four scenarios, and writes the resulting MP4s to
 * e2e-artifacts/live-*.mp4. Nothing is stubbed. Run: npx tsx apps/server/live-render.mts
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildApp, type App } from './src/app';
import { ensureSetupCode } from './src/auth';
import { loadConfig } from './src/config';
import { ingestGenerated } from './src/ai/production/compose';
import { getProduction, getStages, decideStage } from './src/ai/production/engine';
import { ffmpeg } from './src/media/ffmpeg';

const DOWNLOADS = 'C:/Users/GOD/Downloads';
const ARTIFACTS = path.resolve(process.cwd(), 'e2e-artifacts');
const H = { 'x-requested-with': 'cutroom' };
const DRAIN_MS = Number(process.env.LIVE_DRAIN_MS) || 600_000; // per-step wait; raise for the slow render engine
const ONLY = (process.env.LIVE_ONLY ?? '').split(',').map((s) => s.trim()).filter(Boolean); // subset of labels

let A: App;

async function inject(method: string, url: string, payload?: unknown, cookie?: string) {
  const res = await A.app.inject({ method: method as 'GET', url, headers: { ...H, ...(cookie ? { cookie } : {}) }, payload: payload as object });
  const body = res.headers['content-type']?.toString().includes('json') ? res.json() : res.body;
  return { status: res.statusCode, body, setCookie: String(res.headers['set-cookie'] ?? '') };
}

async function drive(productionId: string, userId: string, label: string) {
  for (let i = 0; i < 80; i++) {
    await A.worker!.drain(DRAIN_MS);
    const stages = await getStages(A.ctx, productionId);
    const failed = stages.filter((s) => s.status === 'FAILED');
    if (failed.length) throw new Error(`[${label}] stage failed: ${failed.map((f) => `${f.stage_key}: ${f.error}`).join(' | ')}`);
    const awaiting = stages.filter((s) => s.status === 'AWAITING_APPROVAL');
    if (awaiting.length) {
      for (const s of awaiting) {
        process.stdout.write(`   approve ${s.stage_key} — ${String(s.reasoning).slice(0, 90)}\n`);
        const r = await decideStage(A.ctx, A.providers, productionId, s.stage_key, 'approved', undefined, userId);
        if (!r.ok) throw new Error(`[${label}] approve ${s.stage_key}: ${r.reason}`);
      }
      continue;
    }
    const prod = await getProduction(A.ctx, productionId);
    if (prod?.status === 'completed') return;
    const pending = stages.filter((s) => !['APPROVED', 'SKIPPED'].includes(s.status));
    if (!pending.length) return;
  }
  throw new Error(`[${label}] did not complete`);
}

async function exportInfo(productionId: string) {
  await A.worker!.drain(DRAIN_MS);
  const [ex] = await getStages(A.ctx, productionId).then((ss) => ss.filter((s) => s.stage_key === 'export'));
  const exportId = ex?.outputs?.exportId as string | undefined;
  if (!exportId) throw new Error('no export id');
  const [row] = await A.ctx.db.query<{ status: string; storage_key: string | null; error: string | null; probe: any }>(
    'SELECT status, storage_key, error, probe FROM exports WHERE id=$1', [exportId]);
  return row!;
}

async function run(label: string, scenario: string, setup: (projectId: string) => Promise<void>, brief = '') {
  console.log(`\n=== ${label.toUpperCase()} (${scenario}) ===`);
  const u = await inject('POST', '/api/auth/register', { email: `live-${label}-${Date.now()}@example.com`, password: 'correct horse battery', setupCode: await ensureSetupCode(A.ctx) });
  const cookie = `sid=${/sid=([^;]+)/.exec(u.setCookie)?.[1]}`;
  const userId = (u.body as { id: string }).id;
  const p = await inject('POST', '/api/projects', { name: `LIVE ${label}`, settings: { aspect: '16:9', resolution: '720p', fps: 30, targetDurationSec: 12, brief } }, cookie);
  const projectId = (p.body as { id: string }).id;
  await setup(projectId);
  const prod = await inject('POST', `/api/projects/${projectId}/productions`, { scenario }, cookie);
  if (prod.status !== 200) throw new Error(`start failed: ${JSON.stringify(prod.body)}`);
  const productionId = (prod.body as { id: string; scenario: string }).id;
  console.log(`   scenario=${(prod.body as { scenario: string }).scenario} production=${productionId}`);
  await drive(productionId, userId, label);
  const ex = await exportInfo(productionId);
  if (ex.status !== 'succeeded' || ex.error) throw new Error(`export ${ex.status}: ${ex.error}`);
  const dest = path.join(ARTIFACTS, `live-${label}.mp4`);
  fs.copyFileSync(A.ctx.storage.pathFor(ex.storage_key!), dest);
  console.log(`   ✓ ${label}: ${ex.probe.width}x${ex.probe.height} ${ex.probe.duration?.toFixed?.(2)}s video=${ex.probe.hasVideo} audio=${ex.probe.hasAudio} codecs=${ex.probe.videoCodec}/${ex.probe.audioCodec}`);
  console.log(`   → ${dest}`);
  return { label, scenario, ...ex.probe, file: dest };
}

async function main() {
  fs.mkdirSync(ARTIFACTS, { recursive: true });
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edit2-live-'));
  A = await buildApp(loadConfig({ env: 'development', databaseUrl: '', dataDir, storageDir: path.join(dataDir, 'storage'), tmpDir: path.join(dataDir, 'tmp'), visualEngine: 'auto' }), { startWorker: true });
  console.log('providers:', JSON.stringify({ claude: A.providers.status.claude.available, transcription: A.providers.status.transcription.name, vision: A.providers.status.vision.name }));

  // Synthesize inputs in a DURABLE dir (not the app tmpDir, which the maintenance sweep can clear
  // mid-run). Self-contained so the run never depends on external files that might move.
  const shared = fs.mkdtempSync(path.join(os.tmpdir(), 'edit2-live-shared-'));
  const toneAudio = path.join(shared, 'tone.m4a');
  const clip = path.join(shared, 'clip.mp4');
  await ffmpeg(A.ctx.cfg, ['-f', 'lavfi', '-i', 'sine=frequency=330:sample_rate=44100', '-t', '5', '-c:a', 'aac', toneAudio], { timeoutMs: 60_000 });
  await ffmpeg(A.ctx.cfg, ['-f', 'lavfi', '-i', 'testsrc=size=1280x720:rate=30', '-f', 'lavfi', '-i', 'sine=frequency=440', '-t', '5', '-pix_fmt', 'yuv420p', '-shortest', clip], { timeoutMs: 60_000 });

  const results: any[] = [];
  const steps: [string, string, (pid: string) => Promise<void>, string][] = [
    ['idea-only', 'idea_only', async () => {}, 'A punchy 12-second explainer: why focus beats willpower. Clean, modern, energetic.'],
    ['video-only', 'video_only', async (pid) => { await ingestGenerated(A.ctx, pid, clip, 'clip.mp4', 'aroll'); }, ''],
    ['audio-only', 'audio_only', async (pid) => { await ingestGenerated(A.ctx, pid, toneAudio, 'narration.m4a', 'voiceover'); }, 'Visualise this narration with clean animated motion graphics.'],
    ['video-plus-audio', 'video_plus_audio', async (pid) => { await ingestGenerated(A.ctx, pid, clip, 'clip.mp4', 'aroll'); await ingestGenerated(A.ctx, pid, toneAudio, 'clean.m4a', 'voiceover'); }, ''],
  ];
  for (const [label, scenario, setup, brief] of steps) {
    if (ONLY.length && !ONLY.includes(label)) continue;
    try { results.push(await run(label, scenario, setup, brief)); }
    catch (e) { console.log(`   ✗ ${label}: ${(e as Error).message}`); results.push({ label, scenario, error: (e as Error).message }); }
  }

  console.log('\n===== SUMMARY =====');
  for (const r of results) console.log(r.error ? `✗ ${r.label}: ${r.error}` : `✓ ${r.label}: ${r.width}x${r.height} ${r.duration?.toFixed?.(2)}s v=${r.hasVideo} a=${r.hasAudio}`);
  await A.close();
  process.exit(results.some((r) => r.error) ? 1 : 0);
}

main().catch((e) => { console.error('FATAL', e); process.exit(2); });
