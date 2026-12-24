import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { testApp, session } from './helpers';
import type { App } from '../src/app';
import type { ClaudeController } from '../src/claude/controller';
import { Worker } from '../src/jobs';
import { buildHandlers } from '../src/processing';
import { buildProductionHandler } from '../src/ai/production/handler';
import {
  completeStage, createProductionRecord, decideStage, getStages, maybeAdvance, reviewStage, setStageMode,
  type ExecCtx, type ProductionRow, type StageDef, type StageRegistry,
} from '../src/ai/production/engine';
import { stageFeedback } from '../src/ai/production/stages';

// Approval levels (spec 2026-12-10 §3): each department stage has a mode — decide / review / trust — set from a
// preset at creation. concept and qc are the person's always. Fake stage outcomes; no Claude, no rendering.

let A: App;
let cleanup: () => Promise<void>;
let call: Awaited<ReturnType<typeof session>>['call'];
let userId: string;
beforeAll(async () => {
  const t = await testApp();
  A = t.A; cleanup = t.cleanup;
  ({ call, id: userId } = await session(A, 'levels@example.com'));
}, 120_000);
afterAll(() => cleanup());

// analyze (technical) -> concept (film) -> script, storyboard, visuals (departments) -> compose (technical) -> qc (film)
const gate = (key: string): boolean => !['analyze', 'compose'].includes(key);
const KEYS = ['analyze', 'concept', 'script', 'storyboard', 'visuals', 'compose', 'qc'];
const PLAN: StageDef[] = KEYS.map((key, i) => ({
  key, title: key[0]!.toUpperCase() + key.slice(1), kind: gate(key) ? 'creative' : 'technical', requiresApproval: gate(key),
  applies: true, dependsOn: i ? [KEYS[i - 1]!] : [],
}));

async function make(preset?: 'approval' | 'balanced' | 'autonomous'): Promise<ProductionRow> {
  const r = await call('POST', '/api/projects', { name: 'Levels', settings: {} });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return createProductionRecord(A.ctx, {
    projectId: r.body.id, title: 'T', scenario: 'idea_only', config: {}, inputs: {}, userId: null, stages: PLAN,
    ...(preset ? { approvalPreset: preset } : {}),
  });
}
const stageMap = async (p: ProductionRow) => new Map((await getStages(A.ctx, p.id)).map((s) => [s.stage_key, s]));
const status = async (p: ProductionRow, key: string) => (await stageMap(p)).get(key)!.status;
const finish = async (p: ProductionRow, key: string) => {
  const s = (await stageMap(p)).get(key)!;
  expect(s.status).toBe('PROCESSING');
  await completeStage(A.ctx, A.providers, s.id, { outputs: { made: key }, reasoning: '' });
};
const events = async (p: ProductionRow) =>
  (await A.ctx.db.query<{ message: string }>('SELECT message FROM production_events WHERE production_id=$1 ORDER BY id', [p.id])).map((e) => e.message);

/** Runs analyze and concept (approving concept) so `script` is the stage in flight. */
async function toScript(p: ProductionRow) {
  await maybeAdvance(A.ctx, A.providers, p);
  await finish(p, 'analyze');
  await finish(p, 'concept');
  expect(await status(p, 'concept')).toBe('AWAITING_APPROVAL');
  await decideStage(A.ctx, A.providers, p.id, 'concept', 'approved', undefined, null);
  expect(await status(p, 'script')).toBe('PROCESSING');
}

describe('presets set each stage mode at creation', () => {
  const modes = async (p: ProductionRow) => Object.fromEntries([...(await stageMap(p))].map(([k, s]) => [k, s.approval_mode]));

  it('approval (the server default) makes every gate a decide', async () => {
    const p = await make();
    expect(p.approval_preset).toBe('approval');
    expect(await modes(p)).toEqual({ analyze: null, concept: 'decide', script: 'decide', storyboard: 'decide', visuals: 'decide', compose: null, qc: 'decide' });
  });

  it('balanced keeps the storyboard a decide and shows the rest', async () => {
    const p = await make('balanced');
    expect(p.approval_preset).toBe('balanced');
    expect(await modes(p)).toEqual({ analyze: null, concept: 'decide', script: 'review', storyboard: 'decide', visuals: 'review', compose: null, qc: 'decide' });
  });

  it('autonomous trusts every department but never the film-level stages', async () => {
    const p = await make('autonomous');
    expect(p.approval_preset).toBe('autonomous');
    expect(await modes(p)).toEqual({ analyze: null, concept: 'decide', script: 'trust', storyboard: 'trust', visuals: 'trust', compose: null, qc: 'decide' });
  });
});

