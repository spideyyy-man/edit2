import path from 'node:path';
import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ClipSchema, emptyTimeline } from '@cutroom/shared';
import { testApp } from './helpers';
import type { App } from '../src/app';
import { ffmpeg } from '../src/media/ffmpeg';
import { engagementIssues, engagementMisses, measureEngagement, type EngagementReport } from '../src/ai/production/engagement';
import { RECIPES } from '../src/ai/production/recipes';

// Engagement QC measures the real render: frozen stretches, a dead opening, cut rate, silence and
// effect density, against the recipe's bar. Generated films can be rejected; footage never is.

let A: App;
let cleanup: () => Promise<void>;
beforeAll(async () => { const t = await testApp(); A = t.A; cleanup = t.cleanup; }, 300_000);
afterAll(() => cleanup());

const tl = emptyTimeline(30, 640, 360);
const out = (name: string) => path.join(A.ctx.cfg.tmpDir, `${name}-${crypto.randomBytes(3).toString('hex')}.mp4`);

describe('engagement measurement on real renders', () => {
  it('finds a frozen span and flags the hook', async () => {
    const f = out('frozen-hook');
    await ffmpeg(A.ctx.cfg, ['-f', 'lavfi', '-i', 'color=c=navy:s=640x360:r=30:d=3', '-f', 'lavfi', '-i', 'testsrc2=s=640x360:r=30:d=3',
      '-filter_complex', '[0:v][1:v]concat=n=2:v=1[v]', '-map', '[v]', '-pix_fmt', 'yuv420p', f], { timeoutMs: 60_000 });
    const r = await measureEngagement(A.ctx.cfg, f, tl, 3);
    expect(r.hookHasMotion).toBe(false);
    expect(r.longestStaticSec).toBeGreaterThan(2.5);
    expect(r.staticSpans[0]!.start).toBeLessThan(0.2);
  }, 120_000);

  it('counts cuts per 10 seconds', async () => {
    const f = out('cuts');
    const seg = (src: string) => ['-f', 'lavfi', '-i', `${src}=s=640x360:r=30:d=2.5`];
    await ffmpeg(A.ctx.cfg, [...seg('testsrc2'), ...seg('smptebars'), ...seg('testsrc2'), ...seg('smptebars'),
      '-filter_complex', '[0:v][1:v][2:v][3:v]concat=n=4:v=1[v]', '-map', '[v]', '-pix_fmt', 'yuv420p', f], { timeoutMs: 60_000 });
    const r = await measureEngagement(A.ctx.cfg, f, tl, 3);
    expect(r.cutsPer10s).toBeGreaterThanOrEqual(2.5);
    expect(r.cutsPer10s).toBeLessThanOrEqual(3.5);
    expect(r.hookHasMotion).toBe(true);
  }, 120_000);

  it('counts dissolves from the timeline, which scene detection cannot see', async () => {
    const f = out('dissolves');
    const seg = (src: string) => ['-f', 'lavfi', '-i', `${src}=s=640x360:r=30:d=3.5`];
    await ffmpeg(A.ctx.cfg, [...seg('testsrc2'), ...seg('smptebars'), ...seg('testsrc2'), ...seg('smptebars'),
      '-filter_complex', '[0:v][1:v]xfade=transition=fade:duration=1:offset=2.5[a];[a][2:v]xfade=transition=fade:duration=1:offset=5[b];[b][3:v]xfade=transition=fade:duration=1:offset=7.5[v]',
      '-map', '[v]', '-pix_fmt', 'yuv420p', f], { timeoutMs: 60_000 });
    const shots = structuredClone(tl);
    shots.tracks.find((t) => t.kind === 'video')!.clips = [0, 75, 150, 225].map((start, i) => ClipSchema.parse({ id: `s${i}`, type: 'media', assetId: `a${i}`, start, duration: 105 }));
    expect((await measureEngagement(A.ctx.cfg, f, tl, 3)).cutsPer10s).toBeLessThan(1); // the file alone shows no cut
    const r = await measureEngagement(A.ctx.cfg, f, shots, 3);
    expect(r.cutsPer10s).toBeGreaterThanOrEqual(2.5);
    expect(r.cutsPer10s).toBeLessThanOrEqual(3.5);
  }, 120_000);
});

describe('engagement rules', () => {
  const base: EngagementReport = { durationSec: 30, cutsPer10s: 2, staticSpans: [], longestStaticSec: 0, hookHasMotion: true, textShare: 0.4, longestSilenceSec: 0.5, sfxPerMin: 6 };
  const bar = RECIPES.idea_only.engagement;

  it('misses are hard only past twice the bar or with a dead hook', () => {
    expect(engagementMisses(base, bar)).toEqual({ hard: [], soft: [] });
    const soft = engagementMisses({ ...base, longestStaticSec: 2, staticSpans: [{ start: 10, end: 12 }] }, bar);
    expect(soft.hard).toEqual([]);
    expect(soft.soft.length).toBe(1);
    expect(engagementMisses({ ...base, longestStaticSec: 4, staticSpans: [{ start: 10, end: 14 }] }, bar).hard.length).toBe(1);
    expect(engagementMisses({ ...base, hookHasMotion: false }, bar).hard.length).toBe(1);
    expect(engagementMisses({ ...base, cutsPer10s: 0.5, sfxPerMin: 0 }, bar).soft.length).toBe(2);
  });

  it('a held end card is not a frozen stretch', () => {
    const r = { ...base, longestStaticSec: 4, staticSpans: [{ start: 26, end: 30 }] };
    expect(engagementMisses(r, bar).hard).toEqual([]);
  });

  it('footage scenarios report misses as warnings, never rejects', () => {
    const m = { hard: ['Nothing moves in the first 3 s.'], soft: ['Few cuts.'] };
    expect(engagementIssues(m, false).every((i) => i.severity === 'warning')).toBe(true);
    expect(engagementIssues(m, true).map((i) => i.severity)).toEqual(['error', 'warning']);
  });
});
