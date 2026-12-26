import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { testApp, session } from './helpers';
import type { App } from '../src/app';
import { loadConfig } from '../src/config';
import { run } from '../src/media/ffmpeg';
import { piperTtsProvider, type TtsProvider } from '../src/providers/media';
import { createProductionRecord, getStages, type ExecCtx } from '../src/ai/production/engine';
import { filmRecording, voiceoverExecutor } from '../src/ai/production/stages';
import { alignLine, isCrew, linesInRecording } from '../src/ai/crew/voice';
import { ingestGenerated } from '../src/ai/production/compose';
import { filmDir, ownedFiles } from '../src/ai/crew/film';
import type { WordsFile } from '../src/ai/crew/timeline';

// Task 7: the voice owns each line's audio and its word timings. No Claude, no network: Piper voices, the cached
// faster-whisper base model aligns. Skipped where Piper or the Whisper venv is missing.

const real = loadConfig({ openaiApiKey: '', kokoroPython: '' });
const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../scripts/align_words.py');
const sine = (out: string) => execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=220:duration=1', out]);

/** Runs align_words.py with a fake whisper result (the test-only --fake-segments flag): no model is loaded. */
async function fakeAlign(text: string, segments: object[]) {
  const r = await run(real.whisperPython, ['-I', SCRIPT, 'none.wav', text, 'base', '', '--fake-segments', JSON.stringify(segments)], { timeoutMs: 60_000 });
  expect(r.code, r.stderr).toBe(0);
  return JSON.parse(r.stdout) as { transcript: string; words: { text: string; start: number; end: number }[]; match: boolean; scriptWords: { text: string }[] };
}

describe.skipIf(!real.whisperPython)('align_words.py (fake whisper result)', () => {
  it('splits an unspaced script across its characters, contiguous over the segment', async () => {
    const r = await fakeAlign('大海有两次潮汐。', [{ start: 0.5, end: 4, text: '大海有两次潮汐' }]);
    expect(r.match).toBe(true);
    expect(r.words.map((w) => w.text)).toEqual([...'大海有两次潮汐']);
    expect(r.words[0]!.start).toBe(0.5);
    expect(r.words.at(-1)!.end).toBe(4);
    expect(r.scriptWords.map((w) => w.text)).toEqual(r.words.map((w) => w.text)); // no wav: the segment's end is the duration
    for (const [i, w] of r.words.entries()) {
      expect(w.end - w.start).toBeCloseTo(3.5 / 7, 2); // one character each, so equal shares
      if (i) expect(w.start).toBe(r.words[i - 1]!.end);
    }
  });

  it('weights a spaced script that came back without word times by character count', async () => {
    const r = await fakeAlign('Hi there', [{ start: 0, end: 3, text: 'Hi there' }]);
    expect(r.words.map((w) => w.text)).toEqual(['Hi', 'there']);
    expect(r.words[0]!.end).toBeCloseTo(3 * 2 / 7, 2);
    expect(r.words[1]!.end).toBe(3);
  });

  it('keeps whisper word times, and matches numbers as digits', async () => {
    const words = [['2', 0, 0.4], ['bulges,', 0.4, 0.9], ['one', 1, 1.3], ['spinning', 1.3, 1.8], ['planet.', 1.8, 2.3]].map(([text, start, end]) => ({ text: ` ${text}`, start, end }));
    const r = await fakeAlign('Two bulges, one spinning planet.', [{ start: 0, end: 2.3, text: ' 2 bulges, one spinning planet.', words }]);
    expect(r.match).toBe(true);
    expect(r.words).toEqual(words.map((w) => ({ ...w, text: w.text.trim() })));
  });

  it('treats Korean as spaced: whisper word times are kept, not split per syllable', async () => {
    const words = [['바다에는', 0, 0.8], ['두', 0.9, 1.1], ['번의', 1.1, 1.6], ['조수가', 1.7, 2.3], ['있다', 2.3, 2.9]].map(([text, start, end]) => ({ text: ` ${text}`, start, end }));
    const r = await fakeAlign('바다에는 두 번의 조수가 있다', [{ start: 0, end: 2.9, text: ' 바다에는 두 번의 조수가 있다', words }]);
    expect(r.match).toBe(true);
    expect(r.words).toEqual(words.map((w) => ({ ...w, text: w.text.trim() })));
  });

  it('reports no match when the heard words are not the script', async () => {
    const r = await fakeAlign('Two bulges, one spinning planet.', [{ start: 0, end: 1, text: 'thanks for watching', words: [{ text: 'thanks', start: 0, end: 0.3 }, { text: 'for', start: 0.3, end: 0.5 }, { text: 'watching', start: 0.5, end: 1 }] }]);
    expect(r.match).toBe(false);
  });
});

