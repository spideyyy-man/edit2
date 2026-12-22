import { execFile, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { startFakeS3, type FakeS3 } from './s3fake';

// The script a person's claude.ai task runs (own-Claude part 2). The bucket is the fake one; ffmpeg is real.

const SCRIPT = fileURLToPath(new URL('../../../cloud/render-job.mjs', import.meta.url));
const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';
const COPIED_WRONGLY = 'The ticket was copied wrongly. Copy it again exactly.';

let fake: FakeS3, base: string, tmp: string, source: Buffer;
let outside: http.Server, outsideUrl: string, outsideHits = 0;
let dirs: string[] = [];

beforeAll(async () => {
  fake = await startFakeS3('bucket');
  base = `${fake.url}/bucket/cloud/`;
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'edit2-script-test-'));
  const f = path.join(tmp, 'source.mp4');
  execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=teal:s=320x180:r=30:d=1', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', f]);
  source = fs.readFileSync(f);
  outside = http.createServer((_req, res) => { outsideHits++; res.writeHead(404); res.end(); });
  await new Promise<void>((r) => outside.listen(0, '127.0.0.1', r));
  outsideUrl = `http://127.0.0.1:${(outside.address() as AddressInfo).port}`;
}, 120_000);

afterAll(async () => {
  await fake?.close();
  outside?.close();
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

beforeEach(() => { outsideHits = 0; fake.objects.clear(); fake.gets.clear(); });

const read = (file: string) => { try { return fs.readFileSync(file, 'utf8'); } catch { return ''; } };
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(ok: () => boolean, ms = 20_000) {
  const end = Date.now() + ms;
  while (!ok()) { if (Date.now() > end) throw new Error('timed out waiting'); await sleep(50); }
}

// Stops any background render a test left running, also when the test failed.
afterEach(async () => {
  for (const dir of dirs) {
    const pid = Number(read(path.join(dir, 'pid')));
    if (pid && !read(path.join(dir, 'outcome')) && alive(pid)) {
      process.kill(pid);
      await until(() => !alive(pid));
    }
  }
  dirs = [];
});

function script(dir: string, args: string[], env: Record<string, string> = {}) {
  return new Promise<{ code: number; out: string }>((resolve) => {
    execFile(process.execPath, [SCRIPT, ...args], { timeout: 45_000, env: { ...process.env, EDIT2_JOB_DIR: dir, EDIT2_CHECK_MS: '200', ...env } },
      (err, stdout, stderr) => resolve({ code: err ? Number(err.code ?? 1) : 0, out: `${stdout}${stderr}`.trim() }));
  });
}

const ticketFor = (url: string) => `${Buffer.from(url).toString('base64url')}.${crypto.createHash('sha256').update(url).digest('hex').slice(0, 8)}`;

const RENDER = ['-hide_banner', '-nostdin', '-y', '-protocol_whitelist', 'file', '-i', 'in-0.MP4', '-filter_complex_script', 'graph.txt', '-map', '[v]',
  '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', 'out.mp4'];
// `-re` reads at playing speed: two minutes of work for almost no CPU.
const LONG = ['-hide_banner', '-nostdin', '-y', '-re', '-f', 'lavfi', '-i', 'color=s=320x180:r=30:d=120', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', 'out.mp4'];

/** Puts one render in the bucket, as EDIT2 does. */
function job(o: { args?: string[]; names?: string[]; files?: { name: string; url: string }[]; links?: Partial<Record<string, string>> } = {}) {
  const id = crypto.randomBytes(4).toString('hex');
  const key = (k: string) => `cloud/${id}/${k}`;
  const link = (k: string) => `${base}${id}/${k}`;
  const content: Record<string, Buffer> = { 'in-0.MP4': source, 'graph.txt': Buffer.from('[0:v]null[v]'), 'fonts/A.ttf': Buffer.from('font') };
  const files = o.files ?? (o.names ?? Object.keys(content)).map((name, i) => {
    fake.objects.set(key(String(i)), content[name] ?? Buffer.from('x'));
    return { name, url: link(String(i)) };
  });
  const manifest = { v: 1, files, args: o.args ?? RENDER, started: link('started'), out: link('out'), result: link('result'), ...o.links };
  fake.objects.set(key('manifest'), Buffer.from(JSON.stringify(manifest)));
  const dir = fs.mkdtempSync(path.join(tmp, 'job-'));
  dirs.push(dir);
  return {
    dir, key, url: link('manifest'), ticket: ticketFor(link('manifest')),
    result: () => JSON.parse(fake.objects.get(key('result'))!.toString()) as { ok: boolean; code: number | null; log: string },
  };
}

/** `start`, then `wait` until the background render ends. */
async function render(j: ReturnType<typeof job>) {
  const started = await script(j.dir, ['start', base, j.ticket]);
  expect(started.code, started.out).toBe(0);
  return script(j.dir, ['wait']);
}

describe('cloud/render-job.mjs', () => {
  it('renders and reports', async () => {
    const j = job();
    const w = await render(j);
    expect(w).toEqual({ code: 0, out: 'DONE' });
    expect(fake.objects.has(j.key('started'))).toBe(true);
    const film = path.join(j.dir, 'got.mp4');
    fs.writeFileSync(film, fake.objects.get(j.key('out'))!);
    const probe = execFileSync(process.env.FFPROBE_PATH || 'ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type,width', '-of', 'csv=p=0', film]).toString();
    expect(probe.trim()).toBe('video,320');
    expect(j.result()).toMatchObject({ ok: true, code: 0 });
    expect(fs.existsSync(path.join(j.dir, 'job'))).toBe(false); // the media does not stay on the machine
  });

  it('reports a failed ffmpeg', async () => {
    const j = job({ args: ['-hide_banner', '-i', 'nope.mp4', 'out.mp4'] });
    const w = await render(j);
    expect(w.code).toBe(1);
    expect(w.out).toMatch(/^FAILED: ffmpeg/);
    expect(j.result().ok).toBe(false);
    expect(j.result().code).not.toBe(0);
    expect(j.result().log).toContain('nope.mp4');
    expect(j.result().log.length).toBeLessThanOrEqual(2000);
    expect(fake.objects.has(j.key('out'))).toBe(false);
  });

  it('refuses a ticket copied wrongly', async () => {
    const dir = fs.mkdtempSync(path.join(tmp, 'job-'));
    const good = ticketFor(`${outsideUrl}/cloud/x/manifest`);
    const bad = good.slice(0, 10) + (good[10] === 'A' ? 'B' : 'A') + good.slice(11);
    for (const ticket of [bad, good.slice(0, -1), `${good} x`, 'nonsense']) {
      expect(await script(dir, ['start', `${outsideUrl}/cloud/`, ticket])).toEqual({ code: 2, out: COPIED_WRONGLY });
    }
    expect(outsideHits).toBe(0);
  });

  it('refuses a file list outside the bucket', async () => {
    fake.objects.set('private', Buffer.from('{}'));
    const dir = fs.mkdtempSync(path.join(tmp, 'job-'));
    for (const url of [`${outsideUrl}/bucket/cloud/x/manifest`, `${base}../private`, `${base}%2e%2e/private`]) {
      const r = await script(dir, ['start', base, ticketFor(url)]);
      expect(r.code, r.out).toBe(2);
      expect(r.out).not.toContain(url);
    }
    expect(outsideHits).toBe(0);
    expect(fake.gets.size).toBe(0);
  });

  it('refuses file and upload links outside the bucket', async () => {
    const bad = `${outsideUrl}/bucket/cloud/x`;
    for (const o of [{ files: [{ name: 'a.txt', url: bad }] }, { links: { started: bad } }, { links: { out: bad } }, { links: { result: bad } }]) {
      const j = job(o);
      const w = await render(j);
      expect(w.out).toMatch(/^FAILED: .*outside the bucket/);
      expect(w.out).not.toContain(outsideUrl);
      expect(fake.objects.has(j.key('out'))).toBe(false);
    }
    expect(outsideHits).toBe(0);
  });

  it('refuses unsafe names', async () => {
    for (const name of ['../x', '/etc/x', 'a/b/c', 'fonts/../x', '.hidden', 'a\\b']) {
      const j = job({ names: [name] });
      const w = await render(j);
      expect(w.out, name).toMatch(/^FAILED: .*file name/);
      expect(j.result().ok).toBe(false);
      expect(fake.gets.get(j.key('0')), name).toBeUndefined();
    }
  });

  it('names the file, not the address, when a download fails', async () => {
    const j = job({ files: [{ name: 'in-0.MP4', url: `${base}gone/0` }] });
    const w = await render(j);
    expect(w.out).toBe('FAILED: Could not download in-0.MP4 (HTTP 404)');
    expect(j.result()).toEqual({ ok: false, code: null, log: 'Could not download in-0.MP4 (HTTP 404)' });
  });

  it('stops when the job is cancelled', async () => {
    const j = job({ args: LONG });
    expect((await script(j.dir, ['start', base, j.ticket])).code).toBe(0);
    await until(() => fs.existsSync(path.join(j.dir, 'job', 'out.mp4'))); // ffmpeg is rendering
    expect(await script(j.dir, ['wait'], { EDIT2_WAIT_MS: '100' })).toEqual({ code: 0, out: 'RUNNING' });
    const pid = read(path.join(j.dir, 'pid'));
    expect((await script(j.dir, ['start', base, j.ticket])).out).toMatch(/already running/);
    expect(read(path.join(j.dir, 'pid'))).toBe(pid);

    fake.objects.delete(j.key('manifest'));
    const w = await script(j.dir, ['wait'], { EDIT2_WAIT_MS: '15000' });
    expect(w.out).toMatch(/^FAILED: .*cancelled/); // written only after ffmpeg has exited
    expect(fake.objects.has(j.key('out'))).toBe(false);
    expect(fake.objects.has(j.key('result'))).toBe(false);
    await until(() => !alive(Number(pid)));
  });

  it('notices a render that died without a result', async () => {
    const dir = fs.mkdtempSync(path.join(tmp, 'job-'));
    expect(await script(dir, ['wait'])).toEqual({ code: 1, out: 'FAILED: no render was started' });
    const gone = await new Promise<number>((r) => { const c = execFile(process.execPath, ['-e', ''], () => r(c.pid!)); });
    fs.writeFileSync(path.join(dir, 'pid'), String(gone));
    expect(await script(dir, ['wait'])).toEqual({ code: 1, out: 'FAILED: the render stopped without a result' });
  });
});
