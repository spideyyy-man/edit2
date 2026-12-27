import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { loadConfig, type Config } from '../src/config';
import { UsageLimitError } from '../src/claude/controller';
import type { ExecCtx } from '../src/ai/production/engine';
import type { StockProvider } from '../src/providers/stock';

// The visuals stage (film-crew spec §6, Task 10): a researcher and a scene designer per scene. No Claude, no network:
// the designer is a fixture (`where: 'fake'`), the HyperFrames check is injected except in the one test that runs the real CLI.

const FRAME = { width: 320, height: 180 }; // the fixture film; frameSize() cannot give a size this small
vi.mock('../src/ai/production/compose', async (orig) => ({ ...(await orig<object>()), projectFrame: async () => ({ settings: {}, ...FRAME }) }));
const briefs: { brief: Record<string, any>; files: string[] }[] = [];
let limitOn: number | null = null; // a scene whose designer hits the usage limit
vi.mock('../src/ai/crew/runner', async (orig) => { // snapshot each take's brief.json and job files, which only exist while its job folder does
  const m = await orig<typeof import('../src/ai/crew/runner')>();
  return { ...m, runRole: (ec: ExecCtx, job: any, check: any, deps: any) => {
    if (job.scene === limitOn) throw new UsageLimitError(new Date());
    return m.runRole(ec, job, async (dir: string, mf: any, take: number) => {
      briefs.push({ brief: JSON.parse(fs.readFileSync(path.join(dir, 'brief.json'), 'utf8')), files: fs.readdirSync(dir, { recursive: true }).map((f) => String(f).replace(/\\/g, '/')) });
      return check(dir, mf, take);
    }, deps);
  } };
});
import { crewVisuals, hyperframesErrors } from '../src/ai/crew/visuals';
import { ingestGenerated } from '../src/ai/production/compose';
import { filmDir } from '../src/ai/crew/film';

const real = loadConfig({ openaiApiKey: '', kokoroPython: '' });
const DEFAULT = path.join(__dirname, 'fixtures/crew');

let root: string;
let cfg: Config;
beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'crew visuals '));
  cfg = { ...real, tmpDir: path.join(root, 'tmp'), storageDir: path.join(root, 'storage'), pexelsApiKey: 'pk-test', studioTimeoutMs: 5000, studioMinFreeMb: 1 } as Config;
});
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
afterEach(() => vi.unstubAllGlobals());

const film = () => filmDir(cfg, 'p1');
const sha = (rel: string) => crypto.createHash('sha256').update(fs.readFileSync(path.join(film(), rel))).digest('hex');
const blueprint = () => JSON.parse(fs.readFileSync(path.join(film(), 'brief/blueprint.json'), 'utf8'));
const put = (to: string, from: string) => { fs.mkdirSync(path.dirname(path.join(film(), to)), { recursive: true }); fs.copyFileSync(path.join(DEFAULT, from), path.join(film(), to)); };
beforeEach(() => { // the film folder as the director, the voice, the rhythm role and the designer leave it
  fs.rmSync(film(), { recursive: true, force: true });
  for (const [from, to] of [['director/brief/blueprint.json', 'brief/blueprint.json'], ['rhythm/timeline.json', 'timeline.json'], ['voice/timing/words.json', 'timing/words.json']] as const) put(to, from);
  fs.mkdirSync(path.join(film(), 'assets/fonts'), { recursive: true });
  fs.writeFileSync(path.join(film(), 'design.md'), '# design');
  fs.writeFileSync(path.join(film(), 'fonts.css'), '/* fonts */');
  for (const n of [0, 1]) for (const rel of [`compositions/scene-${n}.html`, `previews/scene-${n}.mp4`]) { // scenes as an earlier run left them, for the tests that re-make one
    fs.mkdirSync(path.dirname(path.join(film(), rel)), { recursive: true });
    fs.copyFileSync(path.join(DEFAULT, `scene/scene-${n}`, rel), path.join(film(), rel));
  }
  briefs.length = 0;
  inserted.length = 0;
  cache.clear();
  assets.clear();
  limitOn = null;
});

