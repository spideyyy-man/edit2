import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { loadConfig, type Config } from '../src/config';
import { UsageLimitError } from '../src/claude/controller';
import { bakedHelper, hyperframesCli } from '../src/claude/studio';
import { probe, classify } from '../src/media/ffmpeg';
import type { ExecCtx } from '../src/ai/production/engine';

// The edit stage (film-crew spec §5.5/§6, Task 11): the editor role assembles, captions and renders the whole film.
// No Claude, no network: the editor is a fixture (`where: 'fake'`). One real HyperFrames render in `beforeAll` gives the
// fixture a real 320x180 film; the other films are made with ffmpeg. Scene re-makes (`crewVisuals`) are a spy.

const require = createRequire(import.meta.url);
const FRAME = { width: 320, height: 180 }; // the fixture film; frameSize() cannot give a size this small
vi.mock('../src/ai/production/compose', async (orig) => ({ ...(await orig<object>()), projectFrame: async () => ({ settings: {}, ...FRAME }) }));
vi.mock('../src/ai/crew/visuals', async (orig) => ({ ...(await orig<object>()), crewVisuals: vi.fn() }));
const runs: { role: string; scene?: number; critique?: string }[] = [];
const briefs: Record<string, any>[] = [];
vi.mock('../src/ai/crew/runner', async (orig) => { // note each editor run, and snapshot each take's brief.json (it lives only as long as its job folder)
  const m = await orig<typeof import('../src/ai/crew/runner')>();
  return { ...m, runRole: (ec: ExecCtx, job: any, check: any, deps: any) => {
    runs.push({ role: job.role, scene: job.scene, critique: job.critique });
    return m.runRole(ec, job, async (dir: string, mf: any) => {
      briefs.push(JSON.parse(fs.readFileSync(path.join(dir, 'brief.json'), 'utf8')));
      return check(dir, mf);
    }, deps);
  } };
});
import { crewEdit } from '../src/ai/crew/edit';
import { crewVisuals, hyperframesErrors } from '../src/ai/crew/visuals';
import { filmDir } from '../src/ai/crew/film';

const real = loadConfig({ openaiApiKey: '', kokoroPython: '' });
const DEFAULT = path.join(__dirname, 'fixtures/crew');
const visuals = vi.mocked(crewVisuals);

let root: string;
let cfg: Config;
let realFilm: string; // a real HyperFrames render of the editor fixture's index.html: 320x180, 8 s
beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'crew edit '));
  cfg = { ...real, tmpDir: path.join(root, 'tmp'), storageDir: path.join(root, 'storage'), studioTimeoutMs: 5000, studioMinFreeMb: 1 } as Config;
  const project = path.join(root, 'render project');
  for (const n of [0, 1]) {
    fs.mkdirSync(path.join(project, 'compositions'), { recursive: true });
    fs.copyFileSync(path.join(DEFAULT, `scene/scene-${n}/compositions/scene-${n}.html`), path.join(project, `compositions/scene-${n}.html`));
  }
  fs.copyFileSync(path.join(DEFAULT, 'editor/index.html'), path.join(project, 'index.html'));
  fs.mkdirSync(path.join(project, 'assets'), { recursive: true });
  fs.copyFileSync(require.resolve('gsap/dist/gsap.min.js'), path.join(project, 'assets/gsap.min.js'));
  realFilm = path.join(root, 'real-film.mp4');
  execFileSync(process.execPath, [hyperframesCli(), 'render', project, '-o', realFilm, '--workers', '1'], {
    env: { ...process.env, HYPERFRAMES_NO_TELEMETRY: '1', HYPERFRAMES_NO_UPDATE_CHECK: '1', HYPERFRAMES_NO_AUTO_INSTALL: '1' }, stdio: 'pipe', timeout: 280_000,
  });
}, 300_000);
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

