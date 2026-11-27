import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { loadConfig, type Config } from '../src/config';
import { testApp, session } from './helpers';
import type { App } from '../src/app';
import {
  downloadStock, isAllowedStockUrl, isPrivateHost, providersForKind, safeStockFetch, stockCapabilities,
} from '../src/providers/stock';
import { signStockRef, stockSignKey, verifyStockRef } from '../src/ai/production/stocktoken';
import { localImageProvider } from '../src/providers/media';
import { classifyIntake } from '../src/ai/intake';
import { planProductionStages } from '../src/ai/production/stages';
import { createProductionRecord, getStages, resetFrom } from '../src/ai/production/engine';

const cfg = (o: Partial<Config> = {}) => loadConfig({ env: 'test', databaseUrl: '', dataDir: 'memory://', openaiApiKey: '', ...o });
const withPexels = cfg({ pexelsApiKey: 'pk-test' });
const withJamendo = cfg({ jamendoClientId: 'jc-test' });

const PEXELS_PHOTOS = { photos: [{ id: 1, width: 1920, height: 1080, url: 'https://www.pexels.com/photo/1/', photographer: 'Ada', photographer_url: 'https://www.pexels.com/@ada', alt: 'a river', src: { medium: 'https://images.pexels.com/1-medium.jpg', large: 'https://images.pexels.com/1-large.jpg', large2x: 'https://images.pexels.com/1-large2x.jpg' } }] };
const PEXELS_VIDEOS = { videos: [{ id: 9, width: 1920, height: 1080, duration: 12, image: 'https://images.pexels.com/9-thumb.jpg', url: 'https://www.pexels.com/video/9/', user: { name: 'Bo', url: 'https://www.pexels.com/@bo' }, video_files: [{ file_type: 'video/mp4', width: 1920, height: 1080, link: 'https://videos.pexels.com/9-hd.mp4' }] }] };
const JAMENDO = { results: [{ id: 't1', name: 'Calm', artist_name: 'CC Artist', duration: 95, audiodownload_allowed: true, audio: 'https://mp3d.jamendo.com/t1-stream.mp3', audiodownload: 'https://prod-1.storage.jamendo.com/t1.mp3', shareurl: 'https://www.jamendo.com/track/t1', image: 'https://usercontent.jamendo.com/t1.jpg', license_ccurl: 'https://creativecommons.org/licenses/by/3.0/' }, { id: 't2', name: 'NoDL', audiodownload_allowed: false, audiodownload: '' }] };

afterEach(() => vi.unstubAllGlobals());

describe('stock providers parse real API shapes (mocked)', () => {
  it('pexels images → licensed candidates with a preview url', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(PEXELS_PHOTOS), { status: 200 })));
    const [p] = providersForKind(withPexels, 'image');
    const r = await p!.search('river', 'image', AbortSignal.timeout(5000), 5);
    expect(r[0]).toMatchObject({ provider: 'pexels', kind: 'image', author: 'Ada', downloadUrl: 'https://images.pexels.com/1-large2x.jpg', previewUrl: 'https://images.pexels.com/1-large.jpg' });
    expect(r[0]!.license).toMatch(/Pexels/);
  });
  it('pexels videos → mp4 candidate with duration + preview', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(PEXELS_VIDEOS), { status: 200 })));
    const [p] = providersForKind(withPexels, 'video');
    const r = await p!.search('city', 'video', AbortSignal.timeout(5000), 5);
    expect(r[0]).toMatchObject({ kind: 'video', downloadUrl: 'https://videos.pexels.com/9-hd.mp4', previewUrl: 'https://videos.pexels.com/9-hd.mp4', durationSec: 12 });
  });
  it('jamendo music → only downloadable CC tracks, with a streamable preview', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(JAMENDO), { status: 200 })));
    const [p] = providersForKind(withJamendo, 'music');
    const r = await p!.search('calm', 'music', AbortSignal.timeout(5000), 5);
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ provider: 'jamendo', kind: 'music', author: 'CC Artist', previewUrl: 'https://mp3d.jamendo.com/t1-stream.mp3' });
    expect(r[0]!.license).toMatch(/Creative Commons/);
  });
});

