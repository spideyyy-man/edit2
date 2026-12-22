// Renders one EDIT2 film on a claude.ai task: download, ffmpeg, upload, report. Node built-ins only.
//   node cloud/render-job.mjs start <base> <ticket>   checks the ticket, renders in the background
//   node cloud/render-job.mjs wait                    prints RUNNING, DONE or FAILED: <reason>
// <base> is the fixed start of the bucket's links. Links are secrets: never print one.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const state = process.env.EDIT2_JOB_DIR || path.join(os.tmpdir(), 'edit2-render');
const file = (name) => path.join(state, name);
const read = (name) => { try { return fs.readFileSync(file(name), 'utf8'); } catch { return ''; } };
const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';
const CHECK_MS = Number(process.env.EDIT2_CHECK_MS) || 20_000;
const WAIT_MS = Number(process.env.EDIT2_WAIT_MS) || 510_000; // a command on the task stops after 10 minutes
const TRANSFER_MS = 30 * 60_000;

/** An error whose message is safe to print: it names a file, never an address. */
class Failure extends Error {
  constructor(message, code = null, log = message) { super(message); this.code = code; this.log = log; }
}
const reason = (e) => (e instanceof Failure ? e.message : String(e.cause?.code ?? e.code ?? e.name));

/** The link in its normal form (so `..` cannot climb out of the prefix), or a refusal. */
function inside(base, link, what) {
  let href = '', root = '';
  try { href = new URL(link).href; root = new URL(base).href; } catch { /* refused below */ }
  if (!root.endsWith('/') || !href.startsWith(root)) throw new Failure(`${what} is outside the bucket, so it was not used`);
  return href;
}

function openTicket(base, ticket) {
  const m = /^([\w-]+)\.([0-9a-f]{8})$/.exec(ticket ?? '');
  const link = m && Buffer.from(m[1], 'base64url').toString();
  if (!m || crypto.createHash('sha256').update(link).digest('hex').slice(0, 8) !== m[2]) throw new Failure('The ticket was copied wrongly. Copy it again exactly.');
  return inside(base, link, 'The file list');
}

async function request(what, url, init, signal) {
  let res;
  try { res = await fetch(url, { ...init, redirect: 'error', signal }); } catch (e) { throw new Failure(`Could not ${what} (${reason(e)})`); }
  if (!res.ok) {
    await res.body?.cancel();
    throw new Failure(`Could not ${what} (HTTP ${res.status})`);
  }
  return res;
}

async function put(what, url, body, length, signal) {
  const res = await request(`upload ${what}`, url, { method: 'PUT', body, duplex: 'half', headers: { 'content-length': String(length) } }, signal);
  await res.arrayBuffer();
}

/** Runs a program without a shell and keeps the end of its output. Resolves only once it has exited. */
function exec(cmd, args, { keep = 2000, ...options }) {
  return new Promise((resolve) => {
    let log = '', error;
    const child = spawn(cmd, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    for (const stream of [child.stdout, child.stderr]) stream?.setEncoding('utf8').on('data', (d) => { log = (log + d).slice(-keep); });
    child.on('error', (e) => { error = e; });
    child.on('close', (code) => resolve({ code, log, error }));
  });
}

/** ffmpeg's major version, installing ffmpeg first when the machine has none. */
async function ffmpegMajor(signal) {
  const version = () => exec(FFMPEG, ['-version'], { keep: 100_000, signal });
  let v = await version();
  if (v.error?.code === 'ENOENT') {
    const sudo = process.getuid && process.getuid() !== 0 ? ['sudo', '-n'] : [];
    for (const step of [['update'], ['install', '-y', 'ffmpeg']]) {
      const [cmd, ...args] = [...sudo, 'apt-get', ...step];
      // SIGTERM, not SIGKILL: sudo passes it on to apt-get.
      await exec(cmd, args, { signal: AbortSignal.any([signal, AbortSignal.timeout(10 * 60_000)]) });
    }
    v = await version();
  }
  if (v.code !== 0) throw new Failure('Could not install or run ffmpeg');
  return Number(/ffmpeg version n?(\d+)/.exec(v.log)?.[1] ?? 0);
}

async function renderFilm(manifest, base, signal) {
  const { v, files, args, started, out } = manifest;
  if (v !== 1 || !Array.isArray(files) || !Array.isArray(args) || !args.every((a) => typeof a === 'string')) throw new Failure('The file list is not one this script understands');
  // Every name and link is checked before the first request.
  const wanted = files.map((f) => {
    if (typeof f?.name !== 'string' || !/^(fonts\/)?[\w-][\w.-]*$/.test(f.name)) throw new Failure('A file name in the file list is not allowed');
    return { name: f.name, url: inside(base, f.url, `The link for ${f.name}`) };
  });
  const startedUrl = inside(base, started, 'The "started" link');
  const outUrl = inside(base, out, 'The film\'s upload link');
  inside(base, manifest.result, 'The result link'); // used last, checked first
  const within = () => AbortSignal.any([signal, AbortSignal.timeout(TRANSFER_MS)]);

  await put('the start note', startedUrl, '', 0, within());
  const dir = file('job');
  fs.mkdirSync(path.join(dir, 'fonts'), { recursive: true });
  for (const f of wanted) {
    const res = await request(`download ${f.name}`, f.url, {}, within());
    try { await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(path.join(dir, f.name))); } catch (e) { throw new Failure(`Could not download ${f.name} (${reason(e)})`); }
  }

  const line = [...args];
  const graph = line.indexOf('-filter_complex_script');
  if (await ffmpegMajor(signal) >= 7 && graph >= 0) line[graph] = '-/filter_complex';
  const r = await exec(FFMPEG, line, { cwd: dir, signal, killSignal: 'SIGKILL' });
  if (r.code !== 0 || r.error) throw new Failure(`ffmpeg stopped with code ${r.code}`, r.code, r.log);
  const film = path.join(dir, 'out.mp4');
  if (!fs.existsSync(film)) throw new Failure('ffmpeg made no film', r.code, r.log);
  return { film, url: outUrl, log: r.log, within };
}

