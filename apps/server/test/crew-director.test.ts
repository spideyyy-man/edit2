import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import type { Config } from '../src/config';
import { UsageLimitError, type ClaudeController } from '../src/claude/controller';
import type { ExecCtx } from '../src/ai/production/engine';

// The director stage (film-crew spec §6): the director role writes the treatment and the shot blueprint; its outputs keep today's concept shape.

const CAPS = { motionScenes: true, stills: null, stock: null, tts: 'piper:test' };
vi.mock('../src/ai/production/stages', async (orig) => ({ ...(await orig<object>()), ideaCapabilities: async () => CAPS })); // the real one probes for a browser
const briefs: Record<string, any>[] = [];
const jobPictures: string[][] = [];
vi.mock('../src/ai/crew/runner', async (orig) => { // snapshot each take's brief.json, which only exists while its job folder does
  const m = await orig<typeof import('../src/ai/crew/runner')>();
  return { ...m, runRole: (ec: ExecCtx, job: any, check: any, deps: any) => m.runRole(ec, job, async (dir: string, mf: any) => {
    briefs.push(JSON.parse(fs.readFileSync(path.join(dir, 'brief.json'), 'utf8')));
    jobPictures.push(fs.existsSync(path.join(dir, 'pictures')) ? fs.readdirSync(path.join(dir, 'pictures')).sort() : []);
    return check(dir, mf);
  }, deps) };
});
import { crewConcept } from '../src/ai/crew/director';
import { filmDir } from '../src/ai/crew/film';
import { defaultRegistry } from '../src/ai/production/stages';

let root: string;
let cfg: Config;
beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'crew director '));
  cfg = { tmpDir: path.join(root, 'tmp'), storageDir: path.join(root, 'storage'), ffprobe: 'ffprobe', ffmpeg: 'ffmpeg', whisperPython: '', samplesDir: path.join(root, 'samples'), studioTimeoutMs: 5000, studioMinFreeMb: 1 } as Config;
});
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

const DEFAULT = path.join(__dirname, 'fixtures/crew');
const FEEDBACK = 'Make the ending quieter.';

function execCtx(claude?: ClaudeController, feedback: string[] = [], targetDurationSec = 8) {
  const db = { query: async (sql: string) => (sql.includes('FROM projects') ? [{ settings: { targetDurationSec } }] : sql.includes('production_approvals') ? feedback.map((f) => ({ decision: 'changes_requested', feedback: f })) : []) };
  return {
    ctx: { cfg, db }, providers: { claude }, production: { id: 'p1', project_id: 'proj', client_id: null, scenario: 'idea_only' }, stage: { id: 's1' },
    signal: new AbortController().signal, log: async () => {}, progress: async () => {}, upstream: {},
  } as unknown as ExecCtx;
}

/** A fixture root whose director has one folder per take, each a copy of the default fixture with `edit` applied to its blueprint. */
function takes(...edits: ((bp: any) => void)[]): string {
  const dir = fs.mkdtempSync(path.join(root, 'fx '));
  edits.forEach((edit, i) => {
    const take = path.join(dir, 'director', `take-${i + 1}`);
    fs.cpSync(path.join(DEFAULT, 'director'), take, { recursive: true });
    const file = path.join(take, 'brief/blueprint.json');
    const bp = JSON.parse(fs.readFileSync(file, 'utf8'));
    edit(bp);
    fs.writeFileSync(file, JSON.stringify(bp));
  });
  return dir;
}

