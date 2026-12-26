import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Config } from '../../config';
import { rethrowIfLimit } from '../../claude/controller';
import { bakedHelper, hyperframesCli, oneAtATime, SETTINGS, STUDIO_ALLOWED, STUDIO_DIR, STUDIO_TOOLS, studioPreflight } from '../../claude/studio';
import { loadCraftPacks } from '../craft';
import type { ExecCtx } from '../production/engine';
import { kitSkills, SKILLS_DIR, type ShotKit } from '../skills';
import { copyBack, filmDir, safeRel, storeFiles, type FileRef } from './film';
import { OWNERSHIP, ownsPath, ROLES, type RoleId } from './roles';

/**
 * The film crew's runner (spec §5.5), grown out of `assembleJob` and `runStudio`: one confined Claude worker per role
 * in a job folder, a manifest, the role's own check, one retake with the check's problems as the critique, and then
 * copy-back of only the files the role owns. A job folder never outlives the call.
 */

const require = createRequire(import.meta.url);
const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../../test/fixtures/crew');
const SCRIPTS_DIR = path.join(STUDIO_DIR, '../scripts');
const TAKES = 2;
/** Three.js for 3D scenes, offline, laid out as its package is so GLTFLoader's `../utils/` import resolves; compositions map `three` and `three/addons/` onto it. */
const THREE_FILES = ['build/three.module.min.js', 'build/three.core.min.js', 'examples/jsm/loaders/GLTFLoader.js', 'examples/jsm/utils/BufferGeometryUtils.js',
  // The film look: reflections from a room, bloom and depth of field, with what those files import.
  'examples/jsm/environments/RoomEnvironment.js',
  ...['EffectComposer', 'Pass', 'MaskPass', 'ShaderPass', 'RenderPass', 'UnrealBloomPass', 'BokehPass', 'OutputPass'].map((f) => `examples/jsm/postprocessing/${f}.js`),
  ...['CopyShader', 'LuminosityHighPassShader', 'BokehShader', 'OutputShader'].map((f) => `examples/jsm/shaders/${f}.js`)];
