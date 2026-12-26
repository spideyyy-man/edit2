import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertIsolated } from './isolation';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

/**
 * Lets this process, and everything it starts, find the tools scripts/setup.mjs put in `.tools`. They go before PATH,
 * because setup installs one only when PATH has none that is good enough. Claude Code goes after it: a person's own
 * installation keeps itself up to date.
 */
export function localToolsPath(base: string, current: string, home = os.homedir()): string {
  const tools = path.join(base, '.tools');
  const claude = path.join(tools, 'claude/node_modules', process.platform === 'win32' ? '@anthropic-ai/claude-code/bin' : '.bin');
  const have = current.split(path.delimiter);
  const add = (dirs: string[]) => dirs.filter((d) => !have.includes(d) && fs.existsSync(d));
  return [...add([path.join(tools, 'ffmpeg'), path.join(tools, 'yt-dlp')]), ...have, ...add([path.join(home, '.local/bin'), claude])].filter(Boolean).join(path.delimiter);
}

/**
 * The browser setup fetched for HyperFrames, for offline scene rendering on a computer without Playwright's own
 * Chromium (which sceneRender.ts finds, and prefers, by itself).
 */
function detectChrome(): string {
  const fromEnv = process.env.CHROME_PATH ?? process.env.PLAYWRIGHT_CHROME_PATH;
  if (fromEnv !== undefined) return fromEnv;
  const list = (dir: string) => { try { return fs.readdirSync(dir); } catch { return []; } };
  const home = os.homedir();
  const playwright = [process.env.PLAYWRIGHT_BROWSERS_PATH ?? '', ...['AppData/Local', '.cache', 'Library/Caches'].map((d) => path.join(home, d, 'ms-playwright'))];
  if (playwright.some((d) => d && list(d).some((e) => e.startsWith('chromium')))) return '';
  const shells = path.join(process.env.HYPERFRAMES_CACHE_DIR ?? path.join(home, '.cache/hyperframes'), 'chrome/chrome-headless-shell');
  return list(shells).flatMap((v) => list(path.join(shells, v)).map((d) => path.join(shells, v, d, process.platform === 'win32' ? 'chrome-headless-shell.exe' : 'chrome-headless-shell')))
    .find((p) => fs.existsSync(p)) ?? '';
}

/**
 * Local, keyless speech-to-text runs faster-whisper in a Python interpreter. If WHISPER_PYTHON is not
 * set, auto-detect a `.venv-whisper` created in the repo root (see README / setup), so captioning works
 * out of the box once that venv exists — no API key, nothing leaves the machine.
 */
function detectWhisperPython(): string {
  if (process.env.WHISPER_PYTHON) return process.env.WHISPER_PYTHON;
  for (const rel of ['.venv-whisper/Scripts/python.exe', '.venv-whisper/bin/python', '.venv-whisper/bin/python3']) {
    const p = path.join(root, rel);
    try { if (fs.existsSync(p)) return p; } catch { /* ignore */ }
  }
  return '';
}

/**
 * Local, keyless text-to-speech via Piper + a voice model. If PIPER_PATH is not set, auto-detect the Piper executable
 * in a `.piper` folder in the repo root, or the one setup installs in `.venv-whisper`, and the first .onnx voice in `.piper`,
 * so generated narration can be voiced offline with no API key. Empty = no local TTS (narration stays
 * a written script unless an OpenAI key is set).
 */
function detectPiper(): { path: string; voice: string } {
  const binFromEnv = process.env.PIPER_PATH;
  const candidates = binFromEnv ? [binFromEnv] : ['.piper/piper/piper.exe', '.piper/piper/piper', '.piper/piper.exe', '.piper/piper', '.venv-whisper/Scripts/piper.exe', '.venv-whisper/bin/piper'].map((r) => path.join(root, r));
  let bin = '';
  for (const p of candidates) { try { if (fs.statSync(p).isFile()) { bin = p; break; } } catch { /* ignore */ } }
  let voice = process.env.PIPER_VOICE ?? '';
  if (bin && !voice) {
    try {
      const dir = path.join(root, '.piper');
      const onnx = fs.readdirSync(dir).find((f) => f.toLowerCase().endsWith('.onnx'));
      if (onnx) voice = path.join(dir, onnx);
    } catch { /* ignore */ }
  }
  return { path: bin, voice };
}

/**
 * Sculta (GPL-3.0, run as a separate program, never linked) builds 3D models for crew scenes. SCULTA_PATH wins
 * (empty = off); otherwise `.sculta/sculta[.exe]` in the repo root, where setup puts the pinned release.
 */
