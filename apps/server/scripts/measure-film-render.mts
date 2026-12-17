/**
 * Gate for the film crew (spec 5.5): can this laptop render a whole film (8 scenes, 40 s, 1080p) in ONE HyperFrames render?
 *
 *   node --import tsx apps/server/scripts/measure-film-render.mts [--workers=2] [--check-only]
 *   --check-only lints the throwaway project without rendering and skips the RAM refusal.
 *
 * Builds a throwaway project in cfg.tmpDir, renders it, samples the render's whole process tree every 500 ms and prints one
 * JSON line: { ok, seconds, peakTreeMb, samples, freeMbAtStart, workers, width, height, fps, durationSec, error? }.
 * Gate: ok === false or peakTreeMb > 2500 stops the plan and the user decides. Refuses below 2000 MB free RAM.
 * Windows only (PowerShell sampler, taskkill). Never calls HyperFrames cloud/auth/events; telemetry is off.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config';
import { hyperframesCli } from '../src/claude/studio';
import { probe } from '../src/media/ffmpeg';

const require = createRequire(import.meta.url);
const SERVER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WIDTH = 1920, HEIGHT = 1080, FPS = 30, SCENES = 8, SCENE_SEC = 5, OVERLAP = 0.5;
const DURATION = SCENES * SCENE_SEC;
const MIN_FREE_MB = 2000, MAX_RENDER_MS = 20 * 60_000;
const workers = process.argv.includes('--workers=2') ? 2 : 1;
const freeMbAtStart = Math.round(os.freemem() / 1048576);
const report: Record<string, unknown> = { ok: false, seconds: 0, peakTreeMb: 0, samples: 0, freeMbAtStart, workers, width: WIDTH, height: HEIGHT, fps: FPS, durationSec: DURATION };
const done = () => { process.stdout.write(`${JSON.stringify(report)}\n`); };

const FONTS = ['archivo', 'bebasneue'];
const WORDS = ['MOVE FAST NOW', 'SHAPES IN MOTION', 'THE BIG IDEA', 'KEEP IT MOVING', 'BUILT TO RENDER', 'ONE SINGLE PASS', 'LAST MILE HOME', 'THAT IS A WRAP'];
const COLORS = ['#ff4d4d', '#ffb347', '#4dd2ff', '#7cf29a', '#c58bff'];

function sceneHtml(n: number): string {
  const id = `scene-${n}`;
  const shapes = Array.from({ length: 3 + (n % 3) }, (_, i) =>
    `<div class="shape s${i}" style="background:${COLORS[(n + i) % COLORS.length]};left:${120 + i * 330}px;top:${180 + ((i * 160) % 480)}px"></div>`).join('\n      ');
  const len = SCENE_SEC + (n < SCENES ? OVERLAP : 0); // each scene overlaps the next by 0.5 s
  return `<template>
  <style>
    #${id} { position: absolute; inset: 0; background: #14161c; overflow: hidden; opacity: 0; }
    #${id} .shape { position: absolute; width: 220px; height: 220px; border-radius: 28px; }
    #${id} .shape.s1 { border-radius: 50%; }
    #${id} .head { position: absolute; left: 0; right: 0; top: 400px; text-align: center; color: #fff; font: 400 190px/1 'Bebas Neue', sans-serif; letter-spacing: 4px; }
    #${id} .sub { position: absolute; left: 0; right: 0; top: 640px; text-align: center; color: #aab; font: 900 44px/1 'Archivo', sans-serif; }
  </style>
  <div id="${id}" data-composition-id="${id}" data-width="${WIDTH}" data-height="${HEIGHT}">
      ${shapes}
      <div class="head">${WORDS[n - 1]}</div>
      <div class="sub">SCENE ${n} OF ${SCENES}</div>
  </div>
  <script>
    const tl = gsap.timeline({ paused: true });
    tl.to('#${id}', { opacity: 1, duration: ${OVERLAP}, ease: 'none' }, 0);
    tl.fromTo('#${id} .shape', { y: 300, rotation: -40, scale: 0.4 }, { y: 0, rotation: 0, scale: 1, duration: 1.2, stagger: 0.15, ease: 'power3.out' }, 0.1);
    tl.to('#${id} .shape', { x: (i) => (i % 2 ? -160 : 160), rotation: 25, duration: ${SCENE_SEC - 2}, ease: 'sine.inOut' }, 1.3);
    tl.fromTo('#${id} .head', { y: 80, opacity: 0 }, { y: 0, opacity: 1, duration: 0.8, ease: 'power3.out' }, 0.3);
    tl.to('#${id} .head', { scale: 1.08, duration: ${SCENE_SEC - 1.5}, ease: 'none' }, 1.1);
    tl.to('#${id}', { opacity: 0, duration: ${OVERLAP}, ease: 'none' }, ${len - OVERLAP});
    window.__timelines['${id}'] = tl;
  </script>
</template>`;
}

function writeProject(dir: string): void {
  fs.mkdirSync(path.join(dir, 'compositions'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'assets', 'fonts'), { recursive: true });
  fs.copyFileSync(require.resolve('gsap/dist/gsap.min.js'), path.join(dir, 'assets', 'gsap.min.js'));
  let css = '';
  for (const f of FONTS) {
    const src = path.join(SERVER, 'skills-assets', 'fonts', f);
    const woff = fs.readdirSync(src).find((x) => x.endsWith('.woff2'))!;
    fs.copyFileSync(path.join(src, woff), path.join(dir, 'assets', 'fonts', woff));
    const family = f === 'bebasneue' ? 'Bebas Neue' : 'Archivo';
    css += `@font-face { font-family: '${family}'; src: url('assets/fonts/${woff}') format('woff2'); font-weight: 100 900; }\n`;
  }
  fs.writeFileSync(path.join(dir, 'fonts.css'), css);
  let slots = '';
  for (let n = 1; n <= SCENES; n++) {
    fs.writeFileSync(path.join(dir, 'compositions', `scene-${n}.html`), sceneHtml(n));
    const len = SCENE_SEC + (n < SCENES ? OVERLAP : 0);
    slots += `    <div id="el-scene-${n}" data-composition-id="scene-${n}" data-composition-src="compositions/scene-${n}.html" data-start="${(n - 1) * SCENE_SEC}" data-duration="${len}" data-track-index="${n % 2 + 1}" data-width="${WIDTH}" data-height="${HEIGHT}"></div>\n`;
  }
  fs.writeFileSync(path.join(dir, 'index.html'), `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <link rel="stylesheet" href="fonts.css" />
  <script src="assets/gsap.min.js"></script>
  <style>
    body { margin: 0; background: #000; }
    #root { position: relative; width: 100%; height: 100%; overflow: hidden; }
    [data-composition-id="root"] > div[data-composition-src] { position: absolute; inset: 0; }
  </style>
</head>
<body>
  <div id="root" data-composition-id="root" data-width="${WIDTH}" data-height="${HEIGHT}" data-duration="${DURATION}">
${slots}  </div>
  <script>window.__timelines['root'] = gsap.timeline({ paused: true });</script>
</body>
</html>
`);
}

// Only kill a child that is still running: a finished child's PID may already belong to an unrelated process.
const killTree = (c?: ChildProcess) => { if (c?.pid && c.exitCode === null && c.signalCode === null) spawnSync('taskkill', ['/PID', String(c.pid), '/T', '/F'], { stdio: 'ignore' }); };

/** One long-lived PowerShell loop: every 500 ms prints the working set (MB) of the whole tree under `rootPid`. */
function startSampler(rootPid: number, onMb: (mb: number) => void): ChildProcess {
  const ps = `$r=${rootPid}; while($true){ $all=Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,WorkingSetSize; ` +
    `$ids=@($r); $sum=0; $i=0; while($i -lt $ids.Count){ foreach($p in $all){ if($p.ParentProcessId -eq $ids[$i]){ $ids+=$p.ProcessId } }; $i++ }; ` +
    `foreach($p in $all){ if($ids -contains $p.ProcessId){ $sum+=$p.WorkingSetSize } }; [Console]::Out.WriteLine([math]::Round($sum/1MB)); Start-Sleep -Milliseconds 500 }`;
  const s = spawn('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
  let buf = '';
  s.stdout!.on('data', (d: Buffer) => {
    buf += d.toString();
    const lines = buf.split(/\r?\n/); buf = lines.pop()!;
    for (const l of lines) if (/^\d+$/.test(l.trim())) onMb(Number(l));
  });
  return s;
}

async function main(): Promise<void> {
  if (freeMbAtStart < MIN_FREE_MB && !process.argv.includes('--check-only')) {
    report.error = `refused: only ${freeMbAtStart} MB free RAM, need ${MIN_FREE_MB} MB. Close programs and retry.`;
    return;
  }
  const cfg = loadConfig();
  fs.mkdirSync(cfg.tmpDir, { recursive: true });
  const dir = path.join(cfg.tmpDir, `film render measure ${Date.now()}`); // the space is on purpose
  let render: ChildProcess | undefined, sampler: ChildProcess | undefined;
  const cleanup = () => { killTree(render); killTree(sampler); };
  const onSignal = () => { cleanup(); fs.rmSync(dir, { recursive: true, force: true }); report.error = 'interrupted'; done(); process.exit(1); };
  process.on('SIGINT', onSignal); process.on('SIGTERM', onSignal);
  try {
    writeProject(dir);
    const cli = hyperframesCli();
    const env = { ...process.env, HYPERFRAMES_NO_TELEMETRY: '1', HYPERFRAMES_NO_UPDATE_CHECK: '1', HYPERFRAMES_NO_AUTO_INSTALL: '1' };
    if (process.argv.includes('--check-only')) { // lint the throwaway project without rendering
      const c = spawnSync(process.execPath, [cli, 'check', dir, '--json'], { env, encoding: 'utf8' });
      process.stdout.write(`${c.stdout}${c.stderr}\nexit ${c.status}\n`);
      return;
    }
    const out = path.join(dir, 'out.mp4');
    const t0 = Date.now();
    render = spawn(process.execPath, [cli, 'render', dir, '--quality', 'looks', '--workers', String(workers), '-o', out], { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let peak = 0, samples = 0, log = '';
    const keep = (d: Buffer) => { log = (log + d.toString()).slice(-2000); };
    render.stdout!.on('data', keep); render.stderr!.on('data', keep);
    sampler = startSampler(render.pid!, (mb) => { peak = Math.max(peak, mb); samples++; });
    const timer = setTimeout(() => { log += '\nrender exceeded time limit'; killTree(render); }, MAX_RENDER_MS);
    const code = await new Promise<number | null>((res) => { render!.on('error', (e) => { log += String(e); res(-1); }); render!.on('close', res); });
    clearTimeout(timer);
    report.seconds = Math.round((Date.now() - t0) / 100) / 10;
    report.peakTreeMb = peak;
    report.samples = samples;
    if (code !== 0) { report.error = `render exited ${code}: ${log.trim().split('\n').slice(-5).join(' | ').slice(-600)}`; return; }
    // One sample per 500 ms is expected; allow half that for the CIM enumeration's own cost.
    if (samples < (report.seconds as number) / 2) { report.error = 'sampler produced no data'; return; }
    const p = await probe(cfg, out);
    const v = p.streams.find((s) => s.codec_type === 'video');
    const dur = Number(p.format.duration ?? 0);
    if (!v || v.width !== WIDTH || v.height !== HEIGHT || Math.abs(dur - DURATION) > 0.5) {
      report.error = `output is ${v?.width}x${v?.height} ${dur}s, expected ${WIDTH}x${HEIGHT} ${DURATION}s`;
      return;
    }
    report.ok = true;
  } catch (e) {
    report.error = e instanceof Error ? e.message : String(e);
  } finally {
    cleanup();
    fs.rmSync(dir, { recursive: true, force: true });
    process.off('SIGINT', onSignal); process.off('SIGTERM', onSignal);
  }
}

await main();
done();
