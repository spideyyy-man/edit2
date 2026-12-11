import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ProjectSettingsSchema } from '@cutroom/shared';
import { testApp, session } from './helpers';
import type { App } from '../src/app';
import type { ClaudeController } from '../src/claude/controller';
import { briefBlock, proposeConcept, reviseScenes } from '../src/ai/creative';
import { createProductionRecord, decideStage, enqueueStage, getStages } from '../src/ai/production/engine';

// Phase 3 (creative intelligence): every brief field reaches the creative prompts, and a person's
// change request on the concept, script or storyboard actually changes the result (it used to be
// ignored for script/storyboard, which were plain copies of the concept).

/** Fake local Claude that records each prompt and answers with whatever `reply` returns. */
function recorder(reply: (prompt: string) => unknown) {
  const prompts: string[] = [];
  const ok = { ok: true, text: '', isError: false, model: 'fake', costUsd: 0, durationMs: 1, notes: [] as string[] };
  const ctl = { runJson: async (p: string) => { prompts.push(p); return { data: reply(p), result: ok }; }, run: async () => ok } as unknown as ClaudeController;
  return { ctl, prompts };
}

const SCENES = [
  { index: 0, durationSec: 3, visual: 'slow pan over beans', narration: 'Every bean has a story.', onScreenText: 'Origins' },
  { index: 1, durationSec: 3, visual: 'roaster at work', narration: 'We roast in small batches.', onScreenText: 'Small batch' },
];
const CONCEPT = { concept: 'Craft coffee', narrative: 'From farm to cup', toneAndStyle: 'warm, premium', needsVoiceover: true, musicDirection: 'soft', scenes: SCENES };

describe('the brief reaches the creative prompts', () => {
  it('briefBlock carries goal, audience, must-include, avoid, references and brand', () => {
    const s = ProjectSettingsSchema.parse({ objective: 'Sell the new roast', audience: 'home baristas', mustInclude: 'the logo', avoid: 'stock smiles', reference: 'calm Kinfolk films', brief: 'A 20s reel' });
    const b = briefBlock(s, { name: 'Ridge Coffee', colors: ['#3b2416'], disliked: ['fast whip pans'] });
    for (const t of ['Sell the new roast', 'home baristas', 'the logo', 'stock smiles', 'calm Kinfolk films', 'A 20s reel', 'Ridge Coffee', '#3b2416', 'fast whip pans']) expect(b).toContain(t);
  });

  it('proposeConcept sends every earlier change request, oldest first', async () => {
    const r = recorder(() => CONCEPT);
    const res = await proposeConcept(r.ctl, { scenario: 'idea_only', settings: ProjectSettingsSchema.parse({ objective: 'Sell the new roast' }), feedback: ['too slow', 'more premium'] });
    expect(res.ok).toBe(true);
    expect(r.prompts[0]).toContain('Sell the new roast');
    expect(r.prompts[0]).toMatch(/1\. too slow[\s\S]*2\. more premium/);
  });

  it("a storyboard revision carries only the director of the concept's mode", async () => {
    const r = recorder(() => ({ scenes: SCENES }));
    await reviseScenes(r.ctl, { settings: ProjectSettingsSchema.parse({}), concept: { ...CONCEPT, mode: 'promo' }, scenes: SCENES,
      feedback: ['tighter'], focus: 'storyboard', scenario: 'idea_only' });
    expect(r.prompts[0]).toContain('## Director: promo');
    expect(r.prompts[0]).not.toContain('## Director: explainer');
  });
});