describe('completeStage by mode', () => {
  it('decide waits for the person', async () => {
    const p = await make('approval');
    await toScript(p);
    await finish(p, 'script');
    const s = (await stageMap(p)).get('script')!;
    expect(s.status).toBe('AWAITING_APPROVAL');
    expect(s.needs_review).toBe(false);
    expect(await status(p, 'storyboard')).toBe('NOT_STARTED');
  });

  it('review approves, flags the stage and lets the chain continue', async () => {
    const p = await make('balanced');
    await toScript(p);
    await finish(p, 'script');
    const s = (await stageMap(p)).get('script')!;
    expect(s.status).toBe('APPROVED');
    expect(s.needs_review).toBe(true);
    expect(await status(p, 'storyboard')).toBe('PROCESSING');
    expect(await events(p)).toContain('Stage "Script" approved, flagged for your review (Show me).');
    // No approval row: nobody approved it.
    expect(await A.ctx.db.query('SELECT 1 FROM production_approvals WHERE stage_id=$1', [s.id])).toEqual([]);
  });

  it('trust approves without a flag and lets the chain continue', async () => {
    const p = await make('autonomous');
    await toScript(p);
    await finish(p, 'script');
    const s = (await stageMap(p)).get('script')!;
    expect(s.status).toBe('APPROVED');
    expect(s.needs_review).toBe(false);
    expect(await status(p, 'storyboard')).toBe('PROCESSING');
    expect(await events(p)).toContain('Stage "Script" approved automatically (Trust).');
  });

  it('critics still run on a trusted department', async () => {
    const p = await make('autonomous');
    await toScript(p);
    await finish(p, 'script');
    // storyboard has an editor critic in the idea_only recipe; it asks for one fix.
    const prompts: string[] = [];
    const ctl = {
      runJson: async (q: string) => { prompts.push(q); return { data: { verdict: 'revise', issues: [{ severity: 'must', note: 'cut the second shot' }] }, result: { ok: true, text: '{}', isError: false, model: 'fake', costUsd: 0, durationMs: 1, notes: [] } }; },
    } as unknown as ClaudeController;
    let runs = 0;
    const reg: StageRegistry = { storyboard: async () => ({ outputs: { scenes: [], v: ++runs }, reasoning: '' }) };
    // Earlier tests left stage jobs queued; only this production's storyboard job should run.
    await A.ctx.db.query(`UPDATE jobs SET status='cancelled' WHERE status='queued' AND id <> $1`, [(await stageMap(p)).get('storyboard')!.job_id]);
    const w = new Worker(A.ctx, buildHandlers(A.providers, { production_stage: buildProductionHandler({ ...A.providers, claude: ctl }, reg) }), 1);
    await w.drain();
    const sb = (await stageMap(p)).get('storyboard')!;
    expect(prompts.length).toBe(1);
    expect(runs).toBe(2);
    expect(sb.status).toBe('APPROVED');
    expect((sb.outputs as any).critique).toMatchObject({ verdict: 'revise', revised: true });
  });
});

describe('switching a mode while it runs', () => {
  it('trust releases an awaiting stage as the person approving it, and the chain advances', async () => {
    const p = await make('approval');
    await toScript(p);
    await finish(p, 'script');
    expect(await status(p, 'script')).toBe('AWAITING_APPROVAL');

    const res = await setStageMode(A.ctx, A.providers, p.id, 'script', 'trust', userId);
    expect(res).toEqual({ ok: true });
    const m = await stageMap(p);
    expect(m.get('script')).toMatchObject({ status: 'APPROVED', approval_mode: 'trust', needs_review: false });
    expect(m.get('storyboard')!.status).toBe('PROCESSING');
    const rows = await A.ctx.db.query<{ decision: string; user_id: string }>('SELECT decision, user_id FROM production_approvals WHERE stage_id=$1', [m.get('script')!.id]);
    expect(rows).toEqual([{ decision: 'approved', user_id: userId }]);
    expect((await events(p)).some((e) => /mode.*script.*decide.*trust/i.test(e))).toBe(true);
  });

  it('review releases an awaiting stage and flags it', async () => {
    const p = await make('approval');
    await toScript(p);
    await finish(p, 'script');
    expect(await setStageMode(A.ctx, A.providers, p.id, 'script', 'review', userId)).toEqual({ ok: true });
    expect((await stageMap(p)).get('script')).toMatchObject({ status: 'APPROVED', approval_mode: 'review', needs_review: true });
  });

  it('applies the next time a running stage completes', async () => {
    const p = await make('approval');
    await toScript(p);
    expect(await setStageMode(A.ctx, A.providers, p.id, 'script', 'trust', userId)).toEqual({ ok: true });
    expect(await status(p, 'script')).toBe('PROCESSING');
    await finish(p, 'script');
    expect(await status(p, 'script')).toBe('APPROVED');
  });

  it('refuses the locked film-level stages and technical stages', async () => {
    const p = await make('approval');
    for (const key of ['concept', 'qc', 'analyze', 'nope']) {
      const res = await setStageMode(A.ctx, A.providers, p.id, key, 'trust', userId);
      expect(res.ok, key).toBe(false);
    }
    const m = await stageMap(p);
    expect(m.get('concept')!.approval_mode).toBe('decide');
    expect(m.get('analyze')!.approval_mode).toBeNull();
  });
});

