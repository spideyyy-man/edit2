import { describe, expect, it } from 'vitest';
import { LOUDNESS_TARGETS } from '@cutroom/shared';
import { limiterLevel, loudnessScore, masteringGainDb, needsMastering, onTarget } from '../src/render/revise';

const L = (lufs: number | null, truePeakDb: number | null = -3) => ({ lufs, truePeakDb, lra: 5 });
const web = LOUDNESS_TARGETS.web; // -14 LUFS, -1 dBTP

describe('audio mastering decisions (EBU R128)', () => {
  it('masters only an audible mix that is off target or peaks over the ceiling', () => {
    expect(needsMastering(L(-24), web)).toBe(true);        // too quiet
    expect(needsMastering(L(-9, -0.2), web)).toBe(true);   // too loud and over the peak ceiling
    expect(needsMastering(L(-14.6, -1.5), web)).toBe(false); // within 1 LU, peak under ceiling
    expect(needsMastering(L(-14, -0.5), web)).toBe(true);  // on loudness but true peak too hot
    expect(needsMastering(L(-60), web)).toBe(false);       // effectively silent: don't amplify noise
    expect(needsMastering(L(null, null), web)).toBe(false); // no measurable audio
    expect(onTarget(L(-23.4, -2), LOUDNESS_TARGETS.broadcast)).toBe(true);
  });

  it('plans the gain that lands integrated loudness on target, bounded', () => {
    expect(masteringGainDb(L(-24), web)).toBeCloseTo(10);
    expect(masteringGainDb(L(-9), web)).toBeCloseTo(-5);
    expect(masteringGainDb(L(-49), web)).toBe(24); // capped boost
    expect(masteringGainDb(L(null), web)).toBe(0);
  });

  it('scores distance from target and penalises true-peak overshoot; silence is never better', () => {
    expect(loudnessScore(L(-14, -2), web)).toBeCloseTo(0);
    expect(loudnessScore(L(-20, -2), web)).toBeCloseTo(6);
    expect(loudnessScore(L(-14, 0), web)).toBeCloseTo(2); // 1 dB over the ceiling, doubled
    expect(loudnessScore(L(null), web)).toBe(Infinity);
  });

  it('limits sample peaks 1 dB under the true-peak ceiling', () => {
    expect(20 * Math.log10(limiterLevel(web))).toBeCloseTo(-2);
  });
});
