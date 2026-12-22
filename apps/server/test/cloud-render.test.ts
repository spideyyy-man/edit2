import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { emptyTimeline, makeClip, TimelineSchema } from '@cutroom/shared';
import { session, testApp } from './helpers';
import type { App } from '../src/app';
import { ingestGenerated } from '../src/ai/production/compose';
import { enqueue } from '../src/jobs';
import { ffmpeg, filterScriptArgs, run } from '../src/media/ffmpeg';
import { cloudStatus, github } from '../src/render/cloud';

// Cloud rendering (spec 2026-12-19 §3). GitHub is a stand-in here: its "runner" does what cloud/render.yml does, with the real ffmpeg.

const REPO = 'someone/edit2-renders';
let A: App, cleanup: () => Promise<void>;
let call: Awaited<ReturnType<typeof session>>['call'];
let cloud: string;
const real = { ...github };
const asked: string[][] = [];
let isPrivate = true, outcome = 'success', uploads: string[] = [], releases: string[] = [], title = '', deleteFails = false;

beforeAll(async () => {
  const t = await testApp();
  A = t.A; cleanup = t.cleanup;
  ({ call } = await session(A, 'cloud@example.com'));
  github.pollMs = 10;
  github.run = async (args) => {
    asked.push(args);
    const [a, b] = args;
    if (a === 'repo') return JSON.stringify({ isPrivate });
    if (a === 'release' && b === 'list') return JSON.stringify(releases.map((tagName) => ({ tagName })));
    if (a === 'release' && b === 'create') { releases.push(args[2]!); cloud = fs.mkdtempSync(path.join(A.ctx.cfg.tmpDir, 'runner-')); return ''; }
    if (a === 'release' && b === 'upload') {
      const files = args.slice(3, args.indexOf('-R'));
      uploads = files.map((f) => path.basename(f));
      fs.mkdirSync(path.join(cloud, 'fonts'));
      for (const f of files) fs.copyFileSync(f, path.join(cloud, path.basename(f).startsWith('font-') ? 'fonts' : '.', path.basename(f)));
      return '';
    }
    if (a === 'release' && b === 'download') { const to = args[args.indexOf('-D') + 1]!; fs.mkdirSync(to, { recursive: true }); fs.copyFileSync(path.join(cloud, 'out.mp4'), path.join(to, 'out.mp4')); return ''; }
    if (a === 'release' && b === 'delete') { if (deleteFails) throw new Error('GitHub: HTTP 502'); releases = releases.filter((r) => r !== args[2]); return ''; }
    if (a === 'workflow') {
      title = args.at(-1)!.replace('tag=', '');
      if (outcome !== 'success') return '';
      // The runner's ffmpeg is 6; version 7 and later take the graph file under another name.
      const line = (JSON.parse(fs.readFileSync(path.join(cloud, 'args.json'), 'utf8')) as string[]);
      const at = line.indexOf('-filter_complex_script');
      line.splice(at, 2, ...await filterScriptArgs(A.ctx.cfg, line[at + 1]!));
      const r = await run(A.ctx.cfg.ffmpeg, line, { cwd: cloud, timeoutMs: 120_000 });
      expect(r.code, r.stderr.slice(-800)).toBe(0);
      return '';
    }
    if (a === 'run' && b === 'list') return JSON.stringify([{ databaseId: 1, displayTitle: 'another', status: 'completed', conclusion: 'failure' }, { databaseId: 7, displayTitle: title, status: 'completed', conclusion: outcome }]);
    if (a === 'run' && b === 'view') return 'render\tRender\tNo space left on device';
    throw new Error(`Unexpected: gh ${args.join(' ')}`);
  };
}, 120_000);
afterAll(async () => { Object.assign(github, real); await cleanup(); });
beforeEach(() => { asked.length = 0; isPrivate = true; outcome = 'success'; uploads = []; releases = []; deleteFails = false; A.ctx.cfg.cloudRenderRepo = REPO; });

