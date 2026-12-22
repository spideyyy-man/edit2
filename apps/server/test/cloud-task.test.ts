import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { emptyTimeline, makeClip, TimelineSchema, type Timeline } from '@cutroom/shared';
import { session, testApp } from './helpers';
import { startFakeS3, type FakeS3 } from './s3fake';
import type { App } from '../src/app';
import { ingestGenerated } from '../src/ai/production/compose';
import { setupFor } from '../src/claude/cloudTasks';
import { enqueue } from '../src/jobs';
import { ffmpeg } from '../src/media/ffmpeg';
import { cloudRoute, github } from '../src/render/cloud';
import { renderInTask, trigger } from '../src/render/cloudTask';
import type { Storage } from '../src/storage';

// Rendering on a person's claude.ai task (own-Claude part 2). The bucket and the trigger are stand-ins; the "cloud" runs
// the real cloud/render-job.mjs with the real ffmpeg.

const SCRIPT = fileURLToPath(new URL('../../../cloud/render-job.mjs', import.meta.url));
const TASK = { url: 'https://api.anthropic.com/v1/claude_code/routines/trig_test/fire', token: 'sk-ant-oat01-SECRET1234' };
const SESSION = 'https://claude.ai/code/session_test';

let fake: FakeS3, A: App, cleanup: () => Promise<void>, base: string;
let me: string, mate: string, projectId: string, tl: Timeline;
let call: Awaited<ReturnType<typeof session>>['call'];
const realTrigger = { ...trigger }, realGithub = { ...github };
let requests: { url: string; init: RequestInit }[] = [];
let dirs: string[] = [];
let cloud: (ticket: string) => Promise<Response>;

const read = (file: string) => { try { return fs.readFileSync(file, 'utf8'); } catch { return ''; } };
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(ok: () => boolean, ms = 60_000) {
  const end = Date.now() + ms;
  while (!ok()) { if (Date.now() > end) throw new Error('timed out waiting'); await sleep(50); }
}

const accepted = () => new Response(JSON.stringify({ claude_code_session_id: 's1', claude_code_session_url: SESSION }), { status: 200 });
const prefix = () => [...fake.objects.keys()].find((k) => k.endsWith('/manifest'))!.slice(0, -'manifest'.length);
const manifest = () => JSON.parse(fake.objects.get(`${prefix()}manifest`)!.toString()) as { files: { name: string; url: string }[]; args: string[] };

/** What the task does with a ticket: the fixed script, in a folder of its own. */
async function runTask(ticket: string): Promise<Response> {
  const dir = fs.mkdtempSync(path.join(A.ctx.cfg.tmpDir, 'task-'));
  dirs.push(dir);
  await new Promise<void>((resolve, reject) => {
    execFile(process.execPath, [SCRIPT, 'start', base, ticket], { timeout: 45_000, env: { ...process.env, EDIT2_JOB_DIR: dir, EDIT2_CHECK_MS: '200', FFMPEG_PATH: A.ctx.cfg.ffmpeg } },
      (err, stdout, stderr) => err ? reject(new Error(`${stdout}${stderr}`)) : resolve());
  });
  return accepted();
}

beforeAll(async () => {
  fake = await startFakeS3('bucket');
  const t = await testApp({ s3: { bucket: 'bucket', region: 'us-east-1', endpoint: fake.url, forcePathStyle: true, accessKeyId: 'test', secretAccessKey: 'test' } });
  A = t.A; cleanup = t.cleanup;
  ({ call, id: me } = await session(A, 'task@example.com'));
  ({ id: mate } = await session(A, 'mate@example.com'));
  const saved = await call('PUT', '/api/me/cloud-task', TASK);
  expect(saved.status, JSON.stringify(saved.body)).toBe(200);
  // The fixed start of the links, exactly as the person's saved prompt has it.
  base = /start '([^']+)'/.exec((await setupFor(A.ctx.cfg))!.prompt)![1]!;

  projectId = (await call('POST', '/api/projects', { name: 'Task film', settings: { aspect: '16:9', resolution: '720p', fps: 30 } })).body.id as string;
  const source = path.join(A.ctx.cfg.tmpDir, 'source.mp4');
  await ffmpeg(A.ctx.cfg, ['-f', 'lavfi', '-i', 'color=c=teal:s=320x180:r=30:d=2', '-f', 'lavfi', '-i', 'sine=f=300:d=2', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', source], { timeoutMs: 60_000 });
  const used = (await ingestGenerated(A.ctx, projectId, source, 'used.mp4', 'aroll')).assetId;
  const empty = emptyTimeline(30, 1280, 720);
  const media = { type: 'media' as const, assetId: used, start: 0, duration: 60, sourceIn: 0 };
  tl = TimelineSchema.parse({ ...empty, tracks: empty.tracks.map((x) => x.kind === 'video' || x.kind === 'dialogue' ? { ...x, clips: [makeClip(media)] }
    : x.kind === 'graphics' ? { ...x, clips: [makeClip({ type: 'text', start: 0, duration: 45, text: 'From your task' })] } : x) });

  trigger.fetch = async (url, init) => {
    requests.push({ url, init });
    return cloud((JSON.parse(String(init.body)) as { text: string }).text);
  };
}, 120_000);

