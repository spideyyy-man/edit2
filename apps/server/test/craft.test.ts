import { describe, expect, it } from 'vitest';
import { craftFor, criticRubric, loadCraftPacks } from '../src/ai/craft';
import { CRAFT_PACK_IDS, CRITIC_IDS, RECIPES } from '../src/ai/production/recipes';
import { loadLock, SHOT_KITS, STUDIO_BASE } from '../src/ai/skills';
import { shotPrompt, type ShotBrief } from '../src/ai/shotDirector';
import { blueprintPrompt } from '../src/ai/blueprint';
import { ProjectSettingsSchema } from '@cutroom/shared';

// Craft packs carry the user's editing skills into every Claude prompt, as short rule sets with
// provenance back to the skill files they were condensed from.

const SLOW = /slow reveals|Restraint over clutter|slow, purposeful|moves slowly|slow rate/;

describe('craft packs', () => {
  it('every pack has id, sources with hashes, date and a body under 3000 chars', () => {
    const packs = loadCraftPacks();
    expect(packs.map((p) => p.id).sort()).toEqual([...CRAFT_PACK_IDS].sort());
    for (const p of packs) {
      expect(p.sources.length, p.id).toBeGreaterThan(0);
      for (const s of p.sources) expect(s, p.id).toMatch(/ sha256:[0-9a-f]{12}$/);
      expect(p.date, p.id).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(p.body.length, p.id).toBeGreaterThan(200);
      expect(p.body.length, p.id).toBeLessThanOrEqual(3000);
    }
  });

  it('craftFor returns the recipe packs for a stage and empty for none', () => {
    const concept = craftFor('concept', 'idea_only');
    expect(concept).toContain('## Story and hook');
    expect(concept).toContain('## Motion');
    expect(craftFor('broll', 'video_plus_audio')).toContain('## B-roll');
    expect(craftFor('shot-review', 'video_only')).toBe('');
    expect(craftFor('concept', 'empty')).toBe('');
  });

  it('prompts carry the craft and no longer ask for slow restrained shots', () => {
    const brief: ShotBrief = { index: 0, total: 6, durationSec: 4, render: 'motion2d', visual: 'the Moon pulls the ocean into a bulge', concept: 'tides' };
    const shot = shotPrompt(brief, 1280, 720);
    expect(shot).toContain('## Motion');
    expect(shot).not.toMatch(SLOW);
    const caps = { tts: true, stills: '', music: true, render: true } as any;
    const bp = blueprintPrompt(ProjectSettingsSchema.parse({ targetDurationSec: 40, brief: 'why the ocean has two tides' }), caps, null, []);
    expect(bp).toContain('## Story and hook');
    expect(bp).not.toMatch(SLOW);
  });

  // The skill map (spec 2026-12-07 §5.3): packs and rubrics are condensed from the vendored library and
  // hash-checked against its lock, so a re-vendored skill flags the packs that must be rewritten.
  it('every pack and rubric source names a library file whose sha256 starts with the recorded hash', () => {
    const files = new Map<string, string>(loadLock().skills.flatMap((s) => Object.entries(s.files).map(([rel, h]) => [`${s.name}/${rel}`, h] as const)));
    const docs = [...loadCraftPacks(), ...CRITIC_IDS.map((id) => criticRubric(id))];
    const bad: string[] = [];
    for (const d of docs)
      for (const s of d.sources) {
        const m = /^(\S+) sha256:([0-9a-f]{12})$/.exec(s);
        const h = m ? files.get(m[1]!) : undefined;
        if (!m || !h || !h.startsWith(m[2]!)) bad.push(`${d.id}: ${s}`);
      }
    expect(bad).toEqual([]);
  });

  it('idea_only concept carries both directors and the design system; mode keeps one director', () => {
    const concept = craftFor('concept', 'idea_only');
    expect(concept).toContain('## Director: explainer');
    expect(concept).toContain('## Director: promo');
    expect(concept).toContain('## Design system');
    const explainer = craftFor('storyboard', 'idea_only', 'explainer');
    expect(explainer).toContain('## Director: explainer');
    expect(explainer).not.toContain('## Director: promo');
    const promo = craftFor('storyboard', 'idea_only', 'promo');
    expect(promo).toContain('## Director: promo');
    expect(promo).not.toContain('## Director: explainer');
  });

  it('every critic has a rubric under 2000 chars ending in the verdict contract, and idea_only gates two stages', () => {
    for (const id of CRITIC_IDS) {
      const r = criticRubric(id);
      expect(r.sources.length, id).toBeGreaterThan(0);
      expect(r.body.length, id).toBeLessThanOrEqual(2000);
      expect(r.body, id).toContain('"verdict"');
    }
    expect(RECIPES.idea_only.critics).toEqual({ concept: ['story'], storyboard: ['editor'] });
  });

  it('every shot kit names only vendored skills', () => {
    const names = new Set(loadLock().skills.map((s) => s.name));
    for (const [kit, skills] of Object.entries(SHOT_KITS))
      for (const s of [...STUDIO_BASE, ...skills]) expect(names.has(s), `${kit}: ${s}`).toBe(true);
  });
});
