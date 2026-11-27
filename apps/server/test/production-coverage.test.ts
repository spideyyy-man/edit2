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
  ({ call } = await session(A, 'coverage@example.com'));
}, 300_000);
afterAll(() => cleanup());

async function avgRgb(file: string, t: number): Promise<[number, number, number]> {
  const out = path.join(A.ctx.cfg.tmpDir, `px-${crypto.randomBytes(3).toString('hex')}.rgb`);
  await ffmpeg(A.ctx.cfg, ['-ss', t.toFixed(3), '-i', file, '-vf', 'scale=1:1:flags=area,format=rgb24', '-frames:v', '1', '-f', 'rawvideo', out], { timeoutMs: 60_000 });
  const b = fs.readFileSync(out);
  return [b[0] ?? 0, b[1] ?? 0, b[2] ?? 0];
}

describe('a scene whose visual failed to generate is covered (no black hole)', () => {
  it('scene 1 (no visual) is covered by holding the adjacent shot, not left black', async () => {
    const created = await call('POST', '/api/projects', { name: 'Coverage', settings: { aspect: '16:9', resolution: '720p', fps: 30 } });
    const projectId = created.body.id as string;

    // Three scenes, but ONLY scenes 0 and 2 get a generated visual — scene 1's generation "failed".
    const mk = async (colour: string, label: string) => {
      const img = path.join(A.ctx.cfg.tmpDir, `${label}-${crypto.randomBytes(3).toString('hex')}.png`);
      await ffmpeg(A.ctx.cfg, ['-f', 'lavfi', '-i', `color=c=${colour}:s=1280x720`, '-frames:v', '1', img], { timeoutMs: 60_000 });
      return (await ingestGenerated(A.ctx, projectId, img, label, 'broll')).assetId;
    };
    const red = await mk('red', 'red');
    const blue = await mk('blue', 'blue');
    const visuals: VisualItem[] = [
      { sceneIndex: 0, assetId: red, kind: 'image', durationSec: 2 },
      // sceneIndex 1 intentionally ABSENT
      { sceneIndex: 2, assetId: blue, kind: 'image', durationSec: 2 },
    ];
    const scenes = [0, 1, 2].map((i) => ({ index: i, durationSec: 2 }));
    const res = await composeProductionTimeline(A.ctx, projectId, null, {
      scenario: 'idea_only', scenes, visuals, footage: [], wantCaptions: false, addCaptionsFromNarration: false,
    });

    // Compose must report the repair honestly.
    expect(res.warnings.some((w) => /no generated visual/i.test(w))).toBe(true);

    // Every one of the 3 scene slots is covered — 3 scene clips across the video + b-roll tracks, and
    // scene 1's clip reuses the adjacent (red) asset rather than being absent.
    const tl = (await loadTimeline(A.ctx, projectId)).data;
    const vClips = tl.tracks.find((t) => t.kind === 'video')!.clips;   // scenes 0, 2
    const bClips = tl.tracks.find((t) => t.kind === 'broll')!.clips;   // scene 1 (held)
    expect(vClips.length + bClips.length).toBe(3);
    expect(bClips.length).toBe(1);
    expect(bClips[0]!.assetId).toBe(red); // scene 1 held from its neighbour, not a new/missing asset

    // Render and sample the MIDDLE of scene 1's slot: it must be red (the held neighbour), not black.
    const mid = (bClips[0]!.start + bClips[0]!.duration / 2) / tl.fps;
    const exportId = crypto.randomUUID();
    const settings = { resolution: '720p', quality: 'draft', audioBitrateKbps: 192, burnCaptions: false, preview: false } as const;
    await A.ctx.db.query('INSERT INTO exports(id, project_id, settings, timeline_revision) VALUES ($1,$2,$3,$4)', [exportId, projectId, JSON.stringify(settings), 1]);
    const job = await enqueue(A.ctx, 'render', { projectId, payload: { exportId, settings, timeline: tl }, maxAttempts: 1 });
    await A.ctx.db.query('UPDATE exports SET job_id=$2 WHERE id=$1', [exportId, job.id]);
    await A.worker!.drain(180_000);
    const exp = (await A.ctx.db.query<{ status: string; storage_key: string | null; error: string | null }>('SELECT status, storage_key, error FROM exports WHERE id=$1', [exportId]))[0]!;
    expect(exp.error).toBeNull();
    expect(exp.status).toBe('succeeded');

    const [r, g, b] = await avgRgb(A.ctx.storage.pathFor(exp.storage_key!), mid);
    expect(r, `red at scene-1 slot was ${r}`).toBeGreaterThan(80);
    expect(r, 'held scene must be clearly red, not black').toBeGreaterThan(g + 20);
    expect(r + g + b, 'held scene must not be black').toBeGreaterThan(80);
  }, 120_000);
});
