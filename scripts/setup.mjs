// Gets a fresh clone to fully working, and an existing one up to date: npm packages, the web app, then every local tool.
// Safe to run again at any time: it does only what is missing, and never replaces a tool it did not install itself.
// Everything goes in this folder (.tools, .venv-whisper, .piper, .sculta) without administrator rights. Two caches are
// shared with other programs, in the home folder: the browser (~/.cache/hyperframes) and the speech model (~/.cache/huggingface).
//   node scripts/setup.mjs            set up          node scripts/setup.mjs --check   report only, change nothing
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOOLS = path.join(ROOT, '.tools');
const RECORD = path.join(TOOLS, 'installed.json');
const WIN = process.platform === 'win32';
const EXE = WIN ? '.exe' : '';
const HERE = `${process.platform}-${process.arch}`;

export const say = {
  head: (t) => console.log(`\n== ${t} ==`),
  ok: (t) => console.log(`  [ OK ] ${t}`),
  warn: (t) => console.log(`  [WARN] ${t}`),
  bad: (t) => console.log(`  [FAIL] ${t}`),
};

// ---- what is downloaded -----------------------------------------------------------------------------------------
// Each file comes from its project's own release, at a pinned version, with the sha256 that release publishes.
// `bins` maps a program's path inside the archive to its name here; without it the file is the program itself.

const BTBN = 'https://github.com/BtbN/FFmpeg-Builds/releases/download/autobuild-2026-11-30-12-45';
const RIEDL = 'https://ffmpeg.martin-riedl.de/download/macos';
const YTDLP = 'https://github.com/yt-dlp/yt-dlp/releases/download/2026.12.12';
const SCULTA = 'https://github.com/wrong-nebula/sculta/releases/download/v0.4.7';
const UV = 'https://github.com/astral-sh/uv/releases/download/0.14.0';
const VOICE = 'https://huggingface.co/rhasspy/piper-voices/resolve/v1.0.0/en/en_US/lessac/medium';

const btbn = (build, ext, sha256) => {
  const dir = `ffmpeg-n9.1-7-gb19b76de55-${build}-gpl-9.1`;
  const e = ext === 'zip' ? '.exe' : '';
  return [{ url: `${BTBN}/${dir}.${ext}`, sha256, bins: { [`${dir}/bin/ffmpeg${e}`]: `ffmpeg${e}`, [`${dir}/bin/ffprobe${e}`]: `ffprobe${e}` } }];
};
const riedl = (build, ffmpeg, ffprobe) => [
  { url: `${RIEDL}/${build}/ffmpeg.zip`, sha256: ffmpeg, bins: { ffmpeg: 'ffmpeg' } },
  { url: `${RIEDL}/${build}/ffprobe.zip`, sha256: ffprobe, bins: { ffprobe: 'ffprobe' } },
];
const ytdlp = (file, sha256) => [{ url: `${YTDLP}/${file}`, sha256, name: file.endsWith('.exe') ? 'yt-dlp.exe' : 'yt-dlp' }];
const sculta = (file, sha256) => [{ url: `${SCULTA}/${file}`, sha256, bins: file.endsWith('.zip') ? { 'sculta.exe': 'sculta.exe' } : { sculta: 'sculta' } }];
const uv = (target, sha256) => [target.includes('windows')
  ? { url: `${UV}/uv-${target}.zip`, sha256, bins: { 'uv.exe': 'uv.exe' } }
  : { url: `${UV}/uv-${target}.tar.gz`, sha256, bins: { [`uv-${target}/uv`]: 'uv' } }];