describe('capabilities + SSRF guard', () => {
  it('reports unavailable without keys, available with them', () => {
    expect(stockCapabilities(cfg()).every((c) => !c.available)).toBe(true);
    expect(stockCapabilities(withPexels).find((c) => c.kind === 'image')!.available).toBe(true);
    expect(stockCapabilities(withPexels).find((c) => c.kind === 'music')!.available).toBe(false);
  });
  it('blocks private, loopback, link-local and metadata hosts', () => {
    for (const h of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', 'localhost', 'foo.internal', '::1', 'fe80::1', 'fd00::1'])
      expect(isPrivateHost(h), h).toBe(true);
    for (const h of ['images.pexels.com', '8.8.8.8', 'example.com']) expect(isPrivateHost(h), h).toBe(false);
  });
  it('only allows https downloads from configured providers (and not private IPs)', () => {
    expect(isAllowedStockUrl(withPexels, 'https://images.pexels.com/1.jpg')).toBe(true);
    expect(isAllowedStockUrl(withPexels, 'https://videos.pexels.com/9.mp4')).toBe(true);
    expect(isAllowedStockUrl(withPexels, 'http://images.pexels.com/1.jpg')).toBe(false);       // not https
    expect(isAllowedStockUrl(withPexels, 'https://evil.example/x.jpg')).toBe(false);            // not allowlisted
    expect(isAllowedStockUrl(withPexels, 'https://169.254.169.254/latest/meta-data/')).toBe(false); // metadata IP
    expect(isAllowedStockUrl(withPexels, 'https://prod-1.storage.jamendo.com/t1.mp3')).toBe(false); // jamendo not configured
    expect(isAllowedStockUrl(cfg(), 'https://images.pexels.com/1.jpg')).toBe(false);             // no providers
    expect(isAllowedStockUrl(withPexels, 'https://user:pass@images.pexels.com/1.jpg')).toBe(false); // creds
  });
  it('safeStockFetch validates EVERY redirect hop (blocks a redirect to a private host)', async () => {
    const calls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (u: string) => {
      calls.push(String(u));
      if (String(u).startsWith('https://images.pexels.com/')) return new Response(null, { status: 302, headers: { location: 'https://169.254.169.254/latest/meta-data/' } });
      throw new Error(`must not fetch ${u}`); // the private host must never be fetched
    }));
    await expect(safeStockFetch(withPexels, 'https://images.pexels.com/redirecter', AbortSignal.timeout(5000))).rejects.toThrow(/not an allowed/);
    expect(calls).toEqual(['https://images.pexels.com/redirecter']); // stopped before fetching the metadata IP
  });
  it('downloadStock rejects a disallowed host before fetching, oversized files, and non-media types', async () => {
    const fetchSpy = vi.fn(async () => new Response(new Uint8Array(10), { status: 200, headers: { 'content-type': 'text/html' } }));
    vi.stubGlobal('fetch', fetchSpy);
    await expect(downloadStock(withPexels, 'https://evil.example/x.jpg', path.join(os.tmpdir(), 'stk'))).rejects.toThrow(/not an allowed/);
    expect(fetchSpy).not.toHaveBeenCalled();
    // oversized (content-length over cap)
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new Uint8Array(10), { status: 200, headers: { 'content-type': 'image/jpeg', 'content-length': String(500 * 1024 * 1024) } })));
    await expect(downloadStock(withPexels, 'https://images.pexels.com/big.jpg', path.join(os.tmpdir(), 'stk'))).rejects.toThrow(/size limit/);
    // non-media content type
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new Uint8Array(1000), { status: 200, headers: { 'content-type': 'text/html' } })));
    await expect(downloadStock(withPexels, 'https://images.pexels.com/page.html', path.join(os.tmpdir(), 'stk'))).rejects.toThrow(/non-media/);
  });
});

