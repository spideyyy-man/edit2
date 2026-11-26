import { describe, expect, it } from 'vitest';
import type { Word } from '@cutroom/shared';
import { keepRanges, proposeCuts } from '../src/editing';

// Phase 7 (Rough cut) strengthening: emphasis-aware pacing on the primary path + honest removed-time.

// A sentence that ends emphatically (content words, final punctuation), a 3 s pause, then a flat
// function-word line, another 3 s pause. Times are seconds in timeline order.
const words: Word[] = [
  { text: 'We', start: 0, end: 0.3 }, { text: 'roast', start: 0.3, end: 0.8 }, { text: 'the', start: 0.8, end: 1.0 },
  { text: 'coffee', start: 1.0, end: 1.6 }, { text: 'beans', start: 1.6, end: 2.2 }, { text: 'every', start: 2.2, end: 2.8 },
  { text: 'morning.', start: 2.8, end: 5.0 },
  { text: 'and', start: 8.0, end: 8.3 }, { text: 'so', start: 8.3, end: 8.6 }, { text: 'the', start: 8.6, end: 8.9 }, { text: 'it', start: 8.9, end: 12.0 },
];
const silences = [{ start: 5, end: 8 }, { start: 12, end: 15 }];
const base = { minSilence: 0.7, padding: 0.15, removeFillers: false } as const;

describe('rough cut: emphasis-aware pacing', () => {
  it('holds a longer beat after an emphasised line than after a flat one', () => {
    const cuts = proposeCuts(16, silences, { ...base, pacing: { maxHold: 0.8 } }, words);
    expect(cuts).toHaveLength(2);
    const afterEmph = cuts.find((c) => c.start > 5 && c.start < 8)!;
    const afterFlat = cuts.find((c) => c.start > 12 && c.start < 15)!;
    const beatEmph = afterEmph.start - 5; // retained beat before the cut begins
    const beatFlat = afterFlat.start - 12;
    expect(beatEmph).toBeGreaterThan(beatFlat + 0.3);
    expect(afterEmph.reason).toMatch(/beat/);
  });

  it('pacing keeps more of the pause after an emphasised line than flat padding would', () => {
    const paced = proposeCuts(16, silences, { ...base, pacing: { maxHold: 0.8 } }, words);
    const flat = proposeCuts(16, silences, base, words); // no pacing
    const pacedEmph = paced.find((c) => c.start > 5 && c.start < 8)!.start - 5;
    const flatEmph = flat.find((c) => c.start > 5 && c.start < 8)!.start - 5;
    expect(pacedEmph).toBeGreaterThan(flatEmph + 0.3);
    expect(flatEmph).toBeCloseTo(0.15, 2); // flat padding only
  });
});

describe('rough cut: honest removed-time accounting', () => {
  it('counts overlapping cuts once (union), not the naive sum of spans', () => {
    const cuts = [{ start: 1, end: 4 }, { start: 3, end: 6 }, { start: 8, end: 9 }]; // first two overlap
    const kept = keepRanges(10, cuts).reduce((s, r) => s + (r.end - r.start), 0);
    const removed = 10 - kept;
    const naive = cuts.reduce((s, c) => s + (c.end - c.start), 0);
    expect(removed).toBe(6); // union [1,6] + [8,9]
    expect(removed).toBeLessThan(naive); // naive double-counts the overlap (7)
  });
});