const inserted: unknown[][] = [];
const cache = new Map<string, any>();
const assets = new Map<string, string>(); // sha256 -> asset id
function execCtx(o: { asked?: string; claude?: any; paused?: boolean; outputs?: any; logs?: string[] } = {}) {
  const db = { query: async (sql: string, params: unknown[] = []) => {
    if (sql.includes('INSERT INTO assets')) { inserted.push(params); assets.set(String(params[8]), String(params[0])); return []; }
    if (sql.includes('FROM assets WHERE project_id')) { const id = assets.get(String(params[1])); return id ? [{ id }] : []; } // ingestGenerated dedupes by sha
    if (sql.includes('FROM production_approvals')) return o.asked ? [{ decision: 'changes', feedback: o.asked }] : [];
    if (sql.includes('INSERT INTO production_shot_cache')) { cache.set(String(params[2]), { assetId: params[3], made: JSON.parse(String(params[4])) }); return []; }
    if (sql.includes('FROM production_shot_cache')) { const c = cache.get(String(params[2])); return c ? [{ made: c.made }] : []; }
    return [];
  } };
  const storage = { putFile: async () => {} };
  return {
    ctx: { cfg, db, storage }, providers: { claude: o.claude }, production: { id: 'p1', project_id: 'proj', client_id: null, scenario: 'idea_only' },
    stage: { id: 's1', stage_key: 'visuals', paused_run: !!o.paused, outputs: o.outputs ?? null },
    signal: new AbortController().signal, log: async (m: string, l?: string) => { o.logs?.push(`${l ?? 'info'}: ${m}`); }, progress: async () => {}, upstream: {},
  } as unknown as ExecCtx;
}
const noLint = async () => [];

/** A fixture root whose scene role has `take-1` (and `take-2`) as copies of default scene fixtures with `edit` applied; the plain copy needs no edit. */
function takes(scene: number, ...edits: (((dir: string, manifest: any) => void) | null)[]): string {
  const dir = fs.mkdtempSync(path.join(root, 'fx '));
  edits.forEach((edit, i) => {
    const take = path.join(dir, 'scene', `take-${i + 1}`);
    fs.cpSync(path.join(DEFAULT, 'scene', `scene-${scene}`), take, { recursive: true });
    const file = path.join(take, 'out/manifest.json');
    const m = JSON.parse(fs.readFileSync(file, 'utf8'));
    edit?.(take, m);
    fs.writeFileSync(file, JSON.stringify(m));
  });
  return dir;
}