const film = () => filmDir(cfg, 'p1');
const put = (to: string, from: string) => { fs.mkdirSync(path.dirname(path.join(film(), to)), { recursive: true }); fs.copyFileSync(path.join(DEFAULT, from), path.join(film(), to)); };
const inserted: unknown[][] = [];
const assets = new Map<string, string>(); // sha256 -> asset id
beforeEach(() => { // the film folder as the director, the voice, the rhythm role, the design stage and the scenes leave it
  fs.rmSync(film(), { recursive: true, force: true });
  for (const [to, from] of [['brief/blueprint.json', 'director/brief/blueprint.json'], ['timeline.json', 'rhythm/timeline.json'], ['timing/words.json', 'voice/timing/words.json']] as const) put(to, from);
  fs.mkdirSync(path.join(film(), 'assets/fonts'), { recursive: true });
  fs.writeFileSync(path.join(film(), 'assets/fonts/x.woff2'), 'f');
  fs.writeFileSync(path.join(film(), 'design.md'), '# design');
  fs.writeFileSync(path.join(film(), 'fonts.css'), '/* fonts */');
  for (const n of [0, 1]) put(`compositions/scene-${n}.html`, `scene/scene-${n}/compositions/scene-${n}.html`);
  fs.mkdirSync(path.join(film(), 'assets/scene-1/found'), { recursive: true });
  fs.writeFileSync(path.join(film(), 'assets/scene-1/found/still.png'), 'png');
  fs.mkdirSync(path.join(film(), 'out'), { recursive: true });
  fs.writeFileSync(path.join(film(), 'out/stale.txt'), 'x'); // an earlier output is never an editor input
  FRAME.width = 320; FRAME.height = 180;
  runs.length = 0; briefs.length = 0; inserted.length = 0; assets.clear();
  visuals.mockReset();
  visuals.mockResolvedValue({ outputs: {}, reasoning: '' });
});

function execCtx(o: { asked?: string; stage?: string; claude?: any; logs?: string[] } = {}) {
  const db = { query: async (sql: string, params: unknown[] = []) => {
    if (sql.includes('INSERT INTO assets')) { inserted.push(params); assets.set(String(params[8]), String(params[0])); return []; }
    if (sql.includes('FROM assets WHERE project_id')) { const id = assets.get(String(params[1])); return id ? [{ id }] : []; } // ingestion dedupes by sha
    if (sql.includes('FROM production_approvals')) return o.asked ? [{ decision: 'changes', feedback: o.asked }] : [];
    return [];
  } };
  return {
    ctx: { cfg, db, storage: { putFile: async () => {} } }, providers: { claude: o.claude }, production: { id: 'p1', project_id: 'proj', client_id: null, scenario: 'idea_only' },
    stage: { id: 's1', stage_key: o.stage ?? 'edit', paused_run: false, outputs: null },
    signal: new AbortController().signal, log: async (m: string, l?: string) => { o.logs?.push(`${l ?? 'info'}: ${m}`); }, progress: async () => {}, upstream: {},
  } as unknown as ExecCtx;
}
const noLint = async () => [];

interface Variant { film?: string | null; manifest?: (m: any) => void; dir?: (d: string) => void }
let fxN = 0;
/** A fixture root with the editor's output: one variant is the output of every take, several are `take-1`, `take-2`, … */
function editorRoot(...variants: Variant[]): string {
  const dir = path.join(root, `fx ${++fxN}`);
  variants.forEach((v, i) => {
    const out = path.join(dir, 'editor', variants.length > 1 ? `take-${i + 1}` : '');
    fs.cpSync(path.join(DEFAULT, 'editor'), out, { recursive: true });
    const film = v.film === undefined ? realFilm : v.film;
    if (film) { fs.mkdirSync(path.join(out, 'out'), { recursive: true }); fs.copyFileSync(film, path.join(out, 'out/film.mp4')); }
    const file = path.join(out, 'out/manifest.json');
    const m = JSON.parse(fs.readFileSync(file, 'utf8'));
    m.files.push('out/film.mp4');
    v.manifest?.(m);
    fs.writeFileSync(file, JSON.stringify(m));
    v.dir?.(out);
  });
  return dir;
}
const cues = (edit: (cues: any[]) => void): Variant['dir'] => (d) => {
  const file = path.join(d, 'cues.json');
  const c = JSON.parse(fs.readFileSync(file, 'utf8'));
  edit(c.cues);
  fs.writeFileSync(file, JSON.stringify(c));
};

function ffFilm(name: string, args: string[]): string {
  const out = path.join(root, name);
  execFileSync(real.ffmpeg, ['-v', 'error', '-y', ...args, '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', out]);
  return out;
}
const moving = (name: string, size: string, sec: number, vf?: string) => ffFilm(name, ['-f', 'lavfi', '-i', `testsrc2=s=${size}:r=30:d=${sec}`, ...(vf ? ['-vf', vf] : [])]);

