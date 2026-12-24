import type { Scenario } from '../intake';

/** Idea QC re-makes at most this many weak shots per run; the engine sizes the QC stage's time from it. */
export const MAX_REMAKES = 3;

/**
 * One recipe per creation type. A recipe says which stages a production plans (in order), which craft
 * packs each Claude-facing stage carries (apps/server/craft/*.md), which visual engines it may use and
 * the engagement bar QC measures the render against. A new creation type is a new recipe here plus only
 * the stage work that is new to it.
 */

export const CRAFT_PACK_IDS = ['story-and-hook', 'pacing-and-edit', 'motion', 'type-and-captions', 'sound', 'colour-and-texture', 'broll', 'qc-bar',
  'director-explainer', 'director-promo', 'design-system'] as const;
export type CraftPackId = (typeof CRAFT_PACK_IDS)[number];
/** Specialist reviewers (apps/server/craft/critics/<id>.md) that check a stage's output before it waits for the person. */
export const CRITIC_IDS = ['story', 'editor', 'motion-designer', 'sound-designer', 'colourist'] as const;
export type CriticId = (typeof CRITIC_IDS)[number];
/** The places a prompt is built: concept/blueprint, script or storyboard revision, shot authoring and review, film review, B-roll picking, sound. */
export type CraftStage = 'concept' | 'storyboard' | 'shot' | 'shot-review' | 'film-review' | 'broll' | 'sound';
export type VisualEngine = 'studio' | 'three' | 'still' | 'stock' | 'card';

export interface EngagementBar {
  /** Longest span with no visible change, in seconds. */
  maxStaticSec: number;
  minCutsPer10s: number;
  /** The opening that must move. */
  hookSec: number;
  maxSilenceSec: number;
  minSfxPerMin: number;
}

export interface Recipe {
  scenario: Exclude<Scenario, 'empty'>;
  stages: string[];
  craft: Partial<Record<CraftStage, CraftPackId[]>>;
  /** Critics per stage key; they review the stage's output once and may trigger one automatic revision. */
  critics?: Partial<Record<string, CriticId[]>>;
  engines: VisualEngine[];
  engagement: EngagementBar;
  /** True when engagement misses may reject delivery. Only for films EDIT2 generates; the person's own footage is never auto-rejected. */
  engagementBlocks: boolean;
}

const GENERATED_BAR: EngagementBar = { maxStaticSec: 1.5, minCutsPer10s: 1.5, hookSec: 3, maxSilenceSec: 1.5, minSfxPerMin: 4 };
const FOOTAGE_BAR: EngagementBar = { maxStaticSec: 3, minCutsPer10s: 0.8, hookSec: 3, maxSilenceSec: 2, minSfxPerMin: 2 };

export const RECIPES: Record<Exclude<Scenario, 'empty'>, Recipe> = {
  idea_only: {
    scenario: 'idea_only',
    // The film crew's recipe (engine 'crew'); a production planned before it keeps its stored stages.
    stages: ['concept', 'script', 'storyboard', 'voiceover', 'rhythm', 'design', 'visuals', 'edit', 'sound', 'qc', 'export'],
    craft: {
      // Both directors go to the concept, which picks the film's mode; later stages keep only that one (craftFor's mode).
      concept: ['director-explainer', 'director-promo', 'story-and-hook', 'pacing-and-edit', 'motion', 'colour-and-texture', 'design-system'],
      storyboard: ['director-explainer', 'director-promo', 'story-and-hook', 'pacing-and-edit'],
      shot: ['motion', 'colour-and-texture', 'type-and-captions', 'design-system'],
      'shot-review': ['motion', 'qc-bar'],
      'film-review': ['qc-bar', 'pacing-and-edit', 'sound'],
      broll: ['broll'],
      sound: ['sound'],
    },
    critics: { concept: ['story'], storyboard: ['editor'] },
    engines: ['studio', 'card'],
    engagement: GENERATED_BAR,
    engagementBlocks: true,
  },
  audio_only: {
    scenario: 'audio_only',
    stages: ['analyze', 'transcribe', 'concept', 'storyboard', 'visuals', 'graphics', 'captions', 'sound', 'compose', 'qc', 'export'],
    craft: {
      concept: ['story-and-hook', 'pacing-and-edit', 'motion', 'colour-and-texture'],
      storyboard: ['pacing-and-edit'],
      shot: ['motion', 'colour-and-texture'],
      'shot-review': ['motion', 'qc-bar'],
      'film-review': ['qc-bar'],
      broll: ['broll'],
      sound: ['sound'],
    },
    engines: ['studio', 'stock', 'three', 'still', 'card'],
    engagement: GENERATED_BAR,
    engagementBlocks: false,
  },
  video_only: {
    scenario: 'video_only',
    stages: ['analyze', 'transcribe', 'concept', 'roughcut', 'voiceover', 'music', 'broll', 'graphics', 'captions', 'sound', 'compose', 'qc', 'export'],
    craft: {
      concept: ['story-and-hook', 'pacing-and-edit'],
      storyboard: ['pacing-and-edit'],
      shot: ['motion', 'type-and-captions'],
      'film-review': ['qc-bar'],
      broll: ['broll'],
      sound: ['sound'],
    },
    engines: ['studio', 'stock'],
    engagement: FOOTAGE_BAR,
    engagementBlocks: false,
  },
  video_plus_audio: {
    scenario: 'video_plus_audio',
    stages: ['analyze', 'transcribe', 'sync', 'roughcut', 'music', 'broll', 'graphics', 'captions', 'sound', 'compose', 'qc', 'export'],
    craft: {
      shot: ['motion', 'type-and-captions'],
      'film-review': ['qc-bar', 'pacing-and-edit'],
      broll: ['broll'],
      sound: ['sound'],
    },
    engines: ['studio', 'stock'],
    engagement: FOOTAGE_BAR,
    engagementBlocks: false,
  },
};

/** A film the crew makes from a finished recording: its words are the script, so there is no script stage to approve. */
export const CREW_RECORDING_STAGES = ['transcribe', ...RECIPES.idea_only.stages.filter((k) => k !== 'script')];

export function recipeFor(s: Scenario): Recipe | null {
  return s === 'empty' ? null : RECIPES[s];
}
