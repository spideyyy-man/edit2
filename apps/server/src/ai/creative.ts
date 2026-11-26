import type { ClaudeController } from '../claude/controller';
import type { ProjectSettings } from '@cutroom/shared';
import type { Scenario } from './intake';

/**
 * Creative direction via the LOCAL Claude Code CLI. Given a brief/idea (and, when available, a
 * summary of the uploaded media and/or a transcript excerpt), Claude proposes a concept, a
 * narrative/script and a storyboard. Output is strict JSON so downstream stages can consume it.
 *
 * Honest behaviour: if Claude is unavailable this returns { ok:false, reason }, never fabricated
 * creative output. Generating the actual pixels/audio for a storyboard scene is a separate concern
 * (and may be blocked when no generation model is available) — this module only plans.
 */

export interface StoryboardScene {
  index: number;
  durationSec: number;
  visual: string;
  narration?: string;
  onScreenText?: string;
  sourceHint?: 'footage' | 'broll' | 'generated-image' | 'motion-graphic' | 'stock';
  /** The scene's narrative role (e.g. "hook", "explanation", "payoff"). */
  purpose?: string;
  /** A concrete, self-contained prompt for an image generator (subject, setting, composition, style). */
  imagePrompt?: string;
  /** Mood/tone keywords for consistency across scenes. */
  mood?: string;
  /** A search query for stock-media retrieval, when sourceHint is 'stock'. */
  stockQuery?: string;
  /** A sound-effect cue for this scene, if any. */
  sfx?: string;
  /** Transition into this scene: cut | fade | dissolve | slide. */
  transition?: 'cut' | 'fade' | 'dissolve' | 'slide';
}

export interface CreativeConcept {
  concept: string;
  narrative: string;
  toneAndStyle: string;
  scenes: StoryboardScene[];
  musicDirection: string;
  needsVoiceover: boolean;
}

export interface CreativeResult {
  ok: boolean;
  reason: string;
  concept: CreativeConcept | null;
  model: string | null;
  costUsd: number | null;
}

export interface CreativeInput {
  scenario: Scenario;
  settings: ProjectSettings;
  /** One-line summaries of available assets (kind, role, duration). */
  assetSummaries?: string[];
  /** Transcript excerpt when speech exists (truncated by the caller). */
  transcriptExcerpt?: string;
}

const CHEAP_MODEL = 'claude-sonnet-5-5';

export async function proposeConcept(ctl: ClaudeController | null, input: CreativeInput, signal?: AbortSignal): Promise<CreativeResult> {
  if (!ctl) return { ok: false, reason: 'Local Claude Code is not available. Install/sign in to Claude Code to use AI Production.', concept: null, model: null, costUsd: null };

  const s = input.settings;
  const targetLine = s.targetDurationSec > 0 ? `${s.targetDurationSec} seconds` : 'a natural short-form length';
  const prompt = [
    'You are the creative director for an automated video production. Design a concrete, producible plan.',
    '',
    `Creation scenario: ${input.scenario}`,
    `Format: ${s.aspect} ${s.resolution} @ ${s.fps}fps. Target duration: ${targetLine}. Language: ${s.language}.`,
    `Category: ${s.category}. Style: ${s.style}.`,
    s.brief ? `Brief / idea:\n${s.brief}` : '(no written brief)',
    input.assetSummaries?.length ? `\nAvailable media:\n- ${input.assetSummaries.join('\n- ')}` : '\nNo media uploaded; visuals must be sourced or generated.',
    input.transcriptExcerpt ? `\nTranscript excerpt:\n"""${input.transcriptExcerpt.slice(0, 4000)}"""` : '',
    '',
    'Produce a storyboard whose scene durations roughly sum to the target duration. For each scene set',
    'sourceHint to one of: footage, broll, generated-image, motion-graphic, stock — based on what is realistic',
    'given the available media. Do not invent media that does not exist; prefer the uploaded assets when present.',
    '',
    'The storyboard is a production blueprint. For every scene also write:',
    '- imagePrompt: a concrete, self-contained image-generation prompt (subject, setting, composition, lighting)',
    '  that matches toneAndStyle, so generated scenes look consistent. Keep it visual and specific.',
    '- mood: a few tone keywords; purpose: the scene’s narrative role; transition: cut|fade|dissolve|slide.',
    '- stockQuery: a short search query (only when sourceHint is stock); sfx: a sound-effect cue or empty.',
    '',
    'Reply with ONLY a JSON object, no markdown fences, of exactly this shape:',
    '{',
    '  "concept": "<1-2 sentences>",',
    '  "narrative": "<the through-line / script direction>",',
    '  "toneAndStyle": "<visual + audio tone>",',
    '  "needsVoiceover": <true|false>,',
    '  "musicDirection": "<genre/energy/role of music>",',
    '  "scenes": [ { "index": <int>, "durationSec": <number>, "visual": "<what is on screen>",',
    '               "narration": "<spoken line or empty>", "onScreenText": "<caption/title or empty>",',
    '               "sourceHint": "footage|broll|generated-image|motion-graphic|stock",',
    '               "purpose": "<narrative role>", "imagePrompt": "<image generation prompt>",',
    '               "mood": "<tone keywords>", "stockQuery": "<stock search or empty>",',
    '               "sfx": "<sfx cue or empty>", "transition": "cut|fade|dissolve|slide" } ]',
    '}',
  ].join('\n');

  const { data, result } = await ctl.runJson<Partial<CreativeConcept>>(prompt, {
    model: CHEAP_MODEL,
    timeoutMs: 180_000,
    signal,
  });

  if (!data || !Array.isArray(data.scenes)) {
    return { ok: false, reason: result.error || 'Claude Code returned no usable creative JSON.', concept: null, model: result.model, costUsd: result.costUsd };
  }

  const concept: CreativeConcept = {
    concept: String(data.concept ?? '').slice(0, 1000),
    narrative: String(data.narrative ?? '').slice(0, 4000),
    toneAndStyle: String(data.toneAndStyle ?? '').slice(0, 1000),
    musicDirection: String(data.musicDirection ?? '').slice(0, 1000),
    needsVoiceover: !!data.needsVoiceover,
    scenes: (data.scenes as StoryboardScene[]).slice(0, 60).map((sc, i) => ({
      index: Number.isFinite(sc?.index) ? Number(sc.index) : i,
      durationSec: Math.max(0, Number(sc?.durationSec) || 0),
      visual: String(sc?.visual ?? '').slice(0, 600),
      narration: sc?.narration ? String(sc.narration).slice(0, 600) : undefined,
      onScreenText: sc?.onScreenText ? String(sc.onScreenText).slice(0, 300) : undefined,
      sourceHint: (['footage', 'broll', 'generated-image', 'motion-graphic', 'stock'] as const).includes(sc?.sourceHint as never) ? sc.sourceHint : undefined,
      purpose: sc?.purpose ? String(sc.purpose).slice(0, 200) : undefined,
      imagePrompt: sc?.imagePrompt ? String(sc.imagePrompt).slice(0, 1000) : undefined,
      mood: sc?.mood ? String(sc.mood).slice(0, 200) : undefined,
      stockQuery: sc?.stockQuery ? String(sc.stockQuery).slice(0, 200) : undefined,
      sfx: sc?.sfx ? String(sc.sfx).slice(0, 200) : undefined,
      transition: (['cut', 'fade', 'dissolve', 'slide'] as const).includes(sc?.transition as never) ? sc.transition : undefined,
    })),
  };
  return { ok: true, reason: `Generated by local Claude Code (${result.model ?? CHEAP_MODEL}).`, concept, model: result.model, costUsd: result.costUsd };
}
