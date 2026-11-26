import path from 'node:path';
import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { testApp } from './helpers';
import type { App } from '../src/app';
import { ffmpeg, loudnessEnvelope } from '../src/media/ffmpeg';

let A: App;
let cleanup: () => Promise<void>;

beforeAll(async () => { const t = await testApp(); A = t.A; cleanup = t.cleanup; }, 60_000);
afterAll(() => cleanup());

describe('loudnessEnvelope genuinely measures delivery energy', () => {
  it('a quiet-then-loud tone reads as low RMS in the first half and high in the second', async () => {
    // 4 s sine: 0.08 gain for t<2 s (quiet), 0.9 gain for t>=2 s (loud).
    const wav = path.join(A.ctx.cfg.tmpDir, `tone-${crypto.randomBytes(3).toString('hex')}.wav`);
    await ffmpeg(A.ctx.cfg, ['-f', 'lavfi', '-i', 'sine=frequency=300:duration=4', '-af', "volume=volume='if(lt(t,2),0.08,0.9)':eval=frame", wav], { timeoutMs: 60_000 });

    const env = await loudnessEnvelope(A.ctx.cfg, wav, 4);
    const mean = (from: number, to: number) => {
      const a = Math.floor(from / env.hopSec), b = Math.floor(to / env.hopSec);
      const slice = env.rms.slice(a, b);
      return slice.reduce((s, v) => s + v, 0) / Math.max(1, slice.length);
    };
    const quiet = mean(0.2, 1.8);
    const loud = mean(2.2, 3.8);
    expect(quiet).toBeGreaterThan(0);
    expect(loud).toBeGreaterThan(quiet * 3); // the loud half is clearly, measurably louder
  }, 120_000);
});
