import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { testApp, session } from './helpers';
import type { App } from '../src/app';
import { Worker } from '../src/jobs';
import { buildHandlers } from '../src/processing';
import { buildProductionHandler, buildProductionResumeHandler } from '../src/ai/production/handler';
import { createProductionRecord, getProduction, getStages, maybeAdvance, type StageDef, type StageRegistry } from '../src/ai/production/engine';

// Memory gate (spec 2026-12-10 §3b): heavy stages wait for free RAM, with a bounded backoff, and a production
// whose worker died mid-stage carries on after a restart.

let A: App;
let cleanup: () => Promise<void>;
let call: Awaited<ReturnType<typeof session>>['call'];
beforeAll(async () => {
  const t = await testApp({ stageMinFreeMb: 1200 });
  A = t.A; cleanup = t.cleanup;
  ({ call } = await session(A, 'memory-owner@example.com'));
}, 120_000);
afterAll(() => cleanup());

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const stage = (key: string, dependsOn: string[] = []): StageDef => ({ key, title: key, kind: 'technical', requiresApproval: false, applies: true, dependsOn });
const MB = 1024 * 1024;
let freeMb = 5000;

async function newProduction(plan: StageDef[], config: Record<string, unknown> = {}) {
  const r = await call('POST', '/api/projects', { name: 'Memory', settings: { brief: 'why the ocean has two tides' } });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return createProductionRecord(A.ctx, { projectId: r.body.id, title: 'T', scenario: 'idea_only', config, inputs: {}, userId: null, stages: plan });
}

function workerFor(reg: StageRegistry) {
  return new Worker(A.ctx, buildHandlers(A.providers, {
    production_stage: buildProductionHandler(A.providers, reg, () => freeMb * MB),
    production_resume: buildProductionResumeHandler(A.providers),
  }), 1);
}