const threeTarget = (f: string) => f.replace(/^build\//, '').replace(/^examples\/jsm\//, 'addons/');

export interface RoleJob { role: RoleId; scene?: number; kit?: ShotKit; brief: Record<string, unknown>; inputs: string[]; critique?: string; width: number; height: number; /** One take's limit; the studio's when left out. */ timeoutMs?: number }
export interface SceneEvent { t: number; what: string; material?: string; words?: string[] }
export interface TextBox { text: string; box: [number, number, number, number] }
export interface Seam { after: number; kind: string; at: number }
export interface RoleRequest { owner: RoleId; scene?: number; target: string; note: string }
export interface RoleManifest { files: string[]; summary: string; requests?: RoleRequest[]; events?: SceneEvent[]; text?: TextBox[]; seams?: Seam[] }
export interface CheckResult { ok: boolean; problems: string[]; measures?: Record<string, unknown> }
export type RoleCheck = (jobDir: string, m: RoleManifest, take: number) => Promise<CheckResult>;
export interface RoleResult { ok: boolean; manifest: RoleManifest | null; files: FileRef[]; takes: number; costUsd: number | null; check: CheckResult | null; reason?: string }
export interface RunnerDeps { where?: 'local' | 'fake'; fixtures?: string; preflight?: typeof studioPreflight; memoryPollMs?: number }

/** The skills a job gets, whole: the role's, or for a scene its kit's; a promo director gets `ad-promo` in place of `explainer-producer`. */
function jobSkills(job: RoleJob): string[] {
  const skills = job.role === 'scene' ? kitSkills(job.kit ?? 'base') : ROLES[job.role].skills;
  return [...new Set(job.role === 'director' && job.brief.mode === 'promo' ? skills.map((s) => (s === 'explainer-producer' ? 'ad-promo' : s)) : skills)];
}

/** The role's craft packs as prompt text (the director keeps only its film mode's pack, as `craftFor` does). */
function craftText(job: RoleJob): string {
  const drop = job.brief.mode === 'explainer' ? 'director-promo' : job.brief.mode === 'promo' ? 'director-explainer' : null;
  const bodies = loadCraftPacks().filter((p) => ROLES[job.role].craft.includes(p.id) && p.id !== drop).map((p) => p.body);
  return bodies.length ? ['CRAFT RULES (follow them; they come from the studio\'s editing playbook):', ...bodies].join('\n\n') : '';
}

/** Builds one role's job folder (spec §5.5): confined settings, its skills, read-only inputs, brief, rules, checks and a helper limited to its verbs. */
export function assembleRoleJob(cfg: Config, film: string, job: RoleJob): string {
  fs.mkdirSync(cfg.tmpDir, { recursive: true });
  const dir = path.join(cfg.tmpDir, `crew ${job.role} job ${crypto.randomUUID().slice(0, 8)}`); // the space is on purpose
  try {
    fs.mkdirSync(path.join(dir, '.claude', 'skills'), { recursive: true });
    for (const s of jobSkills(job)) fs.cpSync(path.join(SKILLS_DIR, s), path.join(dir, '.claude', 'skills', s), { recursive: true });
    // An input is a read-only copy: the worker may not edit it, unless it is the role's own file. Copy-back would drop an edit anyway.
    const deny = [...SETTINGS.permissions.deny];
    for (const input of job.inputs) {
      const rel = safeRel(film, input);
      const from = path.join(film, rel);
      if (!fs.existsSync(from)) throw new Error(`Input "${input}" is not in the film folder`);
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      fs.cpSync(from, path.join(dir, rel), { recursive: true });
      if (!ownsPath(job.role, rel, job.scene) && !ownsPath(job.role, `${rel}/x`, job.scene)) deny.push(`Edit(/${rel})`, `Edit(/${rel}/**)`);
    }
    fs.writeFileSync(path.join(dir, '.claude', 'settings.json'), JSON.stringify({ ...SETTINGS, permissions: { ...SETTINGS.permissions, deny } }, null, 2));
    // The HyperFrames runtime has no GSAP of its own: a composition loads it from assets/gsap.min.js, as in a studio job.
    fs.mkdirSync(path.join(dir, 'assets'), { recursive: true });
    fs.copyFileSync(require.resolve('gsap/dist/gsap.min.js'), path.join(dir, 'assets', 'gsap.min.js'));
    const three = path.resolve(path.dirname(require.resolve('three')), '..'); // build/three.cjs; the package hides package.json
    for (const f of THREE_FILES) {
      const to = path.join(dir, 'assets', 'three', threeTarget(f));
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.copyFileSync(path.join(three, f), to);
    }
    const craft = craftText(job);
    fs.writeFileSync(path.join(dir, 'brief.json'), JSON.stringify({
      ...job.brief, role: job.role, ...(job.scene !== undefined ? { scene: job.scene } : {}), width: job.width, height: job.height,
      inputs: job.inputs, ...(craft ? { craft } : {}), ...(job.critique ? { critique: job.critique } : {}),
    }, null, 2));
    fs.copyFileSync(path.join(STUDIO_DIR, 'roles', `${job.role}.md`), path.join(dir, 'CLAUDE.md'));
    fs.copyFileSync(path.join(STUDIO_DIR, 'checks.mjs'), path.join(dir, 'checks.mjs'));
    fs.writeFileSync(path.join(dir, 'helper.mjs'), bakedHelper({
      cli: hyperframesCli(), ffprobe: cfg.ffprobe, ffmpeg: cfg.ffmpeg, python: cfg.whisperPython, samplesDir: cfg.samplesDir, sculta: cfg.scultaPath,
      scoreScript: path.join(SCRIPTS_DIR, 'render_score.py'), sfxScript: path.join(SCRIPTS_DIR, 'render_sfx.py'), verbs: ROLES[job.role].verbs,
    }));
    return dir;
  } catch (e) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw e;
  }
}

