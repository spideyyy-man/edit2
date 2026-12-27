import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { makeClip, type Timeline } from '@cutroom/shared';
import { loadConfig } from '../src/config';
import { buildApp, type App } from '../src/app';
import { makeFixtures } from './fixtures';

const fixtures = makeFixtures(path.join(os.tmpdir(), 'cutroom-fixtures'));
let A: App;
let dataDir: string;

const H = { 'x-requested-with': 'cutroom' };

function multipart(files: { path: string; name?: string }[], fields: Record<string, string> = {}) {
  const boundary = '----cutroomtest' + Math.random().toString(36).slice(2);
  const parts: Buffer[] = [];
  for (const [k, v] of Object.entries(fields)) parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  for (const f of files)
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${f.name ?? path.basename(f.path)}"\r\nContent-Type: application/octet-stream\r\n\r\n`),
      fs.readFileSync(f.path), Buffer.from('\r\n'));
  parts.push(Buffer.from(`--${boundary}--\r\n`));
  return { payload: Buffer.concat(parts), headers: { ...H, 'content-type': `multipart/form-data; boundary=${boundary}` } };
}

async function session(email: string) {
  const r = await A.app.inject({ method: 'POST', url: '/api/auth/register', headers: H, payload: { email, password: 'correct horse battery' } });
  expect(r.statusCode).toBe(200);
  const sid = /sid=([^;]+)/.exec(String(r.headers['set-cookie']))![1]!;
  const cookie = `sid=${sid}`;
  const call = async (method: string, url: string, payload?: unknown) => {
    const res = await A.app.inject({ method: method as 'GET', url, headers: { ...H, cookie }, payload: payload as object });
    return { status: res.statusCode, body: res.headers['content-type']?.toString().includes('json') ? res.json() : res.body, raw: res };
  };
  return { cookie, call };
}

