import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { testApp, session } from './helpers';
import type { App } from '../src/app';
import { loadConfig } from '../src/config';
import { classify, ffmpeg, probe } from '../src/media/ffmpeg';
import type { StockProvider } from '../src/providers/stock';
import { findClip, fitClip, linesOnCut, placeOwnBroll, planCutaways, sourceCutaways, type BrollDeps } from '../src/ai/production/broll';
import { arollClips, cutRanges } from '../src/ai/production/stages';
import { composeProductionTimeline, ingestGenerated } from '../src/ai/production/compose';
import { loadTimeline } from '../src/routes/projects';
import { blueprintProblems, sanitizeBlueprint } from '../src/ai/blueprint';

// Real B-roll: cutaways planned on the spoken lines, searched as text only on licence-clean stock,
// picked against the line, fitted to the frame at the exact length, and placed on the broll track.

let A: App;
let cleanup: () => Promise<void>;
let call: Awaited<ReturnType<typeof session>>['call'];
beforeAll(async () => { const t = await testApp(); A = t.A; cleanup = t.cleanup; ({ call } = await session(A, 'broll@example.com')); }, 300_000);
afterAll(() => cleanup());
afterEach(() => vi.unstubAllGlobals());

const tmp = (name: string) => path.join(A.ctx.cfg.tmpDir, `${name}-${crypto.randomBytes(3).toString('hex')}`);
async function makeClip(file: string, sec: number, size = '320x240') {
  await ffmpeg(A.ctx.cfg, ['-f', 'lavfi', '-i', `testsrc2=s=${size}:r=30:d=${sec}`, '-pix_fmt', 'yuv420p', file], { timeoutMs: 60_000 });
}

describe('planning', () => {
  it('planCutaways spaces cutaways and never overlaps them', () => {
    const segs = Array.from({ length: 12 }, (_, i) => ({ start: i * 2.5, end: i * 2.5 + 2.4, text: `The glacier melts into the ocean every summer ${i}` }));
    const cuts = planCutaways(segs, { everySec: 7, lenSec: 2.5 });
    expect(cuts.length).toBeGreaterThanOrEqual(3);
    for (let i = 1; i < cuts.length; i++) expect(cuts[i]!.atSec - cuts[i - 1]!.atSec).toBeGreaterThanOrEqual(7);
    for (let i = 1; i < cuts.length; i++) expect(cuts[i]!.atSec).toBeGreaterThanOrEqual(cuts[i - 1]!.atSec + cuts[i - 1]!.durationSec);
    expect(cuts.every((c) => c.durationSec <= 2.5 && c.durationSec > 0)).toBe(true);
    expect(cuts[0]!.query).toMatch(/glacier/);
    expect(cuts[0]!.query).not.toMatch(/\bthe\b|\binto\b/);
  });

  it('linesOnCut maps each clip\'s transcript onto the joined cut', () => {
    const tr = new Map([['a', [{ start: 1, end: 3, text: 'first' }, { start: 8, end: 9, text: 'dropped' }]], ['b', [{ start: 10, end: 12, text: 'second' }]]]);
    const lines = linesOnCut(tr, [{ assetId: 'a', start: 0, end: 5 }, { assetId: 'b', start: 9, end: 13 }]);
    expect(lines).toEqual([{ start: 1, end: 3, text: 'first' }, { start: 6, end: 8, text: 'second' }]);
  });

  it('placeOwnBroll puts each upload on the line it matches, else in upload order on the slots', () => {
    const own = [
      { id: 'boat', name: 'harbour boats', text: 'fishing boats at dawn', duration: 6, kind: 'video' as const },
      { id: 'bread', name: 'bakery', text: 'fresh bread oven', duration: 2, kind: 'video' as const },
    ];
    const lines = [
      { start: 0, end: 3, text: 'We start the morning at the bakery with fresh bread.' },
      { start: 10, end: 14, text: 'Then the fishing boats come back to the harbour.' },
    ];
    const hit = placeOwnBroll(lines, own, 20);
    expect(hit.map((h) => [h.assetId, h.atSec])).toEqual([['bread', 0], ['boat', 10]]);
    expect(hit[0]!.durationSec).toBe(2); // never longer than the clip
    // Nothing matches by words: the clips go on the planned slots in upload order, each once.
    const other = placeOwnBroll([{ start: 0, end: 3, text: 'Quarterly revenue grew strongly' }, { start: 9, end: 12, text: 'Margins improved considerably' }], own, 20);
    expect(other.map((o) => o.assetId)).toEqual(['boat', 'bread']);
    // No spoken lines: slots every 7 s through the cut.
    expect(placeOwnBroll([], own, 20).map((o) => o.atSec)).toEqual([2, 9]);
  });

  it('arollClips prefers main footage and never takes B-roll first; cutRanges reads old rough cuts', () => {
    const v = (id: string, role: string) => ({ id, kind: 'video', role, status: 'ready', metadata: {} }) as any;
    expect(arollClips([v('b', 'broll'), v('a1', 'aroll'), v('a2', 'aroll')]).map((a) => a.id)).toEqual(['a1', 'a2']);
    expect(arollClips([v('b', 'broll'), v('o', 'other')]).map((a) => a.id)).toEqual(['o']);
    expect(arollClips([v('b', 'broll')]).map((a) => a.id)).toEqual(['b']); // only B-roll: it is the footage
    expect(cutRanges({ videoAssetId: 'x', keep: [{ start: 1, end: 2 }] })).toEqual([{ assetId: 'x', start: 1, end: 2 }]);
    expect(cutRanges({ segments: [{ assetId: 'y', start: 0, end: 1 }] })).toEqual([{ assetId: 'y', start: 0, end: 1 }]);
  });

  it('a blueprint stock shot keeps a search query and is refused when no stock source is on', () => {
    const c = sanitizeBlueprint({ scenes: [{ narration: 'x', visual: 'Fishing boats leave the harbour at dawn', render: 'stock' }] });
    expect(c.scenes[0]!.render).toBe('stock');
    expect(c.scenes[0]!.stockQuery).toMatch(/fishing/);
    const caps = { motionScenes: true, stills: null, stock: null, tts: null };
    expect(blueprintProblems(c, 4, caps as any).join(' ')).toMatch(/render "stock" is not available/);
    expect(blueprintProblems(c, 4, { ...caps, stock: 'openverse' } as any).join(' ')).not.toMatch(/render "stock"/);
  });
});

