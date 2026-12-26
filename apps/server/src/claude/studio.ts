import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import type { Config } from '../config';
import { probe as ffprobe } from '../media/ffmpeg';
import { kitSkills, SKILLS_DIR, type ShotKit } from '../ai/skills';
import type { ClaudeController } from './controller';

/**
 * The HyperFrames studio worker (spec 2026-12-07 §5.6): one confined Claude agent per shot, in a job folder
 * that holds the kit's skills, the film's design, vendored GSAP, the brief and a helper with fixed verbs.
 * The flags are the set the Task 0 spike proved; the worker's manifest is checked, never trusted.
 */

export const STUDIO_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../studio');
const require = createRequire(import.meta.url);

/** HyperFrames' dist/cli.js, not the package bin: the bin's warm-check leaves a Chrome-backed process running after `check`. */
export const hyperframesCli = () => path.join(path.dirname(require.resolve('hyperframes/package.json')), 'dist', 'cli.js');

export const STUDIO_TOOLS = 'Read,Write,Edit,Glob,Bash,Skill';
/** Edit(…) rules also govern the Write tool; a Write(…) path rule would match nothing. */
export const STUDIO_ALLOWED = 'Read(/**),Edit(/**),Glob,Skill,Bash(node helper.mjs:*)';
/** The helper verbs a studio-shot job may run; the helper refuses every other one. */
export const STUDIO_VERBS = ['check', 'snapshot', 'render', 'probe', 'add'];
export const SETTINGS = {
  permissions: {
    blockReadsOutsideWorkingDirectories: true,
    // The helper is the one script the worker may run, so it must not be able to rewrite it (or its own rules).
    deny: ['Edit(/helper.mjs)', 'Edit(/checks.mjs)', 'Edit(/CLAUDE.md)', 'Edit(/brief.json)', 'Edit(/.claude/**)'],
  },
  // Project sources also load every ancestor CLAUDE.md (EDIT2's, the workspace's); the job rules go in the prompt.
  claudeMdExcludes: ['**/CLAUDE.md', '**/CLAUDE.local.md', '**/.claude/rules/**'],
};

export interface StudioShot { file: string; durationSec: number; shows: string; blocks: string[]; licences: string[]; text: string[] }
export interface StudioJob {
  brief: object; kit: ShotKit; designDir: string; assets: { src: string; as: string }[];
  durationSec: number; width: number; height: number; model?: string; timeoutMs: number; maxTurns: number; signal?: AbortSignal;
}
export interface StudioResult { ok: boolean; shot: StudioShot | null; reason?: string; jobDir: string; costUsd: number | null }
type Probe = (f: string) => Promise<{ duration: number; width: number; height: number }>;

export const withinDir = (dir: string, p: string) => {
  const rel = path.relative(dir, p);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
};

/** Whether there is RAM for a studio shot now (the spike's renders crawled, then failed, below the floor). */
export function studioPreflight(cfg: Config, freeMemBytes = os.freemem()): { ok: boolean; reason?: string } {
  const free = Math.floor(freeMemBytes / 1024 / 1024);
  if (free >= cfg.studioMinFreeMb) return { ok: true };
  return { ok: false, reason: `Only ${free} MB of RAM is free; a studio shot needs ${cfg.studioMinFreeMb} MB (STUDIO_MIN_FREE_MB). Close other apps and try again.` };
}