/** The background half: renders, uploads `out` then `result`, and leaves the outcome for `wait`. */
async function run(base, ticket) {
  const stop = new AbortController();
  let cancelled = false, manifestUrl, manifest;
  // EDIT2 cannot stop this session: it deletes the file list, and we notice. A network error is not a cancel.
  const check = async () => {
    try {
      const res = await fetch(manifestUrl, { redirect: 'error', signal: AbortSignal.timeout(15_000) });
      await res.body?.cancel();
      if (res.status === 403 || res.status === 404) { cancelled = true; stop.abort(); }
    } catch { /* try again next time */ }
    return cancelled;
  };
  for (const s of ['SIGTERM', 'SIGINT']) process.on(s, () => stop.abort());
  const report = async (ok, code, log) => {
    const body = Buffer.from(JSON.stringify({ ok, code, log: log.slice(-2000) }));
    await put('the result', inside(base, manifest.result, 'The result link'), body, body.length, AbortSignal.timeout(60_000));
  };
  let timer, outcome;
  try {
    manifestUrl = openTicket(base, ticket);
    const res = await request('download the file list (is the bucket\'s host under Allowed domains?)', manifestUrl, {}, AbortSignal.timeout(60_000));
    manifest = await res.json().catch(() => { throw new Failure('The file list could not be read'); });
    timer = setInterval(check, CHECK_MS);
    const done = await renderFilm(manifest, base, stop.signal);
    if (await check()) throw new Failure('cancelled');
    await put('the film', done.url, fs.createReadStream(done.film), fs.statSync(done.film).size, done.within());
    if (await check()) throw new Failure('cancelled'); // a film already sent is left to the bucket's expiry rule
    await report(true, 0, done.log);
    outcome = 'DONE';
  } catch (e) {
    let why = stop.signal.aborted ? 'the render was stopped' : reason(e);
    if (manifest && !(await check())) {
      await report(false, e.code ?? null, e instanceof Failure && !stop.signal.aborted ? e.log : why).catch(() => { why += ' (and the result could not be uploaded)'; });
    }
    outcome = `FAILED: ${cancelled ? 'the job was cancelled' : why}`;
  } finally {
    clearInterval(timer);
    fs.rmSync(file('job'), { recursive: true, force: true, maxRetries: 5 });
  }
  fs.writeFileSync(file('outcome.tmp'), outcome);
  fs.renameSync(file('outcome.tmp'), file('outcome'));
}

const alive = () => {
  const pid = Number(read('pid'));
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
};

function start(base, ticket) {
  openTicket(base, ticket);
  if (!read('outcome') && alive()) return console.log('The render is already running. Run: node cloud/render-job.mjs wait');
  fs.mkdirSync(state, { recursive: true });
  for (const name of ['pid', 'outcome', 'job']) fs.rmSync(file(name), { recursive: true, force: true });
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), 'run', base, ticket], { detached: true, stdio: 'ignore', windowsHide: true });
  fs.writeFileSync(file('pid'), String(child.pid));
  child.unref();
  console.log('Started. Run: node cloud/render-job.mjs wait');
}

async function wait() {
  const end = Date.now() + WAIT_MS;
  for (;;) {
    const running = alive(); // asked first: a process that has ended has already written its outcome
    const outcome = read('outcome') || (!running && (read('pid') ? 'FAILED: the render stopped without a result' : 'FAILED: no render was started'));
    if (outcome) {
      console.log(outcome);
      process.exitCode = outcome === 'DONE' ? 0 : 1;
      return;
    }
    if (Date.now() >= end) return console.log('RUNNING');
    await sleep(Math.min(500, end - Date.now()));
  }
}

const [command, base, ticket] = process.argv.slice(2);
try {
  if (command === 'start') start(base, ticket);
  else if (command === 'wait') await wait();
  else if (command === 'run') await run(base, ticket);
  else throw new Failure('Use: node cloud/render-job.mjs start <base> <ticket>, then: node cloud/render-job.mjs wait');
} catch (e) {
  console.error(reason(e));
  process.exitCode = 2;
}
