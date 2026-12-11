import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Scenario } from './intake';
import { recipeFor, type CraftPackId, type CraftStage, type CriticId } from './production/recipes';

/**
 * Craft packs: the user's editing skills condensed into short rule sets (apps/server/craft/*.md), each
 * with provenance back to the skill files it came from. A stage appends `craftFor(stage, scenario)` to
 * its Claude prompt; which packs a stage carries is the recipe's choice. The packs live in the repo, not
 * on the device, so runs are reproducible and testable.
 */

export const CRAFT_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../craft');

export interface CraftPack { id: CraftPackId; sources: string[]; date: string; body: string }

let cache: CraftPack[] | null = null;

/** Parses one pack or rubric file: a small YAML-like frontmatter (id, sources list, date) then the markdown body. */
function parseCraftFile(file: string): { id: string; sources: string[]; date: string; body: string } {
  const raw = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
  const m = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(raw);
  if (!m) throw new Error(`Craft file ${path.basename(file)} has no frontmatter.`);
  const head = m[1]!;
  const id = /^id:\s*(.+)$/m.exec(head)?.[1]?.trim();
  if (!id) throw new Error(`Craft file ${path.basename(file)} has no id.`);
  return { id, sources: [...head.matchAll(/^\s+-\s+(.+)$/gm)].map((s) => s[1]!.trim()), date: /^date:\s*(.+)$/m.exec(head)?.[1]?.trim() ?? '', body: m[2]!.trim() };
}

export function loadCraftPacks(dir = CRAFT_DIR): CraftPack[] {
  if (dir === CRAFT_DIR && cache) return cache;
  const packs = fs.readdirSync(dir).filter((f) => f.endsWith('.md')).sort().map((f) => parseCraftFile(path.join(dir, f)) as CraftPack);
  if (dir === CRAFT_DIR) cache = packs;
  return packs;
}

/** A critic's rubric (craft/critics/<id>.md): condensed from one specialist skill, ending in the JSON verdict contract. */
export function criticRubric(id: CriticId): { id: CriticId; sources: string[]; body: string } {
  const r = parseCraftFile(path.join(CRAFT_DIR, 'critics', `${id}.md`));
  return { id, sources: r.sources, body: r.body };
}

/**
 * The craft rules a stage's prompt carries for this creation type; '' when the recipe names none. Once the
 * film's mode is known, only that mode's director pack is kept.
 */
export function craftFor(stage: CraftStage, scenario: Scenario, mode?: 'explainer' | 'promo'): string {
  const drop = mode === 'explainer' ? 'director-promo' : mode === 'promo' ? 'director-explainer' : null;
  const ids = (recipeFor(scenario)?.craft[stage] ?? []).filter((id) => id !== drop);
  if (!ids.length) return '';
  const byId = new Map(loadCraftPacks().map((p) => [p.id, p.body]));
  return ['CRAFT RULES (follow them; they come from the studio\'s editing playbook):', ...ids.map((id) => byId.get(id) ?? '')].filter(Boolean).join('\n\n');
}