/** One picture clip with a title and a tone, plus a file in the project the film does not use. */
async function exportInCloud() {
  const projectId = (await call('POST', '/api/projects', { name: 'Cloud film', settings: { aspect: '16:9', resolution: '720p', fps: 30 } })).body.id as string;
  const make = async (name: string, color: string) => {
    const f = path.join(A.ctx.cfg.tmpDir, `${crypto.randomBytes(3).toString('hex')}-${name}`);
    await ffmpeg(A.ctx.cfg, ['-f', 'lavfi', '-i', `color=c=${color}:s=320x180:r=30:d=2`, '-f', 'lavfi', '-i', 'sine=f=300:d=2', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', f], { timeoutMs: 60_000 });
    return (await ingestGenerated(A.ctx, projectId, f, name, 'aroll')).assetId;
  };
  const used = await make('used.mp4', 'teal');
  await make('private.mp4', 'red');
  const empty = emptyTimeline(30, 1280, 720);
  const media = { type: 'media' as const, assetId: used, start: 0, duration: 60, sourceIn: 0 };
  const tl = TimelineSchema.parse({ ...empty, tracks: empty.tracks.map((t) => t.kind === 'video' || t.kind === 'dialogue' ? { ...t, clips: [makeClip(media)] }
    : t.kind === 'graphics' ? { ...t, clips: [makeClip({ type: 'text', start: 0, duration: 45, text: 'From the cloud' })] } : t) });
  const exportId = crypto.randomUUID();
  const settings = { resolution: '720p', quality: 'draft', audioBitrateKbps: 128, burnCaptions: true, preview: false, where: 'cloud' };
  await A.ctx.db.query('INSERT INTO exports(id, project_id, settings, timeline_revision) VALUES ($1,$2,$3,1)', [exportId, projectId, JSON.stringify(settings)]);
  const job = await enqueue(A.ctx, 'render', { projectId, payload: { exportId, settings, timeline: tl }, maxAttempts: 1 });
  await A.ctx.db.query('UPDATE exports SET job_id=$2 WHERE id=$1', [exportId, job.id]);
  await A.worker!.drain(240_000);
  return (await A.ctx.db.query<any>('SELECT status, error, storage_key, probe, qc FROM exports WHERE id=$1', [exportId]))[0]!;
}

describe('cloud rendering', () => {
  it('is offered only with a private repository that can be reached', async () => {
    const status = (repo: string) => cloudStatus({ ...A.ctx.cfg, cloudRenderRepo: repo });
    expect(await status('')).toMatchObject({ ready: false, reason: expect.stringContaining('not set up') });
    expect(await status('--web')).toMatchObject({ ready: false, reason: expect.stringContaining('owner/name') });
    expect(asked).toEqual([]); // neither reached GitHub
    expect(await status(REPO)).toEqual({ ready: true, repo: REPO, reason: '' });
    isPrivate = false;
    expect(await status(REPO)).toMatchObject({ ready: false, reason: expect.stringContaining('is public') });
    expect((await call('PUT', '/api/settings', { settings: { cloudRenderRepo: REPO } })).body.error).toMatch(/is public/);
    isPrivate = true;
    expect((await call('PUT', '/api/settings', { settings: { cloudRenderRepo: REPO } })).body.settings.cloudRenderRepo).toEqual({ value: REPO, source: 'app' });
    expect((await call('GET', '/api/cloud-render')).body).toEqual({ ready: true, via: 'github', reason: '' });
  });

  it('sends only what the film uses, checks what comes back and leaves nothing there', async () => {
    releases = [`edit2-render-${Date.now() - 7 * 3600_000}-old`, `edit2-render-${Date.now() - 60_000}-busy`, 'v1.0'];
    const e = await exportInCloud();
    expect(e.error).toBeNull();
    expect(e.status).toBe('succeeded');
    expect([e.probe.width, e.probe.height, Math.round(e.probe.duration)]).toEqual([1280, 720, 2]);
    expect(e.qc.checks.find((c: any) => c.id === 'black_frames').ok).toBe(true);
    expect(fs.existsSync(A.ctx.storage.pathFor(e.storage_key))).toBe(true);
    expect(uploads.filter((f) => !f.startsWith('font-')).map((f) => f.replace(/^in-\d+\.\w+$/, 'media')).sort()).toEqual(['args.json', 'graph.txt', 'media', 'overlay.ass']); // one media file: not private.mp4
    expect(uploads.some((f) => f.startsWith('font-'))).toBe(true);
    const sent = fs.readFileSync(path.join(cloud, 'args.json'), 'utf8') + fs.readFileSync(path.join(cloud, 'graph.txt'), 'utf8');
    expect(sent).not.toContain(path.basename(A.ctx.cfg.dataDir)); // no path of this computer
    expect(releases).toEqual([expect.stringContaining('-busy'), 'v1.0']); // this render's files and an old crash's are gone, others stay
  }, 300_000);

  it('reports a cloud failure, cleans up, and does not quietly render here instead', async () => {
    outcome = 'failure';
    const e = await exportInCloud();
    expect(e.status).toBe('failed');
    expect(e.error).toMatch(/cloud render ended as "failure".*No space left/);
    expect(e.storage_key).toBeNull();
    expect(releases).toEqual([]);
  }, 300_000);

  it('sends nothing once the repository has become public', async () => {
    isPrivate = false;
    const e = await exportInCloud();
    expect(e).toMatchObject({ status: 'failed', error: expect.stringContaining('is public') });
    expect(asked.map((a) => a[0])).toEqual(['repo']);
  }, 300_000);

  it('says so when the files could not be deleted', async () => {
    deleteFails = true;
    const e = await exportInCloud();
    expect(e.status).toBe('succeeded');
    expect(e.qc.warnings.join(' ')).toMatch(/could not be deleted from someone\/edit2-renders/);
  }, 300_000);
});
