import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { session, testApp } from './helpers';
import type { App } from '../src/app';
import { enqueue, PermanentError, Worker, type Handler } from '../src/jobs';
import { buildHandlers } from '../src/processing';
import { buildProductionHandler } from '../src/ai/production/handler';
import {
  createProductionRecord, enqueueStage, getProduction, getStages, maybeAdvance, resetFrom, type StageDef, type StageRegistry,
} from '../src/ai/production/engine';

// What the worker does when jobs wait on each other, are overtaken, are cut off by a closing server, or never finish.

let A: App;
let cleanup: () => Promise<void>;
let call: Awaited<ReturnType<typeof session>>['call'];
beforeAll(async () => {
  const t = await testApp();
  A = t.A; cleanup = t.cleanup;
  ({ call } = await session(A, 'recovery-owner@example.com'));
}, 120_000);
afterAll(() => cleanup());

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const stage = (key: string, dependsOn: string[] = [], applies = true): StageDef => ({ key, title: key, kind: 'technical', requiresApproval: false, applies, dependsOn });
const untilAborted = (signal: AbortSignal) => new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(new Error('killed')), { once: true }));

async function newProject(): Promise<string> {
  const r = await call('POST', '/api/projects', { name: 'Recovery', settings: { brief: 'tides' } });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body.id;
}
const newProduction = async (stages: StageDef[]) =>
  createProductionRecord(A.ctx, { projectId: await newProject(), title: 'T', scenario: 'video_only', config: {}, inputs: {}, userId: null, stages });
const workerFor = (reg: StageRegistry, size = 1, render?: Handler) =>
  new Worker(A.ctx, buildHandlers(A.providers, { production_stage: buildProductionHandler(A.providers, reg), ...(render ? { render } : {}) }), size);
const job = async (id: string) => (await A.ctx.db.query<{ status: string; attempts: number; error: string | null }>('SELECT status, attempts, error FROM jobs WHERE id=$1', [id]))[0]!;

async function until(what: string, ok: () => unknown) {
  for (let i = 0; i < 200; i++) { if (await ok()) return; await sleep(50); }
  throw new Error(`never: ${what}`);
}
/** Runs claimable jobs until none is running or due. */
async function settle(w: Worker) {
  await until('jobs settled', async () => {
    await w.tick();
    return (await A.ctx.db.query(`SELECT 1 FROM jobs WHERE status='running' OR (status='queued' AND run_after <= now()) LIMIT 1`)).length === 0;
  });
}

describe('the worker', () => {
  it('starts the job another one waits for, with a single place', async () => {
    const projectId = await newProject();
    const order: string[] = [];
    const w = new Worker(A.ctx, {
      analyze: async (jc) => {
        const child = await enqueue(jc, 'transcribe', { projectId });
        await jc.whileWaiting!(() => until('child done', async () => (await job(child.id)).status === 'succeeded'));
        order.push('parent');
      },
      transcribe: async () => { order.push('child'); },
    }, 1);
    await enqueue(A.ctx, 'analyze', { projectId });
    await settle(w);
    expect(order).toEqual(['child', 'parent']);
  }, 30_000);

  it('gives work that used all its time no second go', async () => {
    const projectId = await newProject();
    const w = new Worker(A.ctx, { analyze: async (jc) => untilAborted(jc.signal) }, 1);
    const { id } = await enqueue(A.ctx, 'analyze', { projectId, maxAttempts: 2, timeoutMs: 100 });
    await settle(w);
    expect(await job(id)).toMatchObject({ status: 'failed', attempts: 1, error: expect.stringContaining('the longest this may take') });
  }, 30_000);

  it('reads one new upload while long work holds every place', async () => {
    const projectId = await newProject();
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    let now = 0, most = 0;
    const w = new Worker(A.ctx, {
      render: async () => { await held; },
      probe: async () => { most = Math.max(most, ++now); await sleep(50); now--; },
    }, 1);
    const long = await enqueue(A.ctx, 'render', { projectId });
    const second = await enqueue(A.ctx, 'render', { projectId });
    const probes = [await enqueue(A.ctx, 'probe', { projectId }), await enqueue(A.ctx, 'probe', { projectId })];
    try {
      await until('both uploads read', async () => { await w.tick(); return (await Promise.all(probes.map((p) => job(p.id)))).every((p) => p.status === 'succeeded'); });
      expect(most).toBe(1); // the extra place holds one
      expect((await job(long.id)).status).toBe('running');
      expect((await job(second.id)).status).toBe('queued'); // and never a long job
    } finally { release(); }
    await settle(w);
  }, 30_000);

  it('puts a stage back in the queue when the server closes, instead of failing it', async () => {
    const prod = await newProduction([stage('script')]);
    let started = false;
    const w = workerFor({ script: async (ec) => { started = true; return untilAborted(ec.signal); } });
    await maybeAdvance(A.ctx, A.providers, prod);
    await w.tick();
    await until('stage started', () => started);
    await w.stop();
    const [s] = await getStages(A.ctx, prod.id);
    expect(s).toMatchObject({ status: 'PROCESSING', error: null });
    expect(await job(s!.job_id!)).toMatchObject({ status: 'queued', attempts: 0 });

    await settle(workerFor({ script: async () => ({ outputs: { ok: true }, reasoning: '' }) }));
    expect((await getStages(A.ctx, prod.id))[0]).toMatchObject({ status: 'APPROVED', version: 1 });
  }, 30_000);

  it('does not start a job again that keeps bringing the server down', async () => {
    const prod = await newProduction([stage('script')]);
    await maybeAdvance(A.ctx, A.providers, prod);
    const id = (await getStages(A.ctx, prod.id))[0]!.job_id!;
    await A.ctx.db.query(`UPDATE jobs SET status='running', attempts=3, locked_at=now(), locked_by='dead' WHERE id=$1`, [id]);
    const w = workerFor({ script: async () => ({ outputs: {}, reasoning: '' }) });
    await w.start({ recoverAll: true });
    await w.stop();
    expect((await job(id)).status).toBe('failed');
    expect((await getStages(A.ctx, prod.id))[0]).toMatchObject({ status: 'FAILED', error: expect.stringContaining('stopped 3 times') });
  }, 30_000);
});