describe('crewEdit', () => {
  it('gives deps.critique to the first editor take', async () => {
    await crewEdit(execCtx(), { where: 'fake', fixtures: editorRoot({}), lint: noLint, critique: 'move the wipe 0.3 s later' });
    expect(briefs).toHaveLength(1);
    expect(briefs[0]!.critique).toBe('move the wipe 0.3 s later');
  }, 120_000);

  it('gives the editor the person\'s change request on the edit, never one made on the final check', async () => {
    await crewEdit(execCtx({ asked: 'hold the title longer' }), { where: 'fake', fixtures: editorRoot({}), lint: noLint });
    expect(briefs[0]!.critique).toMatch(/asked: hold the title longer$/);
    briefs.length = 0;
    await crewEdit(execCtx({ asked: 'hold the title longer', stage: 'qc' }), { where: 'fake', fixtures: editorRoot({}), lint: noLint, critique: 'fix the seam' });
    expect(briefs[0]!.critique).toBe('fix the seam');
  }, 120_000);

  it('renders a real 320x180 film in the fixture, checks it, and ingests the film and the captions', async () => {
    const meta = classify(await probe(cfg, realFilm));
    expect(Math.abs(meta.duration - 8)).toBeLessThanOrEqual(0.1);
    expect([meta.width, meta.height]).toEqual([320, 180]);

    const r = await crewEdit(execCtx(), { where: 'fake', fixtures: editorRoot({}), lint: noLint });
    const o = r.outputs as any;
    expect(o).toMatchObject({ cues: 'cues.json', seams: [{ after: 0, kind: 'wipe', at: 4 }], remade: [] });
    expect(o.files.map((f: { path: string }) => f.path)).toEqual(expect.arrayContaining(['index.html', 'cues.json', 'captions/captions.json', 'captions/film.srt', 'out/film.mp4']));
    expect(o.filmAssetId).toBeTruthy();
    expect(o.srtAssetId).toBeTruthy();
    expect(o.srtAssetId).not.toBe(o.filmAssetId);
    for (const f of ['index.html', 'cues.json', 'out/film.mp4', 'captions/film.srt']) expect(fs.existsSync(path.join(film(), f)), f).toBe(true);
    // Not 'broll': the b-roll stage treats every 'broll' asset as the person's own B-roll. The subtitle is stored as a subtitle upload is.
    expect(inserted.map((p) => [p[2], p[3]])).toEqual([['video', 'crew-film'], ['subtitle', 'crew-captions']]);
    expect(inserted[1]![9]).toBe('text/plain');
    expect(r.producedAssets).toEqual([expect.objectContaining({ assetId: o.filmAssetId, provider: 'crew-editor' }), expect.objectContaining({ assetId: o.srtAssetId, provider: 'crew-editor' })]);
    expect(visuals).not.toHaveBeenCalled();
    expect(runs.map((x) => x.role)).toEqual(['editor']);
  }, 120_000);

  it('gives the editor every film file the scenes and earlier roles own, and no output, review or audio', async () => {
    await crewEdit(execCtx(), { where: 'fake', fixtures: editorRoot({}), lint: noLint });
    expect(briefs[0]!.inputs.sort()).toEqual(['assets/fonts', 'assets/scene-1', 'brief/blueprint.json', 'compositions/scene-0.html', 'compositions/scene-1.html', 'design.md', 'fonts.css', 'timeline.json', 'timing/words.json']);
    expect(briefs[0]).toMatchObject({ role: 'editor', width: 320, height: 180 });
  }, 120_000);

  it('writes captions/film.srt from the caption cues only, in HH:MM:SS,mmm', async () => {
    await crewEdit(execCtx(), { where: 'fake', fixtures: editorRoot({ dir: cues((c) => { c.push({ id: 'c2', kind: 'caption', text: 'Long after', t0: 3661.25, t1: 3662, wordStart: 3661.5, wordEnd: 3661.9 }); }) }), lint: noLint });
    // (the third caption is past the film's end on purpose: the SRT is a plain rendering of cues.json)
    expect(fs.readFileSync(path.join(film(), 'captions/film.srt'), 'utf8')).toBe(
      '1\n00:00:00,500 --> 00:00:01,300\nTwice a day,\n\n2\n00:00:01,400 --> 00:00:03,000\nthe sea breathes in.\n\n3\n01:01:01,250 --> 01:01:02,000\nLong after\n');
  }, 120_000);

  it('makes the requested scene once, the editor twice, and does not act on the second editor run\'s requests', async () => {
    const requests = [
      { owner: 'scene', scene: 1, target: 'compositions/scene-1.html', note: 'slower reveal' },
      { owner: 'scene', scene: 1, target: 'compositions/scene-1.html', note: 'bigger title' },
      { owner: 'rhythm', target: 'timeline.json', note: 'cut at 3 s' },
      { owner: 'scene', scene: 9, target: 'compositions/scene-9.html', note: 'no such scene' },
    ];
    const logs: string[] = [];
    const ec = execCtx({ logs });
    visuals.mockResolvedValue({ outputs: { costUsd: 0.25, items: [{ sceneIndex: 0, assetId: 'old' }, { sceneIndex: 1, assetId: 'new-preview' }] }, reasoning: '' });
    const r = await crewEdit(ec, { where: 'fake', fixtures: editorRoot({ manifest: (m) => { m.requests = requests; } }), lint: noLint });
    expect(visuals).toHaveBeenCalledTimes(1); // the second editor run asks for the same again; it is not acted on
    expect(visuals).toHaveBeenCalledWith(ec, expect.objectContaining({ onlyScenes: [1], notes: { 1: 'slower reveal\nbigger title' }, where: 'fake' }));
    expect(runs.map((x) => x.role)).toEqual(['editor', 'editor']);
    expect(runs[0]!.critique).toBeUndefined();
    expect(runs[1]!.critique).toMatch(/scene 1.*slower reveal/is);
    expect((r.outputs as any).remade).toEqual([{ scene: 1, note: 'slower reveal\nbigger title', assetId: 'new-preview', item: { sceneIndex: 1, assetId: 'new-preview' } }]);
    expect((r.outputs as any).costUsd).toBeCloseTo(0.25, 6); // the re-make's spend (the fake editor costs 0)
    expect(r.reasoning).toMatch(/rhythm.*cut at 3 s.*not acted on/is);
    expect(logs.join('\n')).toMatch(/warn: .*scene 9/i);
    expect(logs.join('\n')).toMatch(/second editor run.*not acted on/is);
  }, 180_000);

  it('keeps the film it edited when the scene it asked for cannot be made again', async () => {
    const logs: string[] = [];
    visuals.mockRejectedValue(new Error('Scene 2 could not be made again'));
    const r = await crewEdit(execCtx({ logs }), { where: 'fake', fixtures: editorRoot({ manifest: (m) => { m.requests = [{ owner: 'scene', scene: 1, target: 'x', note: 'slower reveal' }]; } }), lint: noLint });
    expect(runs.map((x) => x.role)).toEqual(['editor']);
    expect((r.outputs as any).remade).toEqual([]);
    expect(logs.join('\n')).toMatch(/warn: .*request for scene 2 was not met/);
  }, 120_000);

  it('lets a usage limit from a scene re-make through', async () => {
    visuals.mockRejectedValue(new UsageLimitError(new Date()));
    const fixtures = editorRoot({ manifest: (m) => { m.requests = [{ owner: 'scene', scene: 0, target: 'compositions/scene-0.html', note: 'x' }]; } });
    await expect(crewEdit(execCtx(), { where: 'fake', fixtures, lint: noLint })).rejects.toBeInstanceOf(UsageLimitError);
    expect(runs).toHaveLength(1);
  }, 120_000);

  it('fails the stage with the reason when the editor cannot run at all (no local Claude, or a refused preflight)', async () => {
    await expect(crewEdit(execCtx(), { where: 'local', lint: noLint })).rejects.toThrow(/could not be edited: Local Claude Code is not available/);
    const claude = { runAgent: async () => { throw new Error('must not run'); } };
    const preflight = () => ({ ok: false, reason: 'Only 0.4 GB of RAM is free; 1.5 GB is needed.' });
    await expect(crewEdit(execCtx({ claude }), { where: 'local', preflight, lint: noLint })).rejects.toThrow(/could not be edited: Only 0\.4 GB of RAM is free/);
    expect(inserted).toHaveLength(0);
  });

  it('fails the stage with the check\'s reason when the editor fails twice: a title held too briefly gives the textHolds sentence', async () => {
    const fixtures = editorRoot({ dir: cues((c) => { c.find((x) => x.kind === 'title').t1 = 6; }) });
    await expect(crewEdit(execCtx(), { where: 'fake', fixtures, lint: noLint })).rejects.toThrow(/Title "Two tides" is held 1\.00 s but needs 2\.03 s/);
    expect(briefs).toHaveLength(2);
    expect(briefs[1]!.critique).toMatch(/Title "Two tides" is held 1\.00 s but needs 2\.03 s/);
    expect(fs.existsSync(path.join(film(), 'captions/film.srt'))).toBe(false);
    expect(inserted).toHaveLength(0);
  }, 120_000);

  describe('retakes the editor for each thing the check finds, with the problem as the critique', () => {
    const bad = (name: string, v: Variant, re: RegExp, make?: () => string) => it(name, async () => {
      const variant = { ...v, ...(make ? { film: make() } : {}) };
      const r = await crewEdit(execCtx(), { where: 'fake', fixtures: editorRoot(variant, {}), lint: noLint });
      expect(briefs).toHaveLength(2);
      expect(briefs[1]!.critique).toMatch(re);
      expect((r.outputs as any).filmAssetId).toBeTruthy();
    }, 180_000);

    bad('a film of the wrong size', {}, /1080×1920, not 320×180/, () => moving('portrait.mp4', '1080x1920', 8));
    bad('a film of the wrong length', {}, /6\.0\d s long.* 8\.00 s/, () => moving('short.mp4', '320x180', 6));
    bad('a film that is missing', { film: null }, /out\/film\.mp4 is missing/);
    bad('a film the manifest does not list', { manifest: (m) => { m.files = m.files.filter((f: string) => f !== 'out/film.mp4'); } }, /manifest does not list out\/film\.mp4/);
    bad('a scene that index.html does not mount', { dir: (d) => fs.writeFileSync(path.join(d, 'index.html'), fs.readFileSync(path.join(d, 'index.html'), 'utf8').replace('compositions/scene-1.html', 'x.html')) }, /index\.html does not mount compositions\/scene-1\.html/);
    bad('a crossfade seam', { manifest: (m) => { m.seams = [{ after: 0, kind: 'crossfade', at: 4 }]; } }, /Seam after scene 0 at 4\.00 s is a crossfade/);
    bad('missing seams', { manifest: (m) => { delete m.seams; } }, /seams are missing or not a list/);
    bad('a caption that closes before its last word', { dir: cues((c) => { c[1].t1 = 2; }) }, /Caption "the sea breathes in\." closes at 2\.00 s, before its last word ends at 2\.90 s/);
    bad('unreadable cues.json', { dir: (d) => fs.writeFileSync(path.join(d, 'cues.json'), '{ nope') }, /cues\.json is missing or unreadable/);
    bad('a black gap of 1 s', {}, /black from 3\.\d s to 4\.\d s/, () => moving('gap.mp4', '320x180', 8, "drawbox=x=0:y=0:w=iw:h=ih:color=black:t=fill:enable='between(t,3.5,4.5)'"));
    bad('a picture frozen for the whole film', {}, /frozen from [\d.]+ s to 8\.0 s/, () => ffFilm('still.mp4', ['-f', 'lavfi', '-i', 'color=c=0x445566:s=320x180:r=30:d=8']));
    bad('a title below the caption band', { manifest: (m) => { m.text[2].box = [20, 150, 280, 28]; } }, /Text "Two tides" ends at y=178\.00, below the caption band that starts at y=147\.60 on a 320x180 film/);
  });

  it('passes a short dip to black (under 0.5 s) and a closing card held up to the end-card limit', async () => {
    const dip = moving('dip.mp4', '320x180', 8, "drawbox=x=0:y=0:w=iw:h=ih:color=black:t=fill:enable='between(t,3.8,4.1)'");
    await crewEdit(execCtx(), { where: 'fake', fixtures: editorRoot({ film: dip }), lint: noLint });
    expect(briefs).toHaveLength(1);

    briefs.length = 0;
    const card = ffFilm('card.mp4', ['-f', 'lavfi', '-i', 'testsrc2=s=320x180:r=30:d=4', '-f', 'lavfi', '-i', 'color=c=0x445566:s=320x180:r=30:d=4', '-filter_complex', 'concat=n=2:v=1:a=0']);
    await crewEdit(execCtx(), { where: 'fake', fixtures: editorRoot({ film: card }), lint: noLint });
    expect(briefs).toHaveLength(1);
  }, 180_000);

  it('retakes a composition whose HyperFrames check reports an error', async () => {
    const lint = vi.fn(async () => (lint.mock.calls.length === 1 ? ['hyperframes check: missing_gsap_script: Composition uses GSAP but no GSAP script is loaded.'] : []));
    await crewEdit(execCtx(), { where: 'fake', fixtures: editorRoot({}), lint });
    expect(briefs[1]!.critique).toMatch(/missing_gsap_script/);
  }, 120_000);

  it('checks the caption band at the real film size: a portrait 1080x1920 title ending at y=1700 fails, one ending at y=1550 passes', async () => {
    FRAME.width = 1080; FRAME.height = 1920;
    const portrait = moving('portrait-8.mp4', '1080x1920', 8);
    const low = editorRoot({ film: portrait, manifest: (m) => { m.text[2].box = [100, 1500, 880, 200]; } });
    await expect(crewEdit(execCtx(), { where: 'fake', fixtures: low, lint: noLint })).rejects.toThrow(/Text "Two tides" ends at y=1700\.00, below the caption band that starts at y=1574\.40 on a 1080x1920 film/);
    expect(briefs[0]).toMatchObject({ width: 1080, height: 1920 });

    const ok = editorRoot({ film: portrait, manifest: (m) => { m.text[2].box = [100, 1400, 880, 150]; } });
    await expect(crewEdit(execCtx(), { where: 'fake', fixtures: ok, lint: noLint })).resolves.toBeTruthy();
  }, 180_000);
});

