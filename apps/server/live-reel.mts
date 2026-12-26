/**
 * LIVE single-reel driver (not a test): runs the real video_only pipeline on a real talking-head clip
 * with real providers (faster-whisper + Tanglish romanisation + analysis + render), to verify the
 * editorial improvements on genuine footage: auto-aspect (9:16), transcript-tightened pacing, and
 * romanised captions. Writes the final MP4 + a sample frame to e2e-artifacts/.
 * Usage: npx tsx apps/server/live-reel.mts <input.mp4>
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

const INPUT = process.argv[2] || 'C:/Users/GOD/Downloads/edit_raw.mp4';
const ARTIFACTS = path.resolve(process.cwd(), 'e2e-artifacts');
const H = { 'x-requested-with': 'cutroom' };
const DRAIN_MS = Number(process.env.LIVE_DRAIN_MS) || 900_000;
let A: App;

async function inject(method: string, url: string, payload?: unknown, cookie?: string) {
  const res = await A.app.inject({ method: method as 'GET', url, headers: { ...H, ...(cookie ? { cookie } : {}) }, payload: payload as object });
  const body = res.headers['content-type']?.toString().includes('json') ? res.json() : res.body;
  return { status: res.statusCode, body, setCookie: String(res.headers['set-cookie'] ?? '') };
}

async function main() {
  fs.mkdirSync(ARTIFACTS, { recursive: true });
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edit2-reel-'));
  A = await buildApp(loadConfig({ env: 'development', databaseUrl: '', dataDir, storageDir: path.join(dataDir, 'storage'), tmpDir: path.join(dataDir, 'tmp') }), { startWorker: true });
  console.log('providers:', JSON.stringify({ claude: A.providers.status.claude.available, transcription: A.providers.status.transcription.name, captionScript: A.ctx.cfg.captionScript }));

  const u = await inject('POST', '/api/auth/register', { email: `reel-${Date.now()}@example.com`, password: 'correct horse battery', setupCode: await ensureSetupCode(A.ctx) });
  const cookie = `sid=${/sid=([^;]+)/.exec(u.setCookie)?.[1]}`;
  const userId = (u.body as { id: string }).id;
  // Deliberately start at 16:9 so auto-aspect must switch the vertical reel to 9:16.
  const p = await inject('POST', '/api/projects', { name: 'LIVE reel', settings: { aspect: '16:9', resolution: '720p', fps: 30 } }, cookie);
  const projectId = (p.body as { id: string }).id;
  await ingestGenerated(A.ctx, projectId, INPUT, path.basename(INPUT), 'aroll');

  const prod = await inject('POST', `/api/projects/${projectId}/productions`, { scenario: 'video_only' }, cookie);
  if (prod.status !== 200) throw new Error(`start failed: ${JSON.stringify(prod.body)}`);
  const productionId = (prod.body as { id: string }).id;

  const [proj] = await A.ctx.db.query<{ settings: any }>('SELECT settings FROM projects WHERE id=$1', [projectId]);
  console.log('auto-aspect ->', proj.settings.aspect);

  for (let i = 0; i < 80; i++) {
    await A.worker!.drain(DRAIN_MS);
    const stages = await getStages(A.ctx, productionId);
    const failed = stages.filter((s) => s.status === 'FAILED');
    if (failed.length) throw new Error(`stage failed: ${failed.map((f) => `${f.stage_key}: ${f.error}`).join(' | ')}`);
    const awaiting = stages.filter((s) => s.status === 'AWAITING_APPROVAL');
    if (awaiting.length) {
      for (const s of awaiting) {
        console.log(`   ${s.stage_key}: ${String(s.reasoning).slice(0, 110)}`);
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
  const [row] = await A.ctx.db.query<{ status: string; storage_key: string | null; error: string | null; probe: any }>(
    'SELECT status, storage_key, error, probe FROM exports WHERE id=$1', [exportId]);
  if (!row || row.status !== 'succeeded') throw new Error(`export ${row?.status}: ${row?.error}`);
  const dest = path.join(ARTIFACTS, 'live-reel.mp4');
  fs.copyFileSync(A.ctx.storage.pathFor(row.storage_key!), dest);
  const frame = path.join(ARTIFACTS, 'live-reel-frame.png');
  await ffmpeg(A.ctx.cfg, ['-ss', '2', '-i', dest, '-frames:v', '1', frame], { timeoutMs: 60_000 });
  console.log(`\n✓ reel: ${row.probe.width}x${row.probe.height} ${row.probe.duration?.toFixed?.(2)}s v=${row.probe.hasVideo} a=${row.probe.hasAudio}`);
  // Caption sample from the final transcript (shows the Tanglish romanisation).
  const [tr] = await A.ctx.db.query<{ segments: any[] }>(`SELECT t.segments FROM transcripts t JOIN assets a ON a.id=t.asset_id WHERE a.project_id=$1 LIMIT 1`, [projectId]);
  if (tr) console.log('caption sample:', (tr.segments || []).slice(0, 3).map((s: any) => s.text).join(' | ').slice(0, 200));
  console.log(`→ ${dest}\n→ ${frame}`);
  await A.close();
  process.exit(0);
}

main().catch((e) => { console.error('FATAL', e); process.exit(2); });
