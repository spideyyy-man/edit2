import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { Timeline } from '@cutroom/shared';
import { FONTS_DIR } from '../ai/design';
import { bucketFor, CloudTasks } from '../claude/cloudTasks';
import type { Config } from '../config';
import type { Ctx } from '../http';
import { PermanentError, type JobContext } from '../jobs';
import { run, tail, type RunOpts } from '../media/ffmpeg';
import { renderInTask } from './cloudTask';
import { buildRenderPlan, type RenderAsset, type RenderOptions } from './plan';

/**
 * Cloud rendering (spec 2026-12-19 §3): the heavy ffmpeg pass runs somewhere else, on the person's own claude.ai task
 * (cloudTask.ts) or else on GitHub Actions in a private repository. This computer works out the whole command, so the
 * cloud needs the files and ffmpeg, nothing else; the result is checked and mastered here like a local render. On GitHub
 * the files travel as a release that is deleted afterwards.
 */
export const REPO_NAME = /^[A-Za-z0-9][\w.-]*\/[A-Za-z0-9_][\w.-]*$/;
const WORKFLOW = 'render.yml'; // cloud/render.yml, put there by `npm run cloud:setup`
const PREFIX = 'edit2-render-';
const MAX_FILE = 2 * 1024 ** 3 - 1; // GitHub's limit for one release file
const LEFTOVER_MS = 6 * 3600_000;

/** The GitHub CLI, which keeps its own sign-in: no token passes through EDIT2. An object, so tests can stand in for it. */
export const github = {
  async run(args: string[], opts: RunOpts = {}): Promise<string> {
    const r = await run('gh', args, { timeoutMs: 120_000, ...opts });
    if (r.code !== 0) throw new Error(`GitHub: ${tail(r.stderr, 300) || `gh exited ${r.code}`}`);
    return r.stdout;
  },
  pollMs: 10_000,
};

export interface CloudStatus { ready: boolean; repo: string | null; reason: string }

export async function cloudStatus(cfg: Config): Promise<CloudStatus> {
  const repo = cfg.cloudRenderRepo || null;
  const no = (reason: string) => ({ ready: false, repo, reason });
  if (!repo) return no('Cloud rendering is not set up. An administrator can add a private GitHub repository in Settings.');
  if (!REPO_NAME.test(repo)) return no('The cloud render repository in Settings is not in the form owner/name.');
  let isPrivate: unknown;
  try { isPrivate = JSON.parse(await github.run(['repo', 'view', repo, '--json', 'isPrivate'], { timeoutMs: 20_000 })).isPrivate; } catch (e) {
    return no(`${repo} cannot be reached with the GitHub CLI on this computer. ${(e as Error).message}`);
  }
  if (isPrivate !== true) return no(`${repo} is public, so anyone could see your videos there. Make it private, or choose another repository.`);
  return { ready: true, repo, reason: '' };
}

const pause = (ms: number, signal: AbortSignal) => new Promise<void>((resolve, reject) => {
  const stop = () => { clearTimeout(t); reject(new Error('Aborted')); };
  const t = setTimeout(() => { signal.removeEventListener('abort', stop); resolve(); }, ms);
  if (signal.aborted) stop(); else signal.addEventListener('abort', stop, { once: true });
});

const taskFor = async (ctx: Ctx, userId: string | null) => (userId && ctx.cfg.s3.bucket ? new CloudTasks(ctx).read(userId) : null);

/** Where a cloud render of this person's would run: their own task when it is connected, otherwise GitHub. */
export async function cloudRoute(ctx: Ctx, userId: string | null): Promise<{ ready: boolean; via: 'task' | 'github' | null; reason: string }> {
  if (await taskFor(ctx, userId)) return { ready: true, via: 'task', reason: '' };
  const { ready, reason } = await cloudStatus(ctx.cfg);
  return { ready, via: ready ? 'github' : null, reason };
}

type Look = Omit<RenderOptions, 'assPath' | 'fontsDir' | 'output'>;

/** One render in one folder: the files the other machine needs, under the names `args` (ffmpeg's command line) uses. */
export interface Pack { files: { name: string; path: string }[]; args: string[]; warnings: string[]; sent: number }

export async function packRender(jc: Pick<JobContext, 'storage'>, tl: Timeline, assets: Map<string, RenderAsset>, o: Look, dir: string): Promise<Pack> {
  // The command, with the names the files have over there.
  const names = new Map([...assets.values()].map((a, i) => [a.id, { ...a, path: `in-${i}${path.extname(a.path)}` }]));
  const plan = buildRenderPlan(tl, names, { ...o, assPath: 'overlay.ass', fontsDir: 'fonts', output: 'out.mp4' });
  const args = ['-hide_banner', '-nostdin', '-y', '-protocol_whitelist', 'file', ...plan.inputs, '-filter_complex_script', 'graph.txt', '-nostats', ...plan.outputArgs];
  await fsp.mkdir(dir, { recursive: true });
  await fsp.writeFile(path.join(dir, 'overlay.ass'), plan.ass, 'utf8');
  await fsp.writeFile(path.join(dir, 'graph.txt'), plan.filter, 'utf8');
  const files = ['overlay.ass', 'graph.txt'].map((name) => ({ name, path: path.join(dir, name) }));
  const put = async (from: string, name: string, onDisk = name) => { // a link costs no disk space; another drive needs a copy
    const to = path.join(dir, onDisk);
    await fsp.link(from, to).catch(() => fsp.copyFile(from, to));
    files.push({ name, path: to });
  };
  let sent = 0;
  for (const [id, a] of names) if (plan.inputs.includes(a.path)) { await put(await jc.storage.ensureLocal(assets.get(id)!.path), a.path); sent++; }
  if (plan.filter.includes('subtitles=')) {
    const ttf = path.join(FONTS_DIR, 'ttf');
    for (const f of (await fsp.readdir(ttf)).filter((x) => /\.ttf$/i.test(x))) {
      const safe = f.replace(/[^\w.-]/g, '_'); // on disk the folder is flat: a release has no folders
      await put(path.join(ttf, f), `fonts/${safe}`, `font-${safe}`);
    }
  }
  return { files, args, warnings: [...plan.warnings], sent };
}

