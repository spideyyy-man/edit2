import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { testApp, session } from './helpers';
import type { App } from '../src/app';
import { loadTimeline } from '../src/routes/projects';
import { projectQc } from '../src/qc';
import { selectImageProvider } from '../src/providers/media';
import { composeProductionTimeline, ingestGenerated, projectFrame, type VisualItem } from '../src/ai/production/compose';
import { enqueue } from '../src/jobs';
import { timelineDuration } from '@cutroom/shared';

let A: App;
let cleanup: () => Promise<void>;
let call: Awaited<ReturnType<typeof session>>['call'];

beforeAll(async () => {
  const t = await testApp();
  A = t.A; cleanup = t.cleanup;
  ({ call } = await session(A, 'render@example.com'));
});
afterAll(() => cleanup());

/**
 * End-to-end proof that the flagship "idea -> real rendered video" path produces genuine output with
 * NO Claude and NO network: the LOCAL image provider makes real frame-sized cards, compose builds a
 * valid canonical timeline from them, and the existing render pipeline exports a real, validated MP4.
 */
describe('AI Production: local visual generation -> compose -> real MP4 (offline)', () => {
  it('generates scene cards, composes a timeline and renders a validated video', async () => {
    const created = await call('POST', '/api/projects', { name: 'Offline render', settings: { aspect: '16:9', resolution: '720p', fps: 30 } });
    expect(created.status, JSON.stringify(created.body)).toBe(200);
    const projectId = created.body.id as string;

    const { width, height } = await projectFrame(A.ctx, projectId);
    const provider = selectImageProvider(A.ctx.cfg); // local in tests (MEDIA_REMOTE_ENABLED off)
    expect(provider.remote).toBe(false);

    // Generate two real gradient cards and ingest them as render-ready assets.
    const visuals: VisualItem[] = [];
    for (let i = 0; i < 2; i++) {
      const out = path.join(A.ctx.cfg.tmpDir, `card-${i}.png`);
      await provider.generate({ prompt: `scene ${i + 1}`, width, height, index: i }, out, A.ctx.cfg, AbortSignal.timeout(60_000));
      expect(fs.statSync(out).size).toBeGreaterThan(1000);
      const ing = await ingestGenerated(A.ctx, projectId, out, `card ${i + 1}`, 'broll');
      visuals.push({ sceneIndex: i, assetId: ing.assetId, kind: 'image', durationSec: 2 });
    }

    const scenes = [
      { index: 0, durationSec: 2, onScreenText: 'Tides, explained', narration: 'The moon pulls the ocean.', title: true },
      { index: 1, durationSec: 2, onScreenText: 'Two bulges', narration: 'Two bulges follow it around the Earth.' },
    ];
    const res = await composeProductionTimeline(A.ctx, projectId, null, {
      scenario: 'idea_only', scenes, visuals, footage: [], wantCaptions: false, addCaptionsFromNarration: true,
    });
    expect(res.clipCount).toBeGreaterThanOrEqual(4); // 2 images + title/lower-third + captions

    const tl = await loadTimeline(A.ctx, projectId);
    expect(timelineDuration(tl.data)).toBe(res.durationFrames);
    const qc = await projectQc(A.ctx, projectId, tl.data);
    expect(qc.filter((i) => i.severity === 'error')).toHaveLength(0); // render-clean

    // Render through the real pipeline.
    const exportId = crypto.randomUUID();
    const settings = { resolution: '720p', quality: 'draft', audioBitrateKbps: 192, burnCaptions: true, preview: false } as const;
    await A.ctx.db.query('INSERT INTO exports(id, project_id, settings, timeline_revision) VALUES ($1,$2,$3,$4)', [
      exportId, projectId, JSON.stringify(settings), tl.revision]);
    const job = await enqueue(A.ctx, 'render', { projectId, payload: { exportId, settings, timeline: tl.data }, maxAttempts: 1 });
    await A.ctx.db.query('UPDATE exports SET job_id=$2 WHERE id=$1', [exportId, job.id]);

    await A.worker!.drain(180_000);

    const rows = await A.ctx.db.query<{ status: string; size: number | null; probe: { kind: string; duration: number; hasVideo: boolean } | null; error: string | null }>(
      'SELECT status, size, probe, error FROM exports WHERE id=$1', [exportId]);
    const exp = rows[0]!;
    expect(exp.error).toBeNull();
    expect(exp.status).toBe('succeeded');
    expect(exp.size ?? 0).toBeGreaterThan(1000);
    expect(exp.probe!.kind).toBe('video');
    expect(exp.probe!.hasVideo).toBe(true);
    expect(exp.probe!.duration).toBeGreaterThan(3.5); // ~4s (two 2s scenes)
  }, 200_000);
});
