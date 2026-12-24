import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { loadConfig, type Config } from '../src/config';
import { UsageLimitError, type ClaudeController } from '../src/claude/controller';
import type { ExecCtx } from '../src/ai/production/engine';
import type { StockProvider } from '../src/providers/stock';
import { measureLoudnessR128 } from '../src/media/ffmpeg';

// The sound stage (film-crew spec §6, Task 12): the sound designer writes the sound table, the server renders and fetches
// its effects, the mixer makes three stems and a reference mix, and the editable timeline is saved. No Claude, no network:
// the voice lines and the score are made with ffmpeg here, the effects are rendered by render_sfx.py (needs the Whisper venv).

const briefs: Record<string, any>[] = [];
vi.mock('../src/ai/crew/runner', async (orig) => { // snapshot each take's brief.json, which only exists while its job folder does
  const m = await orig<typeof import('../src/ai/crew/runner')>();
  return { ...m, runRole: (ec: ExecCtx, job: any, check: any, deps: any) => m.runRole(ec, job, async (dir: string, mf: any) => {
    briefs.push(JSON.parse(fs.readFileSync(path.join(dir, 'brief.json'), 'utf8')));
    return check(dir, mf);
  }, deps) };
});
let saved: any = null;
vi.mock('../src/routes/projects', () => ({
  AUTOMATIC_FILM: 'Automatic film',
  loadTimeline: async () => ({ revision: 3, data: {} }),
  saveTimeline: async (_ctx: unknown, _project: string, data: unknown) => { saved = data; return { revision: 4 }; },
}));
import { crewSound, remixCrewSound } from '../src/ai/crew/sound';
import { mixStems, referenceMiss } from '../src/ai/crew/mixer';
import { filmDir } from '../src/ai/crew/film';

const real = loadConfig({ openaiApiKey: '', kokoroPython: '' });
const DEFAULT = path.join(__dirname, 'fixtures/crew');

let root: string;
let cfg: Config;
let src: string; // the voice line, a quiet one and the score, made once
const ff = (...args: string[]) => execFileSync(real.ffmpeg, ['-v', 'error', '-y', ...args]);
beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'crew sound '));
  cfg = { ...real, tmpDir: path.join(root, 'tmp'), storageDir: path.join(root, 'storage'), studioTimeoutMs: 5000, studioMinFreeMb: 1 } as Config;
  src = path.join(root, 'src');
  fs.mkdirSync(src);
  // A voiced-ish line (a 2.4 s tone with a 4 Hz tremolo), 48 kHz mono; the score, 8 s of two sines, 48 kHz stereo.
  ff('-f', 'lavfi', '-i', 'sine=f=220:r=48000:d=2.4', '-af', 'tremolo=f=4:d=0.5,volume=0.5', '-ac', '1', path.join(src, 'voice.wav'));
  ff('-i', path.join(src, 'voice.wav'), '-af', 'volume=0.004', path.join(src, 'quiet.wav'));
  ff('-f', 'lavfi', '-i', 'sine=f=110:r=48000:d=8', '-f', 'lavfi', '-i', 'sine=f=165:r=48000:d=8', '-filter_complex', '[0][1]amix=inputs=2:normalize=0,volume=0.5,pan=stereo|c0=c0|c1=c0', path.join(src, 'score.wav'));
  ff('-f', 'lavfi', '-i', 'sine=f=1800:r=48000:d=0.3', '-af', 'afade=t=out:d=0.25', path.join(src, 'tap.wav'));
});
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

