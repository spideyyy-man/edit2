// The studio worker's only command (EDIT2 spec 2026-12-07 §5.6): node helper.mjs <verb> …
// Every path argument must resolve inside this job folder (real path, so a link cannot lead out); anything
// else exits 2. EDIT2 bakes SETUP in when it copies this file into a job, and the job's settings deny the
// worker any edit to it. A film-crew job's SETUP also has `verbs`: any other verb exits 2. Without `verbs`
// (a studio shot's job) the helper keeps its original verbs.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SETUP = /* @setup */ { cli: '', ffprobe: 'ffprobe', allowAdd: false };
const JOB = fs.realpathSync(path.dirname(fileURLToPath(import.meta.url)));
const USAGE = SETUP.verbs ? `usage: node helper.mjs <verb> …, where verb is one of: ${SETUP.verbs.join(', ')} (see CLAUDE.md)`
  : 'usage: node helper.mjs check | snapshot <comp.html> <seconds…> | render <comp.html> <out.mp4> | probe <file> | add <block>';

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

function hyperframes(args, then) {
  if (!SETUP.cli) fail('HyperFrames is not set up for this job');
  // No telemetry, and no npm-registry update check (its "npm install …" notice would only distract the worker).
  const env = { ...process.env, HYPERFRAMES_NO_TELEMETRY: '1', HYPERFRAMES_NO_UPDATE_CHECK: '1' };
  const r = spawnSync(process.execPath, [SETUP.cli, ...args], { cwd: JOB, stdio: 'inherit', env });
  if (r.status === 0) then?.();
  process.exit(r.status ?? 1);
}

/** JSON read from a path inside the job. */
function readJson(p) {
  try { return JSON.parse(fs.readFileSync(inside(p), 'utf8')); } catch (e) { fail(`${p} is not readable JSON (${e.code ?? e.message})`); }
}

/** Runs one of checks.mjs's checks, prints its { ok, problems } and exits 0 (ok) or 1. */
async function check(run) {
  const r = run(await import('./checks.mjs'));
  process.stdout.write(`${JSON.stringify(r)}\n`);
  process.exit(r.ok ? 0 : 1);
}

function ffmpeg(args) {
  const r = spawnSync(SETUP.ffmpeg ?? 'ffmpeg', ['-hide_banner', '-nostdin', ...args], { encoding: 'utf8', maxBuffer: 1 << 26 });
  if (r.error || r.status !== 0) fail(`ffmpeg failed: ${(r.error?.message ?? r.stderr).trim().split('\n').slice(-3).join(' | ').slice(0, 400)}`);
  return r.stderr;
}

function mediaInfo(p) {
  const file = inside(p);
  const r = spawnSync(SETUP.ffprobe, ['-v', 'error', '-print_format', 'json', '-show_entries', 'format=duration:stream=codec_type', file], { encoding: 'utf8' });
  if (r.error || r.status !== 0) fail(`ffprobe could not read ${p}: ${(r.error?.message ?? r.stderr).trim().slice(0, 300)}`);
  const j = JSON.parse(r.stdout);
  return { file, duration: Number(j.format?.duration ?? 0), audio: (j.streams ?? []).some((s) => s.codec_type === 'audio') };
}

// The freezedetect settings engagement QC uses (src/ai/production/engagement.ts): a span is "still" from 0.5 s.
const FREEZE = 'scale=320:-2,freezedetect=n=0.003:d=0.5';
function freezeSpans(log, duration) {
  const starts = [...log.matchAll(/freeze_start: ([\d.]+)/g)].map((m) => Number(m[1]));
  const ends = [...log.matchAll(/freeze_end: ([\d.]+)/g)].map((m) => Number(m[1]));
  return starts.map((start, i) => ({ start, end: ends[i] ?? duration }));
}

/** An image of tiled frames: `frames` of them at `rate` per second from `from`, in `cols` columns. */
function tiled(file, out, { from = 0, len, rate, width, frames, cols }) {
  const dest = inside(out);
  if (!dest.endsWith('.png')) fail('this verb writes a .png, e.g. review/sheet.png');
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  ffmpeg(['-ss', String(from), ...(len ? ['-t', String(len)] : []), '-i', file, '-vf', `fps=${rate},scale=${width}:-2,tile=${cols}x${Math.ceil(frames / cols)}`, '-frames:v', '1', '-y', dest]);
  process.stdout.write(`${JSON.stringify({ file: out, frames })}\n`);
}