const SCULTA_WIN = sculta('sculta-windows-x86_64.zip', 'e3219806d314595138a8cba5ab9cbee6c8dc3f2d212ceaa5bbff75808eb30eea');
/** Files per tool, then per platform. Windows on ARM runs the x64 build where a project has no ARM one. */
export const FILES = {
  ffmpeg: {
    'win32-x64': btbn('win64', 'zip', '9eed0a1d7afe36f2ecb44c03104a545c62ef87cc017f7d862ea18bffe0204a14'),
    'win32-arm64': btbn('winarm64', 'zip', 'aacf1a4bb73a3da118361d0a7e02dc9a3ebbd805b9218994b1a1cfad2579b73f'),
    'linux-x64': btbn('linux64', 'tar.xz', '1baa4ab43583a6c9882e7c7e61ed3bf16f8f09254c9a4265d616c30fe1fdf173'),
    'linux-arm64': btbn('linuxarm64', 'tar.xz', '4d1269102e02fc809d6564c8c914b955e8210c7cda4a0ae6abaa8601a6388c0f'),
    'darwin-x64': riedl('amd64/1795212433_9.1', '35b3d82cccc2c1d644d49d15f5e57eb913a08ef68f798042c90eecec62c51f1e', '41ca7b7cba7992e33f1da3f1bf54db8ec103a4d387b1bfac3162062e8b1074ad'),
    'darwin-arm64': riedl('arm64/1795207104_9.1', '1f66e9a690a7f1c9e60b012379f8869c11818d1797f45b21dbb2f2564ba61ae1', '6ef2df5f575042923a28537ab37adf936f28bf3e7b85de23a1447ed447ec1dbd'),
  },
  'yt-dlp': {
    'win32-x64': ytdlp('yt-dlp.exe', '4ecf269cf8d492df9a1e5c8b52658a2b531bb18cb7739045229707fa3d8c76b6'),
    'win32-arm64': ytdlp('yt-dlp_arm64.exe', '3d672ebda85418e572033f6239c9f93f1c93b0db4f85460a84e62333e3e2a229'),
    'linux-x64': ytdlp('yt-dlp_linux', '57fb976d662123be366065e364f0f4a8924007c2988c7b1ca3b309201333cc7a'),
    'linux-arm64': ytdlp('yt-dlp_linux_aarch64', '13bfe554bc33a4c476a57f95484ddc3003a67d57381002ce2193005b84cbb81a'),
    'darwin-x64': ytdlp('yt-dlp_macos', '1f5896e8d8f6a29c97ce1b9831923284cbe852d086a52b9d7286065e5bbed619'),
    'darwin-arm64': ytdlp('yt-dlp_macos', '1f5896e8d8f6a29c97ce1b9831923284cbe852d086a52b9d7286065e5bbed619'),
  },
  sculta: {
    'win32-x64': SCULTA_WIN,
    'win32-arm64': SCULTA_WIN,
    'linux-x64': sculta('sculta-linux-x86_64-musl.tar.gz', '6372c368ff2fd2c5525d400ef1746ea8765617c0c0f701809933027d6d107f29'),
    'linux-arm64': sculta('sculta-linux-aarch64-musl.tar.gz', '214a9b47ebfdcca1d7e2f16b012c8f73300663c81f85b783384d12f1ae4e532d'),
    'darwin-x64': sculta('sculta-macos-x86_64.tar.gz', 'df10df3d161469af1540b35d14dcd3450871097845d17a4dda5904c4a93af9cc'),
    'darwin-arm64': sculta('sculta-macos-aarch64.tar.gz', '5dad2c36edd2341759995ee164d1462e0f54d67aeedbf73d1cc2a4467e7ae554'),
  },
  uv: {
    'win32-x64': uv('x86_64-pc-windows-msvc', '4599e5fcab7f4eb1c1524c2ead0a95f825971b5d32015cdc22477193b4b7e27f'),
    'win32-arm64': uv('aarch64-pc-windows-msvc', '8499027486706f43a068b484e8ff22cc2eafe84d9207da46de848832544ff404'),
    'linux-x64': uv('x86_64-unknown-linux-gnu', '5ef099434875a9c9178db4c6d058b829f9b0619aaf9258ee38dec848acc216b9'),
    'linux-arm64': uv('aarch64-unknown-linux-gnu', '8c02faed8eca1fba99194a9ee56c4795ff78d894bb28559cc2898257d7a88fef'),
    'darwin-x64': uv('x86_64-apple-darwin', '07fdb9ee2c47f75a690aa112499a47795d16f4d4c6003e1fb039d129a7f75f45'),
    'darwin-arm64': uv('aarch64-apple-darwin', '9f29a3f22aff771cb5695eb5e3f77e359177e6d09ea0278b0aa3928ec6b63fb1'),
  },
};
// The .onnx comes last: the server takes a voice's presence from it.
export const VOICE_FILES = [
  { url: `${VOICE}/en_US-lessac-medium.onnx.json`, sha256: 'efe19c417bed055f2d69908248c6ba650fa135bc868b0e6abb3da181dab690a0', name: 'en_US-lessac-medium.onnx.json' },
  { url: `${VOICE}/en_US-lessac-medium.onnx`, sha256: '5efe09e69902187827af646e1a6e9d269dee769f9877d17b16b1b46eeaaf019f', name: 'en_US-lessac-medium.onnx' },
];
// From npm and PyPI, whose own tools check what they download. PYPI_UNTIL fixes the versions these packages pull in.
const CLAUDE = '@anthropic-ai/claude-code@2.1.352';
const PYPI_UNTIL = '2026-12-20T00:00:00Z';
/** Package, and the folder or file it leaves in site-packages. */
const PY_PACKAGES = {
  'faster-whisper==1.2.1': 'faster_whisper', 'numpy==2.2.6': 'numpy', 'scipy==1.18.1': 'scipy', 'soxr==1.2.0': 'soxr',
  'soundfile==0.14.0': 'soundfile.py', 'opencv-python-headless==4.12.0.88': 'cv2', 'aksharamukha==2.3': 'aksharamukha',
};
const PIPER = { 'piper-tts==1.9.2': 'piper_tts' };