afterAll(async () => {
  Object.assign(trigger, realTrigger);
  Object.assign(github, realGithub);
  await cleanup?.();
  await fake?.close();
});

beforeEach(() => {
  Object.assign(trigger, { pollMs: 100, startMs: 60_000, maxBytes: realTrigger.maxBytes });
  requests = [];
  cloud = runTask;
  fake.objects.clear();
});

// A script left running sees its file list gone and stops ffmpeg itself; killing only the script would orphan ffmpeg.
afterEach(async () => {
  fake.objects.clear();
  for (const dir of dirs) {
    const pid = Number(read(path.join(dir, 'pid')));
    if (!pid) continue;
    await until(() => !!read(path.join(dir, 'outcome')) || !alive(pid), 15_000).catch(() => process.kill(pid));
  }
  dirs = [];
});

async function startExport(userId = me) {
  const exportId = crypto.randomUUID();
  const settings = { resolution: '720p', quality: 'draft', audioBitrateKbps: 128, burnCaptions: true, preview: false, where: 'cloud' };
  await A.ctx.db.query('INSERT INTO exports(id, project_id, settings, timeline_revision) VALUES ($1,$2,$3,1)', [exportId, projectId, JSON.stringify(settings)]);
  const job = await enqueue(A.ctx, 'render', { projectId, userId, payload: { exportId, settings, timeline: tl }, maxAttempts: 2 });
  await A.ctx.db.query('UPDATE exports SET job_id=$2 WHERE id=$1', [exportId, job.id]);
  return { exportId, jobId: job.id };
}

async function finish({ exportId, jobId }: { exportId: string; jobId: string }) {
  await A.worker!.drain(240_000);
  const [e] = await A.ctx.db.query<any>('SELECT status, error, storage_key, probe FROM exports WHERE id=$1', [exportId]);
  const events = await A.ctx.db.query<{ message: string }>('SELECT message FROM job_events WHERE job_id=$1 ORDER BY id', [jobId]);
  return { ...e!, log: events.map((x) => x.message).join('\n') };
}

const exportOnTask = async (userId?: string) => finish(await startExport(userId));