const film = () => filmDir(cfg, 'p1');
const put = (to: string, from: string) => { fs.mkdirSync(path.dirname(path.join(film(), to)), { recursive: true }); fs.copyFileSync(from, path.join(film(), to)); };
const inserted: unknown[][] = [];
const assets = new Map<string, { id: string; metadata: unknown; storage_key: string }>(); // sha256 -> asset
const stored = new Map<string, string>(); // storage key -> local file
beforeEach(() => { // the film folder as the director, the voice, the rhythm, the visuals and the edit stage leave it
  fs.rmSync(film(), { recursive: true, force: true });
  for (const [to, from] of [['brief/blueprint.json', 'director/brief/blueprint.json'], ['timeline.json', 'rhythm/timeline.json'], ['timing/words.json', 'voice/timing/words.json'], ['cues.json', 'editor/cues.json']] as const) put(to, path.join(DEFAULT, from));
  fs.mkdirSync(path.join(film(), 'assets/scene-0'), { recursive: true });
  fs.writeFileSync(path.join(film(), 'assets/scene-0/events.json'), JSON.stringify([{ t: 1.8, what: 'the waterline lifts on breathes', material: 'water' }]));
  fs.mkdirSync(path.join(film(), 'assets/scene-1'), { recursive: true });
  fs.writeFileSync(path.join(film(), 'assets/scene-1/events.json'), '[]');
  put('audio/voice/line-0.wav', path.join(src, 'voice.wav'));
  put('audio/score.wav', path.join(src, 'score.wav'));
  briefs.length = 0; inserted.length = 0; assets.clear(); stored.clear(); saved = null;
});

function execCtx(claude?: ClaudeController) {
  const db = { query: async (sql: string, params: unknown[] = []) => {
    if (sql.includes('FROM projects')) return [{ settings: { fps: 30 } }];
    if (sql.includes('INSERT INTO assets')) { assets.set(String(params[8]), { id: String(params[0]), metadata: JSON.parse(String(params[10])), storage_key: String(params[6]) }); inserted.push(params); return []; }
    if (sql.includes('storage_key FROM assets')) return [...assets.values()].filter((a) => (params[0] as string[]).includes(a.id));
    if (sql.includes('metadata FROM assets')) return [{ id: 'pic', metadata: { duration: 8 } }, ...[...assets.values()]];
    if (sql.includes('FROM assets WHERE project_id')) { const a = assets.get(String(params[1])); return a ? [{ id: a.id }] : []; } // ingestion dedupes by sha
    return [];
  } };
  return {
    ctx: { cfg, db, storage: { putFile: async (key: string, from: string) => { stored.set(key, from); }, ensureLocal: async (key: string) => stored.get(key)! } }, providers: { claude }, production: { id: 'p1', project_id: 'proj', client_id: null, scenario: 'idea_only', created_by: 'u1' },
    stage: { id: 's1', stage_key: 'sound' }, signal: new AbortController().signal, log: async () => {}, progress: async () => {},
    upstream: { edit: { filmAssetId: 'pic' } },
  } as unknown as ExecCtx;
}

/** A fixture root whose sound has one folder per take, each a copy of the default fixture with `edit` applied to its sound table. */
function takes(...edits: ((sound: { rows: any[] }, dir: string) => void)[]): string {
  const dir = fs.mkdtempSync(path.join(root, 'fx '));
  edits.forEach((edit, i) => {
    const take = path.join(dir, 'sound', `take-${i + 1}`);
    fs.cpSync(path.join(DEFAULT, 'sound'), take, { recursive: true });
    const file = path.join(take, 'audio/sound.json');
    const sound = JSON.parse(fs.readFileSync(file, 'utf8'));
    const before = JSON.stringify(sound);
    edit(sound, take);
    if (JSON.stringify(sound) !== before) fs.writeFileSync(file, JSON.stringify(sound)); // an edit that rewrites the file itself is left alone
  });
  return dir;
}
const row = (sound: { rows: any[] }, id: string) => sound.rows.find((r) => r.id === id)!;

describe('referenceMiss', () => {
  it('passes -14 LUFS (within 1) and a peak up to -1 dBTP, and names what is outside', () => {
    expect(referenceMiss(-14.9, -1)).toBeNull();
    expect(referenceMiss(-13.1, -3)).toBeNull();
    expect(referenceMiss(-15.2, -2)).toMatch(/-15\.2 LUFS.*within 1 of -14/);
    expect(referenceMiss(-12.5, -2)).toMatch(/-12\.5 LUFS/);
    expect(referenceMiss(-14, -0.4)).toMatch(/-0\.4 dBTP.*not exceed -1/);
  });
});

