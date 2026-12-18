import { describe, expect, it } from 'vitest';
import { RECIPES, recipeFor, CRAFT_PACK_IDS } from '../src/ai/production/recipes';

// One recipe per creation type: the stage order the engine plans, the craft each stage carries,
// the visual engines it may use and the engagement bar QC holds it to.

describe('recipes', () => {
  it('recipes give each type its stage order (idea_only is the film crew recipe)', () => {
    expect(recipeFor('video_plus_audio')!.stages).toEqual(['analyze', 'transcribe', 'sync', 'roughcut', 'music', 'broll', 'graphics', 'captions', 'sound', 'compose', 'qc', 'export']);
    expect(recipeFor('audio_only')!.stages).toEqual(['analyze', 'transcribe', 'concept', 'storyboard', 'visuals', 'graphics', 'captions', 'sound', 'compose', 'qc', 'export']);
    expect(recipeFor('video_only')!.stages).toEqual(['analyze', 'transcribe', 'concept', 'roughcut', 'voiceover', 'music', 'broll', 'graphics', 'captions', 'sound', 'compose', 'qc', 'export']);
    expect(recipeFor('idea_only')!.stages).toEqual(['concept', 'script', 'storyboard', 'voiceover', 'rhythm', 'design', 'visuals', 'edit', 'sound', 'qc', 'export']);
    expect(recipeFor('empty')).toBeNull();
  });

  it('every craft stage names only known packs', () => {
    for (const r of Object.values(RECIPES))
      for (const packs of Object.values(r.craft)) for (const p of packs ?? []) expect(CRAFT_PACK_IDS).toContain(p);
  });

  it('only generated films are blocked on engagement; footage never is', () => {
    expect(recipeFor('idea_only')!.engagementBlocks).toBe(true);
    for (const s of ['audio_only', 'video_only', 'video_plus_audio'] as const) expect(recipeFor(s)!.engagementBlocks).toBe(false);
  });
});
