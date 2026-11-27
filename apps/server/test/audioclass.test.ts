import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config';
import { loudnessEnvelope } from '../src/media/ffmpeg';
import { classifyEnvelope } from '../src/media/audioclass';

// Phase 2 (four-case integrity): intake must tell speech from music without a user label, or a music
// track gets captioned (case 3) and video + music is treated as video + clean audio (case 4). Real
// decoded audio, not synthetic envelopes: Piper speech (local TTS) and ffmpeg-synthesised music.
const cfg = loadConfig();
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'audioclass-'));
const ff = (args: string[]) => execFileSync(cfg.ffmpeg, ['-y', '-hide_banner', '-loglevel', 'error', ...args]);
const at = (name: string) => path.join(dir, name);
const classify = async (name: string) => { const e = await loudnessEnvelope(cfg, at(name), 60); return classifyEnvelope(e.rms, e.hopSec); };

const SPEECH = 'Welcome to the studio. Today we are going to talk about how a small team can make films that feel premium. '
  + 'It starts with a clear idea, then a story, and then the right shots. Every frame should earn its place.';

beforeAll(() => {
  ff(['-f', 'lavfi', '-i', 'aevalsrc=0.2*sin(2*PI*220*t)+0.15*sin(2*PI*277.2*t)+0.15*sin(2*PI*329.6*t):s=44100:d=20', at('pad.wav')]);
  ff(['-f', 'lavfi', '-i', "aevalsrc='0.6*sin(2*PI*55*t)*exp(-12*mod(t,0.5))+0.15*(random(0)-0.5)*exp(-60*mod(t+0.25,0.5))+0.2*sin(2*PI*(110+55*gt(mod(t,2),1))*t)':s=44100:d=20", at('beat.wav')]);
  ff(['-f', 'lavfi', '-i', "aevalsrc='0.5*sin(2*PI*(262+131*gt(mod(t,2),1))*t)*exp(-7*mod(t,0.5))':s=44100:d=20", at('staccato.wav')]);
  ff(['-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=mono', '-t', '10', at('silence.wav')]);
  ff(['-f', 'lavfi', '-i', 'aevalsrc=0.3*sin(2*PI*440*t):s=44100:d=2', at('short.wav')]);
  if (cfg.piperPath && cfg.piperVoice) {
    execFileSync(cfg.piperPath, ['--model', cfg.piperVoice, '--output_file', at('speech.wav')], { input: SPEECH, stdio: ['pipe', 'ignore', 'ignore'] });
    ff(['-i', at('speech.wav'), '-i', at('beat.wav'), '-filter_complex', '[1]volume=0.25[m];[0][m]amix=inputs=2:duration=first:normalize=0', at('speech_music.wav')]);
  }
}, 120_000);
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('speech vs music from the loudness envelope', () => {
  it('sustained, percussive and staccato music read as music', async () => {
    for (const f of ['pad.wav', 'beat.wav', 'staccato.wav']) expect((await classify(f)).kind, f).toBe('music');
    // Staccato decays to near-silence between notes (speech-like low-energy ratio) — rhythm decides.
    const st = await classify('staccato.wav');
    expect(st.lowEnergyRatio).toBeGreaterThan(0.15);
    expect(st.rhythmicity).toBeGreaterThanOrEqual(0.6);
  });

  it('silence and too-short clips are not guessed at', async () => {
    expect((await classify('silence.wav')).kind).toBe('silence');
    expect((await classify('short.wav')).kind).toBe('uncertain');
  });

  it.skipIf(!cfg.piperPath || !cfg.piperVoice)('real speech, alone or over a music bed, reads as speech', async () => {
    const s = await classify('speech.wav');
    expect(s.kind).toBe('speech');
    expect(s.rhythmicity).toBeLessThan(0.6);
    // Narration over a music bed is still narration (case 2 "mixed"), not music.
    expect((await classify('speech_music.wav')).kind).toBe('speech');
  });
});
