import { describe, expect, it } from 'vitest';
import { chordTones, sanitizeScore, synthScore } from '../src/media/scoreSynth';

const rms = (a: Float32Array, from: number, to: number) => {
  let s = 0; for (let i = from; i < to; i++) s += a[i]! * a[i]!;
  return Math.sqrt(s / Math.max(1, to - from));
};

describe('score synthesiser', () => {
  it('builds diatonic triads for the chosen mode', () => {
    expect(chordTones('i', 'minor')).toEqual([0, 3, 7]);   // minor tonic
    expect(chordTones('VI', 'minor')).toEqual([8, 12, 15]); // major VI in minor
    expect(chordTones('IV', 'major')).toEqual([5, 9, 12]);
  });

  it('fills gaps in a model-written spec with safe defaults and clamps values', () => {
    const s = sanitizeScore({ tempo: 400, key: 'H', mode: 'phrygian', progression: ['i', 'zz'], instruments: ['kazoo', 'pad'] }, 20);
    expect(s.tempo).toBe(140);
    expect(s.key).toBe('A');
    expect(s.mode).toBe('minor');
    expect(s.progression).toEqual(['i']);
    expect(s.instruments).toEqual(['pad']);
    expect(s.energy.length).toBeGreaterThan(1);
  });

  it('renders audible stereo music that follows the energy curve and fades at both ends', () => {
    const rate = 8000; // a low rate keeps the test fast; the synth is rate-independent
    const spec = sanitizeScore({ tempo: 90, key: 'D', mode: 'minor', progression: ['i', 'VI', 'III', 'VII'], instruments: ['pad', 'bass', 'pluck', 'pulse'], energy: [{ at: 0, level: 0.1 }, { at: 6, level: 0.1 }, { at: 8, level: 1 }, { at: 14, level: 1 }] }, 16);
    const [L, R] = synthScore(spec, 16, rate);
    expect(L.length).toBe(16 * rate);
    const quiet = rms(L, 3 * rate, 6 * rate), loud = rms(L, 10 * rate, 13 * rate);
    expect(quiet).toBeGreaterThan(0.005);           // audible
    expect(loud).toBeGreaterThan(quiet * 1.5);      // builds with energy
    expect(Math.abs(L[0]!)).toBeLessThan(1e-3);     // fades in
    expect(Math.abs(L[L.length - 1]!)).toBeLessThan(1e-3); // fades out
    expect(L.reduce((m, v) => Math.max(m, Math.abs(v)), 0)).toBeLessThanOrEqual(0.71); // peak-normalised to -3 dBFS
    expect(L.some((v, i) => Math.abs(v - R[i]!) > 1e-4)).toBe(true); // real stereo image
  });
});