describe('change requests change the script and storyboard', () => {
  let A: App; let cleanup: () => Promise<void>; let userId: string;
  beforeAll(async () => { const t = await testApp(); A = t.A; cleanup = t.cleanup; userId = (await session(A, 'creative@example.com')).id; }, 120_000);
  afterAll(() => cleanup());

  async function production(keys: string[]) {
    const [ws] = await A.ctx.db.query<{ id: string }>('SELECT id FROM workspaces LIMIT 1');
    const [p] = await A.ctx.db.query<{ id: string }>(`INSERT INTO projects(workspace_id, name, settings) VALUES ($1,'p',$2) RETURNING id`, [ws!.id, JSON.stringify({ objective: 'Sell the new roast' })]);
    const prod = await createProductionRecord(A.ctx, {
      projectId: p!.id, title: 'x', scenario: 'idea_only', config: {}, inputs: {}, userId,
      stages: keys.map((key, i) => ({ key, title: key, kind: 'creative' as const, requiresApproval: true, applies: true, dependsOn: i ? [keys[i - 1]!] : [] })),
    });
    return prod;
  }
  const stage = async (id: string, key: string) => (await getStages(A.ctx, id)).find((s) => s.stage_key === key)!;
  const approve = (id: string, key: string) => decideStage(A.ctx, A.providers, id, key, 'approved', undefined, userId);

  it('storyboard feedback re-runs the stage automatically and the revision is applied', async () => {
    const r = recorder((p) => p.includes('You are revising the storyboard')
      ? { scenes: [{ ...SCENES[0], visual: 'macro shot of steam rising', onScreenText: 'Fresh' }, SCENES[1]] }
      : CONCEPT);
    A.providers.claude = r.ctl;
    const prod = await production(['concept', 'storyboard']);
    await enqueueStage(A.ctx, prod, 'concept'); await A.worker!.drain(60_000);
    await approve(prod.id, 'concept'); await A.worker!.drain(60_000);
    expect((await stage(prod.id, 'storyboard')).outputs!.scenes[0].visual).toBe('slow pan over beans'); // first version follows the concept
    expect((await decideStage(A.ctx, A.providers, prod.id, 'storyboard', 'changes', 'open on something more sensory', userId)).ok).toBe(true);
    await A.worker!.drain(60_000); // the change request re-ran the stage — no manual re-run needed
    const sb = await stage(prod.id, 'storyboard');
    expect(sb.status).toBe('AWAITING_APPROVAL');
    expect(sb.version).toBe(2);
    expect(sb.outputs!.scenes[0].visual).toBe('macro shot of steam rising');
    // The revision prompt, not the last one: the editor critic reviews every storyboard run after it.
    const revision = r.prompts.filter((p) => p.includes('You are revising the storyboard')).at(-1);
    expect(revision).toContain('open on something more sensory');
    expect(revision).toContain('Sell the new roast'); // the brief travels with the revision
  });

  it('script feedback changes the narration, and the storyboard follows the revised script', async () => {
    const r = recorder((p) => p.includes('You are revising the script')
      ? { scenes: [{ ...SCENES[0], narration: 'Grown at 1,800 metres.' }, SCENES[1]] }
      : CONCEPT);
    A.providers.claude = r.ctl;
    const prod = await production(['concept', 'script', 'storyboard']);
    await enqueueStage(A.ctx, prod, 'concept'); await A.worker!.drain(60_000);
    await approve(prod.id, 'concept'); await A.worker!.drain(60_000);
    await decideStage(A.ctx, A.providers, prod.id, 'script', 'changes', 'lead with altitude', userId); await A.worker!.drain(60_000);
    const sc = await stage(prod.id, 'script');
    expect(sc.outputs!.fullScript).toContain('Grown at 1,800 metres.');
    await approve(prod.id, 'script'); await A.worker!.drain(60_000);
    expect((await stage(prod.id, 'storyboard')).outputs!.scenes[0].narration).toBe('Grown at 1,800 metres.');
  });

  it('feedback that cannot be applied fails the stage honestly instead of silently repeating it', async () => {
    A.providers.claude = recorder(() => CONCEPT).ctl;
    const prod = await production(['concept', 'storyboard']);
    await enqueueStage(A.ctx, prod, 'concept'); await A.worker!.drain(60_000);
    await approve(prod.id, 'concept'); await A.worker!.drain(60_000);
    A.providers.claude = null; // Claude went away
    await decideStage(A.ctx, A.providers, prod.id, 'storyboard', 'changes', 'shorter', userId); await A.worker!.drain(60_000);
    const sb = await stage(prod.id, 'storyboard');
    expect(sb.status).toBe('FAILED');
    expect(sb.error).toMatch(/Claude/);
  });
});

