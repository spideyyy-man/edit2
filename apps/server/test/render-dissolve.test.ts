import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addClip, emptyTimeline, makeClip, type Timeline } from '@cutroom/shared';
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

/** Renders `timeline` for real and returns the film's path. */
async function render(projectId: string, timeline: Timeline): Promise<string> {
  const exportId = crypto.randomUUID();
  const settings = { resolution: '720p', quality: 'draft', audioBitrateKbps: 192, burnCaptions: false, preview: false } as const;
  await A.ctx.db.query('INSERT INTO exports(id, project_id, settings, timeline_revision) VALUES ($1,$2,$3,$4)', [exportId, projectId, JSON.stringify(settings), 1]);
  const job = await enqueue(A.ctx, 'render', { projectId, payload: { exportId, settings, timeline }, maxAttempts: 1 });
  await A.ctx.db.query('UPDATE exports SET job_id=$2 WHERE id=$1', [exportId, job.id]);
  await A.worker!.drain(180_000);
  const exp = (await A.ctx.db.query<{ status: string; storage_key: string | null; error: string | null }>('SELECT status, storage_key, error FROM exports WHERE id=$1', [exportId]))[0]!;
  expect(exp.error).toBeNull();
  expect(exp.status).toBe('succeeded');

  return A.ctx.storage.pathFor(exp.storage_key!);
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
    const file = await render(projectId, tl);
    const [r, g, b] = await avgRgb(file, tMid);
    // A true dissolve shows BOTH red and green present; a hard cut would be ~pure red or ~pure green,
    // and a dip-to-black would be ~(0,0,0).
    expect(r, `red channel at transition was ${r}`).toBeGreaterThan(40);
    expect(g, `green channel at transition was ${g}`).toBeGreaterThan(40);
    expect(r + g, 'frame must not be black at the transition').toBeGreaterThan(120);

    // The film is kept as made: after a hand edit it can be brought back, and the edit is kept.
    const auto = async () => (await call('GET', `/api/projects/${projectId}/automatic-film`)).body.version as { id: string; current: boolean };
    expect((await auto()).current).toBe(true);
    const cur = await loadTimeline(A.ctx, projectId);
    const edited = { ...cur.data, tracks: cur.data.tracks.map((t) => ({ ...t, clips: t.clips.slice(0, 1) })) };
    expect((await call('PUT', `/api/projects/${projectId}/timeline`, { baseRevision: cur.revision, data: edited })).status).toBe(200);
    expect((await auto()).current).toBe(false);
    expect((await call('POST', `/api/projects/${projectId}/versions/${(await auto()).id}/restore`)).status).toBe(200);
    expect((await auto()).current).toBe(true);
    expect((await loadTimeline(A.ctx, projectId)).data).toEqual(cur.data);
  }, 120_000);

  it('a dissolve set by hand blends two touching clips on one track', async () => {
    const projectId = (await call('POST', '/api/projects', { name: 'By hand' })).body.id as string;
    let tl = emptyTimeline(30, 640, 360);
    for (const [i, colour] of ['red', 'green'].entries()) {
      const clip = path.join(A.ctx.cfg.tmpDir, `h${i}.mp4`);
      await ffmpeg(A.ctx.cfg, ['-f', 'lavfi', '-i', `color=c=${colour}:s=640x360:r=30:d=1`, '-pix_fmt', 'yuv420p', clip], { timeoutMs: 60_000 });
      const { assetId } = await ingestGenerated(A.ctx, projectId, clip, colour, 'aroll');
      tl = addClip(tl, 'v1', makeClip({ type: 'media', assetId, start: i * 30, duration: 30, dissolve: i ? 15 : 0 }));
    }
    const film = await render(projectId, tl);
    const [r0] = await avgRgb(film, 0.9);
    const [r, g] = await avgRgb(film, 1.25); // halfway through the dissolve; the red clip has no picture of its own left, so its last frame holds
    const [r2, g2] = await avgRgb(film, 1.8);
    expect(r0).toBeGreaterThan(200);
    expect(Math.min(r, g)).toBeGreaterThan(40);
    expect(r2).toBeLessThan(20);
    expect(g2).toBeGreaterThan(90);
  }, 120_000);
});
