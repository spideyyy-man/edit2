import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { loadConfig, type Config } from '../src/config';
import { UsageLimitError, type ClaudeController } from '../src/claude/controller';
import type { ExecCtx } from '../src/ai/production/engine';

// The rhythm stage (film-crew spec §6, Task 8): the rhythm role writes the timeline and a sampled score; the server renders and measures the score.
// No Claude, no network. The samples are a three-note violin fixture; the Python side needs the repo's Whisper venv (numpy, scipy, soxr, soundfile).

const briefs: Record<string, any>[] = [];
vi.mock('../src/ai/crew/runner', async (orig) => { // snapshot each take's brief.json, which only exists while its job folder does
  const m = await orig<typeof import('../src/ai/crew/runner')>();
  return { ...m, runRole: (ec: ExecCtx, job: any, check: any, deps: any) => m.runRole(ec, job, async (dir: string, mf: any) => {
    briefs.push(JSON.parse(fs.readFileSync(path.join(dir, 'brief.json'), 'utf8')));
    return check(dir, mf);
  }, deps) };
});
import { measureLoudnessR128 } from '../src/media/ffmpeg';
import { crewRhythm } from '../src/ai/crew/rhythm';
import { filmDir } from '../src/ai/crew/film';

const real = loadConfig({ openaiApiKey: '', kokoroPython: '' });
const DEFAULT = path.join(__dirname, 'fixtures/crew');
const SAMPLES = path.join(__dirname, 'fixtures/samples');
const REASON = 'score synthesised: instrument samples not installed';

let root: string;
let cfg: Config;
beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'crew rhythm '));
  cfg = { ...real, tmpDir: path.join(root, 'tmp'), storageDir: path.join(root, 'storage'), samplesDir: SAMPLES, studioTimeoutMs: 5000, studioMinFreeMb: 1 } as Config;
});
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
beforeEach(() => { // the film folder as the director and the voice leave it
  const film = filmDir(cfg, 'p1');
  fs.rmSync(film, { recursive: true, force: true });
  for (const [from, to] of [['director/brief/blueprint.json', 'brief/blueprint.json'], ['voice/timing/words.json', 'timing/words.json']] as const) {
    fs.mkdirSync(path.dirname(path.join(film, to)), { recursive: true });
    fs.copyFileSync(path.join(DEFAULT, from), path.join(film, to));
  }
  briefs.length = 0;
  cfg.samplesDir = SAMPLES;
});

function execCtx(claude?: ClaudeController, upstream: Record<string, any> = {}) {
  const db = { query: async (sql: string) => (sql.includes('FROM projects') ? [{ settings: { fps: 30 } }] : []) };
  return {
    ctx: { cfg, db }, providers: { claude }, production: { id: 'p1', project_id: 'proj', client_id: null, scenario: 'idea_only' }, stage: { id: 's1' },
    signal: new AbortController().signal, log: async () => {}, progress: async () => {}, upstream,
  } as unknown as ExecCtx;
}

/** A fixture root whose rhythm has one folder per take, each a copy of the default fixture with `edit` applied to its folder. */
function takes(...edits: ((dir: string, tl: any) => void)[]): string {
  const dir = fs.mkdtempSync(path.join(root, 'fx '));
  edits.forEach((edit, i) => {
    const take = path.join(dir, 'rhythm', `take-${i + 1}`);
    fs.cpSync(path.join(DEFAULT, 'rhythm'), take, { recursive: true });
    const file = path.join(take, 'timeline.json');
    const tl = JSON.parse(fs.readFileSync(file, 'utf8'));
    const before = JSON.stringify(tl);
    edit(take, tl);
    if (JSON.stringify(tl) !== before) fs.writeFileSync(file, JSON.stringify(tl)); // an edit that rewrites the file itself is left alone
  });
  return dir;
}

const probe = (wav: string) => JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name,sample_rate,channels:format=duration', '-of', 'json', wav]).toString());
const noSamples = () => { cfg.samplesDir = fs.mkdtempSync(path.join(root, 'no samples ')); };

