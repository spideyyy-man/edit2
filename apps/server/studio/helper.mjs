// The studio worker's only command (EDIT2 spec 2026-12-07 §5.6): node helper.mjs <verb> …
// Every path argument must resolve inside this job folder (real path, so a link cannot lead out); anything
// else exits 2. EDIT2 bakes SETUP in when it copies this file into a job, and the job's settings deny the
// worker any edit to it.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SETUP = /* @setup */ { cli: '', ffprobe: 'ffprobe', allowAdd: false };
const JOB = fs.realpathSync(path.dirname(fileURLToPath(import.meta.url)));
const USAGE = 'usage: node helper.mjs check | snapshot <comp.html> <seconds…> | render <comp.html> <out.mp4> | probe <file> | add <block>';

function refuse(msg) { process.stderr.write(`helper: ${msg}\n`); process.exit(2); }
function fail(msg) { process.stderr.write(`helper: ${msg}\n`); process.exit(1); }

/** The real path of `p`, refused unless it lies inside the job. A path not made yet is checked through its nearest existing parent. */
function inside(p) {
  if (!p) fail(USAGE);
  let base = path.resolve(JOB, p), rest = '';
  while (!fs.existsSync(base) && path.dirname(base) !== base) { rest = path.join(path.basename(base), rest); base = path.dirname(base); }
  const real = path.join(fs.realpathSync(base), rest);
  const rel = path.relative(JOB, real);
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) refuse(`${p} is outside the job folder`);
  return real;
}

function composition(p) {
  const file = inside(p);
  if (!file.endsWith('.html') || !fs.existsSync(file)) fail(`${p} is not a composition file in this job`);
  return file;
}

function hyperframes(args) {
  if (!SETUP.cli) fail('HyperFrames is not set up for this job');
  // No telemetry, and no npm-registry update check (its "npm install …" notice would only distract the worker).
  const env = { ...process.env, HYPERFRAMES_NO_TELEMETRY: '1', HYPERFRAMES_NO_UPDATE_CHECK: '1' };
  const r = spawnSync(process.execPath, [SETUP.cli, ...args], { cwd: JOB, stdio: 'inherit', env });
  process.exit(r.status ?? 1);
}

const [verb, ...args] = process.argv.slice(2);
if (verb === 'check') hyperframes(['check', JOB, '--json']);
else if (verb === 'snapshot') {
  const comp = composition(args[0]);
  const times = args.slice(1);
  if (!times.length || times.some((t) => !/^\d+(\.\d+)?$/.test(t))) fail('snapshot needs one or more times in seconds, e.g. snapshot index.html 0.5 2 4.5');
  const id = path.relative(JOB, comp) === 'index.html' ? null : /data-composition-id="([^"]+)"/.exec(fs.readFileSync(comp, 'utf8'))?.[1];
  hyperframes(['snapshot', JOB, '--at', times.join(','), '--no-end', '-o', path.join(JOB, 'snapshots'), ...(id ? ['--composition', id] : [])]);
} else if (verb === 'render') {
  const comp = composition(args[0]);
  const out = inside(args[1]);
  if (!out.endsWith('.mp4')) fail('render writes an .mp4, e.g. render index.html out/shot.mp4');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const rel = path.relative(JOB, comp).split(path.sep).join('/');
  hyperframes(['render', JOB, '-o', out, '--workers', '2', ...(rel === 'index.html' ? [] : ['-c', rel])]);
} else if (verb === 'probe') {
  const file = inside(args[0]);
  const r = spawnSync(SETUP.ffprobe, ['-v', 'error', '-print_format', 'json', '-show_entries', 'format=duration:stream=codec_type,width,height', file], { encoding: 'utf8' });
  if (r.error || r.status !== 0) fail(`ffprobe could not read ${args[0]}: ${(r.error?.message ?? r.stderr).trim().slice(0, 300)}`);
  const j = JSON.parse(r.stdout);
  const video = (j.streams ?? []).find((s) => s.codec_type === 'video') ?? {};
  process.stdout.write(`${JSON.stringify({ durationSec: Number(j.format?.duration ?? 0), width: video.width ?? 0, height: video.height ?? 0 })}\n`);
} else if (verb === 'add') {
  if (!SETUP.allowAdd) refuse('add is not allowed in this job: build it from the skills instead');
  if (!/^[a-z0-9][a-z0-9-]{0,60}$/.test(args[0] ?? '')) fail('add takes one registry block name, e.g. add shader-wipe');
  hyperframes(['add', args[0], '--dir', JOB, '--no-clipboard']);
} else fail(USAGE);
