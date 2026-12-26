import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import type { Config } from '../src/config';
import { UsageLimitError, type ClaudeController } from '../src/claude/controller';
import type { ExecCtx } from '../src/ai/production/engine';
import { ROLES } from '../src/ai/crew/roles';
import { filmDir, filmTakeMs } from '../src/ai/crew/film';
import { assembleRoleJob, runRole, type CheckResult, type RoleCheck, type RoleJob, type RoleManifest } from '../src/ai/crew/runner';
import { hyperframesErrors } from '../src/ai/crew/visuals';

// The crew runner (film-crew spec §5.5): a role's job folder, its fixture-driven 'fake' run, the one retake, copy-back and the helper's verb limit.

let root: string;
let cfg: Config;
beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'crew runner '));
  cfg = { tmpDir: path.join(root, 'tmp'), storageDir: path.join(root, 'storage'), ffprobe: 'ffprobe', ffmpeg: 'ffmpeg', whisperPython: '', samplesDir: path.join(root, 'samples'), studioTimeoutMs: 5000, studioMinFreeMb: 1 } as Config;
});
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

const PASS: RoleCheck = async () => ({ ok: true, problems: [] });
const film = () => filmDir(cfg, 'p1');
const jobDirs = () => (fs.existsSync(cfg.tmpDir) ? fs.readdirSync(cfg.tmpDir) : []);

function execCtx(claude?: ClaudeController) {
  const logs: string[] = [];
  const ec = {
    ctx: { cfg }, providers: { claude }, production: { id: 'p1' }, signal: new AbortController().signal,
    log: async (m: string, level?: string) => { logs.push(`${level ?? 'info'}: ${m}`); }, progress: async () => {}, upstream: {},
  } as unknown as ExecCtx;
  return { ec, logs };
}

/** A fixture root: `{ 'editor/take-1/index.html': '…' }`, each manifest a plain object. */
function fixtures(files: Record<string, string | RoleManifest>): string {
  const dir = fs.mkdtempSync(path.join(root, 'fx '));
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), typeof body === 'string' ? body : JSON.stringify(body));
  }
  return dir;
}

const EDITOR: RoleJob = { role: 'editor', brief: { film: 'tides' }, inputs: [], width: 1080, height: 1920 };
const SCENE: RoleJob = { role: 'scene', scene: 2, kit: 'diagram', brief: { film: 'tides' }, inputs: [], width: 1080, height: 1920 };

