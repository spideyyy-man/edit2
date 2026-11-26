import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { emptyTimeline, makeClip, secondsToFrames, TimelineSchema } from '@cutroom/shared';
import { testApp, session } from './helpers';
import type { App } from '../src/app';
import { ffmpeg } from '../src/media/ffmpeg';
import { ingestGenerated } from '../src/ai/production/compose';
import { enqueue } from '../src/jobs';

let A: App;
let cleanup: () => Promise<void>;
let call: Awaited<ReturnType<typeof session>>['call'];

beforeAll(async () => {
  const t = await testApp(); // qcReviseRounds defaults to 1, qcTargetDb -18
  A = t.A; cleanup = t.cleanup;
  ({ call } = await session(A, 'revise@example.com'));
}, 60_000);
afterAll(() => cleanup());

describe('autonomous QC revision: a too-quiet mix is re-rendered louder and the better one kept', () => {
  it('measures the real output, boosts toward target, keeps the improved render', async () => {
    const created = await call('POST', '/api/projects', { name: 'Loudness', settings: { aspect: '16:9', resolution: '720p', fps: 30 } });
    expect(created.status, JSON.stringify(created.body)).toBe(200);
    const projectId = created.body.id as string;

    // A deliberately QUIET tone (~ -30 dBFS mean): well below the -18 dB target but above the silent
    // floor, so the loudness loop should boost it. (Full-scale renders ~-24 dB here; 0.5 ≈ -30.)
    const aud = path.join(A.ctx.cfg.tmpDir, 'quiet.m4a');
    await ffmpeg(A.ctx.cfg, ['-f', 'lavfi', '-i', 'sine=frequency=330:sample_rate=44100', '-t', '3', '-af', 'volume=0.5', '-c:a', 'aac', aud], { timeoutMs: 60_000 });
    const { assetId } = await ingestGenerated(A.ctx, projectId, aud, 'quiet.m4a', 'voiceover');

    // Minimal timeline: the quiet audio on the dialogue track over a black canvas.
    let tl = emptyTimeline(30, 1280, 720);
    const dlg = tl.tracks.find((t) => t.kind === 'dialogue')!.id;
    tl = { ...tl, tracks: tl.tracks.map((t) => t.id === dlg ? { ...t, clips: [makeClip({ type: 'media', assetId, start: 0, duration: secondsToFrames(3, 30), sourceIn: 0, volume: 1, origin: 'ai' })] } : t) };
    tl = TimelineSchema.parse(tl);

    const exportId = crypto.randomUUID();
    const settings = { resolution: '720p', quality: 'draft', audioBitrateKbps: 192, burnCaptions: false, preview: false } as const;
    await A.ctx.db.query('INSERT INTO exports(id, project_id, settings, timeline_revision) VALUES ($1,$2,$3,$4)', [exportId, projectId, JSON.stringify(settings), 1]);
    const job = await enqueue(A.ctx, 'render', { projectId, payload: { exportId, settings, timeline: tl }, maxAttempts: 1 });
    await A.ctx.db.query('UPDATE exports SET job_id=$2 WHERE id=$1', [exportId, job.id]);
    await A.worker!.drain(180_000);

    const exp = (await A.ctx.db.query<{ status: string; error: string | null; qc: { revisions?: { round: number; meanDb: number; kept: boolean }[]; masterGain?: number } }>(
      'SELECT status, error, qc FROM exports WHERE id=$1', [exportId]))[0]!;
    expect(exp.error).toBeNull();
    expect(exp.status).toBe('succeeded');

    // The loop ran, boosted (gain > 1), kept the improvement, and landed near the -18 dB target.
    const revs = exp.qc.revisions ?? [];
    expect(revs.length, 'expected at least one revision round').toBeGreaterThanOrEqual(1);
    expect(revs[0]!.kept, 'the revision must be kept only because it improved loudness').toBe(true);
    expect(exp.qc.masterGain!, 'master gain should boost a quiet mix').toBeGreaterThan(1.5);
    expect(revs[0]!.meanDb, `kept mean ${revs[0]!.meanDb} dB should be near the -18 dB target`).toBeGreaterThan(-23);
    expect(revs[0]!.meanDb).toBeLessThan(-13);
  }, 120_000);
});