describe('fitting', () => {
  it('fitClip fills the frame at the exact duration', async () => {
    const src = `${tmp('src')}.mp4`, out = `${tmp('fit')}.mp4`;
    await makeClip(src, 4);
    await fitClip(A.ctx.cfg, src, 'video', { width: 640, height: 360, durationSec: 2.5, fps: 30 }, out);
    const m = classify(await probe(A.ctx.cfg, out));
    expect([m.width, m.height]).toEqual([640, 360]);
    expect(Math.abs(m.duration - 2.5)).toBeLessThan(0.1);
    // A clip shorter than the cutaway loops rather than ending early.
    const short = `${tmp('short')}.mp4`, out2 = `${tmp('fit2')}.mp4`;
    await makeClip(short, 1);
    await fitClip(A.ctx.cfg, short, 'video', { width: 640, height: 360, durationSec: 2.5, fps: 30 }, out2);
    expect(Math.abs(classify(await probe(A.ctx.cfg, out2)).duration - 2.5)).toBeLessThan(0.1);
  }, 120_000);
});

describe('sourcing', () => {
  const deps = (providers: StockProvider[]): BrollDeps => ({
    cfg: loadConfig({ env: 'test', databaseUrl: '', dataDir: 'memory://', openaiApiKey: '', pexelsApiKey: 'pk-test', tmpDir: A.ctx.cfg.tmpDir }),
    ctl: null, providers, frame: { width: 640, height: 360, fps: 30 }, dir: tmp('broll'), signal: new AbortController().signal,
  });
  const fake = (title: string): StockProvider => ({
    name: 'pexels', kinds: ['video'], hosts: ['pexels.com'],
    async search() {
      return [{ provider: 'pexels', kind: 'video', thumbUrl: 'https://images.pexels.com/t.jpg', previewUrl: null, downloadUrl: 'https://videos.pexels.com/c.mp4', title, author: 'Ada', sourceUrl: 'https://www.pexels.com/video/1/', license: 'Pexels License' }];
    },
  });

  it('broll skips with a reason when every provider throws', async () => {
    const boom: StockProvider = { name: 'boom', kinds: ['video', 'image'], hosts: [], async search() { throw new Error('network down'); } };
    const ingest = vi.fn();
    const r = await sourceCutaways(deps([boom]), [{ atSec: 3, durationSec: 2.5, line: 'The ocean', query: 'ocean' }], ingest);
    expect(r.items).toEqual([]);
    expect(r.misses.join(' ')).toMatch(/network down/);
    expect(ingest).not.toHaveBeenCalled();
  });

  it('a stock shot uses the picked clip, and reports none when nothing matches (the shot maker then falls back)', async () => {
    const clip = `${tmp('remote')}.mp4`;
    await makeClip(clip, 3);
    const bytes = fs.readFileSync(clip);
    vi.stubGlobal('fetch', vi.fn(async (u: string) => u.includes('videos.pexels.com')
      ? new Response(bytes, { status: 200, headers: { 'content-type': 'video/mp4' } })
      : new Response(Buffer.alloc(200, 1), { status: 200, headers: { 'content-type': 'image/jpeg' } })));
    const out = `${tmp('shot')}.mp4`;
    const hit = await findClip(deps([fake('Ocean waves at dawn')]), 'ocean waves', 'The ocean never sleeps', 2, out);
    expect(hit.clip?.candidate.provider).toBe('pexels');
    expect(Math.abs(classify(await probe(A.ctx.cfg, out)).duration - 2)).toBeLessThan(0.1);
    const miss = await findClip(deps([fake('City traffic at night')]), 'ocean waves', 'The ocean never sleeps', 2, `${tmp('shot2')}.mp4`);
    expect(miss.clip).toBeNull();
    expect(miss.reason).toMatch(/no candidate|matched/i);
  }, 120_000);
});