describe('the editor fixture under the real HyperFrames check', () => {
  it('has no error findings, as an editor job folder holds it (root, scene compositions, GSAP)', async () => {
    const dir = fs.mkdtempSync(path.join(root, 'lint '));
    fs.copyFileSync(path.join(DEFAULT, 'editor/index.html'), path.join(dir, 'index.html'));
    for (const n of [0, 1]) { fs.mkdirSync(path.join(dir, 'compositions'), { recursive: true }); fs.copyFileSync(path.join(DEFAULT, `scene/scene-${n}/compositions/scene-${n}.html`), path.join(dir, `compositions/scene-${n}.html`)); }
    fs.mkdirSync(path.join(dir, 'assets'), { recursive: true });
    fs.copyFileSync(require.resolve('gsap/dist/gsap.min.js'), path.join(dir, 'assets/gsap.min.js'));
    cfg.studioTimeoutMs = 150_000;
    try {
      expect(await hyperframesErrors(cfg, dir, new AbortController().signal)).toEqual([]);
    } finally {
      cfg.studioTimeoutMs = 5000;
    }
  }, 180_000);
});

describe('the helper\'s render workers', () => {
  it('uses one worker for a crew role\'s job and two for a studio shot\'s', () => {
    const dir = fs.mkdtempSync(path.join(root, 'helper '));
    fs.writeFileSync(path.join(dir, 'index.html'), '<html></html>');
    fs.writeFileSync(path.join(dir, 'fake-cli.mjs'), "import fs from 'node:fs'; fs.writeFileSync(new URL('args.json', import.meta.url), JSON.stringify(process.argv.slice(2)));");
    const workers = (setup: object) => {
      fs.writeFileSync(path.join(dir, 'helper.mjs'), bakedHelper({ cli: path.join(dir, 'fake-cli.mjs'), ffprobe: 'ffprobe', ...setup }));
      const r = spawnSync(process.execPath, [path.join(dir, 'helper.mjs'), 'render', 'index.html', 'out/film.mp4'], { cwd: dir, encoding: 'utf8' });
      expect(r.status, r.stderr).toBe(0);
      const args = JSON.parse(fs.readFileSync(path.join(dir, 'args.json'), 'utf8')) as string[];
      return args[args.indexOf('--workers') + 1];
    };
    expect(workers({ verbs: ['render'] })).toBe('1');
    expect(workers({ verbs: ['render'], workers: 2 })).toBe('2');
  });
});