describe('crewVisuals', () => {
  it('makes both scenes from their fixtures: composition and preview in the film, an ingested preview and an item each', async () => {
    const r = await crewVisuals(execCtx(), { where: 'fake', lint: noLint });
    const o = r.outputs as any;
    expect(o.items).toEqual([0, 1].map((n) => expect.objectContaining({ sceneIndex: n, kind: 'video', durationSec: 4, provider: 'crew-scene', fallback: false, review: null, attempts: 1 })));
    expect(new Set(o.items.map((i: any) => i.assetId)).size).toBe(2);
    for (const n of [0, 1]) for (const f of [`compositions/scene-${n}.html`, `previews/scene-${n}.mp4`, `previews/scene-${n}-last.png`]) expect(fs.existsSync(path.join(film(), f)), f).toBe(true);
    expect(inserted.map((p) => p[3])).toEqual(['scene-preview', 'scene-preview']); // not 'broll': that role is the person's own B-roll
    expect(cache.size).toBe(2);
    // The sound role reads each scene's events from here (scene 0's manifest has one for each word).
    expect(JSON.parse(fs.readFileSync(path.join(film(), 'assets/scene-0/events.json'), 'utf8'))).toContainEqual(expect.objectContaining({ t: 1.8, words: ['l0w5'] }));
    expect(fs.existsSync(path.join(film(), 'assets/scene-1/events.json'))).toBe(true);
    expect(r.producedAssets).toHaveLength(2);
    expect(r.producedAssets![0]).toMatchObject({ provider: 'crew-scene', source: 'real' });
    expect(briefs).toHaveLength(2);
  }, 120_000);

  it('gives scene 1 scene 0\'s composition and last frame, and its brief scene 0\'s blueprint entry', async () => {
    await crewVisuals(execCtx(), { where: 'fake', lint: noLint });
    const [first, second] = briefs;
    expect(first!.brief.inputs).not.toContain('compositions/scene-0.html');
    expect(second!.files).toEqual(expect.arrayContaining(['compositions/scene-0.html', 'previews/scene-0-last.png', 'design.md', 'fonts.css', 'timeline.json', 'timing/words.json', 'brief/blueprint.json']));
    expect(second!.brief).toMatchObject({ role: 'scene', scene: 1, width: 320, height: 180, durationSec: 4, start: 4, last: true, previous: { index: 0, purpose: 'hook' }, entry: { index: 1, purpose: 'reveal' }, next: null });
    expect(second!.brief.hits).toEqual([expect.objectContaining({ id: 'h2' }), expect.objectContaining({ id: 'h3' })]);
    expect(first!.brief).toMatchObject({ scene: 0, previous: null, next: { index: 1 }, words: [expect.objectContaining({ line: 0 })] });
    expect(second!.brief.inputs).toContain('compositions/scene-0.html');
  }, 120_000);

  it('gives every scene the person\'s change request, saying which scene it is', async () => {
    await crewVisuals(execCtx({ asked: 'warmer colours in the second scene' }), { where: 'fake', lint: noLint });
    expect(briefs.map((b) => b.brief.critique)).toEqual([1, 2].map((n) => expect.stringMatching(new RegExp(`scene ${n} of 2.*warmer colours in the second scene`))));
  }, 120_000);

  it('re-makes only the listed scene with its note as the critique, and leaves scene 0\'s files alone', async () => {
    const first = await crewVisuals(execCtx(), { where: 'fake', lint: noLint });
    const files = ['compositions/scene-0.html', 'previews/scene-0.mp4', 'previews/scene-0-last.png'];
    const before = files.map((f) => [sha(f), fs.statSync(path.join(film(), f)).mtimeMs]);
    briefs.length = 0;
    const logs: string[] = [];
    const r = await crewVisuals(execCtx({ outputs: first.outputs, logs }), { where: 'fake', lint: noLint, onlyScenes: [1], notes: { 1: 'slower reveal' } });
    expect(briefs).toHaveLength(1);
    expect(briefs[0]!.brief).toMatchObject({ scene: 1, critique: 'slower reveal' });
    expect(files.map((f) => [sha(f), fs.statSync(path.join(film(), f)).mtimeMs])).toEqual(before);
    const o = r.outputs as any;
    expect(o.items.map((i: any) => i.sceneIndex)).toEqual([0, 1]);
    expect(o.items[0]).toEqual((first.outputs as any).items[0]); // from the stage's previous outputs
    expect(o.carried).toEqual([0]);
    expect(r.reasoning).toMatch(/Re-made scene\(s\) 1; scene\(s\) 0 were carried over/);

    // Without previous outputs (an engine reset clears them), the other scene's item still comes from the film folder.
    const again = await crewVisuals(execCtx(), { where: 'fake', lint: noLint, onlyScenes: [1] });
    expect((again.outputs as any).items[0]).toMatchObject({ sceneIndex: 0, attempts: 1, fallback: false, assetId: (first.outputs as any).items[0].assetId });
  }, 120_000);

  it('carries unlisted scenes over from the film folder when there are no earlier outputs and no cache, and only runs the listed scene', async () => {
    const b = blueprint();
    b.scenes.push({ ...b.scenes[1], index: 2, purpose: 'close' });
    fs.writeFileSync(path.join(film(), 'brief/blueprint.json'), JSON.stringify(b));
    const tl = JSON.parse(fs.readFileSync(path.join(film(), 'timeline.json'), 'utf8'));
    tl.durationSec = 12;
    fs.writeFileSync(path.join(film(), 'timeline.json'), JSON.stringify(tl));
    const ec = execCtx();
    const made: Record<number, string> = {};
    for (const [n, sec] of [[0, 3], [2, 3.5]] as const) { // scenes 0 and 2 as an earlier run left them
      for (const rel of [`compositions/scene-${n}.html`, `previews/scene-${n}.mp4`]) fs.mkdirSync(path.dirname(path.join(film(), rel)), { recursive: true });
      fs.writeFileSync(path.join(film(), `compositions/scene-${n}.html`), '<template></template>');
      execFileSync(real.ffmpeg, ['-v', 'error', '-y', '-f', 'lavfi', '-i', `testsrc2=s=320x180:r=30:d=${sec}`, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', path.join(film(), `previews/scene-${n}.mp4`)]);
      made[n] = (await ingestGenerated(ec.ctx, 'proj', path.join(film(), `previews/scene-${n}.mp4`), `Scene ${n}`, 'scene-preview')).assetId;
    }
    fs.mkdirSync(path.join(film(), 'assets/scene-2'), { recursive: true });
    fs.writeFileSync(path.join(film(), 'assets/scene-2/card.mp4'), 'x'); // scene 2 was a card
    const sums = ['compositions/scene-0.html', 'previews/scene-0.mp4', 'compositions/scene-2.html', 'previews/scene-2.mp4'].map(sha);
    const r = await crewVisuals(ec, { where: 'fake', lint: noLint, onlyScenes: [1] });
    const items = (r.outputs as any).items;
    expect(briefs.map((x) => x.brief.scene)).toEqual([1]);
    expect(items.map((i: any) => [i.sceneIndex, i.assetId, i.fallback])).toEqual([[0, made[0], false], [1, expect.not.stringMatching(`${made[0]}|${made[2]}`), false], [2, made[2], true]]);
    expect(items[0]).toMatchObject({ kind: 'video', provider: 'crew-scene', review: null, attempts: 1, durationSec: 4 });
    expect((r.outputs as any).carried).toEqual([0, 2]);
    expect(['compositions/scene-0.html', 'previews/scene-0.mp4', 'compositions/scene-2.html', 'previews/scene-2.mp4'].map(sha)).toEqual(sums);
    expect(inserted).toHaveLength(3); // the carried previews were found by sha, not stored again

    // A scene with no film files cannot be carried: the stage fails before it makes anything.
    fs.rmSync(path.join(film(), 'previews/scene-2.mp4'));
    briefs.length = 0;
    await expect(crewVisuals(execCtx(), { where: 'fake', lint: noLint, onlyScenes: [1] })).rejects.toThrow('Scene 2 has no earlier result; run the stage without onlyScenes.');
    expect(briefs).toHaveLength(0);
  }, 120_000);

  it('lets a usage limit on scene 1 through after scene 0 is cached, and a resume reuses scene 0 and makes scene 1', async () => {
    limitOn = 1;
    await expect(crewVisuals(execCtx(), { where: 'fake', lint: noLint })).rejects.toBeInstanceOf(UsageLimitError);
    expect(cache.size).toBe(1);
    expect(briefs.map((b) => b.brief.scene)).toEqual([0]);

    limitOn = null;
    briefs.length = 0;
    const logs: string[] = [];
    const r = await crewVisuals(execCtx({ paused: true, logs }), { where: 'fake', lint: noLint });
    expect(briefs.map((b) => b.brief.scene)).toEqual([1]);
    expect((r.outputs as any).kept).toEqual([0]);
    expect((r.outputs as any).items).toHaveLength(2);
    expect(logs.join('\n')).toMatch(/Scene 1: kept from the paused run/);

    // A run that is not a resume makes every scene again.
    briefs.length = 0;
    await crewVisuals(execCtx(), { where: 'fake', lint: noLint });
    expect(briefs).toHaveLength(2);
  }, 120_000);

  it('does not reuse a cached scene whose film files are gone', async () => {
    await crewVisuals(execCtx(), { where: 'fake', lint: noLint });
    fs.rmSync(path.join(film(), 'previews/scene-0.mp4'));
    briefs.length = 0;
    await crewVisuals(execCtx({ paused: true }), { where: 'fake', lint: noLint });
    expect(briefs.map((b) => b.brief.scene)).toEqual([0]); // scene 0 is made again; scene 1's inputs are the same, so it is kept
  }, 120_000);

  it('turns a scene that fails twice into a labelled card: fallback item, card, preview and composition, nothing cached', async () => {
    const fixtures = takes(0, (_d, m) => { m.files = []; }, (_d, m) => { m.files = []; });
    const logs: string[] = [];
    fs.rmSync(path.join(film(), 'previews/scene-0.mp4')); // no earlier scene to keep
    const r = await crewVisuals(execCtx({ logs }), { where: 'fake', fixtures, lint: noLint, onlyScenes: [0] });
    const item = (r.outputs as any).items[0];
    expect(item).toMatchObject({ sceneIndex: 0, fallback: true, provider: 'crew-scene', attempts: 2 });
    for (const f of ['assets/scene-0/card.mp4', 'previews/scene-0.mp4', 'compositions/scene-0.html']) expect(fs.existsSync(path.join(film(), f)), f).toBe(true);
    expect(fs.readFileSync(path.join(film(), 'compositions/scene-0.html'), 'utf8')).toContain('assets/scene-0/card.mp4');
    expect(JSON.parse(fs.readFileSync(path.join(film(), 'assets/scene-0/events.json'), 'utf8'))).toEqual([]); // a card has no events
    expect(cache.size).toBe(0);
    expect(logs.join('\n')).toMatch(/warn: Scene 1: the designer failed \(.*manifest lists no files/);
    expect((r.outputs as any).fallbacks).toBe(1);
  }, 120_000);

  it('keeps the scene the film has, with its found files, when making it again fails twice', async () => {
    const found = path.join(film(), 'assets/scene-0/found');
    fs.mkdirSync(found, { recursive: true });
    fs.writeFileSync(path.join(found, 'stock.mp4'), 'old clip');
    const files = ['compositions/scene-0.html', 'previews/scene-0.mp4', 'assets/scene-0/found/stock.mp4'];
    const before = files.map(sha);
    const bad = (_d: string, m: any) => { m.files = []; };
    for (const notes of [undefined, { 0: 'bigger title' }])
      await expect(crewVisuals(execCtx(), { where: 'fake', fixtures: takes(0, bad, bad), lint: noLint, onlyScenes: [0], stock: [], stillProvider: null, notes })).rejects.toThrow(/Scene 1 could not be made again, so the film keeps the one it has: .*lists no files/);
    expect(files.map(sha)).toEqual(before);
    expect(fs.existsSync(path.join(film(), 'assets/scene-0/card.mp4'))).toBe(false);
  }, 120_000);

  it('fails the stage, with the reason and no card, when the designer cannot run at all (a refused preflight)', async () => {
    const claude = { runAgent: async () => { throw new Error('must not run'); } };
    const preflight = () => ({ ok: false, reason: 'Only 0.4 GB of RAM is free; 1.5 GB is needed.' });
    await expect(crewVisuals(execCtx({ claude }), { where: 'local', preflight, lint: noLint, onlyScenes: [0] })).rejects.toThrow(/Scene 1 could not be designed: Only 0\.4 GB of RAM is free/);
    await expect(crewVisuals(execCtx(), { where: 'local', lint: noLint, onlyScenes: [0] })).rejects.toThrow(/Local Claude Code is not available/);
    expect(fs.existsSync(path.join(film(), 'assets/scene-0/card.mp4'))).toBe(false);
    expect(fs.readFileSync(path.join(film(), 'compositions/scene-0.html'), 'utf8')).not.toContain('card.mp4'); // the earlier composition is as it was
    expect(sha('previews/scene-0.mp4')).toBe(crypto.createHash('sha256').update(fs.readFileSync(path.join(DEFAULT, 'scene/scene-0/previews/scene-0.mp4'))).digest('hex'));
    expect(cache.size).toBe(0);
  });

  it('retakes a scene for each thing its check finds, with the problem as the critique', async () => {
    const frozen = (d: string) => execFileSync(real.ffmpeg, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=0x445566:s=320x180:r=30:d=4', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', path.join(d, 'previews/scene-0.mp4')]);
    const cases: [number, (d: string, m: any) => void, RegExp][] = [
      [0, (_d, m) => { m.text = [{ text: 'Twice', box: [20, 40, 280, 40] }, { text: 'a', box: [20, 40, 280, 40] }]; }, /not listed in the manifest's text: "day"/],
      [0, (_d, m) => { m.text[0].box = [20, 120, 280, 50]; }, /below the caption band/],
      [0, (d) => frozen(d), /frozen from .* s to 4\.0 s/],
      [0, (d) => frozen(d), /frozen while these words are said: "Twice"/],
      [0, (_d, m) => { m.events = m.events.slice(1); }, /no event of their own on screen: "Twice"/],
      [0, (_d, m) => { m.files = ['compositions/scene-0.html']; }, /does not list previews\/scene-0\.mp4/],
      [1, (_d, m) => { m.events = [{ t: 4, what: 'fade in' }]; }, /Scene 1 has no event within one frame of reveal hit h3 at 6\.00 s/],
    ];
    for (const [scene, edit, re] of cases) {
      briefs.length = 0;
      const r = await crewVisuals(execCtx(), { where: 'fake', lint: noLint, onlyScenes: [scene], fixtures: takes(scene, edit, null) });
      expect(briefs, String(re)).toHaveLength(2);
      expect(briefs[1]!.brief.critique).toMatch(re);
      expect((r.outputs as any).items.find((i: any) => i.sceneIndex === scene)).toMatchObject({ fallback: false, attempts: 2 });
    }
  }, 180_000);

  it('keeps a scene that still misses a word on its second take, and names the word; any other fault still leaves the card', async () => {
    const miss = (_d: string, m: any) => { m.events = m.events.slice(1); };
    const logs: string[] = [];
    const r = await crewVisuals(execCtx({ logs }), { where: 'fake', lint: noLint, onlyScenes: [0], fixtures: takes(0, miss, miss) });
    expect((r.outputs as any).items[0]).toMatchObject({ fallback: false, attempts: 2 });
    expect(logs.join('\n')).toMatch(/warn: Scene 1 is kept, but not every word is shown: .*"Twice"/);
    fs.rmSync(path.join(film(), 'previews/scene-0.mp4')); // no earlier scene to keep
    const both = (d: string, m: any) => { miss(d, m); m.files = ['compositions/scene-0.html']; };
    expect(((await crewVisuals(execCtx(), { where: 'fake', lint: noLint, onlyScenes: [0], fixtures: takes(0, both, both) })).outputs as any).items[0]).toMatchObject({ fallback: true });
  }, 120_000);

  it('retakes a composition whose HyperFrames check reports an error', async () => {
    const lint = vi.fn(async () => (lint.mock.calls.length === 1 ? ['hyperframes check: missing_gsap_script: Composition uses GSAP but no GSAP script is loaded.'] : []));
    await crewVisuals(execCtx(), { where: 'fake', lint, onlyScenes: [0] });
    expect(briefs[1]!.brief.critique).toMatch(/missing_gsap_script/);
  }, 120_000);

  it('passes the real hyperframes check on the scene-0 fixture', async () => {
    cfg.studioTimeoutMs = 150_000;
    try {
      const r = await crewVisuals(execCtx(), { where: 'fake', onlyScenes: [0] });
      expect(briefs).toHaveLength(1); // one take: the fixture is a valid sub-composition
      expect((r.outputs as any).items[0]).toMatchObject({ fallback: false, attempts: 1 });
    } finally {
      cfg.studioTimeoutMs = 5000;
    }
  }, 180_000);
});

describe('hyperframesErrors', () => {
  it('reports a real failing check: a composition without GSAP gives its error code', async () => {
    cfg.studioTimeoutMs = 150_000;
    const dir = fs.mkdtempSync(path.join(root, 'broken '));
    try {
      fs.cpSync(path.join(DEFAULT, 'scene/scene-0'), dir, { recursive: true });
      const signal = new AbortController().signal;
      // index.html loads assets/gsap.min.js, which this job does not have: a failed load is an error finding.
      expect((await hyperframesErrors(cfg, dir, signal)).join('\n')).toMatch(/^hyperframes check: http_error: /);
      // With no GSAP script at all, the check reports its own code.
      fs.writeFileSync(path.join(dir, 'index.html'), fs.readFileSync(path.join(dir, 'index.html'), 'utf8').replace(/<script src="assets\/gsap\.min\.js"><\/script>/, ''));
      expect((await hyperframesErrors(cfg, dir, signal)).join('\n')).toMatch(/hyperframes check: missing_gsap_script: Composition uses GSAP but no GSAP script is loaded/);
    } finally {
      cfg.studioTimeoutMs = 5000;
    }
  }, 180_000);
});

describe('researcher', () => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  const pexels = (title: string): StockProvider => ({
    name: 'pexels', kinds: ['video'], hosts: ['pexels.com'],
    async search() {
      return [{ provider: 'pexels', kind: 'video', thumbUrl: 'https://images.pexels.com/t.jpg', previewUrl: null, downloadUrl: 'https://videos.pexels.com/c.mp4', title, author: 'Ada', sourceUrl: 'https://www.pexels.com/video/1/', license: 'Pexels License' }];
    },
  });
  const render = (...r: string[]) => { const b = blueprint(); r.forEach((x, i) => { b.scenes[i].render = x; }); fs.writeFileSync(path.join(film(), 'brief/blueprint.json'), JSON.stringify(b)); };
  const stubFetch = () => vi.stubGlobal('fetch', vi.fn(async () => new Response(fs.readFileSync(path.join(DEFAULT, 'scene/scene-0/previews/scene-0.mp4')), { status: 200, headers: { 'content-type': 'video/mp4' } })));

  it('finds stock for a stock scene with the pick on Sonnet, stores it in found/ with credits, and gives it to the designer', async () => {
    render('stock');
    stubFetch();
    const run = vi.fn(async () => ({ ok: true, text: '{"pick": 0}' }));
    await crewVisuals(execCtx({ claude: { run } }), { where: 'fake', lint: noLint, onlyScenes: [0], stock: [pexels('The sea breathes at dusk')] });
    expect(run).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ model: 'claude-sonnet-5-6' }));
    const names = fs.readdirSync(path.join(film(), 'assets/scene-0/found')).sort();
    expect(names).toEqual(['credits.txt', expect.stringMatching(/^stock\.(mp4|mov)$/)]); // the extension comes from the probe, as for any download
    const stock = names[1]!;
    expect(fs.readFileSync(path.join(film(), 'assets/scene-0/found/credits.txt'), 'utf8').trim()).toBe(`${stock}: pexels, https://www.pexels.com/video/1/, Pexels License`);
    expect(briefs[0]!.files).toEqual(expect.arrayContaining([`assets/scene-0/found/${stock}`, 'assets/scene-0/found/credits.txt']));
    expect(briefs[0]!.brief.found.sort()).toEqual(names);
    expect(fs.existsSync(path.join(film(), '.store', sha(`assets/scene-0/found/${stock}`)))).toBe(true);
  }, 120_000);

  it('generates a still for a still scene (no camera move: the scene animates it) and credits it as generated', async () => {
    render('stock', 'still');
    const generate = vi.fn(async (_req: any, out: string) => { fs.writeFileSync(out, png); });
    await crewVisuals(execCtx(), { where: 'fake', lint: noLint, onlyScenes: [1], stock: [], stillProvider: { name: 'fake-image', source: 'real', remote: false, generate } });
    expect(generate).toHaveBeenCalledOnce();
    expect(generate.mock.calls[0]![0]).toMatchObject({ width: 320, height: 180, index: 1 });
    expect(fs.readdirSync(path.join(film(), 'assets/scene-1/found')).sort()).toEqual(['credits.txt', 'still.png']);
    expect(fs.readFileSync(path.join(film(), 'assets/scene-1/found/credits.txt'), 'utf8')).toMatch(/^still\.png: fake-image, generated, /);
  }, 120_000);

  it('gives a scene the pictures it names, and only those; one that never appears earns a retake, then a warning', async () => {
    const LOGO = 'logo-aaaaaaaa.png';
    const src = path.join(root, 'logo.png');
    fs.writeFileSync(src, png);
    const ec = (logs: string[] = []) => {
      const c = execCtx({ logs });
      const db = c.ctx.db as unknown as { query: (sql: string, p?: unknown[]) => Promise<unknown[]> }, before = db.query;
      db.query = async (sql, p) => sql.startsWith('SELECT * FROM assets') ? [{ id: 'aaaaaaaa-0000-4000-8000-000000000000', kind: 'image', role: 'logo', status: 'ready', name: 'Acme', storage_key: 'x/original.png', metadata: { width: 1, height: 1 } }] : before(sql, p);
      Object.assign(c.ctx.storage, { ensureLocal: async () => src });
      return c;
    };
    const b = blueprint();
    b.scenes[0].pictures = ['../../../secret.png']; // not one of the project's
    b.scenes[1].pictures = [LOGO];
    fs.writeFileSync(path.join(film(), 'brief/blueprint.json'), JSON.stringify(b));
    await crewVisuals(ec(), { where: 'fake', lint: noLint, onlyScenes: [0] });
    expect(briefs[0]!.brief).not.toHaveProperty('pictures');
    expect(fs.existsSync(path.join(film(), 'assets/scene-0/found'))).toBe(false);

    briefs.length = 0;
    const logo = `assets/scene-1/found/${LOGO}`;
    const show = (d: string) => { const f = path.join(d, 'compositions/scene-1.html'); fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace('<script>', `<img src="${logo}" alt=""><script>`)); };
    const r = await crewVisuals(ec(), { where: 'fake', lint: noLint, onlyScenes: [1], fixtures: takes(1, null, show) });
    expect(briefs).toHaveLength(2);
    expect(briefs[0]!.files).toContain(logo);
    expect(briefs[0]!.brief.pictures).toEqual([{ file: logo, name: 'Acme', role: 'logo', width: 1, height: 1 }]);
    expect(briefs[1]!.brief.critique).toContain(`does not show the client's own picture ${logo}`);
    expect((r.outputs as any).items[1]).toMatchObject({ fallback: false, attempts: 2 });
    expect((r.outputs as any).files.map((f: any) => f.path)).toContain(logo); // stored with the scene, so the edit and a restored version have it
    expect(fs.readFileSync(path.join(film(), 'assets/scene-1/found/credits.txt'), 'utf8')).toBe(`${LOGO}: "Acme", the client's own logo\n`);

    const logs: string[] = [];
    const kept = await crewVisuals(ec(logs), { where: 'fake', lint: noLint, onlyScenes: [1], fixtures: takes(1, null, null) });
    expect((kept.outputs as any).items[1]).toMatchObject({ fallback: false });
    expect(logs.join('\n')).toMatch(/warn: Scene 2 is kept, but not every picture is shown/);
  }, 120_000);

  it('leaves no found/ files, warns, and still runs the designer when nothing is found', async () => {
    render('stock', 'still');
    const logs: string[] = [];
    const generate = vi.fn(async () => { throw new Error('quota'); });
    const r = await crewVisuals(execCtx({ logs }), { where: 'fake', lint: noLint, stock: [{ name: 'pexels', kinds: ['video'], hosts: [], search: async () => [] }], stillProvider: { name: 'fake-image', source: 'real', remote: false, generate } });
    expect(fs.existsSync(path.join(film(), 'assets/scene-0/found'))).toBe(false);
    expect(fs.existsSync(path.join(film(), 'assets/scene-1/found'))).toBe(false);
    expect(logs.filter((l) => l.startsWith('warn:')).join('\n')).toMatch(/no stock media found[\s\S]*still from fake-image failed \(quota\)/);
    expect((r.outputs as any).items).toHaveLength(2);
    expect(briefs.every((b) => !b.files.some((f) => f.includes('/found')))).toBe(true);
  }, 120_000);

  it('keeps what was found when a scene is re-made with a note', async () => {
    render('stock');
    stubFetch();
    const search = vi.fn(pexels('The sea breathes at dusk').search);
    await crewVisuals(execCtx(), { where: 'fake', lint: noLint, onlyScenes: [0], stock: [{ ...pexels('The sea breathes at dusk'), search }] });
    await crewVisuals(execCtx(), { where: 'fake', lint: noLint, onlyScenes: [0], notes: { 0: 'more movement' }, stock: [{ ...pexels('The sea breathes at dusk'), search }] });
    expect(search).toHaveBeenCalledTimes(1);
    expect(fs.readdirSync(path.join(film(), 'assets/scene-0/found')).length).toBe(2);
  }, 120_000);
});