// ---- helpers ----------------------------------------------------------------------------------------------------

const exists = (p) => !!p && fs.existsSync(p);
const readJson = (p) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return {}; } };
const record = (name, value) => {
  fs.mkdirSync(TOOLS, { recursive: true });
  fs.writeFileSync(RECORD, JSON.stringify({ ...readJson(RECORD), [name]: value }, null, 2));
};
const why = (e) => String(e?.cause?.message ?? e?.message ?? e).trim().split('\n').slice(-3).join(' | ').slice(0, 400);

/** Runs a program without showing its output; throws with its last words when it fails. */
function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { cwd: ROOT, encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024, ...opts });
  if (r.error || r.status !== 0) throw new Error(r.error?.message ?? (r.stderr?.trim() || r.stdout?.trim() || `${path.basename(cmd)} ended with code ${r.status}`));
  return r.stdout ?? '';
}
const works = (cmd, args) => { try { run(cmd, args, { timeout: 60_000 }); return true; } catch { return false; } };
/** npm through a shell, because on Windows it is a .cmd file. `line` is always fixed text. */
const npm = (line, cwd = ROOT) => run(`npm ${line}`, [], { cwd, shell: true, stdio: ['ignore', 'inherit', 'inherit'] });

/** A program on PATH, or where Claude Code's own installer puts it (a new terminal may not have that on PATH yet). */
function onPath(name) {
  const dirs = [...(process.env.PATH ?? '').split(path.delimiter), path.join(os.homedir(), '.local', 'bin')].filter(Boolean);
  const names = WIN ? [`${name}.exe`, `${name}.cmd`] : [name];
  return dirs.flatMap((d) => names.map((n) => path.join(d, n))).find((p) => { try { fs.accessSync(p, fs.constants.X_OK); return fs.statSync(p).isFile(); } catch { return false; } });
}