describe.skipIf(!real.whisperPython)('crewRhythm with instrument samples', () => {
  it('renders the role\'s score server-side and reports the samples as the source', async () => {
    const r = await crewRhythm(execCtx(), { where: 'fake' });
    const o = r.outputs as any;
    expect(o).toMatchObject({ scoreSource: 'samples', bpm: 60, costUsd: 0 });
    expect(o.reason).toBeUndefined();
    expect(o.timeline.durationSec).toBe(8);
    expect(o.timeline.hits).toHaveLength(3);
    expect(o.files.map((f: any) => f.path).sort()).toEqual(['audio/score.json', 'audio/score.wav', 'timeline.json']);
    const wav = path.join(filmDir(cfg, 'p1'), 'audio/score.wav');
    expect(Math.abs(Number(probe(wav).format.duration) - 8)).toBeLessThan(0.1);
    expect(briefs).toHaveLength(1);
    expect(briefs[0]).toMatchObject({ role: 'rhythm', inputs: ['brief/blueprint.json', 'timing/words.json'] });
    expect(briefs[0]!.fps).toBe(30);
  }, 120_000);

  it('retakes a hit that is 2 frames off its beat, with the problem as the critique', async () => {
    const fixtures = takes((_d, tl) => { tl.hits[1].t = 4 + 2 / 30; }, () => {});
    const r = await crewRhythm(execCtx(), { where: 'fake', fixtures });
    expect((r.outputs as any).timeline.hits[1].t).toBe(4);
    expect(briefs).toHaveLength(2);
    expect(briefs[0]!.critique).toBeUndefined();
    expect(briefs[1]!.critique).toMatch(/Hit h2 is 0\.07 s off the nearest beat/);
  }, 120_000);

  it('asks for a clearer low end when the score crowds the voice', async () => {
    const fixtures = takes((d) => fs.writeFileSync(path.join(d, 'audio/score.json'), JSON.stringify({ events: [{ t: 0, inst: 'violins', pitch: 'C1', dur: 8, vel: 0.9, pan: 0 }] })), () => {});
    await crewRhythm(execCtx(), { where: 'fake', fixtures });
    expect(briefs[1]!.critique).toMatch(/low end \(20-120 Hz\)/);
  }, 120_000);

  it('retakes a score that uses a library that is not installed, naming it and the installed ones', async () => {
    const piano = (d: string) => fs.writeFileSync(path.join(d, 'audio/score.json'), JSON.stringify({ events: [{ t: 0, inst: 'piano', pitch: 'C4', dur: 8, vel: 0.5, pan: 0 }] }));
    const o = (await crewRhythm(execCtx(), { where: 'fake', fixtures: takes(piano, () => {}) })).outputs as any;
    expect(o).toMatchObject({ scoreSource: 'samples' });
    expect(o.reason).toBeUndefined();
    expect(briefs).toHaveLength(2);
    expect(briefs[1]!.critique).toMatch(/library "salamander", which is not installed[\s\S]*installed libraries: vsco2ce\./);
    await expect(crewRhythm(execCtx(), { where: 'fake', fixtures: takes(piano, piano) })).rejects.toThrow(/library "salamander"/);
  }, 120_000);
});

