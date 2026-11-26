import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { session, testApp } from './helpers';

// Opt-in (writes ~3.5 GB temporarily): `npm run test:large`, or LARGE_UPLOAD=1 with vitest.
const execFileAsync = promisify(execFile);
const enabled =process.env.LARGE_UPLOAD === '1' || process.env.npm_lifecycle_event === 'test:large';
const file = path.join(os.tmpdir(), 'cutroom-fixtures', 'large-1.1gb.wav');
const SIZE_MIN = 1.05 * 1024 ** 3;

let t: Awaited<ReturnType<typeof testApp>>;
let base = '';
beforeAll(async () => {
  if (!enabled) return;
  if (!fs.existsSync(file) || fs.statSync(file).size < SIZE_MIN)
    execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'anoisesrc=d=5900:c=pink:r=48000:a=0.05', '-ac', '2', '-c:a', 'pcm_s16le', file], { timeout: 600_000 });
  t = await testApp({ maxUploadBytes: 4 * 1024 ** 3 });
  await t.A.app.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(t.A.app.server.address() as AddressInfo).port}`;
}, 900_000);
afterAll(async () => { await t?.cleanup(); });

const sha = (p: string) => new Promise<string>((res, rej) => {
  const h = crypto.createHash('sha256');
  fs.createReadStream(p).on('data', (c) => h.update(c)).on('end', () => res(h.digest('hex'))).on('error', rej);
});

describe.skipIf(!enabled)('uploads over 1 GB', () => {
  it('streams a 1.1 GB file through resumable and multipart uploads with bounded memory, then processes it', async () => {
    const size = fs.statSync(file).size;
    expect(size).toBeGreaterThan(SIZE_MIN);
    const { cookie, call } = await session(t.A, 'large@example.com');
    const H = { cookie, 'x-requested-with': 'cutroom' };
    const p1 = (await call('POST', '/api/projects', { name: 'Large resumable' })).body;
    const p2 = (await call('POST', '/api/projects', { name: 'Large multipart' })).body;
    const rss0 = process.memoryUsage().rss;
    let rssMax = rss0;
    const sample = setInterval(() => { rssMax = Math.max(rssMax, process.memoryUsage().rss); }, 200);
    try {
      // resumable, 32 MB chunks over real HTTP
      let t0 = Date.now();
      const s = await (await fetch(`${base}/api/projects/${p1.id}/uploads`, { method: 'POST', headers: { ...H, 'content-type': 'application/json' }, body: JSON.stringify({ name: 'large.wav', size }) })).json();
      const chunk = 32 * 1024 * 1024;
      const buf = Buffer.alloc(chunk);
      const fd = fs.openSync(file, 'r');
      for (let off = 0; off < size; off += chunk) {
        const n = fs.readSync(fd, buf, 0, Math.min(chunk, size - off), off);
        const r = await fetch(`${base}/api/uploads/${s.id}?offset=${off}`, { method: 'PUT', headers: { ...H, 'content-type': 'application/octet-stream' }, body: buf.subarray(0, n) });
        expect(r.status).toBe(200);
      }
      fs.closeSync(fd);
      const done = await fetch(`${base}/api/uploads/${s.id}/complete`, { method: 'POST', headers: H });
      const body = await done.json();
      expect(done.status, JSON.stringify(body)).toBe(201);
      const resumableSec = (Date.now() - t0) / 1000;

      // multipart in one request (curl streams the file from disk). Async: the server runs in this process.
      t0 = Date.now();
      const out = (await execFileAsync('curl', ['-s', '-w', '\n%{http_code}', '-H', `cookie: ${cookie}`, '-H', 'x-requested-with: cutroom', '-F', `file=@${file}`, `${base}/api/projects/${p2.id}/assets`], { maxBuffer: 10 * 1024 * 1024 })).stdout;
      const [json, code] = [out.slice(0, out.lastIndexOf('\n')), out.slice(out.lastIndexOf('\n') + 1)];
      expect(code, json).toBe('201');
      const multipartSec = (Date.now() - t0) / 1000;
      clearInterval(sample);

      // stored byte-for-byte
      const source = await sha(file);
      for (const id of [body.result.id, JSON.parse(json).results[0].id]) {
        const [row] = await t.A.ctx.db.query<{ storage_key: string; sha256: string; size: number }>('SELECT storage_key, sha256, size FROM assets WHERE id=$1', [id]);
        expect(row!.size).toBe(size);
        expect(row!.sha256).toBe(source);
        expect(await sha(t.A.ctx.storage.pathFor(row!.storage_key))).toBe(source);
      }
      const growthMb = (rssMax - rss0) / 1048576;
      console.log(`1.1 GB upload: resumable ${resumableSec.toFixed(1)} s, multipart ${multipartSec.toFixed(1)} s, peak RSS growth ${growthMb.toFixed(0)} MB`);
      expect(growthMb).toBeLessThan(400); // streamed to disk, never buffered whole

      // processing a 98-minute file: probe, waveform, silence and loudness analysis
      await t.A.worker!.drain(1_500_000);
      const a = (await call('GET', `/api/assets/${body.result.id}`)).body;
      expect(a.status).toBe('ready');
      expect(a.metadata.duration).toBeCloseTo(5900, -1);
      expect(a.analysis.map((r: { kind: string }) => r.kind).sort()).toEqual(['loudness', 'silence']);
    } finally {
      clearInterval(sample);
    }
  }, 1_800_000);
});