/** The worker's `out/manifest.json`, with what is wrong with it. */
function readManifest(jobDir: string): { manifest: RoleManifest | null; problems: string[] } {
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(fs.readFileSync(path.join(jobDir, 'out', 'manifest.json'), 'utf8'));
    if (!raw || typeof raw !== 'object') throw new Error('not an object');
  } catch {
    return { manifest: null, problems: ['The worker wrote no readable out/manifest.json.'] };
  }
  const problems: string[] = [];
  const files = Array.isArray(raw.files) ? raw.files.filter((f): f is string => typeof f === 'string' && !!f.trim()) : [];
  if (!files.length) problems.push('The manifest lists no files.');
  const summary = typeof raw.summary === 'string' ? raw.summary.trim() : '';
  if (!summary) problems.push('The manifest has no summary.');
  const list = (k: string) => (Array.isArray(raw[k]) ? { [k]: raw[k] } : {});
  return { manifest: { files, summary, ...list('requests'), ...list('events'), ...list('text'), ...list('seams') } as RoleManifest, problems };
}

/** Fake runner: the fixture for this take (`take-<k>/`, else the scene's `scene-<n>/`, else the role's folder) becomes the worker's output. */
function playFixture(jobDir: string, job: RoleJob, take: number, root: string): string | null {
  const base = path.join(root, job.role);
  const dir = [`take-${take}`, ...(job.scene !== undefined ? [`scene-${job.scene}`] : [])].map((d) => path.join(base, d)).find((d) => fs.existsSync(d)) ?? base;
  if (!fs.existsSync(dir)) return `No fixture at ${dir}.`;
  // The role's own folder holds the take-/scene- variants too; they are not part of its output.
  fs.cpSync(dir, jobDir, { recursive: true, filter: (src) => !(dir === base && path.dirname(src) === base && /^(take|scene)-\d+$/.test(path.basename(src))) });
  return null;
}

/**
 * The RAM preflight, given time: other apps' use comes and goes, and one dip should not fail a stage that already has
 * scenes made. Waits up to `studioMemoryWaitMs` for room, then says what the preflight said.
 */
async function roomForWorker(ec: ExecCtx, label: string, deps: RunnerDeps): Promise<ReturnType<typeof studioPreflight>> {
  const check = () => (deps.preflight ?? studioPreflight)(ec.ctx.cfg);
  const until = Date.now() + (ec.ctx.cfg.studioMemoryWaitMs ?? 0);
  let pre = check();
  if (!pre.ok && Date.now() < until) await ec.log(`${label}: waiting for free memory. ${pre.reason ?? ''}`.trim(), 'warn');
  while (!pre.ok && Date.now() < until && !ec.signal.aborted) {
    await new Promise((r) => setTimeout(r, deps.memoryPollMs ?? 10_000));
    pre = check();
  }
  return pre;
}

const PROMPT = 'Do the job that brief.json describes, in this folder, following the job rules below (they are also in CLAUDE.md). When out/manifest.json is written, reply with one line.';

/**
 * Runs one role: up to two takes (the second carries the first's problems as its critique), then copy-back of the
 * files the role owns. `where: 'local'` needs the controller on `ec.providers.claude` and a passing RAM preflight; a usage limit rethrows.
 */
