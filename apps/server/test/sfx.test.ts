import path from 'node:path';
import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LOUDNESS_TARGETS } from '@cutroom/shared';
import { testApp, session } from './helpers';
import type { App } from '../src/app';
import { enqueue } from '../src/jobs';
import { classify, ffmpeg, measureLoudness, measureLoudnessR128, probe } from '../src/media/ffmpeg';
import { SFX_KINDS, SFX_LENGTH, synthSfx } from '../src/media/sfxSynth';
import { planSfxCues } from '../src/ai/production/sfxCues';
import { composeProductionTimeline, ingestGenerated } from '../src/ai/production/compose';
import { loadTimeline } from '../src/routes/projects';

// Sound effects: synthesised offline (licence-free), cued on the cut (whoosh on transitions, impact on
// headline/CTA shots, a riser into the reveal), capped in density, mixed at -6 dB under the master.

let A: App;
let cleanup: () => Promise<void>;
let call: Awaited<ReturnType<typeof session>>['call'];
beforeAll(async () => { const t = await testApp(); A = t.A; cleanup = t.cleanup; ({ call } = await session(A, 'sfx@example.com')); }, 300_000);
afterAll(() => cleanup());

const tmp = (name: string, ext: string) => path.join(A.ctx.cfg.tmpDir, `${name}-${crypto.randomBytes(3).toString('hex')}.${ext}`);

describe('synthesis', () => {
  it('each sfx kind renders an audible clip of the asked length', async () => {
    for (const kind of SFX_KINDS) {
      const out = tmp(kind, 'wav');
      await synthSfx(A.ctx.cfg, kind, out, 1.2);
      const m = classify(await probe(A.ctx.cfg, out));
      expect(Math.abs(m.duration - 1.2), kind).toBeLessThan(0.05);
      expect(m.hasAudio, kind).toBe(true);
      expect((await measureLoudness(A.ctx.cfg, out)).maxDb, kind).toBeGreaterThan(-30);
    }
  }, 120_000);
});

describe('cueing', () => {
  it('cues land on transitions and headline shots within the density cap', () => {
    const shots = [
      { start: 0, length: 4, textRole: 'headline', purpose: 'hook', transition: 'fade' },
      { start: 4, length: 4, textRole: 'caption', purpose: 'context', transition: 'dissolve', sfx: 'a soft chime' },
      { start: 8, length: 4, textRole: 'caption', purpose: 'reveal', transition: 'cut' },
      { start: 12, length: 4, textRole: 'cta', purpose: 'cta', transition: 'dissolve' },
    ];
    const cues = planSfxCues(shots, { maxPerMin: 60 });
    const at = (k: string) => cues.filter((c) => c.kind === k).map((c) => c.atSec);
    expect(at('impact')).toEqual([0, 12]);
    expect(at('riser')).toEqual([8 - SFX_LENGTH.riser]); // ends on the reveal
    // A whoosh ends on each cut; the one into the reveal gives way to the riser.
    expect(at('whoosh')).toEqual([4 - SFX_LENGTH.whoosh, 12 - SFX_LENGTH.whoosh]);
    expect(at('shimmer')).toEqual([4]); // the storyboard's "chime" maps to a synthesised shimmer
    expect(cues.every((c) => c.gainDb === -6)).toBe(true);
    // No two cues overlap (one sfx track).
    const spans = [...cues].sort((a, b) => a.atSec - b.atSec);
    for (let i = 1; i < spans.length; i++) expect(spans[i]!.atSec).toBeGreaterThanOrEqual(spans[i - 1]!.atSec + spans[i - 1]!.durationSec - 1e-9);
    // 16 s at 8 per minute allows 2 cues: the strongest (impacts) win.
    const capped = planSfxCues(shots, { maxPerMin: 8 });
    expect(capped.length).toBeLessThanOrEqual(Math.max(1, Math.floor((8 * 16) / 60)));
    expect(capped.every((c) => c.kind === 'impact')).toBe(true);
  });
});

describe('mix', () => {
  it('the exported film has sfx on its sfx track and stays on the loudness target', async () => {
    const r = await call('POST', '/api/projects', { name: 'Sfx', settings: { aspect: '16:9', resolution: '720p', fps: 30 } });
    const pid = r.body.id as string;
    const main = tmp('main', 'mp4');
    await ffmpeg(A.ctx.cfg, ['-f', 'lavfi', '-i', 'testsrc2=s=640x360:r=30:d=5', '-f', 'lavfi', '-i', 'sine=frequency=1000:sample_rate=48000:d=5',
      '-af', 'volume=0.2', '-pix_fmt', 'yuv420p', '-shortest', main], { timeoutMs: 60_000 });
    const hit = tmp('impact', 'wav');
    await synthSfx(A.ctx.cfg, 'impact', hit, 0.8);
    const mainId = (await ingestGenerated(A.ctx, pid, main, 'main', 'aroll')).assetId;
    const hitId = (await ingestGenerated(A.ctx, pid, hit, 'impact', 'sfx')).assetId;
    const [footage] = await A.ctx.db.query<any>('SELECT * FROM assets WHERE id=$1', [mainId]);
    await composeProductionTimeline(A.ctx, pid, null, {
      scenario: 'video_only', scenes: [], visuals: [], footage: [footage], wantCaptions: false, addCaptionsFromNarration: false,
      sfxCues: [{ assetId: hitId, atSec: 1, durationSec: 0.8, gainDb: -6 }],
    });
    const tl = await loadTimeline(A.ctx, pid);
    const sfx = tl.data.tracks.find((t) => t.kind === 'sfx')!.clips;
    expect(sfx).toHaveLength(1);
    expect(sfx[0]).toMatchObject({ assetId: hitId, start: 30 });
    expect(sfx[0]!.volume).toBeCloseTo(0.5, 1);

    const exportId = crypto.randomUUID();
    const settings = { resolution: '720p', quality: 'draft', audioBitrateKbps: 192, burnCaptions: false, loudness: 'web' };
    await A.ctx.db.query('INSERT INTO exports(id, project_id, settings, timeline_revision) VALUES ($1,$2,$3,$4)', [exportId, pid, JSON.stringify(settings), tl.revision]);
    const job = await enqueue(A.ctx, 'render', { projectId: pid, payload: { exportId, settings, timeline: tl.data }, maxAttempts: 1 });
    await A.ctx.db.query('UPDATE exports SET job_id=$2 WHERE id=$1', [exportId, job.id]);
    await A.worker!.drain(240_000);
    const [exp] = await A.ctx.db.query<{ status: string; error: string | null; storage_key: string }>('SELECT status, error, storage_key FROM exports WHERE id=$1', [exportId]);
    expect(exp!.error).toBeNull();
    const file = A.ctx.storage.pathFor(exp!.storage_key);
    expect(Math.abs((await measureLoudnessR128(A.ctx.cfg, file)).lufs! - LOUDNESS_TARGETS.web.lufs)).toBeLessThan(1.5);
    // The impact is low (under 200 Hz) where the 1 kHz tone has nothing: it is audible only where it was cued.
    const low = async (from: number) => {
      const res = await ffmpeg(A.ctx.cfg, ['-ss', String(from), '-t', '0.5', '-i', file, '-af', 'lowpass=f=200,volumedetect', '-vn', '-f', 'null', '-'], { timeoutMs: 60_000 });
      return Number(/mean_volume: (-?[\d.]+) dB/.exec(res.stderr)?.[1] ?? -99);
    };
    expect((await low(1.0)) - (await low(3.5))).toBeGreaterThan(10);
  }, 300_000);
});
