import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config';
import { measureLoudness, measureLoudnessR128 } from '../src/media/ffmpeg';

// Phase 5 (Media analysis) strengthening: perceptual loudness (EBU R128). We render two steady 1 kHz
// tones at exactly known amplitudes (0.5 and 0.25, i.e. 6 dB apart) and assert the R128 measurement
// reads back the true peaks (-6 / -12 dBTP) and a 6 LU integrated-loudness gap — proving we measure
// real perceptual loudness + inter-sample peak, not just that the filter ran. volumedetect's fast
// mean/peak path is left intact (checked here too, since the analysis stage merges both).

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cutroom-loud-'));
const cfg = loadConfig({ dataDir: dir, storageDir: path.join(dir, 's'), tmpDir: path.join(dir, 't') });

const tone = (amp: number, name: string) => {
  const p = path.join(dir, name);
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i',
    `aevalsrc=exprs='${amp}*sin(2*PI*1000*t)':s=48000:d=5`, p]);
  return p;
};

let loud = '', quiet = '';
beforeAll(() => { loud = tone(0.5, 'loud.wav'); quiet = tone(0.25, 'quiet.wav'); });
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('media analysis: EBU R128 loudness', () => {
  it('reports integrated LUFS, loudness range and true peak', async () => {
    const a = await measureLoudnessR128(cfg, loud);
    const b = await measureLoudnessR128(cfg, quiet);

    // True (inter-sample) peak tracks the known amplitude: 0.5 -> -6.0 dBTP, 0.25 -> -12.0 dBTP.
    expect(a.truePeakDb!).toBeGreaterThan(-7);
    expect(a.truePeakDb!).toBeLessThan(-5);
    expect(b.truePeakDb!).toBeGreaterThan(-13);
    expect(b.truePeakDb!).toBeLessThan(-11);

    // Integrated loudness is a real, finite LUFS value, and halving the amplitude drops it ~6 LU.
    expect(Number.isFinite(a.lufs!)).toBe(true);
    expect(Number.isFinite(b.lufs!)).toBe(true);
    expect(a.lufs! - b.lufs!).toBeGreaterThan(5);
    expect(a.lufs! - b.lufs!).toBeLessThan(7);

    // A steady tone has essentially no loudness range.
    expect(a.lra!).toBeLessThan(3);
  }, 60_000);

  it('keeps the volumedetect mean/peak/clipping path intact', async () => {
    const v = await measureLoudness(cfg, loud);
    expect(v.maxDb).toBeGreaterThan(-7);
    expect(v.maxDb).toBeLessThan(-5);
    expect(v.clipping).toBe(false);
    expect(Number.isFinite(v.meanDb)).toBe(true);
  }, 60_000);
});