/** `[text, start, end]` rows as heard words. */
const heard = (...ws: [string, number, number][]) => ws.map(([text, start, end]) => ({ text, start, end }));

describe('linesInRecording', () => {
  it('cuts each line where it is said, taking the last take and leaving out what is said between lines', () => {
    const { lines, missing } = linesInRecording(['The Moon pulls.', 'Two bulges rise.'], heard(
      ['The', 1, 1.2], ['Moon', 1.2, 1.6], ['sorry', 2, 2.4], ['the', 5, 5.2], ['moon', 5.2, 5.6], ['pulls', 5.6, 6], ['okay', 7, 7.4], ['two', 9, 9.2], ['bulges', 9.2, 9.8], ['rise', 9.8, 10.2]), 10.3);
    expect(missing).toEqual([]);
    expect(lines.map((l) => [l.start, l.end].map((n) => Number(n.toFixed(2))))).toEqual([[4.75, 6.25], [8.75, 10.3]]);
    expect(lines[0]!.words).toEqual([{ id: 'l0w0', text: 'The', start: 0.25, end: 0.45 }, { id: 'l0w1', text: 'Moon', start: 0.45, end: 0.85 }, { id: 'l0w2', text: 'pulls.', start: 0.85, end: 1.25 }]);
  });

  it('keeps the script\'s spelling, with times in order, where the transcript heard something else', () => {
    const { lines } = linesInRecording(['Ask Siobhan about twenty tides'], heard(['Ask', 0, 0.3], ['Shivon', 0.3, 0.9], ['about', 0.9, 1.2], ['20', 1.2, 1.6], ['tides', 1.6, 2]), 2);
    expect(lines[0]!.words.map((w) => [w.text, w.start, w.end])).toEqual([['Ask', 0, 0.3], ['Siobhan', 0.3, 0.9], ['about', 0.9, 1.2], ['twenty', 1.2, 1.6], ['tides', 1.6, 2]]);
    // A word the transcript dropped shares its neighbour's time.
    const dropped = linesInRecording(['We go out now'], heard(['We', 0, 0.4], ['go', 0.4, 1], ['now', 1, 1.4]), 1.4).lines[0]!.words;
    expect(dropped.map((w) => w.text)).toEqual(['We', 'go', 'out', 'now']);
    for (const [i, w] of dropped.entries()) { expect(w.end).toBeGreaterThan(w.start); if (i) expect(w.start).toBeGreaterThanOrEqual(dropped[i - 1]!.end); }
  });

  it('leaves out talk after a line that repeats one of its words, and an earlier take of it', () => {
    const say = (t: string) => heard(...t.split(' ').map((w, i) => [w, i, i + 1] as [string, number, number]));
    const chat = linesInRecording(['Try them on today.'], say('try them on today okay I think that is enough for today'), 12);
    expect(chat.lines[0]!.end).toBeLessThanOrEqual(4.5);
    // Each take has one word heard wrong: only the second is used.
    const takes = linesInRecording(['The moon pulls hard'], say('the moon pools hard no wait let me go again the moan pulls hard'), 14);
    expect(takes.missing).toEqual([]);
    expect(takes.lines[0]!.start).toBeGreaterThan(9);
  });

  it('matches a Latin word inside an unspaced line', () => {
    const { lines, missing } = linesInRecording(['我們用 Photoshop 修圖'], heard(['我們用', 0, 1], ['Photoshop', 1, 2], ['修圖', 2, 3]), 3);
    expect(missing).toEqual([]);
    expect(lines[0]!.words.map((w) => w.text)).toEqual(['我', '們', '用', 'Photoshop', '修', '圖']);
  });

  it('times an unspaced script by its characters, and names the lines nobody read', () => {
    const { lines, missing } = linesInRecording(['大海有潮汐。', 'Never said here at all'], heard(['大海', 0, 1], ['有潮汐', 1, 2.5]), 3);
    expect(lines[0]!.words.map((w) => w.text)).toEqual([...'大海有潮汐']);
    expect(missing).toEqual([1]);
  });
});

