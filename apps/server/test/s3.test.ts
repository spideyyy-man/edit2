import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { makeClip, type Timeline } from '@cutroom/shared';
import { makeFixtures } from './fixtures';
import { multipart, resumableUpload, session, testApp } from './helpers';
import { startFakeS3, type FakeS3 } from './s3fake';

const fx = makeFixtures(path.join(os.tmpdir(), 'cutroom-fixtures'));
const big = path.join(os.tmpdir(), 'cutroom-fixtures', 'music-12mb.wav');
if (!fs.existsSync(big)) execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=220:duration=66', '-ac', '2', '-ar', '48000', big]);

let s3: FakeS3;
let t: Awaited<ReturnType<typeof testApp>>;
beforeAll(async () => {
  s3 = await startFakeS3('media');
  t = await testApp({
    storage: 's3', signedUrlTtlSec: 900,
    s3: { bucket: 'media', region: 'us-east-1', endpoint: s3.url, forcePathStyle: true, accessKeyId: 'test', secretAccessKey: 'test' },
  });
});
afterAll(async () => { await t?.cleanup(); await s3?.close(); });

describe('S3 storage adapter (against an in-memory S3-compatible server)', () => {
  it('stores originals and derived files in the bucket, serves media via signed URLs, re-downloads after cache loss, renders and deletes', async () => {
    const { call, cookie } = await session(t.A, 's3@example.com');
    const p = (await call('POST', '/api/projects', { name: 'S3', settings: { resolution: '720p' } })).body;
    const up = multipart([{ path: fx.video }]);
    const r = await t.A.app.inject({ method: 'POST', url: `/api/projects/${p.id}/assets`, payload: up.payload, headers: { ...up.headers, cookie } });
    expect(r.statusCode, r.body).toBe(201);
    const video = r.json().results[0];
    // >5 MB goes through S3 multipart upload
    const music = await resumableUpload(call, p.id, big, 4 * 1024 * 1024);
    expect(music.complete.status, JSON.stringify(music.complete.body)).toBe(201);
    await t.A.worker!.drain();

    const keys = [...s3.objects.keys()];
    const prefix = `projects/${p.id}/assets/${video.id}/`;
    expect(keys).toEqual(expect.arrayContaining([`${prefix}original.mov`, `${prefix}thumb.jpg`, `${prefix}waveform.json`]));
    expect(s3.objects.get(`${prefix}original.mov`)!.equals(fs.readFileSync(fx.video))).toBe(true);
    expect(s3.multipartCompleted).toBeGreaterThanOrEqual(1);
    expect(s3.objects.get(`projects/${p.id}/assets/${music.complete.body.result.id}/original.wav`)!.length).toBe(fs.statSync(big).size);

    // small files proxied; media redirected to an expiring signed URL
    const thumb = await t.A.app.inject({ method: 'GET', url: `/api/assets/${video.id}/file?variant=thumb`, headers: { cookie } });
    expect(thumb.statusCode).toBe(200);
    expect(thumb.headers['content-type']).toBe('image/jpeg');
    const orig = await t.A.app.inject({ method: 'GET', url: `/api/assets/${video.id}/file`, headers: { cookie } });
    expect(orig.statusCode).toBe(302);
    const loc = String(orig.headers.location);
    expect(loc.startsWith(s3.url)).toBe(true);
    expect(loc).toMatch(/X-Amz-Expires=900/);
    expect(loc).toMatch(/X-Amz-Signature=/);
    const ranged = await fetch(loc, { headers: { range: 'bytes=0-99' } });
    expect(ranged.status).toBe(206);
    expect((await ranged.arrayBuffer()).byteLength).toBe(100);
    // the CSP lets the player load media from the bucket origin
    expect(String(orig.headers['content-security-policy'])).toContain(`media-src 'self' blob: ${s3.url}`);

    // lose the local cache: rendering must fetch the original back from the bucket
    fs.rmSync(path.join(t.dataDir, 'storage', 'projects'), { recursive: true, force: true });
    const before = s3.gets.get(`${prefix}original.mov`) ?? 0;
    const tl = (await call('GET', `/api/projects/${p.id}/timeline`)).body as { revision: number; data: Timeline };
    tl.data.tracks.find((x) => x.kind === 'video')!.clips.push(makeClip({ type: 'media', assetId: video.id, start: 0, duration: 90 }));
    expect((await call('PUT', `/api/projects/${p.id}/timeline`, { baseRevision: tl.revision, data: tl.data })).status).toBe(200);
    expect((await call('POST', `/api/projects/${p.id}/exports`, { resolution: '720p', quality: 'draft' })).status).toBe(200);
    await t.A.worker!.drain(300_000);
    expect(s3.gets.get(`${prefix}original.mov`)).toBeGreaterThan(before);
    const [exp] = (await call('GET', `/api/projects/${p.id}/exports`)).body as { id: string; status: string; error: string | null }[];
    expect(exp!.error).toBeNull();
    expect(exp!.status).toBe('succeeded');
    expect(s3.objects.has(`projects/${p.id}/exports/${exp!.id}.mp4`)).toBe(true);
    const dl = await t.A.app.inject({ method: 'GET', url: `/api/exports/${exp!.id}/file?download=1`, headers: { cookie } });
    expect(dl.statusCode).toBe(302);
    const got = await fetch(String(dl.headers.location));
    expect(got.headers.get('content-disposition')).toMatch(/attachment; filename="S3.mp4"/);
    const out = path.join(t.dataDir, 'dl.mp4');
    fs.writeFileSync(out, Buffer.from(await got.arrayBuffer()));
    const dur = Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', out]).toString());
    expect(dur).toBeCloseTo(3, 1);

    // deleting an asset removes its objects from the bucket
    expect((await call('DELETE', `/api/assets/${video.id}`)).status).toBe(200);
    expect([...s3.objects.keys()].some((k) => k.startsWith(prefix))).toBe(false);
  }, 600_000);
});
