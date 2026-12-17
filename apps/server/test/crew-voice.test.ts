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
import { voiceoverExecutor } from '../src/ai/production/stages';
import { alignLine, isCrew } from '../src/ai/crew/voice';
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
