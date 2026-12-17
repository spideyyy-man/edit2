import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { loadConfig, type Config } from '../src/config';
import { UsageLimitError, type ClaudeController } from '../src/claude/controller';
import type { ExecCtx } from '../src/ai/production/engine';

// The design stage (film-crew spec §6, Task 9): buildDesign writes the film's design system, then the designer role shows
// it in three style frames, checked for being PNGs of exactly the film's size. Real buildDesign (local script), no Claude, no network.

const FRAME = { width: 320, height: 180 }; // the fixture film; frameSize() cannot give a size this small
vi.mock('../src/ai/production/compose', async (orig) => ({ ...(await orig<object>()), projectFrame: async () => ({ settings: {}, ...FRAME }) }));
const briefs: Record<string, any>[] = [];
vi.mock('../src/ai/crew/runner', async (orig) => { // snapshot each take's brief.json, which only exists while its job folder does
  const m = await orig<typeof import('../src/ai/crew/runner')>();
  return { ...m, runRole: (ec: ExecCtx, job: any, check: any, deps: any) => m.runRole(ec, job, async (dir: string, mf: any) => {
    briefs.push(JSON.parse(fs.readFileSync(path.join(dir, 'brief.json'), 'utf8')));
    return check(dir, mf);
  }, deps) };
});
import { crewDesign } from '../src/ai/crew/design';
import { filmDir } from '../src/ai/crew/film';
import { presetMode } from '../src/ai/production/engine';

const real = loadConfig({ openaiApiKey: '', kokoroPython: '' });
const DEFAULT = path.join(__dirname, 'fixtures/crew');
const blueprint = JSON.parse(fs.readFileSync(path.join(DEFAULT, 'director/brief/blueprint.json'), 'utf8'));

let root: string;
let cfg: Config;
beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'crew design '));
  cfg = { ...real, tmpDir: path.join(root, 'tmp'), storageDir: path.join(root, 'storage'), studioTimeoutMs: 5000, studioMinFreeMb: 1 } as Config;
});
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
beforeEach(() => { // the film folder as the director and the rhythm role leave it
  const film = filmDir(cfg, 'p1');
  fs.rmSync(film, { recursive: true, force: true });
  for (const [from, to] of [['director/brief/blueprint.json', 'brief/blueprint.json'], ['rhythm/timeline.json', 'timeline.json']] as const) {
    fs.mkdirSync(path.dirname(path.join(film, to)), { recursive: true });
    fs.copyFileSync(path.join(DEFAULT, from), path.join(film, to));
  }
  briefs.length = 0;
});

const inserted: unknown[][] = [];
function execCtx(claude?: ClaudeController) {
  const db = { query: async (sql: string, params: unknown[] = []) => { if (sql.includes('INSERT INTO assets')) inserted.push(params); return []; } };
  const storage = { putFile: async () => {} };
  return {
    ctx: { cfg, db, storage }, providers: { claude }, production: { id: 'p1', project_id: 'proj', client_id: null, scenario: 'idea_only' }, stage: { id: 's1' },
    signal: new AbortController().signal, log: async () => {}, progress: async () => {},
    upstream: { concept: { mode: blueprint.mode, direction: blueprint.direction } },
  } as unknown as ExecCtx;
}

/** A fixture root whose designer is the default fixture with `style-2.png` replaced by a PNG of `size`. */
function withStyle2(size: string): string {
  const dir = fs.mkdtempSync(path.join(root, 'fx '));
  fs.cpSync(path.join(DEFAULT, 'designer'), path.join(dir, 'designer'), { recursive: true });
  execFileSync(real.ffmpeg, ['-v', 'error', '-y', '-f', 'lavfi', '-i', `color=c=0x445566:s=${size}`, '-frames:v', '1', path.join(dir, 'designer/frames/style-2.png')]);
  return dir;
}

describe('presetMode', () => {
  it('makes the design stage a decide in the balanced preset, like the storyboard', () => {
    expect(presetMode('balanced', 'design')).toBe('decide');
    expect(presetMode('balanced', 'storyboard')).toBe('decide');
    expect(presetMode('balanced', 'script')).toBe('review');
    expect(presetMode('autonomous', 'design')).toBe('trust');
  });
});