describe('reviewing a Show me stage', () => {
  /** balanced, with `script` flagged and `storyboard` in flight. */
  async function flagged() {
    const p = await make('balanced');
    await toScript(p);
    await finish(p, 'script');
    return p;
  }

  it('"ok" clears the flag and leaves the work alone', async () => {
    const p = await flagged();
    expect(await reviewStage(A.ctx, A.providers, p.id, 'script', 'ok', undefined, userId)).toEqual({ ok: true });
    const m = await stageMap(p);
    expect(m.get('script')).toMatchObject({ status: 'APPROVED', needs_review: false });
    expect(m.get('storyboard')!.status).toBe('PROCESSING');
    expect((await events(p)).some((e) => /script.*(looks good|reviewed)/i.test(e))).toBe(true);
    // Not flagged any more.
    expect((await reviewStage(A.ctx, A.providers, p.id, 'script', 'ok', undefined, userId)).ok).toBe(false);
  });

  it('"changes" records the feedback, re-runs the stage and invalidates what depends on it', async () => {
    const p = await flagged();
    await finish(p, 'storyboard'); // AWAITING_APPROVAL (decide), nothing running
    const res = await reviewStage(A.ctx, A.providers, p.id, 'script', 'changes', 'make the opening punchier', userId);
    expect(res).toEqual({ ok: true });
    const m = await stageMap(p);
    expect(m.get('script')).toMatchObject({ status: 'PROCESSING', version: 2, needs_review: false });
    expect(m.get('storyboard')).toMatchObject({ status: 'NOT_STARTED', stale: true });
    const rows = await A.ctx.db.query<{ decision: string; feedback: string; user_id: string }>(
      'SELECT decision, feedback, user_id FROM production_approvals WHERE stage_id=$1', [m.get('script')!.id]);
    expect(rows).toEqual([{ decision: 'changes', feedback: 'make the opening punchier', user_id: userId }]);
    // The stage executor's own feedback lookup sees it.
    const seen = await stageFeedback({ ctx: A.ctx, stage: m.get('script')! } as unknown as ExecCtx);
    expect(seen).toEqual(['make the opening punchier']);
  });

  it('"changes" also reaches a stage approved earlier (a client\'s comments on the finished film)', async () => {
    const p = await flagged();
    await finish(p, 'storyboard');
    await reviewStage(A.ctx, A.providers, p.id, 'script', 'ok', undefined, userId);
    expect(await reviewStage(A.ctx, A.providers, p.id, 'script', 'changes', 'Dana: shorter intro', userId)).toEqual({ ok: true });
    expect((await stageMap(p)).get('script')).toMatchObject({ status: 'PROCESSING', version: 2 });
  });

  it('a request on an approved version keeps the ones that led to it, but not those before a fresh start', async () => {
    const p = await flagged();
    const id = (await stageMap(p)).get('script')!.id;
    const add = (decision: string, feedback: string | null, v: number) => A.ctx.db.query(
      `INSERT INTO production_approvals(stage_id, decision, feedback, stage_version, created_at) VALUES ($1,$2,$3,$4, now() + ($5 || ' seconds')::interval)`, [id, decision, feedback, v, String(++n)]);
    let n = 0;
    const seen = () => stageFeedback({ ctx: A.ctx, stage: { id } } as unknown as ExecCtx);
    await add('changes', 'old', 1); await add('approved', null, 2);
    expect(await seen()).toEqual([]);
    await add('approved', null, 3); // version 3 was a fresh start: nobody asked for it on version 2
    await add('changes', 'A', 3); await add('approved', null, 4); await add('changes', 'B', 4);
    expect(await seen()).toEqual(['A', 'B']);
  });

  it('"changes" is refused, and not recorded, on a paused or cancelled production', async () => {
    const p = await flagged();
    await finish(p, 'storyboard');
    for (const status of ['paused', 'cancelled']) {
      await A.ctx.db.query('UPDATE productions SET status=$2 WHERE id=$1', [p.id, status]);
      expect((await reviewStage(A.ctx, A.providers, p.id, 'script', 'changes', 'tighter', userId)).ok).toBe(false);
    }
    expect(await A.ctx.db.query('SELECT 1 FROM production_approvals WHERE stage_id=$1', [(await stageMap(p)).get('script')!.id])).toEqual([]);
  });

  it('"changes" needs feedback, and is refused while a later stage runs', async () => {
    const p = await flagged();
    expect((await reviewStage(A.ctx, A.providers, p.id, 'script', 'changes', '  ', userId)).ok).toBe(false);
    expect((await reviewStage(A.ctx, A.providers, p.id, 'concept', 'changes', 'x', userId)).ok).toBe(false); // the storyboard, built on it, is running
    expect((await stageMap(p)).get('script')!.needs_review).toBe(true);
  });

  it('is refused while a dependent stage is running, naming it', async () => {
    const p = await flagged(); // storyboard is PROCESSING
    const res = await reviewStage(A.ctx, A.providers, p.id, 'script', 'changes', 'tighter', userId);
    expect(res.ok).toBe(false);
    expect(res.reason).toContain('Storyboard');
    const m = await stageMap(p);
    expect(m.get('script')).toMatchObject({ status: 'APPROVED', needs_review: true, version: 1 });
    expect(m.get('storyboard')!.status).toBe('PROCESSING');
  });
});

