import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { makeClip, type Timeline } from '@cutroom/shared';
import { makeFixtures } from './fixtures';

// Real crash: the server process (with its inline worker and ffmpeg) is killed mid-render, then restarted on
// the same database. The job must be requeued and finish, and the session must survive the restart.

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const fx = makeFixtures(path.join(os.tmpdir(), 'cutroom-fixtures'));
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cutroom-crash-'));
const stopFile = path.join(dataDir, 'stop-request');
let child: ChildProcess | null = null;

const freePort = () => new Promise<number>((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => r(p)); }); });

function killTree(c: ChildProcess) {
  if (process.platform === 'win32') execFileSync('taskkill', ['/F', '/T', '/PID', String(c.pid)], { stdio: 'ignore' });
  else process.kill(-c.pid!, 'SIGKILL');
}

async function startServer(port: number) {
  const c = spawn(process.execPath, ['--import', 'tsx', 'apps/server/src/main.ts'], {
    cwd: root, detached: process.platform !== 'win32', stdio: 'ignore',
    env: { ...process.env, NODE_ENV: 'test', PORT: String(port), DATA_DIR: dataDir, EDIT2_STOP_FILE: stopFile, INLINE_WORKER: 'true', OPENAI_API_KEY: '', ANTHROPIC_API_KEY: '', WHISPER_PYTHON: '' },
  });
  for (let i = 0; i < 240; i++) {
    if (await fetch(`http://127.0.0.1:${port}/api/health`).then((r) => r.ok).catch(() => false)) return c;
    await new Promise((r) => setTimeout(r, 500));
  }
  killTree(c);
  throw new Error('server did not start');
}

afterAll(() => {
  try { if (child) killTree(child); } catch { /* already exited */ }
  fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
});

describe('worker crash recovery', () => {
  it('requeues a render interrupted by a hard kill and completes it after restart', async () => {
    const port = await freePort();
    const base = `http://127.0.0.1:${port}`;
    child = await startServer(port);
    const reg = await fetch(`${base}/api/auth/register`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-requested-with': 'cutroom' }, body: JSON.stringify({ email: 'crash@example.com', password: 'correct horse battery' }) });
    const cookie = String(reg.headers.get('set-cookie')).split(';')[0]!;
    const H = { cookie, 'x-requested-with': 'cutroom' };
    const json = async (method: string, url: string, body?: unknown) => {
      const r = await fetch(base + url, { method, headers: { ...H, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
      return { status: r.status, body: await r.json().catch(() => null) };
    };
    const p = (await json('POST', '/api/projects', { name: 'Crash', settings: { resolution: '720p' } })).body;
    const form = new FormData();
    form.append('file', new Blob([fs.readFileSync(fx.video)]), 'interview.mp4');
    const up = await (await fetch(`${base}/api/projects/${p.id}/assets`, { method: 'POST', headers: H, body: form })).json();
    const assetId = up.results[0].id as string;
    for (let i = 0; i < 120 && (await json('GET', `/api/assets/${assetId}`)).body.status !== 'ready'; i++) await new Promise((r) => setTimeout(r, 500));

    // A 2-minute sequence so the render is still running when we pull the plug.
    const tl = (await json('GET', `/api/projects/${p.id}/timeline`)).body as { revision: number; data: Timeline };
    tl.data.tracks.find((t) => t.kind === 'video')!.clips = Array.from({ length: 12 }, (_, i) => makeClip({ type: 'media', assetId, start: i * 300, duration: 300 }));
    expect((await json('PUT', `/api/projects/${p.id}/timeline`, { baseRevision: tl.revision, data: tl.data })).status).toBe(200);
    const { jobId, exportId } = (await json('POST', `/api/projects/${p.id}/exports`, { resolution: '720p', quality: 'standard' })).body;

    let progress = 0;
    for (let i = 0; i < 600 && progress < 0.03; i++) {
      const job = ((await json('GET', `/api/projects/${p.id}/jobs`)).body as { id: string; status: string; progress: number }[]).find((j) => j.id === jobId)!;
      expect(job.status).not.toBe('succeeded'); // the render must not finish before we kill it
      progress = job.status === 'running' ? job.progress : 0;
      await new Promise((r) => setTimeout(r, 200));
    }
    expect(progress).toBeGreaterThanOrEqual(0.03);
    killTree(child);
    expect(await fetch(`${base}/api/health`).then(() => true).catch(() => false)).toBe(false);

    // Restart on the same data; the old cookie must still work.
    child = await startServer(port);
    let exp: { status: string; error: string | null; probe: { duration: number } | null } | undefined;
    for (let i = 0; i < 1200; i++) {
      exp = ((await json('GET', `/api/projects/${p.id}/exports`)).body as ({ id: string } & NonNullable<typeof exp>)[]).find((e) => e.id === exportId);
      if (exp && (exp.status === 'succeeded' || exp.status === 'failed')) break;
      await new Promise((r) => setTimeout(r, 500));
    }
    expect(exp!.error).toBeNull();
    expect(exp!.status).toBe('succeeded');
    expect(exp!.probe!.duration).toBeCloseTo(120, 0);
    const job = ((await json('GET', `/api/projects/${p.id}/jobs`)).body as { id: string; attempts: number }[]).find((j) => j.id === jobId)!;
    expect(job.attempts).toBe(2);
    // The export row flips to succeeded before the job logs 'Succeeded' (temp cleanup runs between), so wait for the event.
    let events: { message: string }[] = [];
    for (let i = 0; i < 60 && !events.some((e) => e.message === 'Succeeded'); i++) {
      if (i) await new Promise((r) => setTimeout(r, 500));
      events = (await json('GET', `/api/jobs/${jobId}/events`)).body as { message: string }[];
    }
    expect(events.map((e) => e.message)).toEqual(expect.arrayContaining(['Started (attempt 1/2)', 'Started (attempt 2/2)', 'Succeeded']));
    killTree(child);
  }, 900_000);

  it('closes by itself when the launcher asks, and not for a request left from an earlier run', async () => {
    const port = await freePort();
    const c = child = await startServer(port);
    const gone = async (what: string) => {
      for (let i = 0; i < 80 && fs.existsSync(stopFile); i++) await new Promise((r) => setTimeout(r, 250));
      expect(fs.existsSync(stopFile), what).toBe(false);
    };
    fs.writeFileSync(stopFile, String(c.pid! + 1));
    await gone('the old request is removed');
    expect((await fetch(`http://127.0.0.1:${port}/api/health`)).ok).toBe(true);

    const exited = new Promise<number | null>((r) => c.once('exit', r));
    fs.writeFileSync(stopFile, String(c.pid));
    await gone('the server says it has closed');
    expect(await fetch(`http://127.0.0.1:${port}/api/health`).then(() => true).catch(() => false)).toBe(false);
    expect(await exited).toBe(0);
    child = null;
  }, 300_000);
});