describe('cancelling an import', () => {
  it('stops showing the file as being read, and a retry reads it again', async () => {
    const projectId = await newProject();
    const assetId = crypto.randomUUID();
    await A.ctx.db.query(`INSERT INTO assets(id, project_id, kind, role, name, original_name, storage_key, size, sha256, mime, status) VALUES ($1,$2,'video','aroll','a','a.mp4','k',1,'s','video/mp4','processing')`, [assetId, projectId]);
    const { id } = await enqueue(A.ctx, 'probe', { projectId, assetId });
    const asset = async () => (await A.ctx.db.query<{ status: string; error: string | null }>('SELECT status, error FROM assets WHERE id=$1', [assetId]))[0];
    expect((await call('POST', `/api/jobs/${id}/cancel`)).status).toBe(200);
    expect(await asset()).toEqual({ status: 'failed', error: 'Cancelled.' });
    expect((await call('POST', `/api/jobs/${id}/retry`)).status).toBe(200);
    expect(await asset()).toEqual({ status: 'processing', error: null });
    await call('POST', `/api/jobs/${id}/cancel`); // nothing may be left for the next test's worker
  });
});

describe('deleting a project', () => {
  it('stops its running stage, its queued work and its export', async () => {
    const prod = await newProduction([stage('script')]);
    let stopped = false, started = false;
    const w = workerFor({ script: async (ec) => { started = true; return untilAborted(ec.signal).catch((e) => { stopped = true; throw e; }); } });
    await maybeAdvance(A.ctx, A.providers, prod);
    await until('stage started', async () => { await w.tick(); return started; });
    const exportId = crypto.randomUUID();
    await A.ctx.db.query(`INSERT INTO exports(id, project_id, settings, timeline_revision) VALUES ($1,$2,'{}',1)`, [exportId, prod.project_id]);
    await enqueue(A.ctx, 'render', { projectId: prod.project_id, payload: { exportId } });

    expect((await call('DELETE', `/api/projects/${prod.project_id}`)).status).toBe(200);
    await until('stage stopped', async () => { await w.tick(); return stopped; });
    await settle(w);
    const jobs = await A.ctx.db.query<{ status: string }>('SELECT status FROM jobs WHERE project_id=$1', [prod.project_id]);
    expect(jobs.map((j) => j.status)).toEqual(['cancelled', 'cancelled']);
    expect((await A.ctx.db.query<{ status: string }>('SELECT status FROM exports WHERE id=$1', [exportId]))[0]!.status).toBe('failed');
    expect((await getProduction(A.ctx, prod.id))!.status).toBe('cancelled');
    // Restored, the film can be carried on with: no step looks busy.
    expect((await call('POST', `/api/projects/${prod.project_id}/restore`)).status).toBe(200);
    expect((await getStages(A.ctx, prod.id))[0]!.status).toBe('NOT_STARTED');
  }, 30_000);
});

