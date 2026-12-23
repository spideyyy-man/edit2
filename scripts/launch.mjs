// Starts, stops and checks EDIT2 on Windows, macOS and Linux: node scripts/launch.mjs start | stop | status
// START_EDIT2.bat, STOP_EDIT2.bat, EDIT2_STATUS.bat, start.sh and stop.sh only call this.
// A forgotten password: node scripts/launch.mjs reset-password <email>
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { claudeSignedIn, ROOT, say, setup } from './setup.mjs';

const WIN = process.platform === 'win32';
const DATA = path.resolve(process.env.DATA_DIR ?? path.join(ROOT, 'data'));
const PID_FILE = path.join(DATA, 'edit2-server.pid');
const STOP_FILE = path.join(DATA, 'stop-request'); // see apps/server/src/stopFile.ts
const LOG = path.join(ROOT, 'logs', 'server.log');
const PORT = Number(process.env.PORT || 8799);
const HOST = process.env.HOST || '127.0.0.1';
const REACH = HOST === '0.0.0.0' ? '127.0.0.1' : HOST; // where this computer reaches a server that listens everywhere
const URL_ = `http://${REACH}:${PORT}`;
const STOP = WIN ? 'STOP_EDIT2.bat' : 'sh stop.sh';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The running server's process id, or null. The number alone is not trusted: after a restart it can be another program's. */
function serverPid() {
  let pid = 0;
  try { pid = Number(fs.readFileSync(PID_FILE, 'utf8').trim()); } catch { /* never started */ }
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const r = WIN
    ? spawnSync('powershell', ['-NoProfile', '-Command', `(Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').CommandLine`], { encoding: 'utf8', windowsHide: true })
    : spawnSync('ps', ['-ww', '-o', 'command=', '-p', String(pid)], { encoding: 'utf8' });
  const line = (r.stdout ?? '').toLowerCase();
  return line.includes(ROOT.toLowerCase()) && line.includes('main.ts') ? pid : null;
}

const portBusy = () => new Promise((resolve) => {
  const s = net.connect({ port: PORT, host: REACH, timeout: 2000 });
  s.once('connect', () => { s.destroy(); resolve(true); });
  for (const e of ['error', 'timeout']) s.once(e, () => { s.destroy(); resolve(false); });
});

async function health() {
  try {
    const r = await fetch(`${URL_}/api/health`, { signal: AbortSignal.timeout(4000) });
    const j = await r.json();
    return j.ok ? j : null;
  } catch { return null; }
}

/** Before the first account exists the server writes a one-time code; the page opens with it, so whoever is at this computer becomes the administrator. */
function openUrl() {
  try { return `${URL_}/?setup=${fs.readFileSync(path.join(DATA, 'setup-code.txt'), 'utf8').trim()}`; } catch { return URL_; }
}
function openBrowser() {
  const url = openUrl();
  console.log(`\n  Open ${url}`);
  if (process.env.CI) return;
  const [cmd, args] = WIN ? ['rundll32', ['url.dll,FileProtocolHandler', url]] : [process.platform === 'darwin' ? 'open' : 'xdg-open', [url]];
  spawn(cmd, args, { stdio: 'ignore', detached: true }).on('error', () => { /* no browser here: the address is on screen */ }).unref();
}

const lastLines = () => { try { return fs.readFileSync(LOG, 'utf8').trim().split('\n').slice(-20).map((l) => `    ${l}`).join('\n'); } catch { return ''; } };

/** Waits for the server to answer; the first start makes the database, which takes about a minute. */
async function waitHealthy(alive) {
  for (const end = Date.now() + 180_000; Date.now() < end; await sleep(700)) {
    const h = await health();
    if (h) return h;
    if (!alive()) { say.bad(`The server stopped while starting. Its last messages (${LOG}):\n${lastLines()}`); return null; }
  }
  say.bad(`The server did not answer within 3 minutes. Its last messages (${LOG}):\n${lastLines()}`);
  return null;
}