export async function runRole(ec: ExecCtx, job: RoleJob, check: RoleCheck, deps: RunnerDeps = {}): Promise<RoleResult> {
  const where = deps.where ?? 'local';
  const cfg = ec.ctx.cfg;
  const spec = ROLES[job.role];
  const film = filmDir(cfg, ec.production.id);
  const label = `${job.role}${job.scene !== undefined ? ` ${job.scene}` : ''}`;
  const result = (r: Partial<RoleResult> & Pick<RoleResult, 'ok'>): RoleResult => ({ manifest: null, files: [], takes: 0, costUsd: null, check: null, ...r });
  const ctl = ec.providers.claude;
  if (where === 'local') {
    if (!ctl) return result({ ok: false, reason: 'Local Claude Code is not available.' });
    const pre = await roomForWorker(ec, label, deps);
    if (!pre.ok) return result({ ok: false, reason: pre.reason ?? 'The preflight refused.' });
  }
  let critique = job.critique;
  let costUsd: number | null = where === 'fake' ? 0 : null;
  let last = result({ ok: false });
  for (let take = 1; take <= TAKES && !ec.signal.aborted; take++) {
    const jobDir = assembleRoleJob(cfg, film, { ...job, ...(critique ? { critique } : {}) });
    try {
      let stopped: string | null = null;
      if (where === 'fake') stopped = playFixture(jobDir, job, take, deps.fixtures ?? FIXTURES);
      else {
        const res = await oneAtATime(() => ctl!.runAgent(`${PROMPT}\n\n${fs.readFileSync(path.join(jobDir, 'CLAUDE.md'), 'utf8')}`, {
          cwd: jobDir, tools: STUDIO_TOOLS, allowedTools: STUDIO_ALLOWED, maxTurns: spec.maxTurns, model: spec.model, timeoutMs: job.timeoutMs ?? cfg.studioTimeoutMs, signal: ec.signal,
        })).catch((e) => { rethrowIfLimit(e); throw e; });
        if (res.costUsd != null) costUsd = (costUsd ?? 0) + res.costUsd;
        if (!res.ok) stopped = `The worker stopped early (${res.error ?? 'no detail'}).`;
      }
      const { manifest, problems } = readManifest(jobDir);
      let checked: CheckResult | null = null;
      if (manifest && !problems.length) {
        const owned = manifest.files.filter((f) => ownsPath(job.role, path.posix.normalize(f.replace(/\\/g, '/')), job.scene));
        if (!owned.length) problems.push(`None of the listed files belong to the ${job.role}; it may write only ${OWNERSHIP[job.role].join(', ')}.`);
        else {
          try {
            checked = await check(jobDir, manifest, take);
          } catch (e) { // a check that cannot read the work costs this take, not the stage
            rethrowIfLimit(e);
            if (ec.signal.aborted) throw e;
            checked = { ok: false, problems: [`The check could not run on this work: ${e instanceof Error ? e.message : String(e)}`] };
          }
          if (!checked.ok) problems.push(...checked.problems);
        }
      }
      if (problems.length && stopped) problems.unshift(stopped);
      last = result({ ok: false, manifest, takes: take, costUsd, check: checked, ...(problems.length ? { reason: problems.join(' ') } : {}) });
      if (!problems.length && manifest) {
        const { copied, rejected } = await copyBack(jobDir, film, job.role, manifest.files, job.scene);
        for (const r of rejected) await ec.log(`${label}: ${r.path} was not copied back (${r.why}).`, 'warn');
        await storeFiles(film, copied);
        return { ...last, ok: true, files: copied, ...(stopped ? { reason: `${stopped} Its files passed every check, so they are kept.` } : {}) };
      }
      await ec.log(`${label}: take ${take} failed: ${problems.join(' ').slice(0, 400)}`, 'warn');
      critique = problems.join('\n');
    } finally {
      // Windows can keep a just-stopped worker's folder locked; that must not cost the take. The app's sweep removes what is left.
      await fs.promises.rm(jobDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
        .catch((e: Error) => ec.log(`${label}: its temporary folder could not be removed yet (${e.message.slice(0, 200)}).`, 'warn'));
    }
  }
  return ec.signal.aborted && !last.reason ? { ...last, reason: 'The run was cancelled.' } : last;
}