/** Renames, waiting out the moment Windows' virus scanner holds a file that was just written. */
async function move(from, to) {
  for (let i = 0; ; i++) {
    try { fs.rmSync(to, { recursive: true, force: true }); return fs.renameSync(from, to); }
    catch (e) { if (i >= 10 || !['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) throw e; await new Promise((r) => setTimeout(r, 500)); }
  }
}

async function sha256(file) {
  const h = crypto.createHash('sha256');
  await pipeline(fs.createReadStream(file), h);
  return h.digest('hex');
}

/** Shows how far a download is, in a window; a log gets nothing. */
const progress = (name, res) => async function* (chunks) {
  const total = Number(res.headers.get('content-length'));
  let got = 0;
  for await (const c of chunks) {
    got += c.length;
    if (process.stdout.isTTY && total) process.stdout.write(`\r    ${name} ${Math.floor((got / total) * 100)}%  `);
    yield c;
  }
  if (process.stdout.isTTY) process.stdout.write('\n');
};

/**
 * Downloads `url` to `dest`. It stays `dest.part` until its sha256 matches, so a cut-off download is never taken for a
 * whole one; the next try goes on from where it stopped.
 */
export async function download({ url, sha256: want }, dest, tries = 4) {
  const part = `${dest}.part`;
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  for (let i = 1; ; i++) {
    try {
      const have = exists(part) ? fs.statSync(part).size : 0;
      const res = await fetch(url, { headers: have ? { Range: `bytes=${have}-` } : {} });
      if (res.status !== 416) { // 416: .part already holds the whole file
        if (!res.ok) throw new Error(`${new URL(url).host} answered ${res.status}`);
        await pipeline(Readable.fromWeb(res.body), progress(path.basename(url), res), fs.createWriteStream(part, { flags: res.status === 206 ? 'a' : 'w' }));
      } else await res.body?.cancel();
      if (await sha256(part) !== want) {
        fs.rmSync(part, { force: true });
        throw new Error(`${path.basename(url)} is not the file its project published (its checksum differs)`);
      }
      return await move(part, dest);
    } catch (e) {
      if (i >= tries) throw e;
      await new Promise((r) => setTimeout(r, 1000 * i));
    }
  }
}

/** Installs a pinned release into `dir` (which is replaced whole), after `test` has run the new program. */
async function installFiles(name, dir, test) {
  const files = FILES[name][HERE];
  if (!files) throw new Error(`its project has no version for this computer (${HERE})`);
  const work = path.join(TOOLS, 'tmp', name);
  const out = path.join(work, 'out');
  fs.rmSync(out, { recursive: true, force: true });
  fs.mkdirSync(out, { recursive: true });
  // Windows' own tar reads .zip; a tar from Git earlier on PATH does not. macOS's reads both, Linux's needs only .tar.*.
  const tar = WIN ? path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
  for (const f of files) {
    const file = path.join(work, path.basename(f.url));
    if (!exists(file) || await sha256(file) !== f.sha256) await download(f, file);
    if (!f.bins) fs.renameSync(file, path.join(out, f.name));
    else {
      const x = path.join(work, 'x');
      fs.rmSync(x, { recursive: true, force: true });
      fs.mkdirSync(x);
      run(tar, ['-xf', file, '-C', x, ...Object.keys(f.bins)]);
      for (const [from, to] of Object.entries(f.bins)) fs.renameSync(path.join(x, from), path.join(out, to));
    }
  }
  for (const b of fs.readdirSync(out)) fs.chmodSync(path.join(out, b), 0o755);
  test(out);
  await move(out, dir);
  fs.rmSync(work, { recursive: true, force: true });
  record(name, files.map((f) => f.sha256).join());
}
/** False when setup installed this tool from an older pin, so it is replaced. Tools setup did not install are left alone. */
const current = (name) => { const r = readJson(RECORD)[name]; return !r || r === (FILES[name][HERE] ?? []).map((f) => f.sha256).join(); };

// ---- npm packages and the web app -------------------------------------------------------------------------------

function hashOf(entries) {
  const h = crypto.createHash('sha256');
  const add = (p) => {
    if (!exists(p)) return;
    if (fs.statSync(p).isDirectory()) { for (const n of fs.readdirSync(p).sort()) if (n !== 'node_modules' && n !== 'dist') add(path.join(p, n)); }
    else h.update(path.relative(ROOT, p).replaceAll('\\', '/')).update('\0').update(fs.readFileSync(p)).update('\0');
  };
  entries.forEach((e) => add(path.join(ROOT, e)));
  return h.digest('hex');
}
const same = (file, value) => { try { return fs.readFileSync(file, 'utf8') === value; } catch { return false; } };

const packages = {
  name: 'EDIT2\'s own packages', mb: () => (exists(path.join(ROOT, 'node_modules')) ? 0 : 400), fatal: true,
  stamp: path.join(ROOT, 'node_modules', '.edit2-setup'),
  hash: () => hashOf(['package-lock.json']),
  found() { return same(this.stamp, this.hash()) && 'up to date'; },
  install() {
    // An existing folder is brought up to date in place; --no-save keeps package-lock.json as it is in Git.
    npm(`${exists(path.join(ROOT, 'node_modules')) ? 'install --no-save' : 'ci'} --include=dev --no-audit --no-fund`);
    fs.writeFileSync(this.stamp, this.hash());
  },
  fix: 'Check the internet connection and run this again.',
};
const webApp = {
  name: 'Web app', mb: () => 0, fatal: true,
  stamp: path.join(ROOT, 'apps/web/dist/.edit2-setup'), // the build empties this folder first, so a cut-off build has no stamp
  hash: () => hashOf(['package-lock.json', 'apps/web', 'packages/shared']),
  found() { return exists(path.join(ROOT, 'apps/web/dist/index.html')) && same(this.stamp, this.hash()) && 'built'; },
  install() { npm('run build'); fs.writeFileSync(this.stamp, this.hash()); },
  fix: 'The messages above say what stopped the build.',
};

// ---- the tools --------------------------------------------------------------------------------------------------

/** Some builds leave out what EDIT2 needs: libass burns captions in, x264 and LAME write the exports. */
function ffmpegComplete(bin) {
  try {
    const enc = run(bin, ['-hide_banner', '-encoders']);
    return enc.includes('libx264') && enc.includes('libmp3lame') && / ass +V->V/.test(run(bin, ['-hide_banner', '-filters']));
  } catch { return false; }
}
const ffmpeg = {
  name: 'ffmpeg', mb: () => ({ win32: 205, darwin: 65 })[process.platform] ?? 65, fatal: true,
  found() {
    const { FFMPEG_PATH, FFPROBE_PATH } = process.env;
    if (FFMPEG_PATH && FFPROBE_PATH) return works(FFMPEG_PATH, ['-version']) && works(FFPROBE_PATH, ['-version']) && FFMPEG_PATH;
    const own = path.join(TOOLS, 'ffmpeg', `ffmpeg${EXE}`);
    if (exists(own)) return current('ffmpeg') && own;
    const bin = onPath('ffmpeg');
    return bin && onPath('ffprobe') && ffmpegComplete(bin) && bin;
  },
  install: () => installFiles('ffmpeg', path.join(TOOLS, 'ffmpeg'), (d) => {
    run(path.join(d, `ffprobe${EXE}`), ['-version']);
    if (!ffmpegComplete(path.join(d, `ffmpeg${EXE}`))) throw new Error('the downloaded ffmpeg does not start here');
  }),
  fix: 'Check the internet connection and run this again, or install ffmpeg yourself (https://ffmpeg.org/download.html).',
};

const claudeDir = path.join(TOOLS, 'claude');
const claudePkg = path.join(claudeDir, 'node_modules/@anthropic-ai/claude-code');
const claude = {
  name: 'Claude Code', mb: () => 90, without: 'the AI features',
  own: () => (WIN ? path.join(claudePkg, 'bin/claude.exe') : path.join(claudeDir, 'node_modules/.bin/claude')),
  found() {
    if (exists(process.env.CLAUDE_CLI_PATH)) return process.env.CLAUDE_CLI_PATH;
    const own = this.own();
    return onPath('claude') || (exists(own) && readJson(RECORD).claude === CLAUDE && own);
  },
  install() {
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.writeFileSync(path.join(claudeDir, 'package.json'), '{ "private": true }\n'); // keeps npm in this folder
    npm(`install ${CLAUDE} --no-audit --no-fund`, claudeDir);
    // npm 12 skips install scripts by default; this one puts the program in place.
    if (!works(this.own(), ['--version'])) run(process.execPath, ['install.cjs'], { cwd: claudePkg });
    run(this.own(), ['--version']);
    record('claude', CLAUDE);
  },
  fix: 'Install it from https://code.claude.com/docs/en/setup and run this again.',
};

/** Whether this computer's Claude Code is signed in; null when that cannot be told. Reads only `loggedIn`. */
export function claudeSignedIn() {
  const bin = claude.found();
  if (!bin) return null;
  const r = spawnSync(bin, ['auth', 'status'], { encoding: 'utf8', windowsHide: true, timeout: 20_000 });
  try { return JSON.parse(r.stdout).loggedIn === true; } catch { return null; }
}

const venv = path.join(ROOT, '.venv-whisper');
const venvPython = () => ['Scripts/python.exe', 'bin/python', 'bin/python3'].map((r) => path.join(venv, r)).find(exists);
const hasPiperProgram = () => exists(process.env.PIPER_PATH)
  || ['.piper/piper/piper.exe', '.piper/piper/piper', '.piper/piper.exe'].some((r) => exists(path.join(ROOT, r)));
function missingPackages() {
  const libs = exists(path.join(venv, 'lib')) ? fs.readdirSync(path.join(venv, 'lib')).map((d) => path.join(venv, 'lib', d, 'site-packages')) : [];
  const site = [path.join(venv, 'Lib/site-packages'), ...libs].find(exists) ?? venv;
  const want = { ...(process.env.WHISPER_PYTHON ? {} : PY_PACKAGES), ...(hasPiperProgram() ? {} : PIPER) };
  return Object.entries(want).filter(([, file]) => !exists(path.join(site, file))).map(([spec]) => spec);
}
const python = {
  name: 'Transcription and audio tools', without: 'transcription, captions and film scores',
  mb: () => (missingPackages().length ? 420 : 0),
  model: () => process.env.WHISPER_MODEL || 'base',
  pin() { return [...Object.keys({ ...PY_PACKAGES, ...PIPER }), this.model()].join(' '); },
  found({ check }) {
    if (process.env.WHISPER_PYTHON && hasPiperProgram()) return process.env.WHISPER_PYTHON;
    // Packages on disk may be half installed: only the record says they have been run. --check does not run them.
    return venvPython() && !missingPackages().length && (check || readJson(RECORD).python === this.pin()) && venvPython();
  },
  async install() {
    const missing = missingPackages();
    if (missing.length) {
      const uvDir = path.join(TOOLS, 'uv');
      const bin = path.join(uvDir, `uv${EXE}`);
      if (!exists(bin) || !current('uv')) await installFiles('uv', uvDir, (d) => run(path.join(d, `uv${EXE}`), ['--version']));
      const cache = path.join(TOOLS, 'uv-cache');
      const env = {
        ...process.env, UV_NO_CONFIG: '1', UV_PYTHON_INSTALL_DIR: path.join(TOOLS, 'python'), UV_PYTHON_INSTALL_BIN: '0',
        UV_PYTHON_INSTALL_REGISTRY: '0', UV_CACHE_DIR: process.env.UV_CACHE_DIR ?? cache, UV_HTTP_TIMEOUT: '120',
      };
      const show = { env, stdio: ['ignore', 'inherit', 'inherit'] };
      // A Python 3.13 already here is used; otherwise uv fetches one into .tools. Windows on ARM needs x64: the speech engine has no ARM build.
      if (!venvPython()) run(bin, ['venv', '--allow-existing', '--python', HERE === 'win32-arm64' ? 'cpython-3.13-windows-x86_64' : '3.13', venv], show);
      run(bin, ['pip', 'install', '--python', venvPython(), ...['ctranslate2', 'onnxruntime', 'av', 'scipy', 'numpy', 'opencv-python-headless'].flatMap((p) => ['--only-binary', p]), '--exclude-newer', PYPI_UNTIL, ...missing], show);
      fs.rmSync(cache, { recursive: true, force: true });
    }
    // Loads every package once, and fetches the speech model so the first transcription does not have to.
    if (!process.env.WHISPER_PYTHON) run(venvPython(), ['-I', '-c', 'import sys, scipy, soxr, soundfile, cv2\nfrom faster_whisper import download_model\ndownload_model(sys.argv[1])', this.model()], { env: { ...process.env, HF_HUB_DISABLE_TELEMETRY: '1' } });
    record('python', this.pin());
  },
  fix: 'Check the internet connection and run this again. If it keeps failing, delete the .venv-whisper folder first.',
};

const voice = {
  name: 'Voice for narration', mb: () => 63, without: 'spoken narration',
  dir: path.join(ROOT, '.piper'),
  found() {
    if (exists(process.env.PIPER_VOICE)) return process.env.PIPER_VOICE;
    const onnx = exists(this.dir) && fs.readdirSync(this.dir).find((f) => f.toLowerCase().endsWith('.onnx'));
    return onnx && path.join(this.dir, onnx);
  },
  async install() { for (const f of VOICE_FILES) await download(f, path.join(this.dir, f.name)); },
  fix: 'Check the internet connection and run this again.',
};

const ytDlp = {
  name: 'yt-dlp', mb: () => 40, without: 'YouTube links in Clips (uploads still work)',
  found() {
    if (process.env.YT_DLP_PATH) return process.env.YT_DLP_PATH; // 'off' is a choice too
    const own = path.join(TOOLS, 'yt-dlp', `yt-dlp${EXE}`);
    if (exists(own)) return current('yt-dlp') && own;
    return onPath('yt-dlp');
  },
  install: () => installFiles('yt-dlp', path.join(TOOLS, 'yt-dlp'), (d) => run(path.join(d, `yt-dlp${EXE}`), ['--version'])),
  fix: 'Check the internet connection and run this again.',
};

const scultaTool = {
  name: 'Sculta (3D models)', mb: () => 4, without: 'modelled 3D objects in films (scenes still use three.js)',
  found() {
    if (process.env.SCULTA_PATH !== undefined) return process.env.SCULTA_PATH || 'turned off';
    const own = path.join(ROOT, '.sculta', `sculta${EXE}`);
    return exists(own) && current('sculta') && own;
  },
  install: () => installFiles('sculta', path.join(ROOT, '.sculta'), (d) => run(path.join(d, `sculta${EXE}`), ['--version'])),
  fix: 'Check the internet connection and run this again.',
};

const NO_LINUX_ARM = HERE === 'linux-arm64';
const browser = {
  name: 'Browser for rendering scenes', mb: () => 120, without: 'animated scenes and film rendering',
  found() {
    const { HYPERFRAMES_BROWSER_PATH, HYPERFRAMES_CACHE_DIR } = process.env;
    if (exists(HYPERFRAMES_BROWSER_PATH)) return HYPERFRAMES_BROWSER_PATH;
    if (NO_LINUX_ARM) return onPath('chromium') || onPath('chromium-browser') || onPath('google-chrome');
    const dir = path.join(HYPERFRAMES_CACHE_DIR ?? path.join(os.homedir(), '.cache/hyperframes'), 'chrome/chrome-headless-shell');
    return exists(dir) && fs.readdirSync(dir).flatMap((v) => fs.readdirSync(path.join(dir, v)).map((d) => path.join(dir, v, d, `chrome-headless-shell${EXE}`))).find(exists);
  },
  install() {
    if (NO_LINUX_ARM) throw new Error('Google has no such browser for Linux on ARM');
    // HyperFrames fetches the exact version it renders with, from Google.
    run(process.execPath, [path.join(ROOT, 'node_modules/hyperframes/bin/hyperframes.mjs'), 'browser', 'ensure'],
      { env: { ...process.env, HYPERFRAMES_NO_TELEMETRY: '1', HYPERFRAMES_NO_UPDATE_CHECK: '1' } });
    const bin = this.found();
    if (!bin) throw new Error('the download left no browser');
    if (process.platform === 'linux') run(bin, ['--version']); // fails when the system lacks a library it needs
  },
  fix: NO_LINUX_ARM ? 'Install your system\'s chromium package.'
    : process.platform === 'linux' ? 'If it says a library is missing, run: sudo npx playwright install-deps chromium' : 'Check the internet connection and run this again.',
};

// ---- run --------------------------------------------------------------------------------------------------------

/** One setup at a time: a second double-click during the long first run must not write the same files. */
function lock() {
  const file = path.join(TOOLS, 'setup.lock');
  fs.mkdirSync(TOOLS, { recursive: true });
  const pid = Number(exists(file) && fs.readFileSync(file, 'utf8'));
  if (pid) {
    let alive = true;
    try { process.kill(pid, 0); } catch (e) { alive = e.code === 'EPERM'; }
    if (alive) throw new Error(`Setup is already running in another window. If it is not, delete ${file} and try again.`);
    fs.rmSync(file, { force: true });
  }
  fs.writeFileSync(file, String(process.pid), { flag: 'wx' });
  process.once('exit', () => fs.rmSync(file, { force: true }));
}

/** Sets up what is missing. False when EDIT2 cannot start; a missing optional tool is only reported. */
export async function setup({ check = false } = {}) {
  say.head(check ? 'Checking' : 'Setting up');
  if (Number(process.versions.node.split('.')[0]) < 22) {
    say.bad(`Node ${process.versions.node} is too old: EDIT2 needs version 22 or newer. Install it from https://nodejs.org and run this again.`);
    return false;
  }
  say.ok(`Node ${process.versions.node}`);
  if (!check) lock();

  const missing = [];
  for (const t of [ffmpeg, packages, webApp, claude, python, voice, ytDlp, scultaTool, browser]) {
    const at = t.found({ check });
    if (at) say.ok(`${t.name}: ${at}`);
    else { missing.push(t); if (check) (t.fatal ? say.bad : say.warn)(`${t.name}: ${t.fatal ? 'missing or out of date' : `missing. Without it: no ${t.without}`}`); }
  }
  if (check || !missing.length) return !missing.some((t) => t.fatal);

  const mb = missing.reduce((n, t) => n + t.mb(), 0);
  if (mb) {
    // Unpacked, the tools take about three times their download.
    const disk = fs.statfsSync(ROOT), free = Math.round((disk.bavail * disk.bsize) / 1048576), need = mb * 3 + 500;
    console.log(`\n  Downloading about ${mb} MB. This happens once and can take several minutes.`);
    if (free < need) {
      say.bad(`The disk has ${free} MB free and this needs about ${need} MB. Free some space and run this again.`);
      return false;
    }
  }
  for (const t of missing) {
    console.log(`\n  ${t.name}...`);
    try { await t.install(); say.ok(t.name); }
    catch (e) {
      if (t.fatal) { say.bad(`${t.name} could not be set up: ${why(e)}\n         ${t.fix}`); return false; }
      say.warn(`${t.name} could not be set up, so there will be no ${t.without}. ${t.fix}\n         Reason: ${why(e)}`);
    }
  }
  return true;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  try { process.exitCode = await setup({ check: process.argv.includes('--check') }) ? 0 : 1; }
  catch (e) { say.bad(why(e)); process.exitCode = 1; }
}
