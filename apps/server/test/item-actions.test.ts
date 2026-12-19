import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { testApp, session } from './helpers';
import type { App } from '../src/app';
import { ffmpeg } from '../src/media/ffmpeg';
import { SFX_LENGTH } from '../src/media/sfxSynth';
import { varyScore } from '../src/media/scoreSynth';
import type { StockProvider } from '../src/providers/stock';
import { createProductionRecord, getProduction, getStages, type ExecCtx, type ProductionRow, type StageDef } from '../src/ai/production/engine';
import { changeItem, retime } from '../src/ai/production/itemActions';
import { ingestGenerated } from '../src/ai/production/compose';
import { defaultRegistry } from '../src/ai/production/stages';
import { loadTimeline } from '../src/routes/projects';

// Item approvals (spec 2026-12-19 §1): approve, remove, swap and redo one cutaway, track or effect, and what a re-run keeps.

let A: App;
let cleanup: () => Promise<void>;
let call: Awaited<ReturnType<typeof session>>['call'];
beforeAll(async () => { const t = await testApp(); A = t.A; cleanup = t.cleanup; ({ call } = await session(A, 'items@example.com')); }, 120_000);
afterAll(() => cleanup());
afterEach(() => vi.unstubAllGlobals());

const KEYS = ['roughcut', 'music', 'broll', 'graphics', 'sound', 'compose', 'qc', 'export'];
const PLAN: StageDef[] = KEYS.map((key, i) => ({ key, title: key, kind: 'creative', requiresApproval: true, applies: true, dependsOn: i ? [KEYS[i - 1]!] : [] }));
const tmp = (name: string) => path.join(A.ctx.cfg.tmpDir, `${crypto.randomBytes(3).toString('hex')}-${name}`);
/** A clip (or tone) no other call makes, so ingestion never folds two into one. */
let n = 0;
async function clip(projectId: string, name: string, role: string, sec = 3) {
  const audio = role === 'music' || role === 'sfx', f = tmp(`${name}.${audio ? 'wav' : 'mp4'}`);
  await ffmpeg(A.ctx.cfg, audio ? ['-f', 'lavfi', '-i', `sine=f=${300 + 10 * n++}:d=${sec}`, f]
    : ['-f', 'lavfi', '-i', `color=c=0x${(0x202020 + 0x1111 * n++).toString(16)}:s=320x240:r=30:d=${sec}`, '-pix_fmt', 'yuv420p', f], { timeoutMs: 60_000 });
  return (await ingestGenerated(A.ctx, projectId, f, name, role)).assetId;
}
async function production(name: string) {
  const r = await call('POST', '/api/projects', { name, settings: { aspect: '16:9', resolution: '720p', fps: 30 } });
  const p = await createProductionRecord(A.ctx, { projectId: r.body.id, title: name, scenario: 'video_only', config: {}, inputs: {}, userId: null, stages: PLAN });
  return { p, projectId: r.body.id as string };
}
const set = (p: ProductionRow, key: string, status: string, outputs: object | null = {}) =>
  A.ctx.db.query(`UPDATE production_stages SET status=$3, version=1, outputs=$4 WHERE production_id=$1 AND stage_key=$2`, [p.id, key, status, outputs && JSON.stringify(outputs)]);
const stage = async (p: ProductionRow, key: string) => (await getStages(A.ctx, p.id)).find((s) => s.stage_key === key)!;
const act = (p: ProductionRow, key: string, item: string, body: object) => call('POST', `/api/productions/${p.id}/stages/${key}/items/${item}`, body);
async function exec(p: ProductionRow, key: string, upstream: Record<string, any> = {}) {
  const ec = { ctx: A.ctx, providers: { ...A.providers, claude: null }, production: p, stage: await stage(p, key), upstream, signal: new AbortController().signal, log: async () => {}, progress: async () => {} } as unknown as ExecCtx;
  const out = await defaultRegistry[key]!(ec);
  for (const m of out.producedAssets ?? []) // as completeStage records them
    await A.ctx.db.query('INSERT INTO production_assets(production_id, stage_key, asset_id, provider, source) VALUES ($1,$2,$3,$4,$5)', [p.id, key, m.assetId, m.provider, m.source]);
  return out;
}

