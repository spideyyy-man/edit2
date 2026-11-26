import { describe, expect, it } from 'vitest';
import { audioNeedsRevision, planMasterGain, loudnessScore } from '../src/render/revise';

const L = (meanDb: number, maxDb: number) => ({ meanDb, maxDb, clipping: maxDb >= -0.1 });

describe('QC loudness revision — decision helpers', () => {
  it('flags a quiet or clipping mix, leaves an on-target or silent one alone', () => {
    expect(audioNeedsRevision(L(-30, -24), -18)).toBe(true);   // too quiet
    expect(audioNeedsRevision(L(-5, 0), -18)).toBe(true);      // clipping
    expect(audioNeedsRevision(L(-18, -6), -18)).toBe(false);   // on target
    expect(audioNeedsRevision(L(-60, -40), -18)).toBe(false);  // effectively silent — don't amplify noise
    expect(audioNeedsRevision({ meanDb: NaN, maxDb: NaN, clipping: false }, -18)).toBe(false);
  });

  it('boosts a quiet mix toward target but never into clipping', () => {
    // -30 dB mean with plenty of headroom (-24 peak): a 12 dB boost toward -18 ≈ 3.98x.
    const g1 = planMasterGain(L(-30, -24), -18);
    expect(g1).toBeGreaterThan(3.5); expect(g1).toBeLessThan(4.5);
    // Same -30 mean but a hot -2 dB peak: gain is capped so the peak stays under -1 dBFS.
    const g2 = planMasterGain(L(-30, -2), -18);
    expect(20 * Math.log10(g2) - 2).toBeLessThanOrEqual(-1 + 1e-6);
    expect(g2).toBeLessThan(1.3);
  });

  it('attenuates a hot/clipping mix (gain < 1)', () => {
    expect(planMasterGain(L(-5, 0), -18)).toBeLessThan(1);
  });

  it('scores distance-from-target with a clipping penalty (lower is better)', () => {
    expect(loudnessScore(L(-18, -6), -18)).toBeCloseTo(0);
    expect(loudnessScore(L(-26, -14), -18)).toBeCloseTo(8);
    expect(loudnessScore(L(-18, 0), -18)).toBeCloseTo(6); // clipping penalty
    expect(loudnessScore({ meanDb: -90, maxDb: -90, clipping: false }, -18)).toBe(Infinity);
  });
});