/** Runs one of the film's Python renderers on paths inside the job. */
function python(script, paths, extra = []) {
  if (!SETUP.python) fail('Python is not set up for this job');
  if (!script || !fs.existsSync(script)) fail('this renderer is not installed yet');
  const r = spawnSync(SETUP.python, [script, ...paths.map(inside), ...extra], { cwd: JOB, stdio: 'inherit' });
  process.exit(r.status ?? 1);
}

/** A crew role renders a whole film, so it uses one worker (about 1.4 GB peak); a studio shot keeps two. */
function render(compArg, outArg) {
  const comp = composition(compArg);
  const out = inside(outArg);
  if (!out.endsWith('.mp4')) fail('render writes an .mp4, e.g. render index.html out/shot.mp4');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const rel = path.relative(JOB, comp).split(path.sep).join('/');
  hyperframes(['render', JOB, '-o', out, '--workers', String(SETUP.workers ?? 1), ...(rel === 'index.html' ? [] : ['-c', rel])]);
}

const [verb, ...args] = process.argv.slice(2);
// Fail closed: a job runs only the verbs its setup lists (an unlisted verb could load a worker-written checks.mjs).
if (verb && !(SETUP.verbs ?? []).includes(verb)) refuse(`verb "${verb}" is not allowed for this role`);
if (verb === 'check') hyperframes(['check', JOB, '--json']);
else if (verb === 'snapshot') { // snapshot <comp.html> <seconds…> [--out <file.png>]: with --out, exactly one time, written to that file
  const at = args.indexOf('--out');
  const dest = at < 0 ? null : inside(args[at + 1]);
  const rest = at < 0 ? args : args.filter((_, i) => i !== at && i !== at + 1);
  const comp = composition(rest[0]);
  const times = rest.slice(1);
  if (!times.length || times.some((t) => !/^\d+(\.\d+)?$/.test(t))) fail('snapshot needs one or more times in seconds, e.g. snapshot index.html 0.5 2 4.5');
  if (dest && (times.length !== 1 || !dest.endsWith('.png'))) fail('snapshot --out takes exactly one time and an .png path, e.g. snapshot frames/style-1.html 1 --out frames/style-1.png');
  const id = path.relative(JOB, comp) === 'index.html' ? null : /data-composition-id="([^"]+)"/.exec(fs.readFileSync(comp, 'utf8'))?.[1];
  const dir = dest ? path.join(JOB, `.snapshot-${process.pid}`) : path.join(JOB, 'snapshots');
  const keep = () => {
    const png = fs.readdirSync(dir, { recursive: true }).find((f) => String(f).endsWith('.png'));
    if (!png) fail('snapshot wrote no image');
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(path.join(dir, String(png)), dest);
    fs.rmSync(dir, { recursive: true, force: true });
  };
  hyperframes(['snapshot', JOB, '--at', times.join(','), '--no-end', '-o', dir, ...(id ? ['--composition', id] : [])], dest ? keep : undefined);
} else if (verb === 'render') render(args[0], args[1]);
else if (verb === 'render-preview') render('index.html', args[0]);
else if (verb === 'cuecheck') await check((c) => c.cueCheck(readJson('timeline.json'), readJson('timing/words.json')));
else if (verb === 'textholds') await check((c) => c.textHolds(readJson('cues.json')));
else if (verb === 'transitions') await check((c) => c.transitionGrammar(readJson(args[0] ?? 'out/manifest.json').seams));
else if (verb === 'soundcheck') await check((c) => c.soundTable(readJson('audio/sound.json'), readJson('timeline.json')));
else if (verb === 'render-score') { // render-score <score.json> <out.wav> <durationSec>: the script takes <score.json> <out.wav> <samplesDir> <durationSec>
  if (!(Number(args[2]) > 0)) fail('render-score needs a positive duration in seconds: render-score <score.json> <out.wav> <durationSec>');
  python(SETUP.scoreScript, args.slice(0, 2), [SETUP.samplesDir ?? '', String(Number(args[2]))]);
}
else if (verb === 'render-sfx') python(SETUP.sfxScript, args.slice(0, 2));
else if (verb === 'still') {
  const m = mediaInfo(args[0]);
  const spans = freezeSpans(ffmpeg(['-i', m.file, '-an', '-vf', FREEZE, '-f', 'null', '-']), m.duration);
  process.stdout.write(`${JSON.stringify({ longestStillSec: Math.max(0, ...spans.map((x) => x.end - x.start)), spans })}\n`);
} else if (verb === 'sheet') { // sheet <video> <out.png> [every-seconds]: one frame per step, at most 60
  const m = mediaInfo(args[0]);
  const step = Math.max(Number(args[2]) || 1, m.duration / 60);
  const frames = Math.max(1, Math.ceil(m.duration / step));
  tiled(m.file, args[1], { rate: `1/${step}`, width: 320, frames, cols: Math.min(frames, 6) });
} else if (verb === 'strip') { // strip <video> <from> <to> <out.png>: every 0.2 s of that stretch
  const m = mediaInfo(args[0]);
  const [from, to] = [Number(args[1]), Number(args[2])];
  if (!(from >= 0 && to > from)) fail('strip needs <video> <from-seconds> <to-seconds> <out.png>');
  const frames = Math.ceil((to - from) * 5);
  tiled(m.file, args[3], { from, len: to - from, rate: 5, width: 240, frames, cols: Math.min(frames, 10) });
} else if (verb === 'measure') {
  const m = mediaInfo(args[0]);
  const log = ffmpeg(['-i', m.file, '-vf', `blackdetect=d=0.1,${FREEZE}`, ...(m.audio ? ['-af', 'ebur128=peak=true'] : []), '-f', 'null', '-']);
  const sum = log.slice(log.lastIndexOf('Summary:'));
  const grab = (re) => (re.exec(sum) ? Number(re.exec(sum)[1]) : null);
  process.stdout.write(`${JSON.stringify({
    durationSec: m.duration,
    loudness: m.audio ? { integratedLufs: grab(/I:\s+(-?[\d.]+) LUFS/), rangeLu: grab(/LRA:\s+([\d.]+) LU/), truePeakDbfs: grab(/Peak:\s+(-?[\d.]+) dBFS/) } : null,
    black: [...log.matchAll(/black_start:([\d.]+) black_end:([\d.]+)/g)].map((x) => ({ start: Number(x[1]), end: Number(x[2]) })),
    still: freezeSpans(log, m.duration),
  })}\n`);
} else if (verb === 'model3d') { // model3d spec [topic] | model3d <part.sculta> <out.glb> [<preview.png>]: a 3D model from a Sculta-Pipe script
  if (!SETUP.sculta) fail('Sculta is not set up on this machine: build the shapes in three.js instead');
  const sculta = (a) => spawnSync(SETUP.sculta, a, { cwd: JOB, encoding: 'utf8', timeout: 60_000 });
  const done = (r) => { process.stdout.write(r.stdout ?? ''); process.stderr.write(r.error ? `helper: ${r.error.message}\n` : r.stderr ?? ''); process.exit(r.error ? 1 : r.status ?? 1); };
  if (args[0] === 'spec') {
    if (args[1] && !/^[a-z]+$/.test(args[1])) fail('model3d spec takes a topic name, e.g. model3d spec deform');
    done(sculta(['spec', ...(args[1] ? ['--topic', args[1]] : [])]));
  }
  const src = inside(args[0]), out = inside(args[1]), png = args[2] ? inside(args[2]) : null;
  if (!src.endsWith('.sculta') || !fs.existsSync(src)) fail('model3d needs a .sculta script in this job, e.g. model3d assets/scene-2/cup.sculta assets/scene-2/cup.glb assets/scene-2/cup.png');
  if (!out.endsWith('.glb')) fail('model3d writes a .glb, e.g. assets/scene-2/cup.glb');
  if (png && !png.endsWith('.png')) fail('the preview is a .png, e.g. assets/scene-2/cup.png');
  // A model is built from primitives: load() would read a mesh from anywhere on the machine.
  if (/\bload\s*\(/.test(fs.readFileSync(src, 'utf8'))) refuse('model3d builds from primitives; load() is not allowed');
  for (const f of [out, png]) if (f) fs.mkdirSync(path.dirname(f), { recursive: true });
  done(sculta(['eval', '--strict', '--scene', '--out', out, ...(png ? ['--render', png, '--view', 'iso'] : []), src]));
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