describe('deciding on items', () => {
  it('keeps two decisions made at once, resets nothing on approve, and only what uses a removed cutaway', async () => {
    const { p, projectId } = await production('decide');
    const [a, b] = [await clip(projectId, 'a', 'broll'), await clip(projectId, 'b', 'broll')];
    for (const k of KEYS) await set(p, k, 'APPROVED');
    await set(p, 'broll', 'APPROVED', { items: [{ assetId: a, atSec: 2, durationSec: 2 }, { assetId: b, atSec: 9, durationSec: 2 }], misses: ['x'] });

    const both = await Promise.all([act(p, 'broll', 't2000', { action: 'approve' }), act(p, 'broll', 't9000', { action: 'approve' })]);
    expect(both.map((r) => r.status), JSON.stringify(both.map((r) => r.body.error))).toEqual([200, 200]);
    const s = await stage(p, 'broll');
    expect(s.outputs!.items.map((i: any) => i.decision)).toEqual(['approved', 'approved']);
    expect(s.outputs!.misses).toEqual(['x']);
    expect((await getStages(A.ctx, p.id)).every((x) => x.status === 'APPROVED')).toBe(true);

    expect((await act(p, 'broll', 't9000', { action: 'remove' })).status).toBe(200);
    expect(Object.fromEntries((await getStages(A.ctx, p.id)).map((x) => [x.stage_key, x.status]))).toEqual({
      roughcut: 'APPROVED', music: 'APPROVED', broll: 'APPROVED', graphics: 'APPROVED', sound: 'NOT_STARTED', compose: 'NOT_STARTED', qc: 'NOT_STARTED', export: 'NOT_STARTED' });
  }, 120_000);

  it('refuses while a later stage is running, on stages without items, on unknown items, bad bodies and strangers', async () => {
    const { p, projectId } = await production('refuse');
    const a = await clip(projectId, 'a', 'broll');
    await set(p, 'broll', 'APPROVED', { items: [{ assetId: a, atSec: 2, durationSec: 2 }] });
    await set(p, 'compose', 'PROCESSING');
    expect((await act(p, 'broll', 't2000', { action: 'remove' })).body.error).toMatch(/"compose" is running/);
    await set(p, 'compose', 'NOT_STARTED');
    expect((await act(p, 'broll', 'nope', { action: 'approve' })).status).toBe(409);
    expect((await act(p, 'graphics', 't2000', { action: 'approve' })).status).toBe(409);
    expect((await act(p, 'music', 'track', { action: 'approve' })).body.error).toMatch(/not ready for your review/);
    for (const bad of [{}, { action: 'swap' }, { action: 'swap', assetId: a, effect: 'impact' }, { action: 'swap', effect: 'laser' }]) expect((await act(p, 'broll', 't2000', bad)).status, JSON.stringify(bad)).toBe(400);
    expect((await act(p, 'broll', 't2000', { action: 'swap', ref: 'forged.token' })).body.error).toMatch(/invalid or has expired/);
    const other = await session(A, 'stranger-items@example.com');
    expect((await other.call('POST', `/api/productions/${p.id}/stages/broll/items/t2000`, { action: 'approve' })).status).toBe(404);
  }, 120_000);
});

describe('swapping', () => {
  it('takes a clip of the same project that can stand in, and gives the old one back with its credit', async () => {
    const { p, projectId } = await production('swap');
    const [a, mine, song] = [await clip(projectId, 'a', 'broll'), await clip(projectId, 'mine', 'broll'), await clip(projectId, 'song', 'music')];
    const foreign = await clip((await production('other')).projectId, 'foreign', 'broll');
    await set(p, 'broll', 'AWAITING_APPROVAL', { items: [{ assetId: a, atSec: 2, durationSec: 2, provider: 'pexels', licence: 'Pexels', sourceUrl: 'https://x/1' }] });
    expect((await act(p, 'broll', 't2000', { action: 'swap', assetId: song })).body.error).toMatch(/cannot stand in/);
    expect((await act(p, 'broll', 't2000', { action: 'swap', assetId: foreign })).body.error).toMatch(/not in this project/);
    expect((await act(p, 'broll', 't2000', { action: 'swap', effect: 'impact' })).status).toBe(409);
    expect((await act(p, 'broll', 't2000', { action: 'swap', assetId: mine })).status).toBe(200);
    expect((await stage(p, 'broll')).outputs!.items[0]).toMatchObject({ id: 't2000', assetId: mine, provider: 'uploaded', title: 'mine', atSec: 2 });
    expect((await act(p, 'broll', 't2000', { action: 'swap', assetId: a })).status).toBe(200);
    expect((await stage(p, 'broll')).outputs!.items[0]).toMatchObject({ assetId: a, licence: 'Pexels', sourceUrl: 'https://x/1' });
  }, 120_000);

  it('keeps an effect on its cut when its kind changes', async () => {
    const whoosh = { id: 'w', assetId: 'x', kind: 'whoosh', atSec: 4.3, durationSec: 0.7 }; // ends on the cut at 5 s
    const hit = retime(whoosh, { assetId: 'y', kind: 'impact' }, SFX_LENGTH.impact);
    expect([hit.atSec, hit.durationSec]).toEqual([5, 1]);
    const riser = retime(hit, { assetId: 'z', kind: 'riser' }, SFX_LENGTH.riser);
    expect([riser.atSec, riser.durationSec]).toEqual([3, 2]);
    const { p, projectId } = await production('effects');
    const fx = await clip(projectId, 'fx', 'sfx', 0.7);
    await set(p, 'sound', 'AWAITING_APPROVAL', { ducking: true, cues: [{ atSec: 4.3, kind: 'whoosh', assetId: fx, gainDb: -6, durationSec: 0.7, label: 'SFX whoosh' }] });
    expect((await act(p, 'sound', 't4300', { action: 'swap', effect: 'impact' })).status).toBe(200);
    const out = (await stage(p, 'sound')).outputs!;
    expect(out).toMatchObject({ ducking: true, cues: [{ id: 't4300', kind: 'impact', label: 'SFX impact', atSec: 5, durationSec: 1, gainDb: -6 }] });
    expect(out.cues[0].assetId).not.toBe(fx);
    expect((await act(p, 'sound', 't4300', { action: 'redo' })).body.error).toMatch(/swap this one/);
  }, 120_000);
});

