import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config';
import { adaptiveNoiseFloorDb, detectSilence, loudnessEnvelope } from '../src/media/ffmpeg';

// Phase 5 (Media analysis) strengthening: recording-aware silence detection. A quietly recorded clip
// (speech ~-41 dBFS) sits ENTIRELY below the old fixed -35 dB gate, so silencedetect flags the whole
// clip as silence and the rough cut would delete all of it. The adaptive floor derives the gate from
// the clip's own level and isolates only the real pause. The fixture is a -41 dBFS tone in [0,4] and
// [6,10] with a near-silent (-55 dBFS) gap in [4,6].

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cutroom-sil-'));
const cfg = loadConfig({ dataDir: dir, storageDir: path.join(dir, 's'), tmpDir: path.join(dir, 't') });
const file = path.join(dir, 'quiet-speech.wav');
const DUR = 10;

const total = (rs: { start: number; end: number }[]) => rs.reduce((s, r) => s + (r.end - r.start), 0);
const pctDb = (rms: number[], p: number) => {
  const db = rms.filter((v) => v > 1e-6).map((v) => 20 * Math.log10(v)).sort((a, b) => a - b);
  return db[Math.min(db.length - 1, Math.max(0, Math.round(p * (db.length - 1))))]!;
};

beforeAll(() => {
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i',
    `aevalsrc=exprs='(0.012*sin(2*PI*300*t))*(between(t\\,0\\,4)+between(t\\,6\\,10)) + 0.0025*sin(2*PI*90*t)':s=48000:d=${DUR}`, file]);
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('media analysis: adaptive silence floor', () => {
  it('places the gate in the clip\'s own noise/speech valley', async () => {
    const env = await loudnessEnvelope(cfg, file, DUR);
    const floor = adaptiveNoiseFloorDb(env.rms);
    expect(floor).not.toBeNull();
    // Strictly above the measured noise floor (p10) and below the speech level (p90).
    expect(floor!).toBeGreaterThan(pctDb(env.rms, 0.10));
    expect(floor!).toBeLessThan(pctDb(env.rms, 0.90));
  }, 60_000);

  it('isolates the real pause, where the fixed -35 dB gate deletes the whole clip', async () => {
    const env = await loudnessEnvelope(cfg, file, DUR);
    const floor = adaptiveNoiseFloorDb(env.rms)!;

    const adaptive = (await detectSilence(cfg, file, floor, 0.3)).map((s) => ({ start: s.start, end: Math.min(s.end, DUR) }));
    const fixed = (await detectSilence(cfg, file, -35, 0.3)).map((s) => ({ start: s.start, end: Math.min(s.end, DUR) }));

    // Adaptive: one pause of ~2 s overlapping [4,6], and nothing like the whole clip.
    expect(adaptive.some((s) => s.start < 6 && s.end > 4)).toBe(true);
    expect(total(adaptive)).toBeGreaterThan(1.5);
    expect(total(adaptive)).toBeLessThan(3.5);
    // Fixed -35 over-trims badly: it flags far more than the adaptive gate does.
    expect(total(fixed)).toBeGreaterThan(total(adaptive) + 3);
  }, 60_000);
});