/** Renders `tl` in the cloud and leaves the file at `outAbs`. Returns warnings the person must see. */
export async function cloudRender(jc: JobContext, tl: Timeline, assets: Map<string, RenderAsset>, o: Look, outAbs: string): Promise<string[]> {
  const dir = path.join(path.dirname(outAbs), 'cloud');
  const task = await taskFor(jc, jc.job.user_id); // the job's own person, never another's
  if (task) {
    const pack = await packRender(jc, tl, assets, o, dir);
    // The links must outlive the whole render, not the minutes a browser download gets.
    const bucket = bucketFor({ ...jc.cfg, signedUrlTtlSec: Math.ceil(jc.job.timeout_ms / 1000) + 600 }, path.join(dir, 'cache'))!;
    await renderInTask(jc, task, bucket, pack, outAbs);
    return pack.warnings;
  }

  const status = await cloudStatus(jc.cfg); // asked again before every upload: a private repository can be made public
  if (!status.ready) throw new PermanentError(status.reason);
  const repo = status.repo!, inRepo = ['-R', repo];
  const gh = (args: string[], opts: RunOpts = {}) => github.run(args, { signal: jc.signal, ...opts });

  const pack = await packRender(jc, tl, assets, o, dir);
  for (const f of pack.files) if ((await fsp.stat(f.path)).size > MAX_FILE) throw new PermanentError('One of the video files is larger than 2 GB, the most GitHub takes. Render this one on this computer.');
  await fsp.writeFile(path.join(dir, 'args.json'), JSON.stringify(pack.args), 'utf8');
  const { warnings, sent } = pack;

  // Files a crash left behind go first.
  const releases = JSON.parse(await gh(['release', 'list', ...inRepo, '--json', 'tagName', '-L', '100'])) as { tagName: string }[];
  const remove = (tag: string) => github.run(['release', 'delete', tag, ...inRepo, '--cleanup-tag', '--yes'], { timeoutMs: 60_000 });
  for (const { tagName } of releases) if (tagName.startsWith(PREFIX) && Date.now() - Number(tagName.slice(PREFIX.length).split('-')[0]) > LEFTOVER_MS) await remove(tagName).catch(() => {});

  const tag = `${PREFIX}${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  let runId: number | null = null, done = false;
  try {
    await jc.log(`Cloud render: sending ${sent} media file${sent === 1 ? '' : 's'} to the private repository ${repo}.`);
    await gh(['release', 'create', tag, ...inRepo, '--prerelease', '--latest=false', '--title', tag, '--notes', 'Files of one EDIT2 render. Deleted when it ends.']);
    await gh(['release', 'upload', tag, ...(await fsp.readdir(dir)).map((f) => path.join(dir, f)), ...inRepo], { timeoutMs: jc.cfg.jobTimeoutMs });
    await jc.progress(0.3);
    await gh(['workflow', 'run', WORKFLOW, ...inRepo, '-f', `tag=${tag}`]);
    await jc.log('Cloud render: files are there, rendering.');
    const asked = Date.now();
    for (let misses = 0; ;) {
      await pause(github.pollMs, jc.signal);
      let runs: { databaseId: number; displayTitle: string; status: string; conclusion: string }[];
      try { runs = JSON.parse(await gh(['run', 'list', ...inRepo, '--workflow', WORKFLOW, '--json', 'databaseId,displayTitle,status,conclusion', '-L', '30'])); misses = 0; } catch (e) {
        if (jc.signal.aborted || ++misses >= 6) throw e; // a short network drop does not lose the render
        continue;
      }
      const mine = runs.find((r) => r.displayTitle === tag);
      if (!mine) { if (Date.now() - asked > 5 * 60_000) throw new Error('The cloud render did not start within 5 minutes.'); continue; }
      runId = mine.databaseId;
      if (mine.status !== 'completed') continue;
      done = true;
      if (mine.conclusion === 'success') break;
      const why = await gh(['run', 'view', String(runId), ...inRepo, '--log-failed']).then((l) => tail(l, 400), () => '');
      throw new Error(`The cloud render ended as "${mine.conclusion}". ${why}`.trim());
    }
    await jc.progress(0.8);
    const back = path.join(dir, 'back');
    await gh(['release', 'download', tag, ...inRepo, '-p', 'out.mp4', '-D', back], { timeoutMs: jc.cfg.jobTimeoutMs });
    await fsp.rename(path.join(back, 'out.mp4'), outAbs);
  } finally {
    // Without the job's signal: a cancelled export must still clean up.
    if (runId && !done) await github.run(['run', 'cancel', String(runId), ...inRepo]).catch(() => {});
    await remove(tag).catch(async (e: Error) => {
      if (/not found/i.test(e.message)) return; // it was never made
      const note = `The files of this render could not be deleted from ${repo}. Delete the release ${tag} there.`;
      warnings.push(note);
      await jc.log(`${note} ${e.message}`, 'error');
    });
  }
  return warnings;
}