describe('making one again', () => {
  it('searches stock for the one cutaway, never offering the clip it replaces', async () => {
    const { p, projectId } = await production('redo');
    const a = await clip(projectId, 'a', 'broll');
    const remote = tmp('remote.mp4');
    await ffmpeg(A.ctx.cfg, ['-f', 'lavfi', '-i', 'testsrc2=s=320x240:r=30:d=3', '-pix_fmt', 'yuv420p', remote], { timeoutMs: 60_000 });
    const bytes = fs.readFileSync(remote);
    vi.stubGlobal('fetch', vi.fn(async (u: string) => (u.includes('videos.pexels.com')
      ? new Response(bytes, { status: 200, headers: { 'content-type': 'video/mp4' } }) : new Response(Buffer.alloc(200, 1), { status: 200, headers: { 'content-type': 'image/jpeg' } }))));
    const hit = (id: number) => ({ provider: 'pexels', kind: 'video' as const, thumbUrl: null, previewUrl: null, downloadUrl: `https://videos.pexels.com/${id}.mp4`, title: 'Ocean waves', author: 'Ada', sourceUrl: `https://www.pexels.com/video/${id}/`, license: 'Pexels License' });
    const stock = (...ids: number[]): StockProvider[] => [{ name: 'pexels', kinds: ['video'], hosts: ['pexels.com'], search: async () => ids.map(hit) as any }];
    await set(p, 'broll', 'AWAITING_APPROVAL', { items: [{ assetId: a, atSec: 2, durationSec: 2, provider: 'pexels', licence: 'Pexels License', sourceUrl: 'https://www.pexels.com/video/1/', line: 'The ocean never sleeps', query: 'ocean' }] });
    const cfg = { ...A.ctx.cfg, pexelsApiKey: 'pk-test' };
    const ctx = { ...A.ctx, cfg };
    const redo = async (ids: number[], query?: string) => changeItem(ctx, { ...A.providers, claude: null } as any, (await getProduction(A.ctx, p.id))!, 'broll', 't2000', { action: 'redo', ...(query ? { query } : {}) }, { stock: stock(...ids) });
    expect(await redo([1])).toMatchObject({ ok: false, reason: expect.stringMatching(/Nothing else fit "ocean"/) });
    expect(await redo([1, 2])).toEqual({ ok: true });
    const item = (await stage(p, 'broll')).outputs!.items[0];
    expect(item).toMatchObject({ sourceUrl: 'https://www.pexels.com/video/2/', line: 'The ocean never sleeps', query: 'ocean', durationSec: 2, decision: 'pending' });
    expect(item.alternates.map((x: any) => x.assetId)).toEqual([a]);
  }, 120_000);

  it('makes another take of the score: same key and mood, other chords', async () => {
    const base = { tempo: 84, key: 'C', mode: 'major' as const, progression: ['I', 'V', 'vi', 'IV'], instruments: ['pad', 'bass', 'pluck'] as any, energy: [{ at: 0, level: 0.3 }] };
    const takes = Array.from({ length: 12 }, (_, i) => JSON.stringify(varyScore(base, i)));
    expect(takes[0]).toBe(JSON.stringify(base));
    expect(new Set(takes).size).toBe(12);
    const { p, projectId } = await production('score');
    const footage = await clip(projectId, 'talk', 'aroll', 4);
    await set(p, 'roughcut', 'APPROVED', { segments: [{ assetId: footage, start: 0, end: 4 }] });
    const first = await exec(p, 'music', { roughcut: { segments: [{ assetId: footage, start: 0, end: 4 }] } });
    await set(p, 'music', 'AWAITING_APPROVAL', first.outputs);
    expect((await act(p, 'music', 'track', { action: 'redo' })).status).toBe(200);
    const out = (await stage(p, 'music')).outputs!;
    expect(out.assetId).not.toBe(first.outputs.assetId);
    expect(out).toMatchObject({ source: 'local:score-synth', take: 1, spec: { key: (first.outputs.spec as any).key, mode: (first.outputs.spec as any).mode } });
    expect(out.alternates).toHaveLength(1);

    // Run again, the stage neither takes its own scores for uploads nor touches a track the person approved.
    expect((await exec(p, 'music', { roughcut: { segments: [{ assetId: footage, start: 0, end: 4 }] } })).outputs.source).toBe('local:score-synth');
    expect((await act(p, 'music', 'track', { action: 'approve' })).status).toBe(200);
    expect((await exec(p, 'music')).outputs.assetId).toBe(out.assetId);
  }, 240_000);
});

