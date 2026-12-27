import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig, type Config } from '../src/config';
import { UsageLimitError } from '../src/claude/controller';
import type { ExecCtx } from '../src/ai/production/engine';

// The final check and its one fix round (film-crew spec §6, Task 13). No Claude, no network, no real render: the reviewer is a
// fixture (`where: 'fake'`), the preview is a stand-in file, the engagement measure is a fixed report, and the owners are spies.

const calls: string[] = [];
const runs: { role: string; inputs: string[] }[] = [];
const briefs: Record<string, any>[] = []; // one per take: a retake's critique is only in the job folder's brief.json
let secondFixtures: string | null = null; // the fake runner plays take-1 on every call, so a second review needs its own root
vi.mock('../src/ai/crew/runner', async (orig) => {
  const m = await orig<typeof import('../src/ai/crew/runner')>();
  return { ...m, runRole: (ec: ExecCtx, job: any, check: any, deps: any) => {
    calls.push(job.role); runs.push({ role: job.role, inputs: job.inputs });
    return m.runRole(ec, job, async (dir: string, mf: any) => { briefs.push(JSON.parse(fs.readFileSync(path.join(dir, 'brief.json'), 'utf8'))); return check(dir, mf); },
      runs.length === 2 && secondFixtures ? { ...deps, fixtures: secondFixtures } : deps);
  } };
});
vi.mock('../src/routes/projects', () => ({
  loadTimeline: async () => ({ revision: 4, data: { tracks: [{ kind: 'dialogue', clips: [{ id: 'c' }] }] } }),
  saveTimeline: async () => ({ revision: 5 }),
}));
vi.mock('../src/ai/production/compose', async (orig) => ({ ...(await orig<object>()), projectFrame: async () => ({ settings: { targetDurationSec: 8 }, width: 320, height: 180 }) }));
vi.mock('../src/ai/production/engagement', async (orig) => ({
  ...(await orig<object>()),
  measureEngagement: async () => ({ durationSec: 8, cutsPer10s: 9, staticSpans: [], longestStaticSec: 0.4, hookHasMotion: true, textShare: 0.5, longestSilenceSec: 0.5, sfxPerMin: 12 }),
}));
import { crewQc, type QcDeps } from '../src/ai/crew/qc';
import { filmDir } from '../src/ai/crew/film';

const real = loadConfig({ openaiApiKey: '', kokoroPython: '' });
const DEFAULT = path.join(__dirname, 'fixtures/crew');

let root: string;
let cfg: Config;
beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'crew qc '));
  cfg = { ...real, tmpDir: path.join(root, 'tmp'), storageDir: path.join(root, 'storage'), studioTimeoutMs: 5000, studioMinFreeMb: 1 } as Config;
  fs.writeFileSync(path.join(root, 'preview.mp4'), 'preview');
});
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

const film = () => filmDir(cfg, 'p1');
const put = (to: string, from: string) => { fs.mkdirSync(path.dirname(path.join(film(), to)), { recursive: true }); fs.copyFileSync(path.join(DEFAULT, from), path.join(film(), to)); };
beforeEach(() => { // the film folder as the stages before the final check leave it
  fs.rmSync(film(), { recursive: true, force: true });
  for (const [to, from] of [['brief/blueprint.json', 'director/brief/blueprint.json'], ['timeline.json', 'rhythm/timeline.json'], ['cues.json', 'editor/cues.json'], ['audio/sound.json', 'sound/audio/sound.json']] as const) put(to, from);
  fs.mkdirSync(path.join(film(), 'out'), { recursive: true });
  fs.writeFileSync(path.join(film(), 'out/film.mp4'), 'film');
  fs.writeFileSync(path.join(film(), 'design.md'), 'design');
  calls.length = 0; runs.length = 0; briefs.length = 0; secondFixtures = null;
});

const items = (fallback = false) => [0, 1].map((sceneIndex) => ({ sceneIndex, assetId: `a${sceneIndex}`, fallback }));
function execCtx(o: { fallback?: boolean; claude?: any; logs?: string[] } = {}) {
  return {
    ctx: { cfg, db: { query: async () => [] } }, providers: { claude: o.claude }, production: { id: 'p1', project_id: 'proj', client_id: null, scenario: 'idea_only' },
    stage: { id: 's1', stage_key: 'qc' }, signal: new AbortController().signal, log: async (m: string, l?: string) => { o.logs?.push(`${l ?? 'info'}: ${m}`); }, progress: async () => {},
    upstream: { concept: { needsVoiceover: true, capabilities: { tts: true } }, visuals: { items: items(o.fallback) }, edit: { filmAssetId: 'pic0' } },
  } as unknown as ExecCtx;
}

