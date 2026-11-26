import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { testApp, session } from './helpers';
import type { App } from '../src/app';
import { ffmpeg } from '../src/media/ffmpeg';
import { ingestGenerated, composeProductionTimeline, type VisualItem } from '../src/ai/production/compose';
import { loadTimeline } from '../src/routes/projects';
import { enqueue } from '../src/jobs';

let A: App;
let cleanup: () => Promise<void>;
let call: Awaited<ReturnType<typeof session>>['call'];

beforeAll(async () => {
  const t = await testApp();
  A = t.A; cleanup = t.cleanup;
  ({ call } = await session(A, 'dissolve@example.com'));
}, 60_000);
afterAll(() => cleanup());

/** RGB (0..255) of the whole frame averaged to one pixel, at time `t` of the output. */
async function avgRgb(file: string, t: number): Promise<[number, number, number]> {
  const out = path.join(A.ctx.cfg.tmpDir, `px-${crypto.randomBytes(3).toString('hex')}.rgb`);
  await ffmpeg(A.ctx.cfg, ['-ss', t.toFixed(3), '-i', file, '-vf', 'scale=1:1:flags=area,format=rgb24', '-frames:v', '1', '-f', 'rawvideo', out], { timeoutMs: 60_000 });
  const b = fs.readFileSync(out);
  return [b[0] ?? 0, b[1] ?? 0, b[2] ?? 0];
}

describe('scene transitions are true cross-dissolves (not hard cuts, not dip-to-black)', () => {
  it('a frame mid-transition between a red and a green scene blends both', async () => {
    const created = await call('POST', '/api/projects', { name: 'Dissolve', settings: { aspect: '16:9', resolution: '720p', fps: 30 } });
    const projectId = created.body.id as string;

    // Three distinct solid-colour scenes so a blend is detectable: red → green → blue.
    const colours = ['red', 'green', 'blue'];
    const visuals: VisualItem[] = [];
    for (let i = 0; i < 3; i++) {
      const img = path.join(A.ctx.cfg.tmpDir, `c${i}.png`);
      await ffmpeg(A.ctx.cfg, ['-f', 'lavfi', '-i', `color=c=${colours[i]}:s=1280x720`, '-frames:v', '1', img], { timeoutMs: 60_000 });
      const ing = await ingestGenerated(A.ctx, projectId, img, `c${i}`, 'broll');
      visuals.push({ sceneIndex: i, assetId: ing.assetId, kind: 'image', durationSec: 2 });
    }
    const scenes = [0, 1, 2].map((i) => ({ index: i, durationSec: 2 }));
    const res = await composeProductionTimeline(A.ctx, projectId, null, {
      scenario: 'idea_only', scenes, visuals, footage: [], wantCaptions: false, addCaptionsFromNarration: false,
    });
    expect(res.clipCount).toBeGreaterThanOrEqual(3);

    // The scenes must alternate tracks and OVERLAP in time (that's what enables the dissolve).
    const tl = (await loadTimeline(A.ctx, projectId)).data;
    const vClips = tl.tracks.find((t) => t.kind === 'video')!.clips;
    const bClips = tl.tracks.find((t) => t.kind === 'broll')!.clips;
    expect(vClips.length).toBe(2); // scenes 0, 2
    expect(bClips.length).toBe(1); // scene 1
    const s0End = vClips[0]!.start + vClips[0]!.duration;
    expect(bClips[0]!.start).toBeLessThan(s0End); // scene 1 starts before scene 0 ends → overlap

    // Render and sample a frame inside the 0→1 overlap: ~ scene0 end minus half a transition.
    const fps = tl.fps;
    const tMid = (s0End - Math.round(fps * 0.25) / 2) / fps;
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
    const [r, g, b] = await avgRgb(file, tMid);
    // A true dissolve shows BOTH red and green present; a hard cut would be ~pure red or ~pure green,
    // and a dip-to-black would be ~(0,0,0).
    expect(r, `red channel at transition was ${r}`).toBeGreaterThan(40);
    expect(g, `green channel at transition was ${g}`).toBeGreaterThan(40);
    expect(r + g, 'frame must not be black at the transition').toBeGreaterThan(120);
  }, 120_000);
});