describe('a re-run and the cut', () => {
  it('keeps decided cutaways, fills the rest from the uploads, and ignores clips the stage sourced before', async () => {
    const { p, projectId } = await production('rerun');
    const main = await clip(projectId, 'main', 'aroll', 24);
    const [one, two, stockClip] = [await clip(projectId, 'one', 'broll'), await clip(projectId, 'two', 'broll'), await clip(projectId, 'sourced', 'broll')];
    await A.ctx.db.query(`INSERT INTO production_assets(production_id, stage_key, asset_id, provider, source) VALUES ($1,'broll',$2,'pexels','real')`, [p.id, stockClip]);
    const upstream = { roughcut: { segments: [{ assetId: main, start: 0, end: 24 }] } };
    const fresh = await exec(p, 'broll', upstream);
    expect((fresh.outputs.items as any[]).map((i) => i.assetId)).toEqual([one, two]); // slots at 2 s and 9 s
    const items = fresh.outputs.items as any[];
    await set(p, 'broll', 'AWAITING_APPROVAL', { items: [{ ...items[0], id: 'keep', decision: 'approved' }, { ...items[1], decision: 'removed' }] });
    const again = await exec(p, 'broll', upstream);
    expect((again.outputs.items as any[]).map((i) => [i.assetId, i.decision])).toEqual([[one, 'approved'], [two, 'removed']]);
    expect(again.skip).toBeFalsy();
  }, 120_000);

  it('composes the chosen track and the live items only, a short clip ending early', async () => {
    const { p, projectId } = await production('compose');
    const main = await clip(projectId, 'main', 'aroll', 10);
    const [old, chosen] = [await clip(projectId, 'old song', 'music', 10), await clip(projectId, 'chosen song', 'music', 10)];
    const [short, gone] = [await clip(projectId, 'short', 'broll', 1), await clip(projectId, 'gone', 'broll')];
    const upstream = (music: object) => ({
      roughcut: { segments: [{ assetId: main, start: 0, end: 10 }] }, music, sound: { cues: [] },
      broll: { items: [{ assetId: short, atSec: 2, durationSec: 2.5 }, { assetId: gone, atSec: 6, durationSec: 2, decision: 'removed' }] },
    });
    const tracks = async () => Object.fromEntries((await loadTimeline(A.ctx, projectId)).data.tracks.map((t) => [t.kind, t.clips.map((c) => [c.assetId, c.duration])]));
    await exec(p, 'compose', upstream({ assetId: chosen, source: 'uploaded' }));
    let tl = await tracks();
    expect(tl.music!.map((c) => c[0])).toEqual([chosen]);
    expect(tl.broll).toEqual([[short, 30]]);
    await exec(p, 'compose', upstream({ assetId: chosen, source: 'uploaded', decision: 'removed' }));
    tl = await tracks();
    expect(tl.music).toEqual([]);
    await exec(p, 'compose', upstream({ source: 'unavailable' }));
    expect((await tracks()).music!.map((c) => c[0])).toEqual([old]);
  }, 240_000);
});