describe('crew voice', () => {
  let A: App;
  let cleanup: () => Promise<void>;
  beforeAll(async () => { const t = await testApp(); A = t.A; cleanup = t.cleanup; fs.mkdirSync(A.ctx.cfg.tmpDir, { recursive: true }); }, 120_000);
  afterAll(() => cleanup());

  async function setup(config: object, narration: string[]) {
    const { call } = await session(A, `voice${Math.random().toString(36).slice(2)}@example.com`);
    const r = await call('POST', '/api/projects', { name: 'Tides', settings: { brief: 'why the ocean has two tides' } });
    const prod = await createProductionRecord(A.ctx, {
      projectId: r.body.id, title: 'T', scenario: 'idea_only', config, inputs: {}, userId: null,
      stages: [{ key: 'voiceover', title: 'Voiceover', kind: 'creative', requiresApproval: false, applies: true, dependsOn: [] }],
    });
    const [stage] = await getStages(A.ctx, prod.id);
    const logs: { m: string; level?: string }[] = [];
    const cfg = { ...A.ctx.cfg, whisperPython: real.whisperPython, piperPath: real.piperPath, piperVoice: real.piperVoice };
    const ec: ExecCtx = {
      ctx: { ...A.ctx, cfg }, providers: A.providers, production: prod, stage: stage!, signal: new AbortController().signal,
      upstream: { storyboard: { scenes: narration.map((n, index) => ({ index, narration: n })) } },
      log: async (m, level) => { logs.push({ m, level }); }, progress: async () => {},
    };
    return { ec, cfg, prod, logs };
  }

  it('isCrew reads config.engine', async () => {
    const { prod } = await setup({ engine: 'crew' }, ['Hi.']);
    expect(isCrew(prod)).toBe(true);
    expect(isCrew({ ...prod, config: {} })).toBe(false);
  });

  it.skipIf(!real.piperPath || !real.piperVoice || !real.whisperPython)('voices a line into the film with its word timings', async () => {
    const text = 'Two bulges, one spinning planet.';
    const { ec, cfg, prod } = await setup({ engine: 'crew' }, [text]);
    let spoken = 0;
    const piper = piperTtsProvider(cfg);
    const tts: TtsProvider = { ...piper, synthesize: async (...a) => { spoken++; return piper.synthesize(...a); } };
    const o = await voiceoverExecutor({ select: () => tts })(ec);

    const film = filmDir(cfg, prod.id);
    const wav = path.join(film, 'audio/voice/line-0.wav');
    const info = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_streams', wav]).toString()).streams[0];
    expect(info).toMatchObject({ codec_name: 'pcm_s16le', sample_rate: '48000', channels: 1 });

    const words = JSON.parse(fs.readFileSync(path.join(film, 'timing/words.json'), 'utf8')) as WordsFile;
    expect(words.lines).toHaveLength(1);
    const [line] = words.lines;
    expect(line).toMatchObject({ line: 0, scene: 0, text });
    expect(line!.words).toHaveLength(5);
    expect(line!.words.map((w) => w.id)).toEqual(['l0w0', 'l0w1', 'l0w2', 'l0w3', 'l0w4']);
    let prev = -1;
    for (const w of line!.words) {
      expect(w.start).toBeGreaterThanOrEqual(prev);
      expect(w.end).toBeGreaterThan(w.start);
      expect(w.end).toBeLessThanOrEqual(line!.durationSec + 0.05);
      prev = w.start;
    }
    // whisper-base sometimes hears "plate" for "planet" (4 of 5 words is under the 90 % rule), and Piper's output varies
    // per synthesis, so a re-voice (at most one) is legitimate here; either way the line has its 5 words.
    expect(spoken).toBeLessThanOrEqual(2);
    expect((await alignLine(cfg, wav, text, '')).words).toHaveLength(5);

    expect(o.outputs).toMatchObject({ source: tts.name, wordsFile: 'timing/words.json' });
    expect(o.outputs.lines).toHaveLength(1);
    expect((o.outputs.files as { path: string }[]).map((f) => f.path)).toEqual(['audio/voice/line-0.wav', 'timing/words.json']);
    expect(o.outputs.files).toEqual(await ownedFiles(film, 'voice'));
    for (const f of o.outputs.files as { sha256: string }[]) expect(fs.existsSync(path.join(film, '.store', f.sha256))).toBe(true);
  }, 300_000);

  it.skipIf(!real.whisperPython)('a line that does not match is voiced once more, then kept with its transcript logged', async () => {
    const { ec, cfg, prod, logs } = await setup({ engine: 'crew' }, ['Two bulges, one spinning planet.']);
    let spoken = 0;
    const tone: TtsProvider = { name: 'fake:tone', source: 'real', remote: false, synthesize: async (_r, out) => { spoken++; sine(out); } };
    const o = await voiceoverExecutor({ select: () => tone })(ec);
    expect(spoken).toBe(2); // exactly one re-voice
    const warn = logs.filter((l) => l.level === 'warn');
    expect(warn).toHaveLength(1);
    expect(warn[0]!.m).toMatch(/line 1 does not match its script.*Heard: "/);
    expect(o.outputs.lines).toHaveLength(1); // kept
    const words = JSON.parse(fs.readFileSync(path.join(filmDir(cfg, prod.id), 'timing/words.json'), 'utf8')) as WordsFile;
    expect(words.lines).toHaveLength(1);
    const [line] = words.lines;
    expect(line!.words.map((w) => w.text)).toEqual(['Two', 'bulges,', 'one', 'spinning', 'planet.']); // the script's own words
    expect(line!.words.map((w) => w.id)).toEqual(['l0w0', 'l0w1', 'l0w2', 'l0w3', 'l0w4']);
    let prev = 0;
    for (const w of line!.words) {
      expect(w.start).toBeGreaterThanOrEqual(prev);
      expect(w.end).toBeGreaterThan(w.start);
      prev = w.end;
    }
    expect(prev).toBeLessThanOrEqual(line!.durationSec + 0.01);
  }, 300_000);

  it('cuts the lines of an uploaded recording into the film instead of voicing them', async () => {
    const { ec, prod } = await setup({ engine: 'crew' }, ['The Moon pulls.', '', 'Two bulges rise.']);
    const file = path.join(ec.ctx.cfg.tmpDir, 'mine.wav');
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=220:duration=8', file]);
    const { assetId } = await ingestGenerated(ec.ctx, prod.project_id, file, 'mine', 'voiceover');
    ec.providers = { ...ec.providers, transcription: { name: 'fake' } as never };
    const words = heard(['the', 1, 1.3], ['moon', 1.3, 1.7], ['pulls', 1.7, 2.1], ['two', 5, 5.3], ['bulges', 5.3, 5.9], ['rise', 5.9, 6.4]);
    await ec.ctx.db.query('INSERT INTO transcripts(asset_id, provider, source, text, segments) VALUES ($1,$2,$3,$4,$5)', [assetId, 'fake', 'real', '', JSON.stringify([{ start: 1, end: 6.4, text: words.map((w) => w.text).join(' '), words }])]);
    const none = () => { throw new Error('no voice is needed'); };
    const o = await voiceoverExecutor({ select: () => ({ name: 'fake', source: 'real', remote: false, synthesize: none }) as unknown as TtsProvider })(ec);
    expect(o.outputs).toMatchObject({ assetId, source: 'uploaded', wordsFile: 'timing/words.json' });
    const film = filmDir(ec.ctx.cfg, prod.id);
    const file2 = JSON.parse(fs.readFileSync(path.join(film, 'timing/words.json'), 'utf8')) as WordsFile;
    expect(file2.lines.map((l) => [l.line, l.scene, l.text])).toEqual([[0, 0, 'The Moon pulls.'], [1, 2, 'Two bulges rise.']]);
    for (const l of file2.lines) {
      const sec = Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', path.join(film, `audio/voice/line-${l.line}.wav`)]).toString());
      expect(Math.abs(sec - l.durationSec)).toBeLessThan(0.02);
    }
    // A line nobody read stops the stage, naming it.
    ec.upstream = { storyboard: { scenes: [{ index: 0, narration: 'A line about something else entirely.' }] } };
    await expect(voiceoverExecutor()(ec)).rejects.toThrow('does not say line 1 ("A line about something else entirely.")');
  }, 120_000);

  it('joins several recordings in upload order, with each word at its time across the join', async () => {
    const { ec, prod } = await setup({ engine: 'crew' }, ['The Moon pulls.', 'The sea', 'rises twice.']);
    ec.production = { ...prod, scenario: 'audio_only' };
    ec.signal = AbortSignal.timeout(90_000); // a wait that never ends fails with its own error
    ec.providers = { ...ec.providers, transcription: { name: 'fake' } as never };
    const add = async (name: string, hz: number, sec: number, ...ws: [string, number, number][]) => {
      const file = path.join(ec.ctx.cfg.tmpDir, `${name}.wav`);
      execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', `sine=frequency=${hz}:duration=${sec}`, file]);
      const { assetId } = await ingestGenerated(ec.ctx, prod.project_id, file, name, 'voiceover');
      const words = heard(...ws);
      const segments = words.length ? [{ start: words[0]!.start, end: words.at(-1)!.end, text: words.map((w) => w.text).join(' '), words }] : [];
      await ec.ctx.db.query('INSERT INTO transcripts(asset_id, provider, source, text, segments) VALUES ($1,$2,$3,$4,$5)', [assetId, 'fake', 'real', '', JSON.stringify(segments)]);
    };
    await add('first', 220, 3, ['the', 0.5, 0.8], ['moon', 0.8, 1.2], ['pulls', 1.2, 1.6], ['the', 2.4, 2.9]);
    await add('nothing', 440, 2);
    await add('second', 880, 4, ['sea', 0.2, 0.8], ['rises', 2, 2.5], ['twice', 2.5, 3]);
    expect(await filmRecording(ec)).toMatchObject({ durationSec: 7, text: 'the moon pulls the sea rises twice', lines: [{ start: 0.5, end: 2.9 }, { start: 3.2, end: 6 }] });

    const o = await voiceoverExecutor()(ec);
    expect(o.reasoning).toContain('2 recordings in upload order ("first", "second")');
    expect(o.reasoning).toContain('Nothing is said in "nothing"');
    expect(o.producedAssets).toEqual([{ assetId: o.outputs.assetId, provider: 'joined-recordings', source: 'real' }]);
    const film = filmDir(ec.ctx.cfg, prod.id);
    const { lines } = JSON.parse(fs.readFileSync(path.join(film, 'timing/words.json'), 'utf8')) as WordsFile;
    const at = lines.flatMap((l, k) => l.words.map((w) => [w.text, Number(((o.outputs.lines as { offset: number }[])[k]!.offset + w.start).toFixed(2))]));
    expect(at).toEqual([['The', 0.5], ['Moon', 0.8], ['pulls.', 1.2], ['The', 2.4], ['sea', 3.2], ['rises', 5], ['twice.', 5.5]]);
    // The sound under the words is the recording that says them: 220 Hz, then both, then 880 Hz.
    const crossings = lines.map((l) => {
      const pcm = execFileSync('ffmpeg', ['-v', 'error', '-i', path.join(film, `audio/voice/line-${l.line}.wav`), '-f', 's16le', '-'], { maxBuffer: 1e8 });
      let n = 0;
      for (let i = 2; i < pcm.length; i += 2) if ((pcm.readInt16LE(i) < 0) !== (pcm.readInt16LE(i - 2) < 0)) n++;
      return n / l.durationSec / 2;
    });
    expect(Math.abs(crossings[0]! - 220)).toBeLessThan(15);
    expect(crossings[1]!).toBeGreaterThan(300);
    expect(crossings[1]!).toBeLessThan(800);
    expect(Math.abs(crossings[2]! - 880)).toBeLessThan(30);

    // The joined file is not taken for another recording, even with no production listing it.
    expect((await filmRecording(ec))!.durationSec).toBe(7);
    // Words the storyboard does not have (a recording added later) stop the stage; none is dropped quietly.
    ec.upstream = { storyboard: { scenes: [{ index: 0, narration: 'The Moon pulls.' }] } };
    await expect(voiceoverExecutor()(ec)).rejects.toThrow(/not what your recordings say/);
  }, 120_000);

  it('a production that is not a crew keeps today\'s output: no film folder, no word timings', async () => {
    const { ec, cfg, prod } = await setup({}, ['The Moon pulls the sea.']);
    const tone: TtsProvider = { name: 'fake:tone', source: 'real', remote: false, synthesize: async (_r, out) => { sine(out); } };
    const o = await voiceoverExecutor({ select: () => tone })(ec);
    expect(o.outputs).not.toHaveProperty('wordsFile');
    expect(o.outputs).not.toHaveProperty('files');
    expect(o.outputs.lines).toHaveLength(1);
    expect(fs.existsSync(filmDir(cfg, prod.id))).toBe(false);
  }, 120_000);
});