/** A fixture root whose final check has one folder per take; a take is its findings (or a raw review.json text). */
let fxN = 0;
function reviews(...takes: (object[] | string)[]): string {
  const dir = path.join(root, `fx ${++fxN}`);
  takes.forEach((t, i) => {
    const take = path.join(dir, 'final-check', `take-${i + 1}`);
    fs.mkdirSync(path.join(take, 'review'), { recursive: true });
    fs.mkdirSync(path.join(take, 'out'), { recursive: true });
    fs.writeFileSync(path.join(take, 'review/review.json'), typeof t === 'string' ? t : JSON.stringify({ summary: `take ${i + 1}`, measures: {}, findings: t }));
    fs.writeFileSync(path.join(take, 'out/manifest.json'), JSON.stringify({ files: ['review/review.json'], summary: 'reviewed', requests: [] }));
  });
  return dir;
}
/** Two reviews of one film: the first review's findings, then the second's. */
function rounds(first: object[], second: object[]): string { secondFixtures = reviews(second); return reviews(first); }

function deps(over: Partial<QcDeps> = {}): QcDeps {
  return {
    where: 'fake',
    waitForJobs: async () => {},
    renderPreview: vi.fn(async () => { calls.push('render'); return { file: path.join(root, 'preview.mp4'), duration: 8, checks: [], exportId: 'e1' }; }),
    visuals: vi.fn(async (_ec, d) => { calls.push(`visuals:${d!.onlyScenes}`); return { outputs: { items: [{ sceneIndex: d!.onlyScenes![0], assetId: 'new', fallback: false }], costUsd: 0.5 }, reasoning: '' }; }),
    edit: vi.fn(async (_ec, d) => { calls.push('edit'); return { outputs: { filmAssetId: 'pic1', costUsd: 1 }, reasoning: '' }; }),
    sound: vi.fn(async (ec2) => { calls.push(`sound:${(ec2.upstream.edit as any).filmAssetId}`); return { outputs: { timelineVersion: 5, costUsd: 2 }, reasoning: '' }; }),
    ...over,
  };
}
const scene = (n: number, note = `fix scene ${n}`, extra: object = {}) => ({ owner: 'scene', scene: n, target: `scene ${n}`, note, severity: 'fix', ...extra });
const seam = (note = 'move the wipe') => ({ owner: 'editor', target: 'seam 0', note, severity: 'fix' });