function detectSculta(): string {
  const fromEnv = process.env.SCULTA_PATH;
  if (fromEnv !== undefined) return fromEnv;
  return ['.sculta/sculta.exe', '.sculta/sculta'].map((r) => path.join(root, r)).find((p) => fs.existsSync(p)) ?? '';
}

/**
 * Local Kokoro TTS runs `hyperframes tts` on a Python that has kokoro-onnx and soundfile. KOKORO_PYTHON
 * wins (empty = off); otherwise the repo's `.venv-whisper` python, when those packages are installed in it.
 * The check looks for the installed packages on disk: importing them would cost seconds on every load.
 */
function detectKokoroPython(): string {
  const fromEnv = process.env.KOKORO_PYTHON;
  if (fromEnv !== undefined) return fromEnv;
  const venv = path.join(root, '.venv-whisper');
  const python = ['Scripts/python.exe', 'bin/python', 'bin/python3'].map((r) => path.join(venv, r)).find((p) => fs.existsSync(p));
  if (!python) return '';
  let libs: string[] = [];
  try { libs = fs.readdirSync(path.join(venv, 'lib')).map((d) => path.join(venv, 'lib', d, 'site-packages')); } catch { /* Windows layout */ }
  const site = [path.join(venv, 'Lib', 'site-packages'), ...libs].find((s) => fs.existsSync(path.join(s, 'kokoro_onnx')));
  return site && fs.existsSync(path.join(site, 'soundfile.py')) ? python : '';
}

function num(name: string, fallback: number): number {
  const v = process.env[name];
  if (v === undefined || v === '') return fallback;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`Env ${name} must be a number`);
  return n;
}

export interface Config {
  env: 'development' | 'production' | 'test';
  port: number;
  host: string;
  /** Postgres URL. Empty = embedded PGlite in dataDir (dev/test only). */
  databaseUrl: string;
  dataDir: string;
  storageDir: string;
  tmpDir: string;
  /** Instrument sample banks for the film crew's composer (fetched by scripts/fetch-samples.mts). */
  samplesDir: string;
  maxUploadBytes: number;
  maxFilesPerUpload: number;
  /** Uploads one person may have in progress at once. */
  maxOpenUploads: number;
  /** Free space an upload must leave on the storage drive, so uploads can never fill it. */
  minFreeDiskBytes: number;
  maxAssetsPerProject: number;
  cookieSecure: boolean;
  sessionDays: number;
  /** Who may create an account once the first one exists: 'invite' (someone with a pending invite) or 'open'. */
  registration: 'invite' | 'open';
  /** The first account (the administrator) needs the one-time code in dataDir/setup-code.txt. */
  firstAdminCode: boolean;
  /** Reverse proxies in front of the server whose X-Forwarded-For to trust (0: none, the client's address is used). */
  trustProxyHops: number;
  /** Run the job worker inside the API process. */
  inlineWorker: boolean;
  workerConcurrency: number;
  ffmpeg: string;
  ffprobe: string;
  ffmpegThreads: number;
  jobTimeoutMs: number;
  webDist: string;
  brandName: string;
  openaiApiKey: string;
  anthropicApiKey: string;
  anthropicModel: string;
  whisperPython: string;
  whisperModel: string;
  /**
   * Caption script for speech-to-text: 'auto' (default) and 'latin' romanise an Indic-script
   * transcript to Latin letters (e.g. Tamil → "Tanglish"); 'native' keeps the original script.
   * Latin-script languages (English, etc.) are unaffected.
   */
  captionScript: string;
  /** Audio mastering rounds after a render (0–3, default 2); each is an audio-only pass toward the export's loudness target. */
  qcReviseRounds: number;
  /** Path to the Claude Code CLI executable. Empty = auto-detect on PATH. Never hard-coded. */
  claudeCliPath: string;
  /** Model override for CLI tasks. Empty = the CLI's own default. */
  claudeModel: string;
  /** Master switch for local Claude Code integration. */
  claudeEnabled: boolean;
  /** Free RAM (MB) the HyperFrames studio worker needs before a shot starts (spike: renders crawl below ~1.2 GB). */
  studioMinFreeMb: number;
  /** How long a crew worker waits for that much free RAM before its stage fails. */
  studioMemoryWaitMs: number;
  /** Free RAM a heavy production stage (visuals, qc, compose, export) needs before it starts. */
  stageMinFreeMb: number;
  /** Cap on one studio worker run, in ms (spike: 8 min was too tight at low RAM). */
  studioTimeoutMs: number;
  /**
   * Opt-in: allow AI Production media providers that send prompts/data to a remote service
   * (e.g. Pollinations image generation, stock search). OFF by default so a production's creative
   * content never leaves the machine without the user turning this on. Local generation always works.
   */
  mediaRemoteEnabled: boolean;
  /** Which image generator AI Production uses: 'auto' | 'local' | 'pollinations' | 'openai'. */
  imageProvider: string;
  /** OpenAI image model when imageProvider resolves to openai (e.g. dall-e-3, gpt-image-1). */
  openaiImageModel: string;
  /** OpenAI TTS voice id for generated narration (alloy, echo, fable, onyx, nova, shimmer). */
  ttsVoice: string;
  /** Local Piper TTS executable (keyless narration). Empty = no local TTS. Auto-detected under `.piper`. */
  piperPath: string;
  /** Piper voice model (.onnx) paired with piperPath. Its sibling `.onnx.json` config is used automatically. */
  piperVoice: string;
  /** Python with kokoro-onnx + soundfile for local Kokoro TTS (preferred over Piper). Empty = off. */
  kokoroPython: string;
  /** Kokoro voice id, e.g. am_michael, af_heart, bf_emma. */
  kokoroVoice: string;
  /** Sculta executable that scene workers use to build 3D models (the model3d helper verb). Empty = off. Auto-detected under `.sculta`. */
  scultaPath: string;
  /** yt-dlp, for YouTube links in Clips. Empty = look for it on PATH, then as a Python module; 'off' = never. */
  ytDlpPath: string;
  /** Private GitHub repository (owner/name) cloud renders run in; '' = cloud rendering is not set up. */
  cloudRenderRepo: string;
  /** Pexels API key — enables genuine stock photo + video search/retrieval. Empty = unavailable. */
  pexelsApiKey: string;
  /** Jamendo client id — enables Creative-Commons music search/retrieval. Empty = unavailable. */
  jamendoClientId: string;
  /**
   * How AI Production produces scene visuals: 'auto' | 'render' | 'image'.
   *  - render: local Claude authors an animated HTML/Three.js scene, rendered offline to video
   *            (keyless, no external calls). Needs a Chromium (bundled with Playwright) + Claude.
   *  - image:  single still per scene via the image provider (OpenAI/Pollinations/local card).
   *  - auto:   use the render engine when Claude + a browser are available, else the image provider.
   */
  visualEngine: string;
  /**
   * Chromium executable for offline scene rendering. Empty = auto-resolve (Playwright's bundled
   * browser, any installed ms-playwright chrome build, or HyperFrames' browser). Never a remote download at render time.
   */
  chromePath: string;
  storage: 'local' | 's3';
  s3: { bucket: string; region: string; endpoint: string; forcePathStyle: boolean; accessKeyId: string; secretAccessKey: string };
  signedUrlTtlSec: number;
  cacheDays: number;
}