/** The worker's manifest as a shot, if its file is real, inside the job and as long as it claims. */
export async function validateManifest(jobDir: string, raw: unknown, probe: Probe): Promise<{ shot: StudioShot | null; problems: string[] }> {
  const m = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const no = (problem: string) => ({ shot: null, problems: [problem] });
  if (typeof m.file !== 'string' || !m.file.trim()) return no('The manifest names no file.');
  const root = fs.realpathSync(jobDir);
  const abs = path.resolve(root, m.file);
  if (!withinDir(root, abs)) return no(`${m.file} is outside the job folder.`);
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return no(`${m.file} does not exist.`);
  const file = fs.realpathSync(abs);
  if (!withinDir(root, file)) return no(`${m.file} is outside the job folder.`);
  const problems: string[] = [];
  const durationSec = Number(m.durationSec);
  if (!(durationSec > 0)) problems.push('The manifest gives no durationSec.');
  const shows = typeof m.shows === 'string' ? m.shows.trim().slice(0, 500) : '';
  if (!shows) problems.push('The manifest does not say what the shot shows.');
  try {
    const p = await probe(file);
    if (durationSec > 0 && Math.abs(p.duration - durationSec) > 0.5)
      problems.push(`The manifest says ${durationSec.toFixed(1)} s but ${m.file} runs ${p.duration.toFixed(1)} s.`);
  } catch (e) {
    problems.push(`${m.file} is not a readable video: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (problems.length) return { shot: null, problems };
  const strs = (v: unknown) => (Array.isArray(v) ? v : []).filter((x): x is string => typeof x === 'string' && !!x.trim()).slice(0, 40).map((x) => x.trim().slice(0, 300));
  return { shot: { file, durationSec, shows, blocks: strs(m.blocks), licences: strs(m.licences), text: strs(m.text) }, problems };
}

/** Builds one job folder (exported for the live confinement smoke). */
export function assembleJob(cfg: Config, job: StudioJob): string {
  fs.mkdirSync(cfg.tmpDir, { recursive: true });
  const dir = path.join(cfg.tmpDir, `studio job ${crypto.randomUUID().slice(0, 8)}`); // the space is on purpose
  fs.mkdirSync(path.join(dir, '.claude', 'skills'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.claude', 'settings.json'), JSON.stringify(SETTINGS, null, 2));
  for (const s of kitSkills(job.kit)) fs.cpSync(path.join(SKILLS_DIR, s), path.join(dir, '.claude', 'skills', s), { recursive: true });
  for (const f of ['design.md', 'fonts.css']) fs.copyFileSync(path.join(job.designDir, f), path.join(dir, f));
  fs.cpSync(path.join(job.designDir, 'assets', 'fonts'), path.join(dir, 'assets', 'fonts'), { recursive: true });
  fs.copyFileSync(require.resolve('gsap/dist/gsap.min.js'), path.join(dir, 'assets', 'gsap.min.js'));
  for (const a of job.assets) {
    const to = path.resolve(dir, a.as);
    if (!withinDir(dir, to)) throw new Error(`Studio asset path "${a.as}" leaves the job folder`);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(a.src, to);
  }
  fs.writeFileSync(path.join(dir, 'brief.json'), JSON.stringify({ ...job.brief, durationSec: job.durationSec, width: job.width, height: job.height }, null, 2));
  fs.copyFileSync(path.join(STUDIO_DIR, 'CLAUDE.md'), path.join(dir, 'CLAUDE.md'));
  const setup = {
    cli: hyperframesCli(),
    ffprobe: cfg.ffprobe,
    allowAdd: (job.brief as { allowAdd?: unknown }).allowAdd === true,
    verbs: STUDIO_VERBS, workers: 2,
  };
  fs.writeFileSync(path.join(dir, 'helper.mjs'), bakedHelper(setup));
  return dir;
}

/** studio/helper.mjs with its `@setup` object replaced by `setup`. */
export function bakedHelper(setup: object): string {
  const helper = fs.readFileSync(path.join(STUDIO_DIR, 'helper.mjs'), 'utf8');
  const baked = helper.replace(/\/\* @setup \*\/ \{[^}\n]*\}/, () => `/* @setup */ ${JSON.stringify(setup)}`);
  if (baked === helper) throw new Error('studio/helper.mjs has no @setup line to fill in');
  return baked;
}

let queue: Promise<unknown> = Promise.resolve();
/** One studio run at a time: each holds a headless Chrome and the spike saw 2–5 GB peaks. */
export function oneAtATime<T>(fn: () => Promise<T>): Promise<T> {
  const next = queue.then(fn, fn);
  queue = next.catch(() => undefined);
  return next;
}

const PROMPT = 'Make the shot that brief.json describes, in this folder, following the job rules below (they are also in CLAUDE.md). When out/manifest.json is written, reply with one line.';

/**
 * Runs one studio worker. The caller checks studioPreflight first and removes `jobDir` when done with it.
 * A worker that stopped early (time, turns, usage limit) still has its shot kept if the shot passes every check.
 */
export function runStudio(ctl: ClaudeController, cfg: Config, job: StudioJob): Promise<StudioResult> {
  return oneAtATime(async () => {
    const jobDir = assembleJob(cfg, job);
    const rules = fs.readFileSync(path.join(jobDir, 'CLAUDE.md'), 'utf8');
    const res = await ctl.runAgent(`${PROMPT}\n\n${rules}`, {
      cwd: jobDir, tools: STUDIO_TOOLS, allowedTools: STUDIO_ALLOWED, maxTurns: job.maxTurns, model: job.model, timeoutMs: job.timeoutMs, signal: job.signal,
    }).catch(async (e) => { await fs.promises.rm(jobDir, { recursive: true, force: true }).catch(() => {}); throw e; }); // the caller only cleans up a result
    const done = (r: Pick<StudioResult, 'ok' | 'shot' | 'reason'>): StudioResult => ({ ...r, jobDir, costUsd: res.costUsd });
    const stopped = res.ok ? '' : `The worker stopped early (${res.error ?? 'no detail'}).`;
    let raw: unknown;
    try {
      raw = JSON.parse(fs.readFileSync(path.join(jobDir, 'out', 'manifest.json'), 'utf8'));
    } catch {
      return done({ ok: false, shot: null, reason: stopped || 'The worker wrote no readable out/manifest.json.' });
    }
    const seen = { duration: 0, width: 0, height: 0 };
    const { shot, problems } = await validateManifest(jobDir, raw, async (f) => {
      const p = await ffprobe(cfg, f, job.signal);
      const v = p.streams.find((s) => s.codec_type === 'video');
      Object.assign(seen, { duration: Number(p.format.duration ?? 0), width: v?.width ?? 0, height: v?.height ?? 0 });
      return seen;
    });
    if (shot && (seen.width !== job.width || seen.height !== job.height)) problems.push(`The shot is ${seen.width}×${seen.height}, not ${job.width}×${job.height}.`);
    if (shot && Math.abs(seen.duration - job.durationSec) > 0.5) problems.push(`The shot runs ${seen.duration.toFixed(1)} s; the brief asked for ${job.durationSec.toFixed(1)} s.`);
    if (!shot || problems.length) return done({ ok: false, shot: null, reason: [stopped, ...problems].filter(Boolean).join(' ') });
    return done({ ok: true, shot, ...(stopped ? { reason: `${stopped} Its shot passed every check, so it is kept.` } : {}) });
  });
}