beforeAll(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cutroom-test-'));
  A = await buildApp(loadConfig({ env: 'test', databaseUrl: '', dataDir, storageDir: path.join(dataDir, 'storage'), tmpDir: path.join(dataDir, 'tmp'), openaiApiKey: '', anthropicApiKey: '', whisperPython: '', kokoroPython: '' }), { startWorker: true });
  await A.worker!.stop(); // tests drive the worker explicitly via drain()
  (A.worker as unknown as { stopped: boolean }).stopped = false;
});
afterAll(async () => {
  await A?.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

describe('security', () => {
  it('requires auth, CSRF header, and isolates projects between users', async () => {
    expect((await A.app.inject({ method: 'GET', url: '/api/projects' })).statusCode).toBe(401);
    const alice = await session('alice@example.com');
    const bob = await session('bob@example.com');
    const created = await alice.call('POST', '/api/projects', { name: 'Private' });
    expect(created.status).toBe(200);
    expect((await bob.call('GET', `/api/projects/${created.body.id}`)).status).toBe(404);
    expect((await bob.call('PUT', `/api/projects/${created.body.id}/timeline`, { baseRevision: 1, data: {} })).status).toBe(404);
    const noCsrf = await A.app.inject({ method: 'POST', url: '/api/projects', headers: { cookie: alice.cookie }, payload: { name: 'x' } });
    expect(noCsrf.statusCode).toBe(403);
    const crossOrigin = await A.app.inject({ method: 'POST', url: '/api/projects', headers: { ...H, cookie: alice.cookie, origin: 'https://evil.example', host: 'localhost' }, payload: { name: 'x' } });
    expect(crossOrigin.statusCode).toBe(403);
    expect((await A.app.inject({ method: 'POST', url: '/api/auth/login', headers: H, payload: { email: 'alice@example.com', password: 'wrong password!' } })).statusCode).toBe(401);
    expect((await alice.call('POST', '/api/projects', { name: '' })).status).toBe(400);
    expect(() => A.ctx.storage.pathFor('../../etc/passwd')).toThrow();
  });
});

describe('full editing pipeline on real media', () => {
  it('uploads, analyses, syncs, cuts, captions, adds b-roll and graphics, passes QC, exports a valid video', async () => {
    const { call, cookie } = await session('editor@example.com');
    const p = (await call('POST', '/api/projects', { name: 'Coffee story', settings: { aspect: '16:9', resolution: '720p', fps: 30 } })).body;

    // Upload: real files accepted, fake rejected by content, duplicate detected.
    const up = multipart([{ path: fixtures.video }, { path: fixtures.clean }, { path: fixtures.broll }, { path: fixtures.logo }, { path: fixtures.srt }, { path: fixtures.fake }]);
    const r = await A.app.inject({ method: 'POST', url: `/api/projects/${p.id}/assets`, payload: up.payload, headers: { ...up.headers, cookie } });
    expect(r.statusCode, r.body).toBe(201);
    const results = r.json().results as { id?: string; kind?: string; role?: string; error?: string; name: string }[];
    expect(results.filter((x) => x.error)).toHaveLength(1);
    expect(results.find((x) => x.name === 'not-a-video.mp4')?.error).toBeTruthy();
    const byName = (n: string) => results.find((x) => x.name === n)!;
    expect(byName('interview').kind).toBe('video');
    expect(byName('voiceover').kind).toBe('audio');
    expect(byName('coffee-beans').role).toBe('broll');
    expect(byName('logo').kind).toBe('image');
    expect(byName('voiceover').role).toBe('voiceover');
    expect(results.find((x) => x.kind === 'subtitle')).toBeTruthy();
    const dupe = multipart([{ path: fixtures.video, name: 'again.mp4' }]);
    const d = await A.app.inject({ method: 'POST', url: `/api/projects/${p.id}/assets`, payload: dupe.payload, headers: { ...dupe.headers, cookie } });
    expect(d.json().results[0].duplicateOf).toBe(byName('interview').id);

    await A.worker!.drain();
    const assets = (await call('GET', `/api/projects/${p.id}/assets`)).body.assets as { id: string; status: string; metadata: any; name: string }[];
    expect(assets.every((a) => a.status === 'ready')).toBe(true);
    const video = assets.find((a) => a.name === 'interview')!;
    const clean = assets.find((a) => a.name === 'voiceover')!;
    const broll = assets.find((a) => a.name === 'coffee-beans')!;
    const sub = assets.find((a) => a.name.startsWith('voiceover') && a.id !== clean.id)!;
    expect(video.metadata).toMatchObject({ width: 640, height: 360, fps: 30, hasAudio: true });
    expect(video.metadata.duration).toBeCloseTo(10, 0);

    // Analysis results are real ffmpeg output.
    const va = (await call('GET', `/api/assets/${video.id}`)).body;
    const kinds = va.analysis.map((x: { kind: string }) => x.kind).sort();
    expect(kinds).toEqual(['faces', 'loudness', 'quality', 'scenes', 'silence', 'vision']);
    expect(va.analysis.find((x: { kind: string }) => x.kind === 'vision').source).toBe('unavailable');
    const sil = va.analysis.find((x: { kind: string }) => x.kind === 'silence').data.silences as { start: number; end: number }[];
    expect(sil.some((s) => s.start < 4.3 && s.end > 5.7)).toBe(true);
    expect((await call('GET', `/api/assets/${video.id}/file?variant=thumb`)).status).toBe(200);
    const ranged = await A.app.inject({ method: 'GET', url: `/api/assets/${video.id}/file`, headers: { cookie, range: 'bytes=0-99' } });
    expect(ranged.statusCode).toBe(206);

    // Transcription without a provider fails honestly.
    const tj = (await call('POST', `/api/assets/${clean.id}/transcribe`)).body;
    await A.worker!.drain();
    const jobs = (await call('GET', `/api/projects/${p.id}/jobs`)).body as { id: string; status: string; error: string }[];
    expect(jobs.find((j) => j.id === tj.id)).toMatchObject({ status: 'failed' });
    expect(jobs.find((j) => j.id === tj.id)!.error).toMatch(/No transcription provider/);

    // Sync: recovers the 0.75 s offset.
    expect((await call('POST', `/api/projects/${p.id}/sync`, { videoAssetId: video.id, audioAssetId: clean.id, maxOffsetSec: 5 })).status).toBe(200);
    await A.worker!.drain();
    const [sync] = (await call('GET', `/api/projects/${p.id}/sync`)).body as { id: string; offset_ms: number; detail: { usable: boolean } }[];
    expect(Math.abs(sync!.offset_ms - 750)).toBeLessThanOrEqual(20);
    expect(sync!.detail.usable).toBe(true);
    expect((await call('PUT', `/api/projects/${p.id}/sync/${sync!.id}`, { offsetMs: sync!.offset_ms, approved: true })).status).toBe(200);

    // Manual transcript from the uploaded SRT, attached to the clean audio.
    expect((await call('PUT', `/api/assets/${clean.id}/transcript`, { subtitleAssetId: sub.id })).status).toBe(200);

    // Rough cut removes the 2 s pause; dialogue comes from the clean audio.
    const prop = await call('POST', `/api/projects/${p.id}/roughcut/propose`, { videoAssetId: video.id });
    expect(prop.status).toBe(200);
    expect(prop.body.usedCleanAudio).toBe(true);
    expect(prop.body.removedSeconds).toBeGreaterThan(1.2);
    const applied = await call('POST', `/api/projects/${p.id}/roughcut/apply`, { videoAssetId: video.id });
    expect(applied.status).toBe(200);
    expect(applied.body.cleanAudio).toBe(true);
    let tl = (await call('GET', `/api/projects/${p.id}/timeline`)).body as { revision: number; data: Timeline; duration: number };
    const v1 = tl.data.tracks.find((t) => t.kind === 'video')!.clips;
    const a1 = tl.data.tracks.find((t) => t.kind === 'dialogue')!.clips;
    expect(v1.length).toBeGreaterThanOrEqual(2);
    expect(a1.length).toBe(v1.length);
    expect(a1[0]!.sourceIn - v1[0]!.sourceIn).toBeCloseTo(sync!.offset_ms * 30 / 1000, -0.5);
    expect(tl.duration / 30).toBeLessThan(9);

    // Captions follow the edit.
    const caps = await call('POST', `/api/projects/${p.id}/captions/generate`, {});
    expect(caps.status).toBe(200);
    expect(caps.body.captions).toBeGreaterThanOrEqual(2);
    const srt = await call('GET', `/api/projects/${p.id}/captions.srt`);
    // Captions follow the cut: words that fell inside removed pauses are gone.
    expect(String(srt.body)).toMatch(/roast/);
    expect(String(srt.body)).not.toMatch(/coffee/);

    // B-roll ranked by transcript keywords vs the editor's description, then applied to the timeline.
    expect((await call('PATCH', `/api/assets/${broll.id}`, { description: 'Roasting beans in the drum, early morning', tags: ['coffee'] })).status).toBe(200);
    const br = await call('POST', `/api/projects/${p.id}/broll/propose`);
    expect(br.status).toBe(200);
    const sugg = (await call('GET', `/api/projects/${p.id}/suggestions?kind=broll`)).body as { id: string; payload: { assetId: string }; reason: string }[];
    expect(sugg[0]!.payload.assetId).toBe(broll.id);
    expect(sugg[0]!.reason).toMatch(/roast|morning/);
    await call('PATCH', `/api/suggestions/${sugg[0]!.id}`, { status: 'accepted' });
    expect((await call('POST', `/api/projects/${p.id}/broll/apply`)).body.placed).toBe(1);

    // Graphics + logo via the timeline API (as the editor UI does), with optimistic concurrency.
    tl = (await call('GET', `/api/projects/${p.id}/timeline`)).body;
    const g = tl.data.tracks.find((t) => t.kind === 'graphics')!;
    g.clips.push(makeClip({ type: 'text', template: 'lowerThird', text: 'Ana Ruiz — Head roaster', start: 15, duration: 60, animation: 'slideUp' }));
    const logo = assets.find((a) => a.name === 'logo')!;
    g.clips.push(makeClip({ type: 'media', assetId: logo.id, start: 0, duration: 15, transform: { x: 0.9, y: 0.1, scale: 0.15, opacity: 0.9 } }));
    const stale = await call('PUT', `/api/projects/${p.id}/timeline`, { baseRevision: tl.revision - 1, data: tl.data });
    expect(stale.status).toBe(409);
    expect((await call('PUT', `/api/projects/${p.id}/timeline`, { baseRevision: tl.revision, data: tl.data })).status).toBe(200);
    const versions = (await call('GET', `/api/projects/${p.id}/versions`)).body as { label: string }[];
    expect(versions.map((v) => v.label)).toContain('Before rough cut');

    // QC has no blocking errors; export renders and validates the real file.
    const qc = (await call('GET', `/api/projects/${p.id}/qc`)).body as { issues: { severity: string }[] };
    expect(qc.issues.filter((i) => i.severity === 'error')).toEqual([]);
    const ex = await call('POST', `/api/projects/${p.id}/exports`, { resolution: '720p', quality: 'draft' });
    expect(ex.status).toBe(200);
    await A.worker!.drain(300_000);
    const [exp] = (await call('GET', `/api/projects/${p.id}/exports`)).body as { id: string; status: string; error: string; qc: { checks: { id: string; ok: boolean; detail: string }[] }; probe: any }[];
    expect(exp!.error).toBeNull();
    expect(exp!.status).toBe('succeeded');
    expect(exp!.probe).toMatchObject({ width: 1280, height: 720, hasAudio: true });
    expect(exp!.probe.duration).toBeCloseTo(tl.duration / 30, 1);
    for (const c of exp!.qc.checks.filter((x) => ['decodable', 'duration', 'resolution', 'audio', 'black_frames'].includes(x.id))) expect(c, c.id).toMatchObject({ ok: true });

    // The same 16:9 cut delivered for Reels: retargeted to 9:16 at the same short side, and checked against the platform's length.
    expect((await call('POST', `/api/projects/${p.id}/exports`, { resolution: '720p', quality: 'draft', profile: 'reels' })).status).toBe(200);
    await A.worker!.drain(300_000);
    const [reels] = (await call('GET', `/api/projects/${p.id}/exports`)).body as typeof exp[]; // newest first
    expect(reels!.status, reels!.error).toBe('succeeded');
    expect(reels!.probe).toMatchObject({ width: 720, height: 1280, hasAudio: true });
    expect(reels!.qc.checks.find((c) => c.id === 'length')).toMatchObject({ ok: true });
    for (const c of reels!.qc.checks.filter((x) => ['decodable', 'duration', 'resolution', 'black_frames'].includes(x.id))) expect(c, c.id).toMatchObject({ ok: true });

    const dl = await A.app.inject({ method: 'GET', url: `/api/exports/${exp!.id}/file?download=1`, headers: { cookie } });
    expect(dl.statusCode).toBe(200);
    expect(String(dl.headers['content-disposition'])).toMatch(/attachment/);
    const out = path.join(dataDir, 'download.mp4');
    fs.writeFileSync(out, dl.rawPayload);
    const probe = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_streams', '-show_format', out]).toString());
    expect(probe.streams.map((s: { codec_name: string }) => s.codec_name).sort()).toEqual(['aac', 'h264']);

    // The lower third is actually drawn: the bottom-left region (left of any centred caption) at 1.5 s holds its white text, unlike the same region
    // without graphics (its brightest pixel, since a dark box with white text can average out to the b-roll's own level).
    const stats = (t: number) => Number(/YMAX=([\d.]+)/.exec(execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-ss', String(t), '-i', out, '-frames:v', '1',
      '-vf', 'crop=iw*0.2:ih*0.12:iw*0.05:ih*0.78,signalstats,metadata=print:key=lavfi.signalstats.YMAX:file=-', '-f', 'null', '-']).toString())?.[1]);
    const withGraphic = stats(1.5);
    const without = stats(3.5);
    // The two frames, for a look when this check fails (CI uploads e2e-artifacts on failure).
    const shots = process.env.E2E_ARTIFACT_DIR || path.join(process.cwd(), 'e2e-artifacts');
    fs.mkdirSync(shots, { recursive: true });
    for (const t of [1.5, 3.5]) execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-ss', String(t), '-i', out, '-frames:v', '1', path.join(shots, `pipeline-lower-third-${t}s.png`)]);
    console.log(`lower third region YMAX: ${withGraphic} with, ${without} without`);
    expect(Number.isFinite(withGraphic)).toBe(true);
    expect(Math.abs(withGraphic - without)).toBeGreaterThan(3);
  }, 600_000);
});