async function start() {
  console.log(`EDIT2 in ${ROOT}`);
  const running = serverPid();
  if (running) {
    if (!await waitHealthy(() => serverPid() !== null)) return 1;
    say.ok(`EDIT2 is already running at ${URL_}. After an update, stop it (${STOP}) and start it again.`);
    openBrowser();
    return 0;
  }
  if (await portBusy()) {
    say.bad(`Port ${PORT} is used by another program. Close it, or set PORT to a free port, and start again.`);
    return 1;
  }
  if (!await setup()) return 1;

  say.head('Starting');
  fs.mkdirSync(DATA, { recursive: true });
  fs.mkdirSync(path.dirname(LOG), { recursive: true });
  fs.rmSync(STOP_FILE, { force: true });
  try { fs.renameSync(LOG, path.join(ROOT, 'logs', 'server.previous.log')); } catch { /* the first start, or the file is open */ }
  const log = fs.openSync(LOG, 'w');
  // The full path of main.ts is how serverPid() knows this process again.
  const child = spawn(fs.realpathSync(process.execPath), ['--import', 'tsx', path.join(ROOT, 'apps/server/src/main.ts')], {
    // DATA_DIR in full: a relative one means the folder this was started from, and the server runs in ROOT.
    cwd: ROOT, env: { ...process.env, PORT: String(PORT), HOST, EDIT2_STOP_FILE: STOP_FILE, ...(process.env.DATA_DIR ? { DATA_DIR: DATA } : {}) }, stdio: ['ignore', log, log], detached: true, windowsHide: true,
  });
  let ended = false;
  child.once('exit', () => { ended = true; });
  child.once('error', () => { ended = true; });
  child.unref();
  if (child.pid) fs.writeFileSync(PID_FILE, String(child.pid));
  const h = await waitHealthy(() => !ended);
  if (!h) return 1;
  say.ok(`EDIT2 is running at ${URL_}`);
  if (claudeSignedIn() === false) say.warn('Claude is not signed in yet. In EDIT2, open Settings, then "Your Claude", to connect it.');
  openBrowser();
  console.log(`  To stop it: ${STOP}`);
  return 0;
}

async function stop() {
  const pid = serverPid();
  if (!pid) {
    fs.rmSync(PID_FILE, { force: true });
    if (await portBusy()) say.warn(`EDIT2 is not running. Another program uses port ${PORT}; it was left alone.`);
    else say.ok('EDIT2 is not running.');
    return 0;
  }
  // The server leads its own group, so its renders and their browsers end with it.
  const signal = (s) => { try { process.kill(-pid, s); } catch { try { process.kill(pid, s); } catch { /* gone */ } } };
  if (WIN) {
    // Asked first, so running work goes back in the queue and the database closes; then the server and its tools are ended.
    try {
      fs.writeFileSync(STOP_FILE, String(pid));
      for (let i = 0; i < 40 && fs.existsSync(STOP_FILE); i++) await sleep(500);
    } catch { /* cannot be asked: ended below */ }
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true });
    fs.rmSync(STOP_FILE, { force: true });
  } else signal('SIGTERM');
  for (let i = 0; i < 40 && serverPid(); i++) {
    if (i === 30 && !WIN) signal('SIGKILL');
    await sleep(500);
  }
  if (serverPid()) { say.bad(`EDIT2 (process ${pid}) did not stop.`); return 1; }
  fs.rmSync(PID_FILE, { force: true });
  say.ok('EDIT2 has stopped.');
  return 0;
}

async function status() {
  const pid = serverPid(), h = await health();
  if (pid && h) say.ok(`EDIT2 is running at ${URL_} (process ${pid}, database ${h.db}, worker ${h.worker ? 'on' : 'off'})`);
  else if (pid) say.warn(`EDIT2 is starting, or not answering (process ${pid}). Its messages are in ${LOG}`);
  else say.warn(`EDIT2 is not running.${await portBusy() ? ` Another program uses port ${PORT}.` : ''}`);
  await setup({ check: true });
  const signedIn = claudeSignedIn();
  if (signedIn !== null) (signedIn ? say.ok : say.warn)(signedIn ? 'Claude is signed in' : 'Claude is not signed in: in EDIT2, open Settings, then "Your Claude".');
  return 0;
}

/** Leaves a one-time code's hash in the data folder and shows the code here, so only someone at this computer can use it. */
async function resetPassword() {
  const email = (process.argv[3] ?? '').trim().toLowerCase();
  if (!email.includes('@')) { say.bad('Add the email address of the account: node scripts/launch.mjs reset-password you@example.com'); return 2; }
  const code = crypto.randomBytes(12).toString('base64url');
  const file = path.join(DATA, 'reset-code.json');
  fs.mkdirSync(DATA, { recursive: true });
  fs.rmSync(file, { force: true });
  fs.writeFileSync(file, JSON.stringify({ email, hash: crypto.createHash('sha256').update(code).digest('hex'), createdAt: Date.now() }), { mode: 0o600 });
  say.ok(`Code: ${code}`);
  console.log(`  In EDIT2 (${URL_}), choose "Forgot your password?" on the sign-in page and enter ${email}, this code and a new password.\n  The code works once, within 30 minutes. It works only if that email has an account here.`);
  return 0;
}

const command = { start, stop, status, 'reset-password': resetPassword }[process.argv[2]];
if (!command) { console.error('Usage: node scripts/launch.mjs start | stop | status | reset-password <email>'); process.exit(2); }
try { process.exit(await command()); }
catch (e) { say.bad(e.message); process.exit(1); }