describe('signed stock refs (trusted provenance)', () => {
  const K = stockSignKey(crypto.randomBytes(32));
  const base = { provider: 'pexels', kind: 'image' as const, downloadUrl: 'https://images.pexels.com/1.jpg', previewUrl: null, thumbUrl: null, license: 'Pexels License', author: 'Ada' };
  it('round-trips a valid ref', () => {
    const ref = verifyStockRef(K, signStockRef(K, base));
    expect(ref).toMatchObject({ provider: 'pexels', author: 'Ada', license: 'Pexels License' });
  });
  it('rejects a tampered body', () => {
    const tok = signStockRef(K, base);
    const [body, mac] = tok.split('.');
    const forged = Buffer.from(JSON.stringify({ ...base, license: 'FORGED', exp: Date.now() + 1e6 }), 'utf8').toString('base64url');
    expect(verifyStockRef(K, `${forged}.${mac}`)).toBeNull();
    expect(verifyStockRef(K, `${body}.${mac}x`)).toBeNull();
  });
  it('rejects a ref signed with a different key, and an expired ref', () => {
    expect(verifyStockRef(stockSignKey(crypto.randomBytes(32)), signStockRef(K, base))).toBeNull();
    expect(verifyStockRef(K, signStockRef(K, base, -1))).toBeNull();
  });
});

describe('stock select via trusted ref → stored asset with provenance', () => {
  let A: App; let cleanup: () => Promise<void>; let call: Awaited<ReturnType<typeof session>>['call'];
  let pngBytes: Buffer;
  beforeAll(async () => {
    const t = await testApp({ pexelsApiKey: 'pk-test' });
    A = t.A; cleanup = t.cleanup; ({ call } = await session(A, 'stock@example.com'));
    const tmp = path.join(A.ctx.cfg.tmpDir, 'seed.png');
    await localImageProvider().generate({ prompt: 'x', width: 640, height: 360, index: 0 }, tmp, A.ctx.cfg, AbortSignal.timeout(30_000));
    pngBytes = fs.readFileSync(tmp);
  }, 60_000); // app bootstrap + offline card generation can exceed vitest's 10s default under full-suite CPU load
  afterAll(() => cleanup());

  it('search returns a signed ref and no raw URLs; select uses the ref’s trusted licence/author', async () => {
    const created = await call('POST', '/api/productions', { name: 'Stock', idea: 'an explainer' });
    const pid = created.body.id as string;

    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (String(url).startsWith('https://api.pexels.com/')) return new Response(JSON.stringify(PEXELS_PHOTOS), { status: 200 });
      if (String(url).startsWith('https://images.pexels.com/')) return new Response(new Uint8Array(pngBytes), { status: 200, headers: { 'content-type': 'image/png', 'content-length': String(pngBytes.length) } });
      throw new Error(`unexpected fetch ${url}`);
    }));

    const search = await call('GET', `/api/productions/${pid}/stock?q=river&kind=image`);
    expect(search.status, JSON.stringify(search.body)).toBe(200);
    const item = search.body.results[0];
    expect(item.ref).toBeTruthy();
    expect(item.downloadUrl).toBeUndefined();           // raw URLs are NOT exposed
    expect(item.author).toBe('Ada');
    expect(search.body.errors).toEqual([]);

    const sel = await call('POST', `/api/productions/${pid}/stock/select`, { ref: item.ref });
    expect(sel.status, JSON.stringify(sel.body)).toBe(200);
    expect(sel.body.author).toBe('Ada');
    expect(sel.body.license).toMatch(/Pexels/);
    const [prov] = await A.ctx.db.query<{ provider: string; meta: any }>('SELECT provider, meta FROM production_assets WHERE asset_id=$1', [sel.body.assetId]);
    expect(prov!.provider).toBe('pexels');
    expect(prov!.meta.license).toMatch(/Pexels/); // from the signed ref, not the client
    // The production view carries the provenance to the Sources & rights panel.
    const view = await call('GET', `/api/productions/${pid}`);
    const shown = view.body.producedAssets.find((a: any) => a.asset_id === sel.body.assetId);
    expect(shown.meta).toMatchObject({ author: 'Ada', license: expect.stringMatching(/Pexels/) });
  });

  it('rejects a tampered / garbage selection ref (no download attempted)', async () => {
    const created = await call('POST', '/api/productions', { name: 'Stock2', idea: 'x' });
    const pid = created.body.id as string;
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('should not fetch'); }));
    const r = await call('POST', `/api/productions/${pid}/stock/select`, { ref: 'not-a-valid-ref.deadbeef' });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('bad_ref');
  });
});

