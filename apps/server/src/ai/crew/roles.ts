/**
 * Who may write which file of a film folder (film-crew spec): the crew's workers run in job folders and only their
 * owned files are copied back. Globs are relative to `film/`; `{n}` is the scene index; a leading `!` excludes.
 */
import type { CraftPackId } from '../production/recipes';

export type RoleId = 'director' | 'rhythm' | 'designer' | 'scene' | 'editor' | 'sound' | 'final-check';
export type OwnerId = RoleId | 'voice' | 'researcher' | 'mixer' | 'design-system';

export const OWNERSHIP: Record<OwnerId, string[]> = {
  director: ['brief/**'],
  voice: ['audio/voice/**', 'timing/**'],
  rhythm: ['timeline.json', 'audio/score.json', 'audio/score.wav'],
  'design-system': ['design.md', 'fonts.css', 'assets/fonts/**'], // written by buildDesign in the design stage; the designer only reads them
  designer: ['frames/**'],
  researcher: ['assets/scene-{n}/found/**'],
  scene: ['compositions/scene-{n}.html', 'assets/scene-{n}/**', '!assets/scene-{n}/found/**', 'previews/scene-{n}.mp4', 'previews/scene-{n}-last.png'], // the last frame is made by the visuals stage, for the next scene
  editor: ['index.html', 'captions/**', 'cues.json', 'out/film.mp4'],
  sound: ['audio/sound.json', 'audio/sfx/**'],
  mixer: ['audio/stems/**', 'audio/mix.wav'],
  'final-check': ['review/**'],
};

/** Only the two pattern forms the table uses: an exact path, or `prefix/**` (everything under the prefix). */
function matches(pattern: string, rel: string, scene?: number): boolean {
  if (pattern.includes('{n}')) {
    if (scene === undefined) return false;
    pattern = pattern.replaceAll('{n}', String(scene));
  }
  // Case-blind, as Windows paths are: FOUND/ must not slip past the !found/** exclusion.
  [pattern, rel] = [pattern.toLowerCase(), rel.toLowerCase()];
  return pattern.endsWith('/**') ? rel.startsWith(pattern.slice(0, -2)) : rel === pattern;
}

/** Whether `owner` may write `rel` (a path under `film/`). `film/.store/` matches no pattern, so nobody owns it. */
export function ownsPath(owner: OwnerId, rel: string, scene?: number): boolean {
  const p = rel.replace(/\\/g, '/');
  const globs = OWNERSHIP[owner];
  return globs.some((g) => !g.startsWith('!') && matches(g, p, scene)) && !globs.some((g) => g.startsWith('!') && matches(g.slice(1), p, scene));
}

/** One crew member: its model, whole skills, craft packs, helper verbs and turn cap. Cost tuning edits this table, not code. */
export interface RoleSpec { id: RoleId; model: string; skills: string[]; craft: CraftPackId[]; verbs: string[]; maxTurns: number }

const OPUS = 'claude-opus-5-6';

/** Skills per spec §5.1. A scene's are `kitSkills(kit)` (hyperframes-animation included), added per job; the director's `explainer-producer` is `ad-promo` for a promo. */
export const ROLES: Record<RoleId, RoleSpec> = {
  director: { id: 'director', model: OPUS, skills: ['explainer-producer', 'faceless-explainer', 'unslop', 'lemo-opuscar'], craft: ['story-and-hook', 'director-explainer', 'director-promo'], verbs: [], maxTurns: 40 },
  rhythm: { id: 'rhythm', model: OPUS, skills: ['music-bed', 'hyperframes-audio', 'lemo-opuscar'], craft: ['pacing-and-edit', 'sound'], verbs: ['render-score', 'cuecheck'], maxTurns: 60 },
  designer: { id: 'designer', model: OPUS, skills: ['design-dna', 'hallmark', 'hyperframes-creative', 'unslop', 'hyperframes', 'lemo-opuscar'], craft: ['design-system', 'colour-and-texture'], verbs: ['check', 'snapshot'], maxTurns: 60 },
  scene: { id: 'scene', model: OPUS, skills: [], craft: ['motion', 'colour-and-texture'], verbs: ['check', 'snapshot', 'render-preview', 'probe', 'still', 'wordhooks', 'model3d'], maxTurns: 60 },
  editor: { id: 'editor', model: OPUS, skills: ['hyperframes', 'hyperframes-core', 'hyperframes-animation', 'caption-styling', 'titles', 'film-editor', 'retention-editor', 'pacing'], craft: ['pacing-and-edit', 'type-and-captions'], verbs: ['check', 'snapshot', 'render', 'probe', 'textholds', 'transitions'], maxTurns: 80 },
  sound: { id: 'sound', model: OPUS, skills: ['sound-designer', 'audio-ducking', 'hyperframes-audio', 'lemo-opuscar'], craft: ['sound'], verbs: ['render-sfx', 'soundcheck'], maxTurns: 60 },
  'final-check': { id: 'final-check', model: OPUS, skills: ['lemo-opuscar'], craft: ['qc-bar'], verbs: ['sheet', 'strip', 'measure'], maxTurns: 40 },
};