export function loadConfig(overrides: Partial<Config> = {}): Config {
  process.env.PATH = localToolsPath(root, process.env.PATH ?? '');
  const env = (process.env.NODE_ENV as Config['env']) ?? 'development';
  const dataDir = path.resolve(process.env.DATA_DIR ?? path.join(root, 'data'));
  const cfg: Config = {
    env,
    port: num('PORT', 8799),
    host: process.env.HOST ?? '127.0.0.1',
    databaseUrl: process.env.DATABASE_URL ?? '',
    dataDir,
    storageDir: path.join(dataDir, 'storage'),
    tmpDir: path.join(dataDir, 'tmp'),
    samplesDir: path.resolve(process.env.SAMPLES_DIR ?? path.join(dataDir, 'samples')),
    maxUploadBytes: num('MAX_UPLOAD_MB', 4096) * 1024 * 1024,
    maxFilesPerUpload: num('MAX_FILES_PER_UPLOAD', 20),
    maxOpenUploads: num('MAX_OPEN_UPLOADS', 8),
    minFreeDiskBytes: num('MIN_FREE_DISK_MB', env === 'test' ? 0 : 2048) * 1024 * 1024,
    maxAssetsPerProject: num('MAX_ASSETS_PER_PROJECT', 500),
    cookieSecure: process.env.COOKIE_SECURE ? process.env.COOKIE_SECURE === 'true' : env === 'production',
    sessionDays: num('SESSION_DAYS', 14),
    registration: (process.env.REGISTRATION ?? (env === 'test' ? 'open' : 'invite')) === 'open' ? 'open' : 'invite',
    firstAdminCode: env !== 'test',
    trustProxyHops: num('TRUST_PROXY_HOPS', env === 'production' ? 1 : 0),
    inlineWorker: (process.env.INLINE_WORKER ?? 'true') === 'true',
    workerConcurrency: num('WORKER_CONCURRENCY', 2),
    ffmpeg: process.env.FFMPEG_PATH ?? 'ffmpeg',
    ffprobe: process.env.FFPROBE_PATH ?? 'ffprobe',
    ffmpegThreads: num('FFMPEG_THREADS', 0),
    jobTimeoutMs: num('JOB_TIMEOUT_MIN', 60) * 60_000,
    webDist: path.join(root, 'apps/web/dist'),
    brandName: process.env.BRAND_NAME ?? 'EDIT2',
    openaiApiKey: process.env.OPENAI_API_KEY ?? '',
    anthropicApiKey: process.env.ANTHROPIC_API_KEY ?? '',
    anthropicModel: process.env.ANTHROPIC_MODEL ?? 'claude-sonnet-5-6',
    whisperPython: detectWhisperPython(),
    whisperModel: process.env.WHISPER_MODEL ?? 'base',
    captionScript: (process.env.CAPTION_SCRIPT ?? 'auto').toLowerCase(),
    qcReviseRounds: Math.max(0, Math.min(3, num('QC_REVISE_ROUNDS', 2))),
    claudeCliPath: process.env.CLAUDE_CLI_PATH ?? '',
    claudeModel: process.env.CLAUDE_MODEL ?? '',
    studioMinFreeMb: num('STUDIO_MIN_FREE_MB', 1200),
    studioMemoryWaitMs: num('STUDIO_MEMORY_WAIT_MIN', env === 'test' ? 0 : 20) * 60_000,
    stageMinFreeMb: num('STAGE_MIN_FREE_MB', 1200),
    studioTimeoutMs: num('STUDIO_TIMEOUT_MS', 540_000),
    // Off by default under NODE_ENV=test so the suite is deterministic and never spends
    // subscription credits on the local CLI. Set CLAUDE_ENABLED=true to opt a test in.
    claudeEnabled: (process.env.CLAUDE_ENABLED ?? (env === 'test' ? 'false' : 'true')) === 'true',
    mediaRemoteEnabled: (process.env.MEDIA_REMOTE_ENABLED ?? 'false') === 'true',
    imageProvider: (process.env.IMAGE_PROVIDER ?? 'auto').toLowerCase(),
    openaiImageModel: process.env.OPENAI_IMAGE_MODEL ?? 'dall-e-3',
    ttsVoice: process.env.TTS_VOICE ?? 'alloy',
    ...(() => { const p = detectPiper(); return { piperPath: p.path, piperVoice: p.voice }; })(),
    kokoroPython: detectKokoroPython(),
    kokoroVoice: process.env.KOKORO_VOICE || 'am_michael',
    scultaPath: detectSculta(),
    ytDlpPath: process.env.YT_DLP_PATH ?? (env === 'test' ? 'off' : ''),
    cloudRenderRepo: env === 'test' ? '' : process.env.CLOUD_RENDER_REPO ?? '',
    pexelsApiKey: process.env.PEXELS_API_KEY ?? '',
    jamendoClientId: process.env.JAMENDO_CLIENT_ID ?? '',
    visualEngine: (process.env.VISUAL_ENGINE ?? 'auto').toLowerCase(),
    chromePath: detectChrome(),
    storage: process.env.STORAGE === 's3' ? 's3' : 'local',
    s3: {
      bucket: process.env.S3_BUCKET ?? '',
      region: process.env.S3_REGION ?? 'auto',
      endpoint: process.env.S3_ENDPOINT ?? '',
      forcePathStyle: process.env.S3_FORCE_PATH_STYLE === 'true',
      accessKeyId: process.env.S3_ACCESS_KEY_ID ?? '',
      secretAccessKey: process.env.S3_SECRET_ACCESS_KEY ?? '',
    },
    signedUrlTtlSec: num('SIGNED_URL_TTL_SEC', 900),
    cacheDays: num('STORAGE_CACHE_DAYS', 3),
    ...overrides,
  };
  if (cfg.storage === 's3' && !cfg.s3.bucket) throw new Error('STORAGE=s3 requires S3_BUCKET');
  if (cfg.env === 'production' && !cfg.databaseUrl) throw new Error('DATABASE_URL is required in production');
  assertIsolated(root, {
    dataDir: cfg.dataDir, storageDir: cfg.storageDir, tmpDir: cfg.tmpDir, samplesDir: cfg.samplesDir, webDist: cfg.webDist,
    whisperPython: cfg.whisperPython, piperPath: cfg.piperPath, piperVoice: cfg.piperVoice, kokoroPython: cfg.kokoroPython,
    chromePath: cfg.chromePath, claudeCliPath: cfg.claudeCliPath, scultaPath: cfg.scultaPath,
  });
  return cfg;
}