describe('routes', () => {
  it('rejects an unknown preset and accepts a valid one on create', async () => {
    const bad = await call('POST', '/api/productions', { name: 'X', idea: 'a short film about tides', scenario: 'idea_only', approvalPreset: 'yolo' });
    expect(bad.status).toBe(400);
    const ok = await call('POST', '/api/productions', { name: 'X', idea: 'a short film about tides', scenario: 'idea_only', approvalPreset: 'balanced' });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.approval_preset).toBe('balanced');
    const dflt = await call('POST', '/api/productions', { name: 'Y', idea: 'a short film about tides', scenario: 'idea_only' });
    expect(dflt.body.approval_preset).toBe('approval');
  });

  it('mode and review routes return the production view with the new fields', async () => {
    const p = await make('balanced');
    await toScript(p);
    await finish(p, 'script'); // flagged
    const base = `/api/productions/${p.id}/stages`;

    let v = await call('GET', `/api/productions/${p.id}`);
    expect(v.body.production.approval_preset).toBe('balanced');
    expect(v.body.reviewCount).toBe(1);
    const by = (b: any, k: string) => b.stages.find((s: any) => s.stage_key === k);
    expect(by(v.body, 'script')).toMatchObject({ approval_mode: 'review', needs_review: true, mode_locked: false });
    expect(by(v.body, 'concept')).toMatchObject({ approval_mode: 'decide', mode_locked: true });
    expect(by(v.body, 'analyze')).toMatchObject({ approval_mode: null, mode_locked: false });

    expect((await call('POST', `${base}/concept/mode`, { mode: 'trust' })).status).toBe(409);
    expect((await call('POST', `${base}/analyze/mode`, { mode: 'trust' })).status).toBe(409);
    expect((await call('POST', `${base}/visuals/mode`, { mode: 'sometimes' })).status).toBe(400);
    v = await call('POST', `${base}/visuals/mode`, { mode: 'trust' });
    expect(v.status, JSON.stringify(v.body)).toBe(200);
    expect(by(v.body, 'visuals').approval_mode).toBe('trust');

    expect((await call('POST', `${base}/script/review`, { decision: 'changes' })).status).toBe(400); // feedback required
    expect((await call('POST', `${base}/script/review`, { decision: 'changes', feedback: 'again' })).status).toBe(409); // storyboard running
    v = await call('POST', `${base}/script/review`, { decision: 'ok' });
    expect(v.status, JSON.stringify(v.body)).toBe(200);
    expect(v.body.reviewCount).toBe(0);
    expect((await call('POST', `${base}/script/review`, { decision: 'ok' })).status).toBe(409); // no longer flagged
  });
});