describe.skipIf(!real.whisperPython)('crewSound', () => {
  it('renders the effects, mixes the stems and the reference, and saves the picture with the three stems', async () => {
    const r = await crewSound(execCtx(), { where: 'fake' });
    const o = r.outputs as any;
    expect(o.measures.lufs).toBeGreaterThan(-15);
    expect(o.measures.lufs).toBeLessThan(-13);
    expect(o.measures.truePeak).toBeLessThanOrEqual(-1);
    expect(o.measures.voiceOverMusicDb).toBeGreaterThanOrEqual(7);
    expect(o.measures.voiceOverMusicDb).toBeLessThanOrEqual(13);
    expect(o).toMatchObject({ reference: 'audio/mix.wav', timelineVersion: 4, costUsd: 0 });
    expect(o.gains.music).toBeLessThan(0);

    // The reference file really is at the target, as an independent measurement says.
    const m = await measureLoudnessR128(cfg, path.join(film(), 'audio/mix.wav'));
    expect(Math.abs(m.lufs! + 14)).toBeLessThanOrEqual(1);
    expect(m.truePeakDb!).toBeLessThanOrEqual(-1);

    // The saved timeline: the picture on one video track, then Voice, Music and Effects with one stem each; no caption track.
    expect(saved.tracks.filter((t: any) => t.kind === 'video').flatMap((t: any) => t.clips)).toHaveLength(1);
    expect(saved.tracks.find((t: any) => t.kind === 'video').clips[0].assetId).toBe('pic');
    const audio = saved.tracks.filter((t: any) => ['dialogue', 'music', 'sfx'].includes(t.kind));
    expect(audio.map((t: any) => t.name)).toEqual(['Voice', 'Music', 'Effects']);
    expect(audio.map((t: any) => t.clips.map((c: any) => c.assetId))).toEqual([[o.stems.voice], [o.stems.music], [o.stems.sfx]]);
    expect(saved.tracks.some((t: any) => t.kind === 'caption')).toBe(false);
    expect(audio[1].clips[0].volume).toBeCloseTo(10 ** (o.gains.music / 20), 3);
    expect(audio[1].duck).toBe(false); // the ducking is in the music stem
    expect(audio.map((t: any) => t.clips[0].duration)).toEqual([240, 240, 240]); // 8 s at 30 fps

    // 'crew-stem', never 'broll'.
    expect(inserted.map((p) => [p[2], p[3]])).toEqual([...Array(5).fill(['audio', 'sfx']), ...Array(3).fill(['audio', 'crew-stem'])]);
    expect(o.files.map((f: any) => f.path)).toEqual(expect.arrayContaining(['audio/sound.json', 'audio/sfx/room.wav', 'audio/sfx/bell.wav', 'audio/stems/voice.wav', 'audio/stems/music.wav', 'audio/stems/sfx.wav', 'audio/mix.wav']));
    for (const f of ['room', 'tap', 'swell', 'next', 'bell']) expect(fs.existsSync(path.join(film(), `audio/sfx/${f}.wav`)), f).toBe(true);
    expect(fs.existsSync(path.join(film(), '.store', o.files.find((f: any) => f.path === 'audio/mix.wav').sha256))).toBe(true);

    // The role was given the score, the voice's words, every scene's events and the cues.
    expect(briefs).toHaveLength(1);
    expect(briefs[0]!.inputs).toEqual(['timeline.json', 'timing/words.json', 'audio/score.wav', 'assets/scene-0/events.json', 'assets/scene-1/events.json', 'cues.json']);
    expect(briefs[0]).toMatchObject({ role: 'sound', durationSec: 8 });
    expect(briefs[0]!.events[0]).toEqual({ scene: 0, events: [{ t: 1.8, what: 'the waterline lifts on breathes', material: 'water' }] });
  }, 180_000);

  it('lists each effect as an item, and mixes again without Claude when one is removed or swapped', async () => {
    const ec = execCtx();
    const first = (await crewSound(ec, { where: 'fake' })).outputs as any;
    expect(first.cues.map((c: any) => [c.id, c.atSec, c.kind])).toEqual([['room', 0, 'rumble'], ['tap', 1.8, 'click'], ['swell', 3.3, 'thump'], ['next', 3.7, 'whoosh'], ['bell', 7.5, 'ding']]);
    expect(new Set(first.cues.map((c: any) => c.assetId)).size).toBe(5);
    const stem = () => fs.readFileSync(path.join(film(), 'audio/stems/sfx.wav'));
    const before = stem();

    const without = first.cues.map((c: any) => (c.id === 'bell' ? { ...c, decision: 'removed' } : c));
    const again = await remixCrewSound(ec.ctx, ec.production, without, 'pic', ec.signal);
    expect(stem().equals(before)).toBe(false);
    expect(again.stems.sfx).not.toBe(first.stems.sfx);
    expect(again.stems.voice).toBe(first.stems.voice); // the same voice: no new asset
    expect(saved.tracks.find((t: any) => t.kind === 'sfx').clips[0].assetId).toBe(again.stems.sfx);
    expect(briefs).toHaveLength(1); // the designer ran once
    // All five again gives the first stem back, bit for bit.
    expect((await remixCrewSound(ec.ctx, ec.production, first.cues, 'pic', ec.signal)).stems.sfx).toBe(first.stems.sfx);

    // A change that cannot be mixed leaves the film's stems as they were.
    put('audio/voice/line-0.wav', path.join(src, 'quiet.wav'));
    await expect(remixCrewSound(ec.ctx, ec.production, without, 'pic', ec.signal)).rejects.toThrow(/can't sit 7 to 13 dB/);
    expect(stem().equals(before)).toBe(true);
  }, 240_000);

  it('a re-run keeps what the person approved or removed, and tells the designer', async () => {
    const ec = execCtx();
    const first = (await crewSound(ec, { where: 'fake' })).outputs as any;
    const cues = first.cues.map((c: any) => (c.id === 'tap' ? { ...c, decision: 'approved', label: 'my tap', gainDb: -3 } : c.id === 'bell' ? { ...c, decision: 'removed' } : c));
    ec.stage.outputs = { ...first, cues };
    const second = (await crewSound(ec, { where: 'fake' })).outputs as any;
    expect(second.cues.map((c: any) => [c.id, c.decision ?? 'pending'])).toEqual([['room', 'pending'], ['tap', 'approved'], ['swell', 'pending'], ['next', 'pending'], ['bell', 'removed']]);
    expect(second.cues[1]).toMatchObject({ label: 'my tap', gainDb: -3 });
    expect(briefs[0]!.decided).toBeUndefined();
    expect(briefs[1]!.decided.effects.map((e: any) => [e.effect, e.decision])).toEqual([['my tap', 'approved'], ['ding', 'removed']]);
  }, 240_000);

  it('gives deps.critique to the first take, as the final check does', async () => {
    await crewSound(execCtx(), { where: 'fake', critique: 'the hush before the bell is too long' });
    expect(briefs).toHaveLength(1);
    expect(briefs[0]!.critique).toBe('the hush before the bell is too long');
  }, 180_000);

  it('retakes a sound table with one silence, with the soundTable sentence as the critique', async () => {
    const tl = path.join(film(), 'timeline.json');
    const one = JSON.parse(fs.readFileSync(tl, 'utf8'));
    one.silences = [one.silences[0]];
    fs.writeFileSync(tl, JSON.stringify(one));
    const fixtures = takes((s) => { s.rows = s.rows.filter((r) => r.id !== 'hush2'); }, () => {});
    await crewSound(execCtx(), { where: 'fake', fixtures });
    expect(briefs).toHaveLength(2);
    expect(briefs[0]!.critique).toBeUndefined();
    expect(briefs[1]!.critique).toContain('The sound table has 1 silence row(s) and the timeline 1 silence(s); at least two are needed.');
  }, 180_000);

  it('turns an unreadable sound.json and a bad row into problems, not throws', async () => {
    const fixtures = takes((_s, d) => fs.writeFileSync(path.join(d, 'audio/sound.json'), '{ not json'), (s) => { row(s, 'tap').gainDb = 'loud'; row(s, 'room').id = '../room'; });
    const err = await crewSound(execCtx(), { where: 'fake', fixtures }).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect(briefs).toHaveLength(2);
    expect(briefs[1]!.critique).toMatch(/audio\/sound\.json is missing or is not valid JSON/);
    for (const re of [/Row tap has a gainDb that is not a number/, /Row \.\.\/room has an id that is not letters, digits, - and _/]) expect((err as Error).message).toMatch(re);
  }, 180_000);

  it('renders the effects itself, and retakes a synth name that does not exist, listing the real ones', async () => {
    const zap = (s: { rows: any[] }) => { row(s, 'tap').synth = 'zap'; };
    await crewSound(execCtx(), { where: 'fake', fixtures: takes(zap, () => {}) });
    expect(briefs).toHaveLength(2);
    expect(briefs[1]!.critique).toMatch(/unknown synth 'zap'; use one of: .*\bclick\b.*\bwhoosh\b/);
    await expect(crewSound(execCtx(), { where: 'fake', fixtures: takes(zap, zap) })).rejects.toThrow(/unknown synth 'zap'/);
  }, 180_000);

  describe('found sounds', () => {
    const found = (s: { rows: any[] }) => { Object.assign(row(s, 'tap'), { source: 'found', query: 'plastic tap' }); delete row(s, 'tap').synth; };
    const provider = (results: number): StockProvider => ({
      name: 'fakeverse', kinds: ['sfx'], hosts: [],
      search: async () => (results ? [{ provider: 'fakeverse', kind: 'sfx', thumbUrl: '', previewUrl: null, downloadUrl: 'https://fakeverse.test/tap', sourceUrl: 'https://fakeverse.test/tap-page', license: 'CC0 (via Openverse)', durationSec: 0.3 }] : []),
    });
    const download = async (_cfg: Config, _url: string, dest: string) => { fs.mkdirSync(dest, { recursive: true }); const f = path.join(dest, 'download.bin'); fs.copyFileSync(path.join(src, 'tap.wav'), f); return f; };

    it('fetches a found row through the sfx providers into audio/sfx, with a credits line', async () => {
      const r = await crewSound(execCtx(), { where: 'fake', fixtures: takes(found), stock: [provider(1)], download });
      expect(fs.existsSync(path.join(film(), 'audio/sfx/tap.wav'))).toBe(true);
      expect(fs.readFileSync(path.join(film(), 'audio/sfx/credits.txt'), 'utf8')).toBe('tap.wav: fakeverse, https://fakeverse.test/tap-page, CC0 (via Openverse)\n');
      expect((r.outputs as any).files.map((f: any) => f.path)).toEqual(expect.arrayContaining(['audio/sfx/tap.wav', 'audio/sfx/credits.txt']));
      expect(briefs).toHaveLength(1);
    }, 180_000);

    it('retakes a found row that has no result, naming the row and its query', async () => {
      await crewSound(execCtx(), { where: 'fake', fixtures: takes(found, () => {}), stock: [provider(0)], download });
      expect(briefs).toHaveLength(2);
      expect(briefs[1]!.critique).toMatch(/tap.*"plastic tap".*use a synth row instead\./);
    }, 180_000);
  });

  it('throws, with the measured value, when the voice does not sit 7 to 13 dB over the music', async () => {
    put('audio/voice/line-0.wav', path.join(src, 'quiet.wav'));
    await expect(crewSound(execCtx(), { where: 'fake' })).rejects.toThrow(/score can't sit 7 to 13 dB under the voice: it needs -?\d+(\.\d+)? dB of gain.*the voice would sit -?\d+(\.\d+)? dB over the music/);
    expect(inserted).toHaveLength(0); // nothing is ingested or saved from a failed mix
    expect(saved).toBeNull();
  }, 180_000);

  it('mixStems reports a missing voice line, not a silent stem', async () => {
    fs.rmSync(path.join(film(), 'audio/voice/line-0.wav'));
    const tl = JSON.parse(fs.readFileSync(path.join(film(), 'timeline.json'), 'utf8'));
    await expect(mixStems(cfg, film(), { rows: [] }, tl)).rejects.toThrow(/audio\/voice\/line-0\.wav/);
  });

  it('fails with the reason when no take ran (no local Claude), and lets a usage limit through', async () => {
    await expect(crewSound(execCtx(), { where: 'local' })).rejects.toThrow(/could not be designed: Local Claude Code is not available/);
    const claude = { runAgent: async () => { throw new UsageLimitError(new Date()); } } as unknown as ClaudeController;
    await expect(crewSound(execCtx(claude), { where: 'local', preflight: () => ({ ok: true }) } as any)).rejects.toBeInstanceOf(UsageLimitError);
  });
});