describe('dependency-aware reset (resetFrom preserves independent + skipped work)', () => {
  let A: App; let cleanup: () => Promise<void>; let call: Awaited<ReturnType<typeof session>>['call'];
  beforeAll(async () => { const t = await testApp(); A = t.A; cleanup = t.cleanup; ({ call } = await session(A, 'reset@example.com')); }, 60_000);
  afterAll(() => cleanup());

  it('a music change invalidates only compose/qc/export, not concept/storyboard/visuals', async () => {
    const created = await call('POST', '/api/projects', { name: 'R', settings: {} });
    const pid = created.body.id as string;
    const intake = classifyIntake({ assets: [], idea: 'an explainer' });
    const prod = await createProductionRecord(A.ctx, { projectId: pid, title: 'R', scenario: 'idea_only', config: { intake }, inputs: {}, userId: null, stages: planProductionStages(intake) });
    for (const k of ['concept', 'script', 'storyboard', 'visuals', 'graphics', 'captions', 'sound', 'compose', 'qc']) await A.ctx.db.query(`UPDATE production_stages SET status='APPROVED' WHERE production_id=$1 AND stage_key=$2`, [prod.id, k]);

    // Preview the plan, then execute.
    const plan = await call('GET', `/api/productions/${prod.id}/reset/plan?role=music`);
    expect(plan.body.willRegenerate.length).toBeGreaterThan(0);
    const r = await call('POST', `/api/productions/${prod.id}/reset`, { role: 'music' });
    expect(r.status).toBe(200);

    const by = new Map((await getStages(A.ctx, prod.id)).map((s) => [s.stage_key, s]));
    expect(by.get('compose')!.status).toBe('NOT_STARTED'); // consumes music
    expect(by.get('qc')!.status).toBe('NOT_STARTED');
    expect(by.get('concept')!.status).toBe('APPROVED');    // untouched
    expect(by.get('storyboard')!.status).toBe('APPROVED');
    expect(by.get('visuals')!.status).toBe('APPROVED');
    expect(by.get('graphics')!.status).toBe('APPROVED');   // not a music consumer
  });

  it('resetFrom preserves earlier and skipped stages', async () => {
    const created = await call('POST', '/api/projects', { name: 'R2', settings: {} });
    const pid = created.body.id as string;
    const intake = classifyIntake({ assets: [], idea: 'x' });
    const prod = await createProductionRecord(A.ctx, { projectId: pid, title: 'R2', scenario: 'idea_only', config: { intake }, inputs: {}, userId: null, stages: planProductionStages(intake) });
    for (const k of ['concept', 'script', 'storyboard', 'compose']) await A.ctx.db.query(`UPDATE production_stages SET status='APPROVED' WHERE production_id=$1 AND stage_key=$2`, [prod.id, k]);
    await A.ctx.db.query(`UPDATE production_stages SET status='SKIPPED' WHERE production_id=$1 AND stage_key='music'`, [prod.id]);
    const reset = await resetFrom(A.ctx, prod.id, 'storyboard');
    expect(reset).toContain('storyboard'); expect(reset).toContain('compose'); expect(reset).not.toContain('concept'); expect(reset).not.toContain('music');
    const by = new Map((await getStages(A.ctx, prod.id)).map((s) => [s.stage_key, s]));
    expect(by.get('concept')!.status).toBe('APPROVED');
    expect(by.get('storyboard')!.status).toBe('NOT_STARTED');
    expect(by.get('music')!.status).toBe('SKIPPED');
  });
});