describe('crewDesign', () => {
  it('builds the design system, then ingests the designer\'s three style frames in order as image assets', async () => {
    inserted.length = 0;
    const r = await crewDesign(execCtx(), { where: 'fake' });
    const o = r.outputs as any;
    expect(o.styleFrames).toHaveLength(3);
    expect(o.styleFrames.map((f: any) => f.path)).toEqual(['frames/style-1.png', 'frames/style-2.png', 'frames/style-3.png']);
    expect(o.styleFrames.every((f: any) => typeof f.assetId === 'string' && f.assetId)).toBe(true);
    expect(o.paletteRejected).toBe(false);
    // ingestGenerated(ctx, projectId, file, name, role): one insert per frame, in order, as a ready image of role "style-frame" (never "broll": the b-roll stage reads that as the person's own footage).
    expect(inserted.map((p) => [p[0], p[1], p[2], p[3]])).toEqual(o.styleFrames.map((f: any) => [f.assetId, 'proj', 'image', 'style-frame']));

    // The design system is the stage's own (buildDesign), written to the film folder and listed with the frames.
    const film = filmDir(cfg, 'p1');
    expect(fs.readFileSync(path.join(film, 'design.md'), 'utf8')).toContain('Preset: blue-professional');
    expect(fs.readFileSync(path.join(film, 'fonts.css'), 'utf8')).toContain('@font-face');
    const files = (o.files as { path: string }[]).map((f) => f.path);
    expect(files).toEqual(expect.arrayContaining(['design.md', 'fonts.css', 'frames/style-1.png', 'frames/style-2.png', 'frames/style-3.png']));
    expect(files.some((f) => f.startsWith('assets/fonts/') && f.endsWith('.woff2'))).toBe(true);
    expect(fs.existsSync(path.join(film, 'tokens.json'))).toBe(false); // buildDesign's scratch files stay out of the film

    // The designer got the design system, the blueprint and the timeline as inputs, and the film's size.
    expect(briefs).toHaveLength(1);
    expect(briefs[0]).toMatchObject({ role: 'designer', width: 320, height: 180, mode: 'explainer', inputs: expect.arrayContaining(['design.md', 'fonts.css', 'assets/fonts', 'brief/blueprint.json', 'timeline.json']) });
  });

  it('fails the check, then the stage, for a frame of the wrong size, and retakes once with that problem as the critique', async () => {
    const fixtures = withStyle2('320x240');
    await expect(crewDesign(execCtx(), { where: 'fake', fixtures })).rejects.toThrow('frames/style-2.png is 320×240, not 320×180');
    expect(briefs).toHaveLength(2);
    expect(briefs[0]!.critique).toBeUndefined();
    expect(briefs[1]!.critique).toContain('frames/style-2.png is 320×240, not 320×180');
  });

  it('turns a missing, unlisted or non-PNG frame into a problem, not a throw', async () => {
    const fixtures = withStyle2('320x180');
    fs.rmSync(path.join(fixtures, 'designer/frames/style-1.png'));
    fs.writeFileSync(path.join(fixtures, 'designer/frames/style-3.png'), 'not a png at all, but longer than a header');
    fs.writeFileSync(path.join(fixtures, 'designer/out/manifest.json'), JSON.stringify({ files: ['frames/style-1.png', 'frames/style-3.png'], summary: 'two of three' }));
    const err: Error = await crewDesign(execCtx(), { where: 'fake', fixtures }).then(() => new Error('resolved'), (e) => e);
    expect(err.message).toContain('frames/style-1.png is missing');
    expect(err.message).toContain('frames/style-3.png is not a PNG file');
    expect(err.message).toContain('The manifest does not list frames/style-2.png');
  });

  it('lets a usage limit through, so the production pauses', async () => {
    const claude = { runAgent: async () => { throw new UsageLimitError(new Date()); } } as unknown as ClaudeController;
    await expect(crewDesign(execCtx(claude), { where: 'local', preflight: () => ({ ok: true }) } as any)).rejects.toBeInstanceOf(UsageLimitError);
  });

  it('needs the concept\'s art direction', async () => {
    const ec = execCtx();
    ec.upstream = { concept: {} };
    await expect(crewDesign(ec, { where: 'fake' })).rejects.toThrow(/art direction/);
  });
});
