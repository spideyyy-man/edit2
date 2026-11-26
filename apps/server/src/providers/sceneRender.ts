import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type { Config } from '../config';
import { ffmpeg } from '../media/ffmpeg';

/**
 * Local, keyless scene renderer: turns a self-contained animated HTML scene (authored by Claude,
 * see ai/sceneCode.ts) into an MP4 clip using the bundled Chromium (via Playwright) and ffmpeg.
 *
 * Security / privacy:
 *  - The render context runs with the NETWORK DISABLED (setOffline). The scene HTML references no
 *    external resource (Three.js is bundled inline), so a clip is produced fully offline — nothing
 *    about the production leaves the machine, matching the local-first guarantee.
 *  - Chromium sandboxes the scene code: it is page JavaScript with no Node/filesystem access, and
 *    sceneCode.ts rejects network/escape patterns before we ever render.
 *  - No browser is downloaded at render time; we only use an already-installed executable.
 */

const THREE_ASSET = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../assets/three.min.js');

function firstExisting(paths: string[]): string | null {
  for (const p of paths) { try { if (p && fs.existsSync(p)) return p; } catch { /* ignore */ } }
  return null;
}

/** Newest installed ms-playwright chromium executable, if any (robust to Playwright version drift). */
function scanMsPlaywright(): string | null {
  const bases = [
    process.env.PLAYWRIGHT_BROWSERS_PATH || '',
    path.join(os.homedir(), 'AppData', 'Local', 'ms-playwright'),
    path.join(os.homedir(), '.cache', 'ms-playwright'),
    path.join(os.homedir(), 'Library', 'Caches', 'ms-playwright'),
  ].filter(Boolean);
  const found: { p: string; n: number }[] = [];
  for (const base of bases) {
    let entries: string[];
    try { entries = fs.readdirSync(base); } catch { continue; }
    for (const e of entries) {
      if (!/^chromium(_headless_shell)?-(\d+)$/.test(e)) continue;
      const n = Number(/(\d+)$/.exec(e)?.[1] ?? 0);
      const candidates = [
        path.join(base, e, 'chrome-win64', 'chrome.exe'),
        path.join(base, e, 'chrome-win', 'chrome.exe'),
        path.join(base, e, 'chrome-headless-shell-win64', 'chrome-headless-shell.exe'),
        path.join(base, e, 'chrome-linux', 'chrome'),
        path.join(base, e, 'chrome-linux', 'headless_shell'),
        path.join(base, e, 'chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
      ];
      const hit = firstExisting(candidates);
      if (hit) found.push({ p: hit, n });
    }
  }
  found.sort((a, b) => b.n - a.n);
  return found[0]?.p ?? null;
}

let cachedPlaywright: unknown | null | undefined;
async function loadPlaywright(): Promise<{ chromium: any } | null> {
  if (cachedPlaywright !== undefined) return cachedPlaywright as { chromium: any } | null;
  try {
    const pw: any = await import('playwright');
    const chromium = pw.chromium ?? pw.default?.chromium;
    cachedPlaywright = chromium ? { chromium } : null;
  } catch { cachedPlaywright = null; }
  return cachedPlaywright as { chromium: any } | null;
}

/** Resolves a usable Chromium executable: configured path → Playwright's bundled → any installed build. */
export async function resolveChromePath(cfg: Config): Promise<string | null> {
  if (cfg.chromePath && fs.existsSync(cfg.chromePath)) return cfg.chromePath;
  const pw = await loadPlaywright();
  if (pw) { try { const p = pw.chromium.executablePath(); if (p && fs.existsSync(p)) return p; } catch { /* fall through */ } }
  return scanMsPlaywright();
}

export interface SceneRenderStatus { available: boolean; executablePath: string | null; reason: string }

/** Whether the local scene renderer can run right now (Playwright + a Chromium + the Three.js asset). */
export async function sceneRenderStatus(cfg: Config): Promise<SceneRenderStatus> {
  const pw = await loadPlaywright();
  if (!pw) return { available: false, executablePath: null, reason: 'Playwright is not installed (npm i, then npx playwright install chromium).' };
  if (!fs.existsSync(THREE_ASSET)) return { available: false, executablePath: null, reason: 'Bundled Three.js asset is missing (apps/server/assets/three.min.js).' };
  const exe = await resolveChromePath(cfg);
  if (!exe) return { available: false, executablePath: null, reason: 'No Chromium found. Run `npx playwright install chromium`, or set CHROME_PATH.' };
  return { available: true, executablePath: exe, reason: `Local scene rendering ready (Chromium at ${path.basename(exe)}; offline, keyless).` };
}

// Software WebGL (SwiftShader): universally available but CPU-bound and slow. Hardware WebGL lets
// ANGLE pick the platform GPU (e.g. D3D11 on Windows) — far faster where the machine can do it.
const SOFTWARE_ARGS = [
  '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader',
  '--ignore-gpu-blocklist', '--enable-webgl', '--disable-gpu-sandbox', '--hide-scrollbars',
];
const HARDWARE_ARGS = [
  '--use-gl=angle', '--ignore-gpu-blocklist', '--enable-webgl',
  '--enable-gpu-rasterization', '--disable-gpu-sandbox', '--hide-scrollbars',
];

// Per-scene render time budgets (env-overridable). The caller tries hardware first within the short
// budget, then lean software within the longer one, then falls back to a still — so a stalled GL
// context degrades gracefully in bounded time instead of hanging on the (much longer) job timeout.
export const SCENE_HW_MS = Math.max(5_000, Number(process.env.SCENE_HW_TIMEOUT_MS) || 45_000);
export const SCENE_SW_MS = Math.max(5_000, Number(process.env.SCENE_SW_TIMEOUT_MS) || 90_000);
// Per-scene authoring (Claude writes the Three.js code) budget: a stalled generation falls back to a
// still card instead of hanging the whole stage on the job timeout.
export const SCENE_AUTHOR_MS = Math.max(10_000, Number(process.env.SCENE_AUTHOR_TIMEOUT_MS) || 60_000);
// How many scenes get the expensive author+render treatment; the rest are stills. Caps total load on
// memory-constrained machines so a render-engine production always finishes in bounded time.
export const SCENE_RENDER_MAX = Math.max(0, Number(process.env.SCENE_RENDER_MAX ?? 4));

export interface RenderOptions {
  html: string;
  width: number;
  height: number;
  fps: number;
  durationSec: number;
  outPath: string;
  cfg: Config;
  signal: AbortSignal;
  onProgress?: (fraction: number) => void;
  /** 'hardware' lets ANGLE use the GPU; 'software' forces SwiftShader. Default: software. */
  glBackend?: 'hardware' | 'software';
  /** Hard wall-clock budget; on expiry the browser is force-closed and the render throws. */
  timeoutMs?: number;
}

export interface RenderResult { path: string; frames: number; durationSec: number }

/**
 * Renders a scene HTML to an MP4 at `outPath`. Captures one deterministic frame per step via the
 * scene's `window.seek(t)`, then encodes the PNG sequence with ffmpeg. Throws on any failure so the
 * caller can fall back to a still image / gradient card.
 */
export async function renderSceneToVideo(opts: RenderOptions): Promise<RenderResult> {
  const pw = await loadPlaywright();
  if (!pw) throw new Error('Playwright not available');
  const exe = await resolveChromePath(opts.cfg);
  if (!exe) throw new Error('No Chromium executable found for scene rendering');

  const fps = Math.max(1, Math.min(60, Math.round(opts.fps)));
  const duration = Math.max(1, Math.min(30, opts.durationSec));
  const totalFrames = Math.max(1, Math.round(fps * duration));
  const work = path.join(opts.cfg.tmpDir, `scene-${crypto.randomBytes(5).toString('hex')}`);
  const framesDir = path.join(work, 'frames');
  await fsp.mkdir(framesDir, { recursive: true });
  const htmlPath = path.join(work, 'scene.html');
  await fsp.writeFile(htmlPath, opts.html, 'utf8');

  const args = opts.glBackend === 'hardware' ? HARDWARE_ARGS : SOFTWARE_ARGS;
  const hasBudget = !!opts.timeoutMs && opts.timeoutMs > 0;
  const deadline = hasBudget ? Date.now() + opts.timeoutMs! : Infinity;
  const signal = hasBudget ? AbortSignal.any([opts.signal, AbortSignal.timeout(opts.timeoutMs!)]) : opts.signal;
  const left = () => Math.max(1, deadline - Date.now());
  const browser = await pw.chromium.launch({ headless: true, executablePath: exe, args });
  // Watchdog: force-close the browser at the deadline so a stalled GL context cannot hang past budget.
  const watchdog = hasBudget ? setTimeout(() => { void browser.close().catch(() => {}); }, opts.timeoutMs!) : null;
  try {
    const context = await browser.newContext({ viewport: { width: opts.width, height: opts.height }, deviceScaleFactor: 1 });
    await context.setOffline(true); // render with NO network access
    const page = await context.newPage();
    const errors: string[] = [];
    page.on('pageerror', (e: Error) => errors.push(e.message));
    await page.goto(pathToFileUrl(htmlPath), { waitUntil: 'load', timeout: Math.min(20_000, left()) });

    const status = await page.waitForFunction(() => (window as any).__status && (window as any).__status().ready === true, null, { timeout: Math.min(15_000, left()) })
      .then(() => page.evaluate(() => (window as any).__status()))
      .catch(async () => page.evaluate(() => ((window as any).__status ? (window as any).__status() : { ready: false, failed: 'no harness' })).catch(() => ({ ready: false, failed: 'eval failed' })));
    if (!status || !status.ready) throw new Error(`scene not ready: ${status?.failed || errors[0] || 'unknown'}`);

    // Capture deterministic frames as JPEG: PNG screenshots are CPU-bound to compress and far slower
    // to write per frame; a high-quality JPEG is visually identical once re-encoded to H.264 and makes
    // multi-scene renders practical (the dominant cost here is the per-frame screenshot, not ffmpeg).
    for (let i = 0; i < totalFrames; i++) {
      if (signal.aborted || Date.now() > deadline) throw new Error(signal.aborted ? 'aborted' : 'scene render exceeded its time budget');
      const t = i / fps;
      await page.evaluate((tt: number) => (window as any).seek(tt), t);
      await page.screenshot({ path: path.join(framesDir, `f_${String(i).padStart(5, '0')}.jpg`), type: 'jpeg', quality: 92 });
      if (opts.onProgress && i % 5 === 0) opts.onProgress(i / totalFrames);
    }
    await browser.close();

    // Encode the deterministic JPEG sequence to H.264.
    await ffmpeg(opts.cfg, [
      '-framerate', String(fps),
      '-i', path.join(framesDir, 'f_%05d.jpg'),
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '20', '-preset', 'veryfast',
      '-movflags', '+faststart', opts.outPath,
    ], { timeoutMs: 180_000, signal });

    return { path: opts.outPath, frames: totalFrames, durationSec: duration };
  } finally {
    if (watchdog) clearTimeout(watchdog);
    await browser.close().catch(() => {});
    await fsp.rm(work, { recursive: true, force: true }).catch(() => {});
  }
}

function pathToFileUrl(p: string): string {
  return 'file://' + (p.startsWith('/') ? '' : '/') + p.replace(/\\/g, '/');
}

/**
 * Which visual engine AI Production should use: the local Claude-render engine (animated scenes) or
 * the image provider (one still per scene). 'auto' prefers the render engine when both local Claude
 * and a Chromium are available, since it needs no API key and produces far richer visuals.
 */
export function resolveVisualEngine(cfg: Config, opts: { claudeAvailable: boolean; browserAvailable: boolean }): 'render' | 'image' {
  const e = (cfg.visualEngine || 'auto').toLowerCase();
  if (e === 'image') return 'image';
  if (e === 'render') return 'render'; // forced; per-scene failures still fall back to a still
  return opts.claudeAvailable && opts.browserAvailable ? 'render' : 'image';
}