describe('assembleRoleJob', () => {
  it('builds a confined folder with the role\'s skills, checks, brief and a helper limited to its verbs', () => {
    fs.mkdirSync(film(), { recursive: true });
    fs.writeFileSync(path.join(film(), 'timeline.json'), '{"fps":30}');
    const dir = assembleRoleJob(cfg, film(), { ...EDITOR, inputs: ['timeline.json'], critique: 'fix it' });
    try {
      expect(path.basename(dir)).toContain(' '); // the space is on purpose
      const settings = JSON.parse(fs.readFileSync(path.join(dir, '.claude', 'settings.json'), 'utf8'));
      expect(settings.permissions.blockReadsOutsideWorkingDirectories).toBe(true);
      expect(settings.permissions.deny).toContain('Edit(/helper.mjs)');
      expect(settings.permissions.deny).toContain('Edit(/checks.mjs)'); // helper.mjs imports it, so a worker must not rewrite it
      expect(settings.permissions.deny).toContain('Edit(/timeline.json)'); // an input is read-only
      expect(settings.claudeMdExcludes).toContain('**/CLAUDE.md');
      for (const s of ROLES.editor.skills) expect(fs.existsSync(path.join(dir, '.claude', 'skills', s, 'SKILL.md')), s).toBe(true);
      expect(fs.existsSync(path.join(dir, 'checks.mjs'))).toBe(true);
      expect(fs.readFileSync(path.join(dir, 'timeline.json'), 'utf8')).toBe('{"fps":30}');
      expect(fs.readFileSync(path.join(dir, 'CLAUDE.md'), 'utf8')).toMatch(/editor/i);
      const brief = JSON.parse(fs.readFileSync(path.join(dir, 'brief.json'), 'utf8'));
      expect(brief).toMatchObject({ film: 'tides', role: 'editor', width: 1080, height: 1920, critique: 'fix it' });
      const setup = JSON.parse(/\/\* @setup \*\/ (\{[^}\n]*\})/.exec(fs.readFileSync(path.join(dir, 'helper.mjs'), 'utf8'))![1]!);
      expect(setup.verbs).toEqual(ROLES.editor.verbs);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('gives a scene its kit\'s skills and refuses an input that leaves the film', () => {
    const dir = assembleRoleJob(cfg, film(), SCENE);
    try { expect(fs.existsSync(path.join(dir, '.claude', 'skills', 'diagram-design', 'SKILL.md'))).toBe(true); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    expect(() => assembleRoleJob(cfg, film(), { ...SCENE, inputs: ['../outside.txt'] })).toThrow(/not a path inside/);
    expect(jobDirs().filter((d) => d.startsWith('crew '))).toEqual([]); // the half-built folder went too
  });
});

describe('runRole in the fake runner', () => {
  it('copies back only what the role owns and logs what it rejected', async () => {
    fs.mkdirSync(film(), { recursive: true });
    fs.writeFileSync(path.join(film(), 'timeline.json'), 'ORIGINAL');
    const fx = fixtures({
      'editor/index.html': '<html>edit</html>',
      'editor/timeline.json': 'EDITOR WAS HERE',
      'editor/out/manifest.json': { files: ['index.html', 'timeline.json'], summary: 'edit' },
    });
    const { ec, logs } = execCtx();
    const r = await runRole(ec, EDITOR, PASS, { where: 'fake', fixtures: fx });
    expect(r).toMatchObject({ ok: true, takes: 1, costUsd: 0 });
    expect(r.files.map((f) => f.path)).toEqual(['index.html']);
    expect(fs.readFileSync(path.join(film(), 'index.html'), 'utf8')).toBe('<html>edit</html>');
    expect(fs.readFileSync(path.join(film(), 'timeline.json'), 'utf8')).toBe('ORIGINAL');
    expect(logs.some((l) => l.startsWith('warn:') && l.includes('timeline.json'))).toBe(true);
    expect(fs.existsSync(path.join(film(), '.store', r.files[0]!.sha256))).toBe(true);
    expect(jobDirs().filter((d) => d.startsWith('crew '))).toEqual([]); // the job folder is removed
  });

  it('runs the repo fixtures: the default root, and a scene\'s own folder', async () => {
    const e = await runRole(execCtx().ec, EDITOR, PASS, { where: 'fake' });
    expect(e.files.map((f) => f.path).sort()).toEqual(['captions/captions.json', 'cues.json', 'index.html']);
    const s = await runRole(execCtx().ec, SCENE, PASS, { where: 'fake' });
    expect(s.manifest?.events).toEqual([{ t: 1.0, what: 'bulge swells' }]);
    expect(fs.existsSync(path.join(film(), 'compositions', 'scene-2.html'))).toBe(true);
  });

  const take = (n: number, shows: string): Record<string, string | RoleManifest> => ({
    [`editor/take-${n}/index.html`]: `<html>${shows}</html>`,
    [`editor/take-${n}/out/manifest.json`]: { files: ['index.html'], summary: shows },
  });

  it('retakes once with the check\'s problems as the critique', async () => {
    const fx = fixtures({ ...take(1, 'bad'), ...take(2, 'good') });
    const briefs: Record<string, unknown>[] = [];
    const check: RoleCheck = async (jobDir, m): Promise<CheckResult> => {
      briefs.push(JSON.parse(fs.readFileSync(path.join(jobDir, 'brief.json'), 'utf8')));
      return m.summary === 'bad' ? { ok: false, problems: ['Seam 1 is a crossfade.', 'Caption 3 is held 0.4 s.'] } : { ok: true, problems: [] };
    };
    const r = await runRole(execCtx().ec, EDITOR, check, { where: 'fake', fixtures: fx });
    expect(r).toMatchObject({ ok: true, takes: 2 });
    expect(briefs[0]!.critique).toBeUndefined();
    expect(briefs[1]!.critique).toBe('Seam 1 is a crossfade.\nCaption 3 is held 0.4 s.');
    expect(fs.readFileSync(path.join(film(), 'index.html'), 'utf8')).toBe('<html>good</html>');
  });

  it('goes on to the second take when the first one\'s folder is still locked', async () => {
    const rm = vi.spyOn(fs.promises, 'rm').mockRejectedValueOnce(new Error('EBUSY: resource busy or locked, rmdir'));
    try {
      const { ec, logs } = execCtx();
      const check: RoleCheck = async (_dir, m) => (m.summary === 'bad' ? { ok: false, problems: ['Too slow.'] } : { ok: true, problems: [] });
      expect(await runRole(ec, EDITOR, check, { where: 'fake', fixtures: fixtures({ ...take(1, 'bad'), ...take(2, 'good') }) })).toMatchObject({ ok: true, takes: 2 });
      expect(logs.join('\n')).toMatch(/warn: editor: its temporary folder could not be removed yet \(EBUSY/);
    } finally { rm.mockRestore(); }
    for (const d of jobDirs()) fs.rmSync(path.join(cfg.tmpDir, d), { recursive: true, force: true });
  });

  it('fails after two failed takes and keeps the film as it was', async () => {
    fs.writeFileSync(path.join(film(), 'index.html'), 'KEPT');
    const fx = fixtures({ ...take(1, 'bad'), ...take(2, 'bad') });
    const { ec, logs } = execCtx();
    const r = await runRole(ec, EDITOR, async () => ({ ok: false, problems: ['Still wrong.'] }), { where: 'fake', fixtures: fx });
    expect(r).toMatchObject({ ok: false, takes: 2, files: [] });
    expect(r.reason).toContain('Still wrong.');
    expect(fs.readFileSync(path.join(film(), 'index.html'), 'utf8')).toBe('KEPT'); // an empty copy-back would delete it
    expect(logs.some((l) => l.includes('take 1'))).toBe(true);
  });

  it('treats a missing manifest as a failed take', async () => {
    const fx = fixtures({ 'editor/index.html': 'x' });
    const r = await runRole(execCtx().ec, EDITOR, PASS, { where: 'fake', fixtures: fx });
    expect(r).toMatchObject({ ok: false, takes: 2 });
    expect(r.reason).toMatch(/manifest/);
  });
});

describe('runRole with a local worker', () => {
  const asks = () => { const prompts: { prompt: string; cwd: string; model?: string | null }[] = []; return prompts; };

  it('rethrows a usage limit and still removes the job folder', async () => {
    const ctl = { runAgent: async () => { throw new UsageLimitError(new Date(Date.now() + 3600_000), 'limit'); } } as unknown as ClaudeController;
    await expect(runRole(execCtx(ctl).ec, EDITOR, PASS, { where: 'local', preflight: () => ({ ok: true }) })).rejects.toBeInstanceOf(UsageLimitError);
    expect(jobDirs().filter((d) => d.startsWith('crew '))).toEqual([]);
  });

  it('runs the agent with the role\'s model in its job folder, and uses its manifest', async () => {
    const seen = asks();
    const limits: number[] = [];
    const ctl = {
      runAgent: async (prompt: string, o: { cwd: string; model?: string | null; tools: string; timeoutMs: number }) => {
        seen.push({ prompt, cwd: o.cwd, model: o.model });
        limits.push(o.timeoutMs);
        fs.writeFileSync(path.join(o.cwd, 'index.html'), '<html>live</html>');
        fs.mkdirSync(path.join(o.cwd, 'out'), { recursive: true });
        fs.writeFileSync(path.join(o.cwd, 'out', 'manifest.json'), JSON.stringify({ files: ['index.html'], summary: 's' }));
        return { ok: true, text: 'done', isError: false, model: o.model ?? null, costUsd: 0.5, durationMs: 1, notes: [] };
      },
    } as unknown as ClaudeController;
    const r = await runRole(execCtx(ctl).ec, EDITOR, PASS, { preflight: () => ({ ok: true }) });
    expect(r).toMatchObject({ ok: true, takes: 1, costUsd: 0.5 });
    expect(seen[0]!.model).toBe(ROLES.editor.model);
    expect(seen[0]!.prompt).toContain('brief.json');
    expect(path.basename(seen[0]!.cwd)).toContain(' ');
    // Up to 3 min of film a take keeps the usual limit; a longer film's gets the time to render it.
    for (const sec of [180, 300]) await runRole(execCtx(ctl).ec, { ...EDITOR, timeoutMs: filmTakeMs(cfg, sec) }, PASS, { preflight: () => ({ ok: true }) });
    expect(limits).toEqual([cfg.studioTimeoutMs, cfg.studioTimeoutMs, cfg.studioTimeoutMs + 1_200_000]);
  });

  it('runs no agent when the preflight refuses or there is no controller', async () => {
    let ran = 0;
    const ctl = { runAgent: async () => { ran++; } } as unknown as ClaudeController;
    const refused = await runRole(execCtx(ctl).ec, EDITOR, PASS, { preflight: () => ({ ok: false, reason: 'Only 800 MB of RAM is free' }) });
    expect(refused).toMatchObject({ ok: false, takes: 0, reason: 'Only 800 MB of RAM is free' });
    const none = await runRole(execCtx().ec, EDITOR, PASS, { preflight: () => ({ ok: true }) });
    expect(none).toMatchObject({ ok: false, takes: 0 });
    expect(ran).toBe(0);
  });

  it('waits for free memory instead of failing on a dip, and gives up when the wait is over', async () => {
    let ran = 0;
    const ctl = { runAgent: async () => { ran++; return { ok: false, error: 'stub', text: '', isError: true, model: null, costUsd: null, durationMs: 1, notes: [] }; } } as unknown as ClaudeController;
    const low = { ok: false, reason: 'Only 800 MB of RAM is free' };
    const waiting = (ms: number) => { const x = execCtx(ctl); x.ec.ctx = { ...x.ec.ctx, cfg: { ...cfg, studioMemoryWaitMs: ms } }; return x; };
    let looks = 0;
    const a = waiting(60_000);
    const r = await runRole(a.ec, EDITOR, PASS, { preflight: () => (++looks < 3 ? low : { ok: true }), memoryPollMs: 1 });
    expect(looks).toBe(3);
    expect(r.takes).toBeGreaterThan(0);
    expect(a.logs.filter((l) => l.includes('waiting for free memory'))).toHaveLength(1);
    ran = 0;
    expect(await runRole(waiting(20).ec, EDITOR, PASS, { preflight: () => low, memoryPollMs: 1 })).toMatchObject({ ok: false, takes: 0, reason: low.reason });
    expect(ran).toBe(0);
  });
});

describe('the helper in a role job', () => {
  const helper = (dir: string, ...args: string[]) => spawnSync(process.execPath, [path.join(dir, 'helper.mjs'), ...args], { cwd: dir, encoding: 'utf8' });

  it('refuses a verb outside the role\'s list with exit 2', () => {
    const dir = assembleRoleJob(cfg, film(), SCENE);
    try {
      const r = helper(dir, 'render', 'index.html', 'out/x.mp4');
      expect(r.status).toBe(2);
      expect(r.stderr).toContain('verb "render" is not allowed for this role');
      expect(helper(dir, 'render-score', 'a', 'b').status).toBe(2);
      expect(helper(dir, 'probe', 'nope.mp4').status).toBe(1); // allowed: it gets as far as failing on the file
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('lets a rhythm job reach render-score and an editor job run textholds', () => {
    const rhythm = assembleRoleJob(cfg, film(), { ...EDITOR, role: 'rhythm' });
    const editor = assembleRoleJob(cfg, film(), EDITOR);
    try {
      for (const bad of ['0', '-3', 'abc', undefined]) {
        const r = helper(rhythm, 'render-score', 'audio/score.json', 'audio/score.wav', ...(bad ? [bad] : []));
        expect([r.status, r.stderr]).toEqual([1, expect.stringContaining('positive duration')]);
      }
      const ok = helper(rhythm, 'render-score', 'audio/score.json', 'audio/score.wav', '38.4'); // gets past the arguments; no python is set up here
      expect(ok.stderr).not.toContain('not allowed');
      expect(ok.stderr).toContain('Python is not set up');
      fs.writeFileSync(path.join(editor, 'cues.json'), JSON.stringify({ cues: [{ id: 'c0', kind: 'caption', text: 'Hi', t0: 1, t1: 2, wordStart: 0.5, wordEnd: 1.5 }] }));
      const bad = helper(editor, 'textholds');
      expect(bad.status).toBe(1);
      expect(JSON.parse(bad.stdout)).toMatchObject({ ok: false });
      fs.writeFileSync(path.join(editor, 'cues.json'), JSON.stringify({ cues: [{ id: 'c0', kind: 'caption', text: 'Hi', t0: 0.4, t1: 2, wordStart: 0.5, wordEnd: 1.5 }] }));
      const good = helper(editor, 'textholds');
      expect(good.status).toBe(0);
      expect(JSON.parse(good.stdout)).toEqual({ ok: true, problems: [] });
    } finally { for (const d of [rhythm, editor]) fs.rmSync(d, { recursive: true, force: true }); }
  });

  it('writes a snapshot only to a path inside the job, and only for one time (argument handling; no Chrome is started)', () => {
    const dir = assembleRoleJob(cfg, film(), { ...EDITOR, role: 'designer' });
    try {
      fs.mkdirSync(path.join(dir, 'frames'));
      fs.writeFileSync(path.join(dir, 'frames', 'style-1.html'), '<div data-composition-id="style-1"></div>');
      const out = helper(dir, 'snapshot', 'frames/style-1.html', '1', '--out', '../outside.png');
      expect(out.status).toBe(2);
      expect(out.stderr).toContain('is outside the job folder');
      const abs = helper(dir, 'snapshot', 'frames/style-1.html', '1', '--out', path.join(root, 'abs.png'));
      expect(abs.status).toBe(2);
      expect(helper(dir, 'snapshot', 'frames/style-1.html', '1', '2', '--out', 'frames/style-1.png').stderr).toContain('exactly one time');
      expect(helper(dir, 'snapshot', 'frames/style-1.html', '1', '--out', 'frames/style-1.jpg').stderr).toContain('.png');
      expect(helper(dir, 'snapshot', 'frames/style-1.html', '1', '--out').status).toBe(1); // no path: usage
      expect(fs.existsSync(path.join(root, 'outside.png')) || fs.existsSync(path.join(root, 'abs.png'))).toBe(false);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  // The pinned Sculta in .sculta/ (CI installs it, so there the test must run).
  const SCULTA = ['sculta.exe', 'sculta'].map((f) => path.join(__dirname, '..', '..', '..', '.sculta', f)).find((p) => fs.existsSync(p));

  it.runIf(SCULTA || process.env.CI)('a scene builds a 3D model with model3d, inside its job only, next to the offline three.js', () => {
    const dir = assembleRoleJob({ ...cfg, scultaPath: SCULTA ?? '' }, film(), SCENE);
    try {
      // Laid out as the three package is, so GLTFLoader's ../utils/ import resolves.
      for (const f of ['three.module.min.js', 'three.core.min.js', 'addons/loaders/GLTFLoader.js', 'addons/utils/BufferGeometryUtils.js']) expect(fs.existsSync(path.join(dir, 'assets', 'three', f)), f).toBe(true);
      // Every file an addon imports is there too, so a scene never fails on a missing module.
      const addons = (fs.readdirSync(path.join(dir, 'assets/three/addons'), { recursive: true }) as string[]).filter((f) => f.endsWith('.js'));
      expect(addons.some((f) => f.endsWith('BokehPass.js'))).toBe(true);
      for (const f of addons) for (const [, rel] of fs.readFileSync(path.join(dir, 'assets/three/addons', f), 'utf8').matchAll(/from ['"](\.[^'"]+)['"]/g))
        expect(fs.existsSync(path.join(dir, 'assets/three/addons', path.dirname(f), rel!)), `${f} imports ${rel}`).toBe(true);
      fs.mkdirSync(path.join(dir, 'assets', 'scene-2'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'assets', 'scene-2', 'cup.sculta'), 'cup = cyl(0.5, 1.0, z0=0) | shell(0.08, open_top=true) | mat("clay", color=(0.7, 0.4, 0.3))\n');
      const r = helper(dir, 'model3d', 'assets/scene-2/cup.sculta', 'assets/scene-2/cup.glb', 'assets/scene-2/cup.png');
      expect(r.status, r.stderr).toBe(0);
      expect(fs.readFileSync(path.join(dir, 'assets', 'scene-2', 'cup.glb')).subarray(0, 4).toString()).toBe('glTF');
      expect(fs.statSync(path.join(dir, 'assets', 'scene-2', 'cup.png')).size).toBeGreaterThan(1000);
      expect(helper(dir, 'model3d', 'spec').stdout).toMatch(/Sculta-Pipe/);
      for (const read of ['load', 'import']) { // import() is Sculta's undocumented name for load()
        fs.writeFileSync(path.join(dir, 'assets', 'scene-2', 'steal.sculta'), `x = ${read}("C:/elsewhere/secret.glb")\n`);
        expect(helper(dir, 'model3d', 'assets/scene-2/steal.sculta', 'assets/scene-2/x.glb').status).toBe(2); // reads only what the script builds
      }
      expect(helper(dir, 'model3d', 'assets/scene-2/cup.sculta', '../cup.glb').status).toBe(2);
      expect(helper(dir, 'model3d', 'assets/scene-2/cup.sculta', 'assets/scene-2/cup.obj').stderr).toContain('.glb');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it.runIf(SCULTA || process.env.CI)('renders a Sculta model through the offline three.js import map in a real HyperFrames scene (Chrome)', async () => {
    const dir = assembleRoleJob({ ...cfg, scultaPath: SCULTA ?? '' }, film(), SCENE);
    try {
      fs.mkdirSync(path.join(dir, 'assets', 'scene-2'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'assets', 'scene-2', 'block.sculta'), 'block = box(1, 1, 1, z0=0) | mat("clay", color=(0.9, 0.55, 0.3))\n');
      const built = helper(dir, 'model3d', 'assets/scene-2/block.sculta', 'assets/scene-2/block.glb');
      expect(built.status, built.stderr).toBe(0);
      // The scene as scene.md tells a worker to write it: an import map onto assets/three/ and the model held by buildReady.
      fs.mkdirSync(path.join(dir, 'compositions'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'index.html'), `<!doctype html>
<html>
  <head><meta charset="utf-8"><script src="assets/gsap.min.js"></script></head>
  <body>
    <div id="root" data-composition-id="main" data-start="0" data-duration="2" data-width="320" data-height="180">
      <div id="scene-2" data-composition-id="scene-2" data-composition-src="compositions/scene-2.html" data-start="0" data-duration="2" data-track-index="1" data-track-kind="graphics" data-width="320" data-height="180"></div>
    </div>
    <script>window.__timelines = window.__timelines || {}; window.__timelines["main"] = gsap.timeline({ paused: true });</script>
  </body>
</html>`);
      fs.writeFileSync(path.join(dir, 'compositions', 'scene-2.html'), `<template>
  <style>
    #root { position: absolute; inset: 0; background: #0b1020; overflow: hidden; }
    #scene-2-canvas { position: absolute; inset: 0; width: 100%; height: 100%; display: block; }
  </style>
  <div id="root" data-composition-id="scene-2" data-width="320" data-height="180">
    <canvas id="scene-2-canvas" class="clip" data-start="0" data-duration="2"></canvas>
    <script type="importmap">{"imports": {"three": "../assets/three/three.module.min.js", "three/addons/": "../assets/three/addons/"}}</script>
    <script type="module">
      import * as THREE from "three";
      import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
      const renderer = new THREE.WebGLRenderer({ canvas: document.getElementById("scene-2-canvas"), antialias: true });
      renderer.setSize(320, 180, false);
      renderer.setPixelRatio(1);
      const scene = new THREE.Scene();
      scene.background = new THREE.Color(0x0b1020);
      scene.add(new THREE.HemisphereLight(0xffffff, 0x334455, 2.5));
      const sun = new THREE.DirectionalLight(0xffffff, 2);
      sun.position.set(2, 4, 3);
      scene.add(sun);
      const camera = new THREE.PerspectiveCamera(35, 320 / 180, 0.1, 100);
      const renderAt = (t) => { camera.position.set(Math.sin(t * 0.5) * 3, 1.4, Math.cos(t * 0.5) * 3); camera.lookAt(0, 0.5, 0); renderer.render(scene, camera); };
      window.__hf = window.__hf || {};
      window.__hf.buildReady = window.__hf.buildReady || {};
      window.__hf.buildReady["scene-2-model"] = new GLTFLoader().loadAsync("assets/scene-2/block.glb").then((gltf) => { scene.add(gltf.scene); renderAt(window.__hfThreeTime || 0); });
      window.addEventListener("hf-seek", (e) => renderAt(e.detail.time));
    </script>
    <script>
      const tl = gsap.timeline({ paused: true });
      tl.fromTo("#scene-2-canvas", { scale: 1.04 }, { scale: 1, duration: 2, ease: "none" }, 0);
      window.__timelines["scene-2"] = tl;
    </script>
  </div>
</template>
`);
      expect(await hyperframesErrors({ ...cfg, studioTimeoutMs: 150_000 }, dir, new AbortController().signal)).toEqual([]);
      const shot = helper(dir, 'snapshot', 'index.html', '1', '--out', 'snapshots/one.png');
      expect(shot.status, shot.stderr).toBe(0);
      // Mean brightness of a region: the lit model fills the centre, the background is near black.
      const luma = (crop: string) => spawnSync('ffmpeg', ['-v', 'error', '-i', path.join(dir, 'snapshots', 'one.png'), '-vf', `crop=${crop},format=gray,scale=1:1:flags=area`, '-f', 'rawvideo', '-'], { encoding: 'buffer' }).stdout[0]!;
      expect(luma('iw/8:ih/4:iw*7/16:ih*3/8')).toBeGreaterThan(luma('iw/12:ih/8:0:0') + 25);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }, 300_000);

  it('says when Sculta is not set up, and keeps model3d to scene jobs', () => {
    const scene = assembleRoleJob({ ...cfg, scultaPath: '' }, film(), SCENE);
    const editor = assembleRoleJob(cfg, film(), EDITOR);
    try {
      expect(helper(scene, 'model3d', 'spec').stderr).toContain('Sculta is not set up');
      expect(helper(editor, 'model3d', 'spec').status).toBe(2);
    } finally { for (const d of [scene, editor]) fs.rmSync(d, { recursive: true, force: true }); }
  });

  it('refuses every verb when the setup lists none (it fails closed)', () => {
    const r = spawnSync(process.execPath, [path.join(__dirname, '..', 'studio', 'helper.mjs'), 'render', 'nope.html', 'out/x.mp4'], { encoding: 'utf8' });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('is not allowed');
  });
});
