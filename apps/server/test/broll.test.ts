import { describe, expect, it } from 'vitest';
import { proposeBroll, type BrollCandidate, type Moment } from '../src/editing';

// Phase 8 (B-roll) strengthening: TF-IDF cosine relevance (specificity + aboutness + length
// normalisation + name weighting) and adjacent-moment diversity, over the old equal-weight overlap count.

describe('b-roll: term specificity (IDF)', () => {
  it('prefers a clip matching a rare, distinctive word over one matching a word every clip shares', () => {
    const moment: Moment = { start: 0, end: 3, text: 'our baristas pull a perfect espresso shot' };
    // Every candidate is "video" + a "shot" of coffee, so those words carry no discriminating power.
    // Only one clip is actually about espresso.
    const candidates: BrollCandidate[] = [
      { id: 'espresso', name: 'espresso-pour', text: 'video shot of coffee espresso', duration: 10 },
      { id: 'generic-a', name: 'coffee-a', text: 'video shot of coffee beans', duration: 10 },
      { id: 'generic-b', name: 'coffee-b', text: 'video shot of coffee cup', duration: 10 },
    ];
    const [p] = proposeBroll(moment ? [moment] : [], candidates);
    expect(p!.ranked[0]!.assetId).toBe('espresso');
    // The distinctive term leads the explanation.
    expect(p!.reason).toMatch(/espresso/);
    expect(p!.ranked[0]!.score).toBeGreaterThan(p!.ranked[1]!.score);
  });
});

describe('b-roll: aboutness and length normalisation', () => {
  it('prefers a clip that is about the term over one that only mentions it inside a long summary', () => {
    const moment: Moment = { start: 0, end: 3, text: 'we tend the rooftop garden' };
    const candidates: BrollCandidate[] = [
      // Short and focused: the clip is about the garden.
      { id: 'focused', name: 'garden', text: 'rooftop garden', duration: 10 },
      // Mentions "garden" once, drowned in an unrelated auto-generated description.
      { id: 'buried', name: 'street', text: 'a busy city street with cars buses traffic lights pedestrians and a small garden visible far away in the distance', duration: 10 },
    ];
    const [p] = proposeBroll([moment], candidates);
    expect(p!.ranked[0]!.assetId).toBe('focused');
    expect(p!.ranked[0]!.score).toBeGreaterThan(p!.ranked[1]!.score);
  });
});

describe('b-roll: name weighting', () => {
  it('weighs a term in the asset name above the same term in a description', () => {
    const moment: Moment = { start: 0, end: 3, text: 'the harvest begins at dawn' };
    const candidates: BrollCandidate[] = [
      { id: 'named', name: 'harvest-dawn', text: 'field', duration: 10 },
      { id: 'described', name: 'clip-2', text: 'harvest', duration: 10 },
    ];
    const [p] = proposeBroll([moment], candidates);
    expect(p!.ranked[0]!.assetId).toBe('named');
  });
});

describe('b-roll: adjacent-moment diversity', () => {
  it('nudges back-to-back moments toward different clips instead of repeating one shot', () => {
    // Two sentences of the same meaning. Clip 'a' is the raw best match for both (its name carries
    // every term); clip 'b' is an all-but-identical runner-up. Left to pure relevance, 'a' wins both.
    const moments: Moment[] = [
      { start: 0, end: 3, text: 'we roast fresh coffee beans' },
      { start: 5, end: 8, text: 'we roast fresh coffee beans' },
    ];
    const candidates: BrollCandidate[] = [
      { id: 'a', name: 'coffee-roast-fresh-beans', text: 'coffee roast fresh beans', duration: 10 },
      { id: 'b', name: 'coffee-roast-fresh', text: 'coffee roast fresh beans', duration: 10 },
    ];
    const paced = proposeBroll(moments, candidates);
    const picks = paced.map((p) => p.ranked[0]!.assetId);
    expect(picks).toHaveLength(2);
    expect(new Set(picks).size).toBe(2); // diversity spreads the two placements across both clips

    // With the penalty disabled, the single strongest clip is allowed to win both placements.
    const greedy = proposeBroll(moments, candidates, 8, 1);
    expect(new Set(greedy.map((p) => p.ranked[0]!.assetId)).size).toBe(1);
  });
});
