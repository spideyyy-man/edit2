import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { LockEntry } from '../../scripts/vendor-skills';

/**
 * The vendored skill library (apps/server/skills, spec 2026-12-07 §5.1) and the shot kits drawn from it.
 * A studio job gets the base skills plus its kit's, copied whole into the job's .claude/skills/.
 */

export const SKILLS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../skills');

let lock: { version: 1; skills: LockEntry[] } | null = null;
export function loadLock(): { version: 1; skills: LockEntry[] } {
  return (lock ??= JSON.parse(fs.readFileSync(path.join(SKILLS_DIR, 'skills.lock.json'), 'utf8')));
}

export type ShotKit = 'base' | 'kinetic-type' | 'diagram' | 'data' | 'ui' | 'illustration';

/**
 * Every studio job gets the HyperFrames authoring skills. claude-motion's motion-design and review-loop are
 * written against Remotion (npm scripts, lib.ts helpers), so they reach the worker condensed in the motion
 * pack, not as skill folders. hyperframes-cli stays out: the worker runs only the helper's verbs, and that
 * skill routes to hosted rendering, publishing and feedback reports.
 */
export const STUDIO_BASE = ['hyperframes', 'hyperframes-core', 'hyperframes-animation', 'hyperframes-keyframes', 'motion-graphics'];

export const SHOT_KITS: Record<ShotKit, string[]> = {
  base: [],
  'kinetic-type': ['hyperframes-creative', 'titles'],
  diagram: ['diagram-design'],
  data: ['diagram-design', 'hallmark'],
  ui: ['magic-ui', 'ui-ux-pro-max'],
  illustration: ['hairline-create'],
};

export const SHOT_KIT_NAMES = Object.keys(SHOT_KITS) as ShotKit[];

export function kitSkills(kit: ShotKit): string[] {
  return [...STUDIO_BASE, ...SHOT_KITS[kit]];
}