describe('crewConcept', () => {
  it('turns the director\'s files into the concept stage\'s outputs, plus treatment, benchmark and files', async () => {
    briefs.length = 0;
    const r = await crewConcept(execCtx(undefined, [FEEDBACK]), { where: 'fake' });
    const o = r.outputs as any;
    expect(o.scenes).toHaveLength(2);
    expect(o.scenes[1].narration).toBeUndefined(); // the silent scene
    expect(o).toMatchObject({ mode: 'explainer', needsVoiceover: true, capabilities: CAPS, problems: [], costUsd: 0 });
    expect(o.concept).toMatch(/moon/);
    expect(o.direction.palette).toHaveLength(4);
    expect(o.analysis.subject).toBe('ocean tides');
    expect(o.treatment).toMatch(/^# Tides/);
    expect(o.benchmark).toMatchObject({ work: expect.stringContaining('Powers of Ten'), learn: expect.stringContaining('camera logic'), avoid: expect.stringContaining('lecture') });
    expect(o.files.map((f: any) => f.path).sort()).toEqual(['brief/blueprint.json', 'brief/treatment.md']);
    expect(fs.existsSync(path.join(filmDir(cfg, 'p1'), 'brief/blueprint.json'))).toBe(true);
    expect(briefs).toHaveLength(1);
    expect(briefs[0]).toMatchObject({ role: 'director', feedback: [FEEDBACK], targetDurationSec: 8, capabilities: CAPS });
    expect(briefs[0]!.shape).toContain('"scenes"');
    expect(briefs[0]!.brief).toContain('Category');
  });

  it('retakes once, with the deterministic problems as the critique', async () => {
    briefs.length = 0;
    const fixtures = takes((bp) => { bp.scenes = [0, 1, 2].map((i) => ({ ...bp.scenes[i % 2], durationSec: 10 })); bp.scenes[2].shot = { size: 'macro', camera: 'tilt-up' }; }, () => {});
    const r = await crewConcept(execCtx(), { where: 'fake', fixtures });
    expect((r.outputs as any).scenes).toHaveLength(2);
    expect(briefs).toHaveLength(2);
    expect(briefs[0]!.critique).toBeUndefined();
    expect(briefs[1]!.critique).toContain('Shot durations sum to 30s but the target is 8s');
  });

  it('keeps the three-shot floor for a film of 10 s or more', async () => {
    briefs.length = 0;
    const fixtures = takes((bp) => { bp.scenes.forEach((s: any) => { s.durationSec = 12; }); }, () => {}); // 2 shots, 24 s, target 30 s
    await expect(crewConcept(execCtx(undefined, [], 30), { where: 'fake', fixtures })).rejects.toThrow();
    expect(briefs[1]!.critique).toContain('Only 2 shot(s)');
  });

  it('turns a missing or malformed file into a problem, not a throw, and fails the stage when the retake fails too', async () => {
    const fixtures = takes((bp) => { bp.scenes = 'none'; }, (bp) => { bp.scenes = 'none'; });
    fs.rmSync(path.join(fixtures, 'director/take-2/brief/treatment.md'));
    briefs.length = 0;
    await expect(crewConcept(execCtx(), { where: 'fake', fixtures })).rejects.toThrow(/blueprint\.json has no scenes[\s\S]*brief\/treatment\.md/);
    expect(briefs[1]!.critique).toMatch(/blueprint\.json has no scenes/);
  });

  it('needs a treatment that names a benchmark with what to learn and what to avoid', async () => {
    const fixtures = takes(() => {}, () => {});
    for (const t of [1, 2]) fs.writeFileSync(path.join(fixtures, `director/take-${t}/brief/treatment.md`), '# Tides\n\nBenchmark: Powers of Ten.\n');
    await expect(crewConcept(execCtx(), { where: 'fake', fixtures })).rejects.toThrow(/Learn:[\s\S]*Avoid:/);
  });

  it('films a finished recording: its length is the target, and its words must be the narration', async () => {
    briefs.length = 0;
    const film = (text: string) => {
      const ec = execCtx();
      const db = ec.ctx.db as unknown as { query: (sql: string) => Promise<unknown[]> }, before = db.query;
      db.query = async (sql) => sql.includes('FROM transcripts') ? [{ asset_id: 'r', segments: [{ start: 0, end: 8, text }] }]
        : sql.includes('FROM assets') ? [{ id: 'r', kind: 'audio', role: 'voiceover', status: 'ready', metadata: { duration: 8 } }] : before(sql);
      ec.production = { ...ec.production, scenario: 'audio_only' };
      return ec;
    };
    const said = JSON.parse(fs.readFileSync(path.join(DEFAULT, 'director/brief/blueprint.json'), 'utf8')).scenes.map((s: any) => s.narration ?? '').join(' ');
    const r = await crewConcept(film(said.toUpperCase()), { where: 'fake' }); // case and punctuation are the transcriber's
    expect(r.outputs.capabilities).toMatchObject({ tts: "the person's own recording" });
    expect(briefs[0]).toMatchObject({ targetDurationSec: 8, recording: { durationSec: 8, lines: [{ start: 0, end: 8 }], rule: expect.stringContaining('word for word') } });
    await expect(crewConcept(film(`${said} And one more thing.`), { where: 'fake' })).rejects.toThrow(/not the recording word for word; it first differs at ".*And one more/);
    // A stock phrase the person really says is theirs.
    const phrase = takes((bp) => { bp.scenes[0].narration += ' Why it matters.'; }, () => {});
    const words = JSON.parse(fs.readFileSync(path.join(phrase, 'director/take-1/brief/blueprint.json'), 'utf8')).scenes.map((s: any) => s.narration ?? '').join(' ');
    await expect(crewConcept(film(words), { where: 'fake', fixtures: phrase })).resolves.toBeTruthy();
  });

  describe('the person\'s own pictures', () => {
    const LOGO = 'logo-aaaaaaaa.png', PHOTO = 'picture-bbbbbbbb.png';
    /** A project with a logo, a GIF, and what is not the person's: a style frame, a stage's picture, a failed upload, and one whose file is gone. */
    function withPictures() {
      const files = path.join(root, 'uploads');
      fs.mkdirSync(files, { recursive: true });
      for (const f of ['logo.png', 'photo.gif']) execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=red:s=8x4', '-frames:v', '1', path.join(files, f)]);
      const image = (id: string, key: string, o: object = {}) => ({ id: `${id.repeat(8)}-0000-4000-8000-000000000000`, kind: 'image', role: 'graphic', status: 'ready', name: id, storage_key: key, metadata: { width: 8, height: 4 }, ...o });
      const rows = [
        image('a', 'logo.png', { role: 'logo', name: '../../Acme\nlogo' }), image('b', 'photo.gif', { metadata: { width: 8, height: 4, rotation: -90 } }),
        image('c', 'logo.png', { role: 'style-frame' }), image('d', 'logo.png'), image('e', 'logo.png', { status: 'failed' }), image('f', 'gone.png', { name: 'Gone' }),
      ];
      const ec = execCtx(), logs: string[] = [];
      const db = ec.ctx.db as unknown as { query: (sql: string) => Promise<unknown[]> }, before = db.query;
      db.query = async (sql) => sql.includes('FROM production_assets') ? [{ asset_id: rows[3]!.id }] : sql.includes('FROM assets') ? rows : before(sql);
      ec.ctx.storage = { ensureLocal: async (key: string) => path.join(files, key) } as never;
      ec.log = async (m) => { logs.push(m); };
      return { ec, logs };
    }

    it('shows them to the director under safe names, and keeps the ones the storyboard places', async () => {
      briefs.length = 0; jobPictures.length = 0;
      const { ec, logs } = withPictures();
      const r = await crewConcept(ec, { where: 'fake', fixtures: takes((bp) => { bp.scenes[1].pictures = [LOGO]; }) });
      const pictures = [{ file: LOGO, name: '../../Acme logo', role: 'logo', width: 8, height: 4 }, { file: PHOTO, name: 'b', role: 'graphic', width: 4, height: 8 }];
      expect(briefs[0]).toMatchObject({ pictures, inputs: ['pictures'] });
      expect(jobPictures[0]).toEqual([LOGO, PHOTO]);
      expect(fs.readFileSync(path.join(filmDir(cfg, 'p1'), 'pictures', PHOTO)).toString('latin1', 1, 4)).toBe('PNG'); // the GIF, as a still
      expect(r.outputs.pictures).toEqual(pictures);
      expect((r.outputs as any).scenes[1].pictures).toEqual([LOGO]);
      expect(r.reasoning).toContain('Your pictures not in the film: "b".');
      expect(logs.join()).toContain('"Gone" could not be read');

      // The storyboard carries them on; an empty list is what takes one away from the film brief. A name that is no picture is dropped.
      const concept = r.outputs as any;
      concept.scenes[0].pictures = ['../secret.png'];
      const board = await defaultRegistry.storyboard!({ ...ec, upstream: { concept } } as ExecCtx);
      expect((board.outputs as any).scenes.map((s: any) => s.pictures)).toEqual([[], [LOGO]]);
    });

    it('sends back a storyboard that names a picture that does not exist', async () => {
      briefs.length = 0;
      const fixtures = takes((bp) => { bp.scenes[0].pictures = ['../../etc/passwd']; bp.scenes[1].pictures = LOGO; }, () => {});
      await crewConcept(withPictures().ec, { where: 'fake', fixtures });
      expect(briefs[1]!.critique).toContain('Shot 1 uses the picture "../../etc/passwd", which does not exist');
      expect(briefs[1]!.critique).toContain('Shot 2: "pictures" must be a list');
    });

    it('changes nothing for a film without pictures', async () => {
      briefs.length = 0; jobPictures.length = 0;
      const r = await crewConcept(execCtx(), { where: 'fake' });
      expect(briefs[0]!.inputs).toEqual([]);
      expect(jobPictures[0]).toEqual([]);
      for (const o of [briefs[0]!, r.outputs]) expect(o).not.toHaveProperty('pictures');
      const board = await defaultRegistry.storyboard!({ ...execCtx(), upstream: { concept: r.outputs } } as ExecCtx);
      expect((board.outputs as any).scenes[0]).not.toHaveProperty('pictures');
    });
  });

  it('lets a usage limit through, so the production pauses', async () => {
    const claude = { runAgent: async () => { throw new UsageLimitError(new Date()); } } as unknown as ClaudeController;
    await expect(crewConcept(execCtx(claude), { where: 'local', preflight: () => ({ ok: true }) } as any)).rejects.toBeInstanceOf(UsageLimitError);
  });
});