describe('crewQc', () => {
  it('sends findings to their owners in order, re-renders, and reviews the film a second time', async () => {
    const d = deps({ fixtures: reviewsFromFixture() });
    const r = await crewQc(execCtx(), d);
    const o = r.outputs as any;
    expect(calls).toEqual(['render', 'final-check', 'visuals:1', 'edit', 'sound:pic1', 'render', 'final-check']);
    expect(d.visuals).toHaveBeenCalledTimes(1);
    expect(vi.mocked(d.visuals!).mock.calls[0]![1]).toMatchObject({ onlyScenes: [1], notes: { 1: expect.stringContaining('moon is cut off') } });
    // The editor's critique carries its own finding's note, and the sound ran on the new picture.
    expect(vi.mocked(d.edit!).mock.calls[0]![1]!.critique).toContain('The wipe at 4 s starts before the line ends');
    expect(vi.mocked(d.sound!).mock.calls[0]![1]!.critique).toBeUndefined();
    expect(o.findings).toHaveLength(2);
    expect(o.fixed.map((f: any) => [f.owner, f.target])).toEqual([['scene', 'scene 1'], ['editor', 'seam 0']]);
    expect(o.remaining).toEqual([]);
    expect(o.costUsd).toBeCloseTo(3.5);
    expect(o).toMatchObject({ revision: 4, score: null, remade: [], hardRejects: [], errorCount: 0, dimensions: { technical: 10 }, review: { summary: expect.any(String), findings: [] } });
    // The preview is the final check's input (copy-back then drops it from review/, which the role owns), and the role reads each film file that exists.
    expect(runs[0]!.inputs).toEqual(['out/film.mp4', 'review/preview.mp4', 'design.md', 'timeline.json', 'cues.json', 'audio/sound.json', 'brief/blueprint.json']);
    expect(o.files.map((f: any) => f.path)).toEqual(['review/review.json']);
  });

  it('judges the scenes the editor made again on their new items, and keeps the base issues', async () => {
    const ec = execCtx({ fallback: true });
    (ec.upstream as any).edit.remade = [{ scene: 0, note: 'x', assetId: 'n0', item: { sceneIndex: 0, assetId: 'n0', fallback: false } }];
    const base = [{ severity: 'warning', code: 'clipping', message: 'Source audio clips.' }, { severity: 'error', code: 'timeline', message: 'No video.' }];
    const o = (await crewQc(ec, { ...deps({ fixtures: reviews([]) }), baseIssues: base })).outputs as any;
    expect(o.hardRejects).toEqual([]);
    expect(o.issues).toEqual(expect.arrayContaining(base));
    expect(o).toMatchObject({ errorCount: 1, warningCount: 1 });
  });

  it('hard-rejects a film whose scenes are fallback cards, with today\'s message', async () => {
    const r = await crewQc(execCtx({ fallback: true }), deps({ fixtures: reviews([]) }));
    const o = r.outputs as any;
    expect(o.hardRejects).toEqual(['No real visual was produced: every shot is a procedural fallback card.']);
    expect(o.issues).toContainEqual({ severity: 'error', code: 'qc_reject', message: o.hardRejects[0] });
    expect(o.errorCount).toBe(1);
  });

  it('uses the re-made scene\'s item for the hard rules', async () => {
    // Both scenes are cards; the fix round re-makes scene 1 for real, so one of two is a card (not more than half).
    const r = await crewQc(execCtx({ fallback: true }), deps({ fixtures: rounds([scene(1)], []) }));
    expect((r.outputs as any).hardRejects).toEqual([]);
  });

  it('re-runs nothing when the review has no findings', async () => {
    const d = deps({ fixtures: reviews([]) });
    const r = await crewQc(execCtx(), d);
    expect(calls).toEqual(['render', 'final-check']);
    for (const f of [d.visuals, d.edit, d.sound]) expect(f).not.toHaveBeenCalled();
    expect(r.outputs).toMatchObject({ findings: [], fixed: [], remaining: [], hardRejects: [], errorCount: 0 });
  });

  it('acts only on fix findings it can route: notes, rhythm, unknown owners and bad scene numbers are warnings', async () => {
    const logs: string[] = [];
    const findings = [
      { owner: 'rhythm', target: 'hit 3', note: 'the hit is late', severity: 'fix' },
      { ...seam('could be tighter'), severity: 'note' },
      { owner: 'colourist', target: 'grade', note: 'warmer', severity: 'fix' },
      { owner: 'scene', target: 'scene', note: 'no number', severity: 'fix' },
      scene(7, 'out of range'),
    ];
    const d = deps({ fixtures: reviews(findings) });
    const r = await crewQc(execCtx({ logs }), d);
    const o = r.outputs as any;
    expect(calls).toEqual(['render', 'final-check']);
    expect(o.fixed).toEqual([]);
    expect(o.remaining).toHaveLength(5);
    expect(o.issues.filter((i: any) => i.severity === 'warning').map((i: any) => i.message)).toEqual(expect.arrayContaining([expect.stringContaining('the hit is late'), expect.stringContaining('could be tighter')]));
    expect(o.warningCount).toBe(5);
    expect(logs.some((l) => l.startsWith('warn:') && l.includes('the hit is late'))).toBe(true);
  });

  it('counts a finding with no severity as a fix, and makes scenes in order, one call each, notes joined', async () => {
    const noSeverity = (n: number, note: string) => { const { severity: _s, ...f } = scene(n, note); return f; };
    const d = deps({ fixtures: rounds([noSeverity(1, 'first'), scene(0, 'zero'), noSeverity(1, 'second')], []) });
    await crewQc(execCtx(), d);
    expect(vi.mocked(d.visuals!).mock.calls.map((c) => c[1])).toEqual([{ onlyScenes: [0], notes: { 0: 'zero' } }, { onlyScenes: [1], notes: { 1: 'first\nsecond' } }]);
    expect(calls.filter((c) => c === 'edit')).toHaveLength(1);
  });

  it('goes on to the next owner when a fix-round stage fails, and lists its findings as remaining', async () => {
    const logs: string[] = [];
    const d = deps({ fixtures: rounds([scene(1), seam(), { owner: 'sound', target: 'row hush2', note: 'hush is too long', severity: 'fix' }], []), visuals: vi.fn(async () => { throw new Error('the scene would not render'); }) });
    const r = await crewQc(execCtx({ logs }), d);
    const o = r.outputs as any;
    expect(calls).toEqual(['render', 'final-check', 'edit', 'sound:pic1', 'render', 'final-check']);
    expect(vi.mocked(d.sound!).mock.calls[0]![1]!.critique).toBe('hush is too long');
    expect(o.fixed.map((f: any) => f.owner)).toEqual(['editor', 'sound']);
    expect(o.remaining.map((f: any) => f.target)).toEqual(['scene 1']);
    expect(logs.some((l) => l.startsWith('warn:') && l.includes('the scene would not render'))).toBe(true);
  });

  it('does not call a re-made scene fixed when the film could not be cut again with it', async () => {
    const d = deps({ fixtures: rounds([scene(1)], []), edit: vi.fn(async () => { throw new Error('no edit'); }) });
    const o = (await crewQc(execCtx(), d)).outputs as any;
    expect(o.fixed).toEqual([]);
    expect(o.remaining.map((f: any) => f.target)).toEqual(['scene 1']);
    expect(d.sound).not.toHaveBeenCalled();
  });

  it('lets a usage limit from a fix-round stage through', async () => {
    const limit = vi.fn(async () => { throw new UsageLimitError(new Date()); });
    await expect(crewQc(execCtx(), deps({ fixtures: reviews([seam()]), edit: limit as any }))).rejects.toBeInstanceOf(UsageLimitError);
    await expect(crewQc(execCtx(), deps({ fixtures: reviews([scene(1)]), visuals: limit as any }))).rejects.toBeInstanceOf(UsageLimitError);
  });

  it('retakes a review.json that is missing, not JSON or malformed, with the problem as the critique', async () => {
    const d = deps({ fixtures: reviews('{ not json', []) });
    await crewQc(execCtx(), d);
    expect(briefs).toHaveLength(2);
    expect(briefs[0]!.critique).toBeUndefined();
    expect(briefs[1]!.critique).toMatch(/review\/review\.json is missing or is not valid JSON/);
    const bad = reviews(JSON.stringify({ summary: 'x', findings: ['oops', { owner: 'scene', scene: 1, target: 'scene 1' }] }), []);
    briefs.length = 0;
    await crewQc(execCtx(), deps({ fixtures: bad }));
    expect(briefs[1]!.critique).toMatch(/Finding 1 is not an object.*Finding 2 has no note/s);
    // Two bad takes fail the stage with the reason.
    await expect(crewQc(execCtx(), deps({ fixtures: reviews('{', '{') }))).rejects.toThrow(/not valid JSON/);
  });

  it('fails with the reason when no take ran (no local Claude), and lets a usage limit through', async () => {
    await expect(crewQc(execCtx(), deps({ where: 'local' }))).rejects.toThrow(/could not run: Local Claude Code is not available/);
    const claude = { runAgent: async () => { throw new UsageLimitError(new Date()); } };
    await expect(crewQc(execCtx({ claude }), deps({ where: 'local', preflight: () => ({ ok: true }) } as any))).rejects.toBeInstanceOf(UsageLimitError);
  });
});

/** The checked-in fixture: take 1 has the scene 1 and seam 0 findings (the first review), take 2 none (the second review, as a root of its own). */
function reviewsFromFixture(): string {
  const dir = path.join(root, `fx ${++fxN}`);
  const second = path.join(root, `fx ${++fxN}`);
  fs.cpSync(path.join(DEFAULT, 'final-check/take-1'), path.join(dir, 'final-check/take-1'), { recursive: true });
  fs.cpSync(path.join(DEFAULT, 'final-check/take-2'), path.join(second, 'final-check/take-1'), { recursive: true });
  secondFixtures = second;
  return dir;
}
