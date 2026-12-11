import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { testApp, session } from './helpers';
import type { App } from '../src/app';
import type { ClaudeController } from '../src/claude/controller';
import { Worker } from '../src/jobs';
import { buildHandlers } from '../src/processing';
import { buildProductionHandler } from '../src/ai/production/handler';
import { createProductionRecord, getStages, maybeAdvance, type StageDef, type StageRegistry } from '../src/ai/production/engine';
import { stageFeedback } from '../src/ai/production/stages';
import { summarizeForCritic } from '../src/ai/critique';

// Specialist critics at approval gates (spec 2026-12-07 §5.5): a stage the recipe names critics for is
// reviewed before it waits for the person, and a "must" issue buys exactly one automatic revision.

let A: App;
let cleanup: () => Promise<void>;
let call: Awaited<ReturnType<typeof session>>['call'];
beforeAll(async () => {
  const t = await testApp();
  A = t.A; cleanup = t.cleanup;
  ({ call } = await session(A, 'critics@example.com'));
}, 120_000);
afterAll(() => cleanup());

const ok = { ok: true, text: '{}', isError: false, model: 'fake', costUsd: 0.01, durationMs: 1, notes: [] as string[] };
/** A fake Claude whose runJson answers every critic prompt with `answer` (or throws it). */
function critic(answer: unknown | Error) {
  const prompts: string[] = [];
  const ctl = {
    runJson: async (p: string) => { prompts.push(p); if (answer instanceof Error) throw answer; return { data: answer, result: ok }; },
    run: async () => ok,
  } as unknown as ClaudeController;
  return { ctl, prompts };
}
const MUST = { verdict: 'revise', issues: [{ severity: 'should', note: 'tighten the ending' }, { severity: 'must', note: 'open on the tide, not a title card' }] };

async function runOne(stageKey: string, reg: StageRegistry, ctl: ClaudeController) {
  const r = await call('POST', '/api/projects', { name: 'Critics', settings: { brief: 'why the ocean has two tides' } });
  const plan: StageDef[] = [{ key: stageKey, title: stageKey, kind: 'creative', requiresApproval: true, applies: true, dependsOn: [] }];
  const prod = await createProductionRecord(A.ctx, { projectId: r.body.id, title: 'T', scenario: 'idea_only', config: {}, inputs: {}, userId: null, stages: plan });
  const w = new Worker(A.ctx, buildHandlers(A.providers, { production_stage: buildProductionHandler({ ...A.providers, claude: ctl }, reg) }), 1);
  await maybeAdvance(A.ctx, A.providers, prod);
  await w.drain();
  const [stage] = (await getStages(A.ctx, prod.id)).filter((s) => s.stage_key === stageKey);
  return { prod, stage: { ...stage!, outputs: (stage!.outputs ?? {}) as Record<string, any> } };
}

describe('critics at approval gates', () => {
  it('a must issue triggers exactly one re-run with the reviewer notes as feedback', async () => {
    const seen: string[][] = [];
    const reg: StageRegistry = { concept: async (ec) => { seen.push(await stageFeedback(ec)); return { outputs: { concept: `v${seen.length}`, scenes: [] }, reasoning: '' }; } };
    const c = critic(MUST);
    const { stage } = await runOne('concept', reg, c.ctl);
    expect(seen.length).toBe(2);
    expect(seen[0]).toEqual([]);
    expect(seen[1]!.join('\n')).toContain('Reviewer notes (story): open on the tide, not a title card');
    expect(c.prompts.length).toBe(1); // the critics do not re-review the revision
    expect(c.prompts[0]).toContain('why the ocean has two tides');
    expect(stage.status).toBe('AWAITING_APPROVAL');
    expect(stage.outputs.concept).toBe('v2');
    expect(stage.outputs.critique).toMatchObject({ critics: ['story'], verdict: 'revise', revised: true, skipped: [] });
    expect(stage.outputs.critique.issues[0]).toEqual({ critic: 'story', severity: 'must', note: 'open on the tide, not a title card' });
    const rows = await A.ctx.db.query<{ decision: string; user_id: string | null }>('SELECT decision, user_id FROM production_approvals WHERE stage_id=$1', [stage.id]);
    expect(rows).toEqual([{ decision: 'changes', user_id: null }]);
  });

  it('a critic that errors is skipped and the stage still awaits approval with its first output', async () => {
    let runs = 0;
    const reg: StageRegistry = { concept: async () => ({ outputs: { concept: `v${++runs}` }, reasoning: '' }) };
    const { prod, stage } = await runOne('concept', reg, critic(new Error('usage limit reached')).ctl);
    expect(runs).toBe(1);
    expect(stage.status).toBe('AWAITING_APPROVAL');
    expect(stage.outputs.concept).toBe('v1');
    expect(stage.outputs.critique).toMatchObject({ verdict: 'pass', revised: false, skipped: ['story'], issues: [] });
    const ev = await A.ctx.db.query<{ message: string }>('SELECT message FROM production_events WHERE production_id=$1', [prod.id]);
    expect(ev.map((e) => e.message).join('\n')).toMatch(/story critic skipped/i);
  });

  it('a critic reply of the wrong shape is skipped', async () => {
    const reg: StageRegistry = { concept: async () => ({ outputs: { concept: 'v1' }, reasoning: '' }) };
    const { stage } = await runOne('concept', reg, critic({ concept: 'not a verdict' }).ctl);
    expect(stage.outputs.critique).toMatchObject({ verdict: 'pass', skipped: ['story'] });
  });

  it('a re-run that throws keeps the first output', async () => {
    let runs = 0;
    const reg: StageRegistry = { concept: async () => { if (++runs > 1) throw new Error('Claude usage limit'); return { outputs: { concept: 'v1' }, reasoning: 'first' }; } };
    const { stage } = await runOne('concept', reg, critic(MUST).ctl);
    expect(runs).toBe(2);
    expect(stage.status).toBe('AWAITING_APPROVAL');
    expect(stage.outputs.concept).toBe('v1');
    expect(stage.outputs.critique).toMatchObject({ verdict: 'revise', revised: false });
  });

  it('no critic runs for a stage the recipe does not name', async () => {
    const c = critic(MUST);
    const { stage } = await runOne('script', { script: async () => ({ outputs: { scenes: [] }, reasoning: '' }) }, c.ctl);
    expect(c.prompts.length).toBe(0);
    expect(stage.status).toBe('AWAITING_APPROVAL');
    expect(stage.outputs.critique).toBeUndefined();
  });

  it('summarizeForCritic keeps what the critic judges and stays under 6000 characters', () => {
    const scenes = Array.from({ length: 60 }, (_, i) => ({ index: i, purpose: 'mechanism', narration: `Line ${i} about the Moon pulling the sea. `.repeat(3), durationSec: 4, render: 'motion2d', visual: 'the bulge follows the Moon', transition: 'cut' }));
    const concept = summarizeForCritic('concept', { mode: 'explainer', analysis: { message: 'two bulges, two tides' }, direction: { preset: 'cobalt-grid' }, scenes }, 'why two tides');
    expect(concept.length).toBeLessThanOrEqual(6000);
    for (const t of ['why two tides', 'explainer', 'two bulges, two tides', 'cobalt-grid', 'Line 0 about', 'mechanism']) expect(concept).toContain(t);
    const board = summarizeForCritic('storyboard', { scenes: scenes.slice(0, 3) }, 'why two tides');
    for (const t of ['Line 2 about', 'the bulge follows the Moon', 'cut', '4']) expect(board).toContain(t);
  });
});