async function settle(w: Worker) {
  for (let i = 0; i < 150; i++) {
    await w.tick();
    const [{ n }] = await A.ctx.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM jobs WHERE status='running' OR (status='queued' AND run_after <= now())`) as [{ n: number }];
    if (n === 0) return;
    await sleep(100);
  }
  throw new Error('jobs did not settle');
}

const resumeJobs = (pid: string) =>
  A.ctx.db.query<{ id: string; status: string; run_after: Date }>(`SELECT id, status, run_after FROM jobs WHERE type='production_resume' AND payload->>'productionId'=$1 ORDER BY created_at`, [pid]);
/** Brings the waiting resume job due now, as if its backoff had passed. */
const dueNow = (pid: string) => A.ctx.db.query(`UPDATE jobs SET run_after=now() WHERE type='production_resume' AND status='queued' AND payload->>'productionId'=$1`, [pid]);
const pauses = async (pid: string) => (await getProduction(A.ctx, pid))!.memory_pauses;

describe('the memory gate', () => {
  it('pauses a heavy stage below the floor, with the reason and a delayed resume job', async () => {
    freeMb = 300;
    let ran = 0;
    const reg: StageRegistry = { compose: async () => { ran++; return { outputs: {}, reasoning: '' }; } };
    const prod = await newProduction([stage('compose')]);
    const w = workerFor(reg);
    const before = Date.now();
    await maybeAdvance(A.ctx, A.providers, prod);
    await settle(w);

    expect(ran).toBe(0);
    const p = (await getProduction(A.ctx, prod.id))!;
    expect(p).toMatchObject({ status: 'paused', memory_pauses: 1, pause_reason: 'Waiting for free memory: 300 MB free, compose needs 1200 MB. Close other apps, or press Resume now.' });
    const [s] = await getStages(A.ctx, prod.id);
    expect(s).toMatchObject({ status: 'NOT_STARTED', paused_run: false, error: null });
    const jobs = await resumeJobs(prod.id);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.status).toBe('queued');
    expect(jobs[0]!.run_after.getTime()).toBeGreaterThanOrEqual(before + 2 * 60_000 - 1000);
    expect(jobs[0]!.run_after.getTime()).toBeLessThanOrEqual(Date.now() + 2 * 60_000);
  }, 60_000);

  it('does not hold an export the cloud will render, only one this computer will', async () => {
    freeMb = 300;
    let ran = 0;
    const reg: StageRegistry = { export: async () => { ran++; return { outputs: {}, reasoning: '' }; } };
    for (const [renderIn, status, runs] of [['local', 'paused', 0], ['cloud', 'completed', 1]] as const) {
      const prod = await newProduction([stage('export')]);
      expect((await call('PATCH', `/api/projects/${prod.project_id}`, { settings: { renderIn } })).status).toBe(200);
      await maybeAdvance(A.ctx, A.providers, prod);
      await settle(workerFor(reg));
      expect((await getProduction(A.ctx, prod.id))!.status, renderIn).toBe(status);
      expect(ran).toBe(runs);
    }
  }, 60_000);

  it('does not gate a light stage', async () => {
    freeMb = 300;
    const reg: StageRegistry = { script: async () => ({ outputs: { lines: [] }, reasoning: '' }) };
    const prod = await newProduction([stage('script')]);
    await maybeAdvance(A.ctx, A.providers, prod);
    await settle(workerFor(reg));
    expect((await getProduction(A.ctx, prod.id))).toMatchObject({ status: 'completed', memory_pauses: 0 });
  }, 60_000);

  it('gates sound only in a crew production: a crew sound waits for memory, any other recipe\'s sound runs', async () => {
    freeMb = 300;
    let ran = 0;
    const reg: StageRegistry = { sound: async () => { ran++; return { outputs: {}, reasoning: '' }; } };
    const crew = await newProduction([stage('sound')], { engine: 'crew' });
    await maybeAdvance(A.ctx, A.providers, crew);
    await settle(workerFor(reg));
    expect(ran).toBe(0);
    expect(await getProduction(A.ctx, crew.id)).toMatchObject({ status: 'paused', memory_pauses: 1 });

    const plain = await newProduction([stage('sound')]);
    await maybeAdvance(A.ctx, A.providers, plain);
    await settle(workerFor(reg));
    expect(ran).toBe(1);
    expect(await getProduction(A.ctx, plain.id)).toMatchObject({ status: 'completed', memory_pauses: 0 });
  }, 60_000);

  it('fails the stage on the 7th consecutive low-memory attempt', async () => {
    freeMb = 300;
    const reg: StageRegistry = { compose: async () => ({ outputs: {}, reasoning: '' }) };
    const prod = await newProduction([stage('compose')]);
    const w = workerFor(reg);
    await maybeAdvance(A.ctx, A.providers, prod);
    await settle(w);
    for (let i = 2; i <= 6; i++) {
      await dueNow(prod.id);
      await settle(w);
      expect(await pauses(prod.id)).toBe(i);
    }
    // Backoff grows 2, 5, 10, 15, 30, 30 minutes.
    const jobs = await resumeJobs(prod.id);
    expect(jobs).toHaveLength(6);
    expect(jobs.at(-1)!.run_after.getTime() - Date.now()).toBeGreaterThan(29 * 60_000);

    await dueNow(prod.id);
    await settle(w);
    const [s] = await getStages(A.ctx, prod.id);
    expect(s).toMatchObject({ status: 'FAILED' });
    expect(s!.error).toMatch(/^Waiting for free memory: 300 MB free, compose needs 1200 MB/);
    expect((await getProduction(A.ctx, prod.id))!.status).toBe('active');
  }, 120_000);

  it('resets the count when the stage starts, and Resume now retries at once', async () => {
    freeMb = 300;
    let ran = 0;
    const reg: StageRegistry = { compose: async () => { ran++; return { outputs: {}, reasoning: '' }; } };
    const prod = await newProduction([stage('compose')]);
    const w = workerFor(reg);
    await maybeAdvance(A.ctx, A.providers, prod);
    await settle(w);
    expect(await pauses(prod.id)).toBe(1);

    // Resume now with memory still short: it pauses again and the count goes up.
    expect((await call('POST', `/api/productions/${prod.id}/resume`)).status).toBe(200);
    await settle(w);
    expect(await pauses(prod.id)).toBe(2);
    expect((await getProduction(A.ctx, prod.id))!.status).toBe('paused');
    expect(ran).toBe(0);

    // Memory is back: Resume now runs the stage straight away and the count resets.
    freeMb = 5000;
    expect((await call('POST', `/api/productions/${prod.id}/resume`)).status).toBe(200);
    await settle(w);
    expect(ran).toBe(1);
    expect(await getProduction(A.ctx, prod.id)).toMatchObject({ status: 'completed', memory_pauses: 0 });
  }, 60_000);
});

describe('crash recovery', () => {
  it('re-runs a stage left running by a dead worker and advances the production', async () => {
    freeMb = 5000;
    const ran: string[] = [];
    const reg: StageRegistry = {
      script: async () => { ran.push('script'); return { outputs: { lines: [] }, reasoning: '' }; },
      compose: async () => { ran.push('compose'); return { outputs: {}, reasoning: '' }; },
    };
    const prod = await newProduction([stage('script'), stage('compose', ['script'])]);
    await maybeAdvance(A.ctx, A.providers, prod); // stage PROCESSING, job queued
    // The old worker claimed the job and died mid-executor: running, stale lock, executor never finished.
    await A.ctx.db.query(`UPDATE jobs SET status='running', locked_at=now() - interval '1 hour', locked_by='dead-worker', attempts=1 WHERE type='production_stage' AND payload->>'productionId'=$1`, [prod.id]);
    expect((await getStages(A.ctx, prod.id))[0]!.status).toBe('PROCESSING');

    const w = workerFor(reg);
    await w.start({ recoverAll: true });
    try {
      await settle(w);
    } finally {
      await w.stop();
    }
    expect(ran).toEqual(['script', 'compose']);
    const done = await getStages(A.ctx, prod.id);
    expect(done.map((s) => s.status)).toEqual(['APPROVED', 'APPROVED']);
    expect(done[0]!.version).toBe(1); // re-run, not re-enqueued
    expect((await getProduction(A.ctx, prod.id))!.status).toBe('completed');
  }, 60_000);
});
