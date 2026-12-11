import path from 'node:path';
import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { emptyTimeline, LOUDNESS_TARGETS, makeClip, secondsToFrames, TimelineSchema, type LoudnessTargetKey } from '@cutroom/shared';
import { testApp, session } from './helpers';
import type { App } from '../src/app';
import { classify, ffmpeg, measureLoudnessR128, probe } from '../src/media/ffmpeg';
import { ingestGenerated } from '../src/ai/production/compose';
import { enqueue } from '../src/jobs';

// Phase 8 (audio post): every final export is mastered to its delivery loudness target, measured to
// EBU R128 on the delivered file, by an audio-only pass that leaves the video stream untouched.

let A: App;
let cleanup: () => Promise<void>;
let call: Awaited<ReturnType<typeof session>>['call'];

beforeAll(async () => {
  const t = await testApp(); // qcReviseRounds defaults to 2
  A = t.A; cleanup = t.cleanup;
  ({ call } = await session(A, 'revise@example.com'));
}, 300_000);
afterAll(() => cleanup());

type Qc = { revisions?: { round: number; gainDb: number; lufs: number | null; kept: boolean }[]; masterGainDb?: number; checks: { id: string; warn?: boolean; detail: string }[] };

/** Exports 3 s of a sine (lavfi default amplitude 1/8, times `volume`) on the dialogue track and returns the export row and the delivered file. */
async function exportTone(volume: number, loudness: LoudnessTargetKey, preview = false) {
  const created = await call('POST', '/api/projects', { name: `Loudness ${loudness}`, settings: { aspect: '16:9', resolution: '720p', fps: 30 } });
  expect(created.status, JSON.stringify(created.body)).toBe(200);
  const projectId = created.body.id as string;
  const aud = path.join(A.ctx.cfg.tmpDir, `tone-${crypto.randomBytes(3).toString('hex')}.m4a`);
  await ffmpeg(A.ctx.cfg, ['-f', 'lavfi', '-i', 'sine=frequency=330:sample_rate=44100', '-t', '3', '-af', `volume=${volume}`, '-c:a', 'aac', aud], { timeoutMs: 60_000 });
  const { assetId } = await ingestGenerated(A.ctx, projectId, aud, 'tone.m4a', 'voiceover');
  let tl = emptyTimeline(30, 1280, 720);
  const dlg = tl.tracks.find((t) => t.kind === 'dialogue')!.id;
  tl = TimelineSchema.parse({ ...tl, tracks: tl.tracks.map((t) => t.id === dlg ? { ...t, clips: [makeClip({ type: 'media', assetId, start: 0, duration: secondsToFrames(3, 30), sourceIn: 0, volume: 1, origin: 'ai' })] } : t) });

  const exportId = crypto.randomUUID();
  const settings = { resolution: '720p', quality: 'draft', audioBitrateKbps: 192, burnCaptions: false, loudness, preview };
  await A.ctx.db.query('INSERT INTO exports(id, project_id, settings, timeline_revision) VALUES ($1,$2,$3,$4)', [exportId, projectId, JSON.stringify(settings), 1]);
  const job = await enqueue(A.ctx, 'render', { projectId, payload: { exportId, settings, timeline: tl }, maxAttempts: 1 });
  await A.ctx.db.query('UPDATE exports SET job_id=$2 WHERE id=$1', [exportId, job.id]);
  await A.worker!.drain(240_000);
  const exp = (await A.ctx.db.query<{ status: string; error: string | null; storage_key: string; qc: Qc }>('SELECT status, error, storage_key, qc FROM exports WHERE id=$1', [exportId]))[0]!;
  expect(exp.error).toBeNull();
  expect(exp.status).toBe('succeeded');
  return { exp, file: A.ctx.storage.pathFor(exp.storage_key) };
}

describe('audio post: exports are mastered to their delivery loudness target', () => {
  it('a quiet mix exported for the web is brought up to -14 LUFS without passing -1 dBTP', async () => {
    const { exp, file } = await exportTone(0.05, 'web');
    const revs = exp.qc.revisions ?? [];
    expect(revs.length).toBeGreaterThanOrEqual(1);
    expect(revs[0]!.kept).toBe(true);
    expect(exp.qc.masterGainDb!).toBeGreaterThan(6);
    const m = await measureLoudnessR128(A.ctx.cfg, file); // measured independently on the delivered file
    expect(Math.abs(m.lufs! - LOUDNESS_TARGETS.web.lufs), `delivered ${m.lufs} LUFS`).toBeLessThanOrEqual(1);
    expect(m.truePeakDb!).toBeLessThanOrEqual(LOUDNESS_TARGETS.web.truePeakDb);
    const meta = classify(await probe(A.ctx.cfg, file));
    expect(meta.hasVideo).toBe(true); // picture kept
    expect(exp.qc.checks.find((c) => c.id === 'loudness')).toMatchObject({ warn: false });
  }, 300_000);

  it('a loud mix exported for broadcast is brought down to -23 LUFS', async () => {
    const { exp, file } = await exportTone(7, 'broadcast'); // lavfi sine is 1/8 scale: x7 ≈ -1 dBFS peak
    expect(exp.qc.masterGainDb!).toBeLessThan(-10);
    const m = await measureLoudnessR128(A.ctx.cfg, file);
    expect(Math.abs(m.lufs! - LOUDNESS_TARGETS.broadcast.lufs), `delivered ${m.lufs} LUFS`).toBeLessThanOrEqual(1);
    expect(m.truePeakDb!).toBeLessThanOrEqual(LOUDNESS_TARGETS.broadcast.truePeakDb);
  }, 300_000);

  // QC judges the preview render; an unmastered preview made QC reject films for loudness the export would fix.
  it('masters a preview render to the loudness target too', async () => {
    const { exp, file } = await exportTone(0.05, 'web', true);
    expect((exp.qc.revisions ?? []).length).toBeGreaterThanOrEqual(1);
    const m = await measureLoudnessR128(A.ctx.cfg, file);
    expect(Math.abs(m.lufs! - LOUDNESS_TARGETS.web.lufs), `preview ${m.lufs} LUFS`).toBeLessThanOrEqual(1);
  }, 300_000);
});
