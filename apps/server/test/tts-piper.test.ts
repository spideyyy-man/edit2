import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { loadConfig } from '../src/config';
import { piperTtsProvider, selectTtsProvider } from '../src/providers/media';

// Phase (keyless): local Piper TTS. Skipped unless a Piper binary + voice are present (auto-detected
// under .piper), so CI without them stays green; runs for real where they are installed.
const cfg = loadConfig({ openaiApiKey: '', kokoroPython: '' }); // Kokoro, when installed, is chosen before Piper
const havePiper = !!cfg.piperPath && !!cfg.piperVoice;

describe('how Piper is started', () => {
  it('passes nothing the piper-tts Python package would read aloud, and asks it for UTF-8', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'piper-args-'));
    const calls: { args: string[]; opts: { env?: Record<string, string>; input?: unknown } }[] = [];
    const run = (async (_bin: string, args: string[], opts: object) => {
      calls.push({ args, opts });
      return { code: 1, stdout: '', stdoutBuf: Buffer.alloc(0), stderr: 'stopped here' };
    }) as never;
    try {
      const c = { ...cfg, piperPath: path.join(dir, 'piper.exe'), piperVoice: path.join(dir, 'v.onnx') };
      await expect(piperTtsProvider(c, { run }).synthesize({ text: 'Hé  là' }, path.join(dir, 'out.mp3'), c, AbortSignal.timeout(5000))).rejects.toThrow('stopped here');
      expect(calls[0]!.args).toEqual(['-m', c.piperVoice, '-f', path.join(dir, 'out.piper.wav')]);
      expect(calls[0]!.opts).toMatchObject({ env: { PYTHONUTF8: '1' }, input: 'Hé là' });
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });
});

describe.skipIf(!havePiper)('local Piper TTS (keyless)', () => {
  it('is selected when no OpenAI key is set, and is marked local (not remote)', () => {
    const tts = selectTtsProvider(cfg)!;
    expect(tts).toBeTruthy();
    expect(tts.name).toMatch(/^piper:/);
    expect(tts.remote).toBe(false);
    expect(tts.source).toBe('real');
  });

  it('synthesizes real spoken audio to an mp3 with a sensible duration', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'piper-test-'));
    const out = path.join(dir, 'narration.mp3');
    try {
      await piperTtsProvider(cfg).synthesize(
        { text: 'Hello. This is a local, keyless voice test for the editor.' },
        out, cfg, AbortSignal.timeout(120_000),
      );
      expect(fs.existsSync(out)).toBe(true);
      expect(fs.statSync(out).size).toBeGreaterThan(1000); // real audio, not an empty file
      const probe = JSON.parse(execFileSync('ffprobe', [
        '-v', 'error', '-print_format', 'json', '-show_streams', '-show_format', out,
      ]).toString());
      const audio = probe.streams.find((s: { codec_type: string }) => s.codec_type === 'audio');
      expect(audio).toBeTruthy();
      expect(audio.codec_name).toBe('mp3');
      // ~3.5 s of speech for that sentence; just assert it is clearly non-trivial and bounded.
      expect(Number(probe.format.duration)).toBeGreaterThan(1.5);
      expect(Number(probe.format.duration)).toBeLessThan(15);
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });
});