describe('a stage', () => {
  it('that was reset while it ran is stopped, and its result does not reach the new run', async () => {
    const prod = await newProduction([stage('concept'), stage('script', ['concept'])]);
    let runs = 0, stopped = false;
    const w = workerFor({
      concept: async () => ({ outputs: { made: 'concept' }, reasoning: '' }),
      script: async (ec) => {
        if (++runs > 1) return { outputs: { run: 'new' }, reasoning: '' };
        await untilAborted(ec.signal).catch(() => { stopped = true; });
        return { outputs: { run: 'old' }, reasoning: '' }; // some work ends in a poorer result rather than an error
      },
    }, 2);
    await maybeAdvance(A.ctx, A.providers, prod);
    await until('script running', async () => { await w.tick(); return runs === 1; });
    const old = (await getStages(A.ctx, prod.id))[1]!.job_id!;
    await resetFrom(A.ctx, prod.id, 'script');
    await maybeAdvance(A.ctx, A.providers, (await getProduction(A.ctx, prod.id))!);
    await settle(w);
    expect(stopped).toBe(true);
    expect((await job(old)).status).toBe('cancelled');
    expect((await getStages(A.ctx, prod.id))[1]).toMatchObject({ status: 'APPROVED', version: 2, outputs: { run: 'new' } });
  }, 30_000);

  it('that found nothing to do can run again once there is, and what came after it is redone', async () => {
    const prod = await newProduction([stage('sync', [], false), stage('voiceover'), stage('compose', ['voiceover'])]);
    let voice = false;
    const w = workerFor({
      voiceover: async () => (voice ? { outputs: { said: true }, reasoning: '' } : { outputs: {}, reasoning: '', skip: true, skipReason: 'No voice is installed.' }),
      compose: async (ec) => ({ outputs: { withVoice: !!ec.upstream.voiceover?.said }, reasoning: '' }),
    });
    await maybeAdvance(A.ctx, A.providers, prod);
    await settle(w);
    expect((await getStages(A.ctx, prod.id)).map((s) => s.status)).toEqual(['SKIPPED', 'SKIPPED', 'APPROVED']);
    voice = true;
    const p = (await getProduction(A.ctx, prod.id))!;
    expect((await enqueueStage(A.ctx, p, 'sync')).ok).toBe(false); // the plan left it out
    expect((await enqueueStage(A.ctx, p, 'voiceover')).ok).toBe(true);
    await settle(w);
    const after = await getStages(A.ctx, prod.id);
    expect(after.map((s) => s.status)).toEqual(['SKIPPED', 'APPROVED', 'APPROVED']);
    expect(after[2]!.outputs).toEqual({ withVoice: true });
  }, 30_000);

  it('finished just before a crash lets the production go on after it', async () => {
    const prod = await newProduction([stage('concept'), stage('script', ['concept'])]);
    await maybeAdvance(A.ctx, A.providers, prod);
    await A.ctx.db.query(`UPDATE production_stages SET status='APPROVED', job_id=NULL WHERE production_id=$1 AND stage_key='concept'`, [prod.id]);
    await settle(workerFor({ script: async () => ({ outputs: {}, reasoning: '' }) }));
    expect((await getProduction(A.ctx, prod.id))!.status).toBe('completed');
  }, 30_000);
});

describe('an export', () => {
  it('whose render fails opens its step again, and a retry that works closes it', async () => {
    const prod = await newProduction([stage('export')]);
    const exportId = crypto.randomUUID();
    let broken = true;
    const w = workerFor({
      export: async (ec) => {
        await ec.ctx.db.query(`INSERT INTO exports(id, project_id, settings, timeline_revision) VALUES ($1,$2,'{}',1)`, [exportId, prod.project_id]);
        await enqueue(ec.ctx, 'render', { projectId: prod.project_id, payload: { exportId } });
        return { outputs: { exportId }, reasoning: '' };
      },
    }, 1, async () => { if (broken) throw new PermanentError('The disk is full.'); });
    await maybeAdvance(A.ctx, A.providers, prod);
    await settle(w);
    expect((await getStages(A.ctx, prod.id))[0]).toMatchObject({ status: 'FAILED', error: 'The disk is full.' });
    expect((await getProduction(A.ctx, prod.id))!.status).toBe('active');

    broken = false;
    const [render] = await A.ctx.db.query<{ id: string }>(`SELECT id FROM jobs WHERE type='render' AND project_id=$1`, [prod.project_id]);
    expect((await call('POST', `/api/jobs/${render!.id}/retry`)).status).toBe(200);
    await settle(w);
    expect((await getStages(A.ctx, prod.id))[0]).toMatchObject({ status: 'APPROVED', error: null });
    expect((await getProduction(A.ctx, prod.id))!.status).toBe('completed');
  }, 30_000);
});