describe('placing', () => {
  it('compose places broll items on the broll track at their times', async () => {
    const r = await call('POST', '/api/projects', { name: 'Broll', settings: { aspect: '16:9', resolution: '720p', fps: 30 } });
    const pid = r.body.id as string;
    const main = `${tmp('main')}.mp4`, cut = `${tmp('cut')}.mp4`;
    await makeClip(main, 12);
    await makeClip(cut, 3);
    const mainId = (await ingestGenerated(A.ctx, pid, main, 'main', 'aroll')).assetId;
    const cutId = (await ingestGenerated(A.ctx, pid, cut, 'cut', 'broll')).assetId;
    const [footage] = await A.ctx.db.query<any>('SELECT * FROM assets WHERE id=$1', [mainId]);
    await composeProductionTimeline(A.ctx, pid, null, {
      scenario: 'video_only', scenes: [], visuals: [], footage: [footage], wantCaptions: false, addCaptionsFromNarration: false,
      cutaways: [{ assetId: cutId, atSec: 4, durationSec: 2.5 }, { assetId: cutId, atSec: 30, durationSec: 2.5 }],
    });
    const tl = (await loadTimeline(A.ctx, pid)).data;
    const clips = tl.tracks.find((t) => t.kind === 'broll')!.clips;
    expect(clips).toHaveLength(1); // the cutaway past the end of the cut is dropped
    expect(clips[0]).toMatchObject({ assetId: cutId, start: 4 * tl.fps, duration: Math.round(2.5 * tl.fps), volume: 0 });
  }, 300_000);

  it('compose joins the rough cut across several main clips in order', async () => {
    const r = await call('POST', '/api/projects', { name: 'Two clips', settings: { aspect: '16:9', resolution: '720p', fps: 30 } });
    const pid = r.body.id as string;
    const one = `${tmp('one')}.mp4`, two = `${tmp('two')}.mp4`;
    await makeClip(one, 4);
    await makeClip(two, 4);
    const ids = [(await ingestGenerated(A.ctx, pid, one, 'one', 'aroll')).assetId, (await ingestGenerated(A.ctx, pid, two, 'two', 'aroll')).assetId];
    const footage = await A.ctx.db.query<any>('SELECT * FROM assets WHERE id = ANY($1::uuid[]) ORDER BY created_at', [ids]);
    await composeProductionTimeline(A.ctx, pid, null, {
      scenario: 'video_only', scenes: [], visuals: [], footage, wantCaptions: false, addCaptionsFromNarration: false,
      footageSegments: [{ assetId: ids[0]!, start: 0, end: 2 }, { assetId: ids[1]!, start: 1, end: 4 }],
    });
    const tl = (await loadTimeline(A.ctx, pid)).data;
    const video = tl.tracks.find((t) => t.kind === 'video')!.clips;
    expect(video.map((c) => [c.assetId, c.start, c.duration])).toEqual([[ids[0], 0, 2 * tl.fps], [ids[1], 2 * tl.fps, 3 * tl.fps]]);
  }, 300_000);
});
