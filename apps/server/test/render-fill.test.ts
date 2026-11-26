import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { testApp, session } from './helpers';
import type { App } from '../src/app';
import { ffmpeg } from '../src/media/ffmpeg';
import { ingestGenerated, composeProductionTimeline } from '../src/ai/production/compose';
import { loadTimeline } from '../src/routes/projects';
import { enqueue } from '../src/jobs';

let A: App;
let cleanup: () => Promise<void>;
let call: Awaited<ReturnType<typeof session>>['call'];

beforeAll(async () => {
  const t = await testApp();
  A = t.A; cleanup = t.cleanup;
  ({ call } = await session(A, 'fill@example.com'));
}, 60_000);
afterAll(() => cleanup());

/** Mean luma (0..255) of a vertical strip of the output: downscale the strip to one gray pixel. */
async function stripLuma(file: string, x: number, w: number): Promise<number> {
  const out = path.join(A.ctx.cfg.tmpDir, `luma-${crypto.randomBytes(3).toString('hex')}.gray`);
  await ffmpeg(A.ctx.cfg, ['-i', file, '-vf', `crop=${w}:ih:${x}:0,scale=1:1:flags=area,format=gray`, '-frames:v', '1', '-f', 'rawvideo', out], { timeoutMs: 60_000 });
  return fs.readFileSync(out)[0] ?? -1;
}

describe('render: a vertical reel in a 16:9 frame is blurred-filled, not black-barred', () => {
  it('side columns are bright (filled), not near-black bars', async () => {
    const created = await call('POST', '/api/projects', { name: 'Vertical fill', settings: { aspect: '16:9', resolution: '720p', fps: 30 } });
    expect(created.status, JSON.stringify(created.body)).toBe(200);
    const projectId = created.body.id as string;

    // A colourful VERTICAL (9:16) clip — would pillarbox badly in a 16:9 frame without the fill.
    const vid = path.join(A.ctx.cfg.tmpDir, 'vert.mp4');
    await ffmpeg(A.ctx.cfg, ['-f', 'lavfi', '-i', 'testsrc=size=720x1280:rate=30', '-t', '2', '-pix_fmt', 'yuv420p', vid], { timeoutMs: 60_000 });
    await ingestGenerated(A.ctx, projectId, vid, 'vertical.mp4', 'aroll');

    const list = await A.ctx.db.query<any>(`SELECT * FROM assets WHERE project_id=$1`, [projectId]);
    const res = await composeProductionTimeline(A.ctx, projectId, null, {
      scenario: 'video_only', scenes: [], visuals: [], footage: list, wantCaptions: false, addCaptionsFromNarration: false,
    });
    expect(res.clipCount).toBeGreaterThan(0);

    const tl = await loadTimeline(A.ctx, projectId);
    const exportId = crypto.randomUUID();
    const settings = { resolution: '720p', quality: 'draft', audioBitrateKbps: 192, burnCaptions: false, preview: false } as const;
    await A.ctx.db.query('INSERT INTO exports(id, project_id, settings, timeline_revision) VALUES ($1,$2,$3,$4)', [exportId, projectId, JSON.stringify(settings), tl.revision]);
    const job = await enqueue(A.ctx, 'render', { projectId, payload: { exportId, settings, timeline: tl.data }, maxAttempts: 1 });
    await A.ctx.db.query('UPDATE exports SET job_id=$2 WHERE id=$1', [exportId, job.id]);
    await A.worker!.drain(180_000);

    const exp = (await A.ctx.db.query<{ status: string; storage_key: string | null; error: string | null; probe: any }>(
      'SELECT status, storage_key, error, probe FROM exports WHERE id=$1', [exportId]))[0]!;
    expect(exp.error).toBeNull();
    expect(exp.status).toBe('succeeded');
    expect(exp.probe.width).toBe(1280);
    expect(exp.probe.height).toBe(720);

    // The left 120px column must be FILLED (blurred footage), i.e. clearly brighter than a black bar.
    const file = A.ctx.storage.pathFor(exp.storage_key!);
    const leftLuma = await stripLuma(file, 0, 120);
    expect(leftLuma, `left strip mean luma was ${leftLuma} (black bars would be ~0)`).toBeGreaterThan(20);
  }, 120_000);
});