describe('crewRhythm without instrument samples', () => {
  it('validates the timeline and synthesises the score as a 48 kHz stereo WAV, with the exact reason', async () => {
    noSamples();
    const upstream = { concept: { score: { tempo: 90, key: 'D', mode: 'minor', instruments: ['pad'] } } };
    const r = await crewRhythm(execCtx(undefined, upstream), { where: 'fake' });
    const o = r.outputs as any;
    expect(o).toMatchObject({ scoreSource: 'synth', reason: REASON, bpm: 60 });
    expect(o.files.map((f: any) => f.path).sort()).toEqual(['audio/score.json', 'audio/score.wav', 'timeline.json']);
    const wav = path.join(filmDir(cfg, 'p1'), 'audio/score.wav');
    const p = probe(wav);
    expect(p.streams[0]).toMatchObject({ codec_name: 'pcm_s16le', sample_rate: '48000', channels: 2 });
    expect(Math.abs(Number(p.format.duration) - 8)).toBeLessThan(0.1);
    expect(fs.existsSync(path.join(filmDir(cfg, 'p1'), '.store', o.files.find((f: any) => f.path === 'audio/score.wav').sha256))).toBe(true);
  });

  it('plays the person\'s own music under a film made from their recording, and asks the role for the timeline only', async () => {
    noSamples();
    const track = path.join(root, 'track.wav'); // shorter than the film and loud
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=330:duration=3', '-af', 'volume=6', track]);
    const ec = execCtx();
    const db = ec.ctx.db as unknown as { query: (sql: string) => Promise<unknown[]> }, before = db.query;
    db.query = async (sql) => (sql.includes('* FROM assets') ? [
      { id: 'v', kind: 'audio', role: 'voiceover', status: 'ready', name: 'talk', storage_key: 'v', metadata: { duration: 8 } },
      { id: 'm', kind: 'audio', role: 'music', status: 'ready', name: 'My song', storage_key: 'm', metadata: { duration: 3 } }] : before(sql));
    Object.assign(ec.ctx, { storage: { ensureLocal: async (key: string) => (key === 'm' ? track : 'wrong file') } });
    ec.production = { ...ec.production, scenario: 'audio_only' };
    const timelineOnly = (d: string) => {
      fs.rmSync(path.join(d, 'audio'), { recursive: true });
      fs.writeFileSync(path.join(d, 'out/manifest.json'), JSON.stringify({ files: ['timeline.json'], summary: 'timed' }));
    };
    const r = await crewRhythm(ec, { where: 'fake', fixtures: takes(timelineOnly) });
    expect(briefs).toHaveLength(1);
    expect(briefs[0]!.music).toMatchObject({ name: 'My song', durationSec: 3 });
    expect(r.outputs).toMatchObject({ scoreSource: 'uploaded' });
    expect(r.outputs.reason).toBeUndefined();
    expect(r.reasoning).toContain('My song');
    expect((r.outputs.files as { path: string }[]).map((f) => f.path).sort()).toEqual(['audio/score.wav', 'timeline.json']);
    const wav = path.join(filmDir(cfg, 'p1'), 'audio/score.wav');
    expect(probe(wav).streams[0]).toMatchObject({ codec_name: 'pcm_s16le', sample_rate: '48000', channels: 2 });
    expect(Math.abs(Number(probe(wav).format.duration) - 8)).toBeLessThan(0.1);
    expect(Math.abs((await measureLoudnessR128(cfg, wav)).lufs! + 20)).toBeLessThan(1.5);
    // It plays on past the track's own 3 s.
    const later = path.join(root, 'later.wav');
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-ss', '4', '-t', '1.5', '-i', wav, later]);
    expect((await measureLoudnessR128(cfg, later)).lufs!).toBeGreaterThan(-25);
  });

  it('turns unreadable or invalid worker files and a short manifest into problems, not throws', async () => {
    noSamples();
    const bad = (d: string) => {
      fs.writeFileSync(path.join(d, 'audio/score.json'), '{ not json');
      fs.writeFileSync(path.join(d, 'out/manifest.json'), JSON.stringify({ files: ['timeline.json', 'audio/score.json'], summary: 'x' }));
    };
    const fixtures = takes((d, tl) => { bad(d); delete tl.hits; }, (d) => { bad(d); fs.writeFileSync(path.join(d, 'timeline.json'), 'garbage'); });
    const err = await crewRhythm(execCtx(), { where: 'fake', fixtures }).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    for (const re of [/timeline\.json is missing or is not valid JSON/, /audio\/score\.json is missing or is not valid JSON/, /manifest does not list audio\/score\.wav/]) expect((err as Error).message).toMatch(re);
    expect(briefs[1]!.critique).toMatch(/Timeline hits/);
    expect(briefs[1]!.critique).toMatch(/audio\/score\.json is missing or is not valid JSON/);
  });

  it('retakes a score that ends well before the film, and one with no events', async () => {
    const score = (events: object[]) => (d: string) => fs.writeFileSync(path.join(d, 'audio/score.json'), JSON.stringify({ events }));
    noSamples();
    await crewRhythm(execCtx(), { where: 'fake', fixtures: takes(score([{ t: 0, inst: 'violins', pitch: 'D4', dur: 5, vel: 0.5, pan: 0 }]), () => {}) });
    expect(briefs).toHaveLength(2);
    expect(briefs[1]!.critique).toContain('The score ends at 5.0 s but the film runs 8.0 s: write music to the end.');
    briefs.length = 0;
    await crewRhythm(execCtx(), { where: 'fake', fixtures: takes(score([]), () => {}) });
    expect(briefs).toHaveLength(2);
    expect(briefs[1]!.critique).toContain('audio/score.json has no events.');
  });

  it('lets a usage limit through, so the production pauses', async () => {
    const claude = { runAgent: async () => { throw new UsageLimitError(new Date()); } } as unknown as ClaudeController;
    await expect(crewRhythm(execCtx(claude), { where: 'local', preflight: () => ({ ok: true }) } as any)).rejects.toBeInstanceOf(UsageLimitError);
  });
});