describe('rendering on the person\'s claude.ai task', () => {
  it('renders a film on the person\'s task', async () => {
    expect((await call('GET', '/api/cloud-render')).body).toEqual({ ready: true, via: 'task', reason: '' });
    const e = await exportOnTask();
    expect(e.error).toBeNull();
    expect(e.status).toBe('succeeded');
    expect([e.probe.width, e.probe.height, Math.round(e.probe.duration)]).toEqual([1280, 720, 2]);
    expect(fs.existsSync(A.ctx.storage.pathFor(e.storage_key))).toBe(true);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url).toBe(TASK.url);
    expect(requests[0]!.init.method).toBe('POST');
    expect(requests[0]!.init.headers).toEqual({ authorization: `Bearer ${TASK.token}`, 'anthropic-version': '2026-10-21', 'content-type': 'application/json' });
    expect(requests[0]!.init.signal).toBeInstanceOf(AbortSignal);
    const body = JSON.parse(String(requests[0]!.init.body));
    expect(Object.keys(body)).toEqual(['text']);
    expect(body.text).toMatch(/^[\w-]+\.[0-9a-f]{8}$/);
    expect(e.log.split(SESSION)).toHaveLength(2); // logged once
    expect([...fake.objects.keys()]).toEqual([]);
  }, 300_000);

  it('never sends a start twice', async () => {
    cloud = async (ticket) => { await runTask(ticket); throw new DOMException('The operation timed out', 'TimeoutError'); };
    const e = await exportOnTask();
    expect(e.error).toBeNull();
    expect(e.status).toBe('succeeded');
    expect(requests).toHaveLength(1);
  }, 300_000);

  it('says what to fix when nothing starts', async () => {
    trigger.startMs = 50;
    cloud = async () => accepted();
    const e = await exportOnTask();
    expect(e.status).toBe('failed');
    expect(e.error).toContain('Allowed domains');
    expect(e.error).toContain(new URL(fake.url).host);
    expect(e.error).toContain(SESSION);
    expect(requests).toHaveLength(1);
    expect([...fake.objects.keys()]).toEqual([]);
  }, 120_000);

  it.each([
    [401, {}, 'The claude.ai task no longer accepts its token. Connect it again in Settings, under "Your Claude".'],
    [404, {}, 'The claude.ai task was not found'],
    [429, { 'retry-after': '1200' }, 'Try again in 20 minutes.'],
  ] as [number, Record<string, string>, string][])('explains a refusal: %i', async (status, headers, message) => {
    cloud = async () => new Response('{}', { status, headers });
    const e = await exportOnTask();
    expect(e.status).toBe('failed');
    expect(e.error).toContain(message);
    expect(requests).toHaveLength(1);
    expect([...fake.objects.keys()]).toEqual([]);
  }, 120_000);

  it('reports ffmpeg\'s failure and does not render here', async () => {
    cloud = async (ticket) => {
      const graph = manifest().files.find((f) => f.name === 'graph.txt')!;
      fake.objects.set(decodeURIComponent(new URL(graph.url).pathname).slice('/bucket/'.length), Buffer.from('nosuchfilter'));
      return runTask(ticket);
    };
    const e = await exportOnTask();
    expect(e.status).toBe('failed');
    expect(e.error).toMatch(/could not render the film.*nosuchfilter/i);
    expect(e.storage_key).toBeNull();
    expect(requests).toHaveLength(1);
    expect([...fake.objects.keys()]).toEqual([]);
  }, 300_000);

  it('treats the result\'s log as untrusted text', async () => {
    cloud = async () => {
      const log = `\u001b[31m${'x'.repeat(5000)}\r\nsee https://b.example/o?X-Amz-Signature=abc\u0007 \u202eEND`;
      fake.objects.set(`${prefix()}result`, Buffer.from(JSON.stringify({ ok: false, code: 1, log })));
      return accepted();
    };
    const e = await exportOnTask();
    expect(e.status).toBe('failed');
    expect(e.error).toContain('END');
    expect(e.error).not.toMatch(/[\p{Cc}\p{Cf}]|X-Amz-Signature/u);
    expect(e.error.length).toBeLessThan(500);
  }, 120_000);

  it.each([
    ['not JSON', 'not json'],
    ['the wrong shape', '{"ok":"yes"}'],
    ['too large', JSON.stringify({ ok: true, code: 0, log: 'x'.repeat(100_000) })],
  ])('fails on a result that is %s', async (_, result) => {
    cloud = async () => { fake.objects.set(`${prefix()}result`, Buffer.from(result)); return accepted(); };
    const e = await exportOnTask();
    expect(e).toMatchObject({ status: 'failed', error: expect.stringContaining('could not be read'), storage_key: null });
    expect(requests).toHaveLength(1);
  }, 120_000);

  it('cleans up after a cancel', async () => {
    cloud = async (ticket) => {
      // Two minutes of work for almost no CPU, so the cancel lands mid-render.
      const long = { ...manifest(), args: ['-hide_banner', '-nostdin', '-y', '-re', '-f', 'lavfi', '-i', 'color=s=320x180:r=30:d=120', '-c:v', 'libx264', '-preset', 'ultrafast', 'out.mp4'] };
      fake.objects.set(`${prefix()}manifest`, Buffer.from(JSON.stringify(long)));
      return runTask(ticket);
    };
    const j = await startExport();
    const done = finish(j);
    await until(() => !!dirs[0] && fs.existsSync(path.join(dirs[0], 'job', 'out.mp4')));
    expect((await call('POST', `/api/jobs/${j.jobId}/cancel`)).status).toBe(200);
    await done;
    expect([...fake.objects.keys()]).toEqual([]);
    await until(() => !!read(path.join(dirs[0]!, 'outcome')));
    expect(read(path.join(dirs[0]!, 'outcome'))).toMatch(/cancelled/);
    expect([...fake.objects.keys()]).toEqual([]);
  }, 300_000);

  it('uses nobody else\'s task', async () => {
    expect(await cloudRoute(A.ctx, mate)).toMatchObject({ ready: false, via: null, reason: expect.stringContaining('not set up') });
    const e = await exportOnTask(mate);
    expect(e).toMatchObject({ status: 'failed', error: expect.stringContaining('not set up') });
    expect(requests).toEqual([]);
    expect([...fake.objects.keys()]).toEqual([]);
    A.ctx.cfg.cloudRenderRepo = 'someone/edit2-renders';
    github.run = async () => JSON.stringify({ isPrivate: true });
    try {
      expect(await cloudRoute(A.ctx, mate)).toEqual({ ready: true, via: 'github', reason: '' });
      expect(await cloudRoute(A.ctx, null)).toEqual({ ready: true, via: 'github', reason: '' });
      expect(await cloudRoute(A.ctx, me)).toEqual({ ready: true, via: 'task', reason: '' });
    } finally {
      A.ctx.cfg.cloudRenderRepo = '';
      Object.assign(github, realGithub);
    }
  }, 120_000);

  it('refuses a project too big for the machine', async () => {
    trigger.maxBytes = 1000;
    const puts = vi.spyOn(fake.objects, 'set');
    try {
      const e = await exportOnTask();
      expect(e.status).toBe('failed');
      expect(e.error).toMatch(/12 GB.*on this computer/);
      expect(puts).not.toHaveBeenCalled();
      expect(requests).toEqual([]);
    } finally {
      puts.mockRestore();
    }
  }, 120_000);

  it('keeps secrets out of the log', async () => {
    trigger.startMs = 50;
    cloud = async () => { throw new Error(`socket closed after Bearer ${TASK.token}`); };
    const e = await exportOnTask();
    expect(e.status).toBe('failed');
    expect(e.log).toContain('no answer');
    const all = await A.ctx.db.query<{ message: string }>('SELECT message FROM job_events');
    const said = `${all.map((x) => x.message).join('\n')}\n${e.error}`;
    expect(said).not.toContain('sk-ant-');
    expect(said).not.toContain('X-Amz-');
  }, 120_000);

  it('does not render again when the film that comes back is broken, and says when the bucket kept the files', async () => {
    cloud = async () => {
      const p = prefix();
      fake.objects.set(`${p}started`, Buffer.alloc(0));
      fake.objects.set(`${p}out`, Buffer.from('not a film'));
      fake.objects.set(`${p}result`, Buffer.from(JSON.stringify({ ok: true, code: 0, log: '' })));
      return accepted();
    };
    fake.denyDeletes = true;
    try {
      const e = await exportOnTask();
      expect(e).toMatchObject({ status: 'failed', error: expect.stringContaining('The film from the cloud could not be checked') });
      expect(requests).toHaveLength(1); // the job may try twice, the person's plan is spent once
      expect(e.log).toMatch(/could not be deleted from the storage bucket.*AccessDenied/);
    } finally { fake.denyDeletes = false; }
  }, 120_000);

  it('gives up after six failed looks at the bucket, and says when files were left there', async () => {
    let looks = 0;
    const link = async (key: string) => `https://b.example/${key}?sig=1`;
    const bucket = {
      putFile: async () => {}, signedUrl: link, uploadUrl: link,
      exists: async () => { looks++; throw new Error('HTTP 500'); },
      remove: async () => { throw new Error('HTTP 502'); },
    } as unknown as Storage;
    cloud = async () => accepted();
    const logged: string[] = [];
    const jc = { signal: new AbortController().signal, job: { timeout_ms: 60_000 }, log: async (m: string) => { logged.push(m); }, progress: async () => {} };
    const pack = { files: [], args: [], warnings: [] as string[], sent: 0 };
    await expect(renderInTask(jc as any, TASK, bucket, pack, path.join(A.ctx.cfg.tmpDir, 'never.mp4'))).rejects.toThrow('HTTP 500');
    expect(looks).toBe(6);
    expect(pack.warnings.join(' ')).toMatch(/could not be deleted/);
    expect(logged.join('\n')).toContain('could not be deleted');
  });
});
