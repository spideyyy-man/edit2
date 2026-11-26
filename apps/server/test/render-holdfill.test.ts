import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addClip, emptyTimeline, makeClip, type Track } from '@cutroom/shared';
import { testApp, session } from './helpers';
import type { App } from '../src/app';
import { ffmpeg } from '../src/media/ffmpeg';
import { ingestGenerated } from '../src/ai/production/compose';
import { enqueue } from '../src/jobs';

let A: App;
let cleanup: () => Promise<void>;
let call: Awaited<ReturnType<typeof session>>['call'];

beforeAll(async () => {
  const t = await testApp();
  A = t.A; cleanup = t.cleanup;
  ({ call } = await session(A, 'holdfill@example.com'));
}, 60_000);
afterAll(() => cleanup());

/** RGB (0..255) of the whole frame averaged to one pixel, at time `t` of the output. */
async function avgRgb(file: string, t: number): Promise<[number, number, number]> {
  const out = path.join(A.ctx.cfg.tmpDir, `px-${crypto.randomBytes(3).toString('hex')}.rgb`);
  await ffmpeg(A.ctx.cfg, ['-ss', t.toFixed(3), '-i', file, '-vf', 'scale=1:1:flags=area,format=rgb24', '-frames:v', '1', '-f', 'rawvideo', out], { timeoutMs: 60_000 });
  const b = fs.readFileSync(out);
  return [b[0] ?? 0, b[1] ?? 0, b[2] ?? 0];
}

describe('a video clip whose slot outlasts its source holds its last frame (no black tail)', () => {
  it('a 1s green clip placed in a 4s slot stays green at 3.5s instead of cutting to black', async () => {
    const created = await call('POST', '/api/projects', { name: 'HoldFill', settings: { aspect: '16:9', resolution: '720p', fps: 30 } });
    const projectId = created.body.id as string;
    const fps = 30;

    // A deliberately SHORT (1 s) solid-green video, ingested as a ready asset.
    const src = path.join(A.ctx.cfg.tmpDir, `green-${crypto.randomBytes(3).toString('hex')}.mp4`);
    await ffmpeg(A.ctx.cfg, ['-f', 'lavfi', '-i', 'color=c=green:s=1280x720:r=30', '-t', '1', '-pix_fmt', 'yuv420p', src], { timeoutMs: 60_000 });
    const ing = await ingestGenerated(A.ctx, projectId, src, 'green', 'broll');

    // Place it in a 4 s slot on the bottom video track: source ends at 1 s, slot runs to 4 s.
    let tl = emptyTimeline(fps, 1280, 720);
    const videoTrack = tl.tracks.find((t: Track) => t.kind === 'video')!.id;
    tl = addClip(tl, videoTrack, makeClip({
      type: 'media', assetId: ing.assetId, start: 0, duration: 4 * fps, sourceIn: 0, volume: 0, label: 'green', origin: 'ai',
    }));

    const exportId = crypto.randomUUID();
    const settings = { resolution: '720p', quality: 'draft', audioBitrateKbps: 192, burnCaptions: false, preview: false } as const;
    await A.ctx.db.query('INSERT INTO exports(id, project_id, settings, timeline_revision) VALUES ($1,$2,$3,$4)', [exportId, projectId, JSON.stringify(settings), 1]);
    const job = await enqueue(A.ctx, 'render', { projectId, payload: { exportId, settings, timeline: tl }, maxAttempts: 1 });
    await A.ctx.db.query('UPDATE exports SET job_id=$2 WHERE id=$1', [exportId, job.id]);
    await A.worker!.drain(180_000);
    const exp = (await A.ctx.db.query<{ status: string; storage_key: string | null; error: string | null }>('SELECT status, storage_key, error FROM exports WHERE id=$1', [exportId]))[0]!;
    expect(exp.error).toBeNull();
    expect(exp.status).toBe('succeeded');
    const file = A.ctx.storage.pathFor(exp.storage_key!);

    // 0.5 s: inside the source — green.
    const [r0, g0, b0] = await avgRgb(file, 0.5);
    expect(g0, `green inside source was ${g0}`).toBeGreaterThan(80);

    // 3.5 s: 2.5 s PAST the source end. Without the hold this is pure black (0,0,0); with the hold it
    // is the cloned last (green) frame. Assert green is present and the frame is NOT black.
    const [r1, g1, b1] = await avgRgb(file, 3.5);
    expect(g1, `green at held tail (3.5 s) was ${g1}`).toBeGreaterThan(80);
    expect(g1, 'held tail must be clearly greener than red/blue').toBeGreaterThan(r1 + 20);
    expect(g1, 'held tail must be clearly greener than red/blue').toBeGreaterThan(b1 + 20);
    expect(r1 + g1 + b1, 'held tail must not be black').toBeGreaterThan(80);
  }, 120_000);
});
