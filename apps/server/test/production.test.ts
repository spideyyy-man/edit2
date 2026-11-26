import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { testApp, session } from './helpers';
import { loadConfig } from '../src/config';
import type { App } from '../src/app';
import { Worker } from '../src/jobs';
import { buildHandlers } from '../src/processing';
import { buildProductionHandler } from '../src/ai/production/handler';
import {
  completeStage, createProductionRecord, decideStage, enqueueStage, getProduction, getStages, maybeAdvance,
  type ProductionRow, type StageDef, type StageRegistry,
} from '../src/ai/production/engine';

let A: App;
let cleanup: () => Promise<void>;
let call: Awaited<ReturnType<typeof session>>['call'];

beforeAll(async () => {
  const t = await testApp();
  A = t.A; cleanup = t.cleanup;
  ({ call } = await session(A, 'prod@example.com'));
});
afterAll(() => cleanup());

/** A 4-stage plan: s1(auto) -> s2(creative, approval) -> [skip] -> s3(auto). s3 depends on s2, not skip. */
const PLAN: StageDef[] = [
  { key: 's1', title: 'S1', kind: 'technical', requiresApproval: false, applies: true, dependsOn: [] },
  { key: 's2', title: 'S2', kind: 'creative', requiresApproval: true, applies: true, dependsOn: ['s1'] },
  { key: 'skip', title: 'Skip', kind: 'technical', requiresApproval: false, applies: false, skipReason: 'n/a', dependsOn: ['s2'] },
  { key: 's3', title: 'S3', kind: 'technical', requiresApproval: false, applies: true, dependsOn: ['s2'] },
];

async function newProject(): Promise<string> {
  const r = await call('POST', '/api/projects', { name: 'P', settings: {} });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body.id as string;
}

async function makeProduction(projectId: string): Promise<ProductionRow> {
  return createProductionRecord(A.ctx, {
    projectId, title: 'T', scenario: 'idea_only', config: {}, inputs: {}, userId: null, stages: PLAN,
  });
}

const stageMap = async (pid: string) => new Map((await getStages(A.ctx, pid)).map((s) => [s.stage_key, s]));

describe('production engine state machine (direct)', () => {
  it('plans, auto-advances, pauses at approval, and completes', async () => {
    const projectId = await newProject();
    const prod = await makeProduction(projectId);

    // Skipped stage persisted up front; everything else NOT_STARTED.
    let m = await stageMap(prod.id);
    expect(m.get('skip')!.status).toBe('SKIPPED');
    expect(m.get('s1')!.status).toBe('NOT_STARTED');

    // Kick off: s1 runs (PROCESSING).
    await maybeAdvance(A.ctx, A.providers, prod);
    m = await stageMap(prod.id);
    expect(m.get('s1')!.status).toBe('PROCESSING');
    expect(m.get('s1')!.version).toBe(1);

    // s1 completes -> APPROVED (no approval), then s2 auto-runs.
    await completeStage(A.ctx, A.providers, m.get('s1')!.id, { outputs: { ok: true }, reasoning: 's1' });
    m = await stageMap(prod.id);
    expect(m.get('s1')!.status).toBe('APPROVED');
    expect(m.get('s2')!.status).toBe('PROCESSING');

    // s2 completes -> AWAITING_APPROVAL; the chain pauses (s3 not started).
    await completeStage(A.ctx, A.providers, m.get('s2')!.id, { outputs: { idea: 'x' }, reasoning: 's2' });
    m = await stageMap(prod.id);
    expect(m.get('s2')!.status).toBe('AWAITING_APPROVAL');
    expect(m.get('s3')!.status).toBe('NOT_STARTED');
    expect((await getProduction(A.ctx, prod.id))!.status).toBe('active');

    // Approve s2 -> APPROVED, persisted; skip is skipped; s3 auto-runs.
    const dec = await decideStage(A.ctx, A.providers, prod.id, 's2', 'approved', 'looks good', null);
    expect(dec.ok).toBe(true);
    m = await stageMap(prod.id);
    expect(m.get('s2')!.status).toBe('APPROVED');
    expect(m.get('s3')!.status).toBe('PROCESSING');
    const approvals = await A.ctx.db.query<{ decision: string; feedback: string }>(
      'SELECT ap.decision, ap.feedback FROM production_approvals ap JOIN production_stages s ON s.id=ap.stage_id WHERE s.production_id=$1', [prod.id]);
    expect(approvals).toEqual([{ decision: 'approved', feedback: 'looks good' }]);

    // s3 completes -> production completed.
    await completeStage(A.ctx, A.providers, m.get('s3')!.id, { outputs: {}, reasoning: 's3' });
    expect((await getProduction(A.ctx, prod.id))!.status).toBe('completed');

    // A version snapshot exists for each run.
    const [{ n } = { n: 0 }] = await A.ctx.db.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM production_stage_versions v JOIN production_stages s ON s.id=v.stage_id WHERE s.production_id=$1', [prod.id]);
    expect(n).toBe(3);
  });

  it('re-running an approved stage invalidates everything downstream', async () => {
    const projectId = await newProject();
    const prod = await makeProduction(projectId);
    // Drive to completion quickly.
    await maybeAdvance(A.ctx, A.providers, prod);
    let m = await stageMap(prod.id);
    await completeStage(A.ctx, A.providers, m.get('s1')!.id, { outputs: {}, reasoning: '' });
    m = await stageMap(prod.id);
    await completeStage(A.ctx, A.providers, m.get('s2')!.id, { outputs: {}, reasoning: '' });
    await decideStage(A.ctx, A.providers, prod.id, 's2', 'approved', undefined, null);
    m = await stageMap(prod.id);
    await completeStage(A.ctx, A.providers, m.get('s3')!.id, { outputs: {}, reasoning: '' });
    expect((await getProduction(A.ctx, prod.id))!.status).toBe('completed');

    // Re-run s1 (an approved upstream decision changes): downstream resets.
    const res = await enqueueStage(A.ctx, (await getProduction(A.ctx, prod.id))!, 's1');
    expect(res.ok).toBe(true);
    m = await stageMap(prod.id);
    expect(m.get('s1')!.status).toBe('PROCESSING');
    expect(m.get('s1')!.version).toBe(2);
    expect(m.get('s2')!.status).toBe('NOT_STARTED');
    expect(m.get('s2')!.stale).toBe(true);
    expect(m.get('s3')!.status).toBe('NOT_STARTED');
    expect(m.get('s3')!.stale).toBe(true);
    expect(m.get('skip')!.status).toBe('SKIPPED');
  });

  it('refuses to run a stage whose dependencies are not satisfied', async () => {
    const projectId = await newProject();
    const prod = await makeProduction(projectId);
    const res = await enqueueStage(A.ctx, prod, 's3'); // s2 not approved
    expect(res.ok).toBe(false);
    expect(res.reason).toMatch(/not approved/i);
  });
});

describe('production pipeline through the real background worker', () => {
  function workerWith(reg: StageRegistry): Worker {
    return new Worker(A.ctx, buildHandlers(A.providers, { production_stage: buildProductionHandler(A.providers, reg) }), 2);
  }

  it('runs the stage chain as background jobs and pauses at approval', async () => {
    const reg: StageRegistry = {
      s1: async () => ({ outputs: { v: 1 }, reasoning: 's1 done' }),
      s2: async () => ({ outputs: { v: 2 }, reasoning: 's2 done' }),
      s3: async () => ({ outputs: { v: 3 }, reasoning: 's3 done' }),
    };
    const w = workerWith(reg);
    const projectId = await newProject();
    const prod = await makeProduction(projectId);
    await maybeAdvance(A.ctx, A.providers, prod); // enqueues s1 as a real job
    await w.drain();
    let m = await stageMap(prod.id);
    expect(m.get('s1')!.status).toBe('APPROVED');
    expect(m.get('s2')!.status).toBe('AWAITING_APPROVAL');
    expect(m.get('s3')!.status).toBe('NOT_STARTED');

    await decideStage(A.ctx, A.providers, prod.id, 's2', 'approved', undefined, null); // enqueues s3
    await w.drain();
    m = await stageMap(prod.id);
    expect(m.get('s3')!.status).toBe('APPROVED');
    expect((await getProduction(A.ctx, prod.id))!.status).toBe('completed');
  });

  it('records a stage failure and halts the chain (no fake success)', async () => {
    const reg: StageRegistry = {
      s1: async () => ({ outputs: {}, reasoning: 'ok' }),
      s2: async () => { throw new Error('provider exploded'); },
      s3: async () => ({ outputs: {}, reasoning: 'should not run' }),
    };
    const w = workerWith(reg);
    const projectId = await newProject();
    const prod = await makeProduction(projectId);
    await maybeAdvance(A.ctx, A.providers, prod);
    await w.drain();
    const m = await stageMap(prod.id);
    expect(m.get('s1')!.status).toBe('APPROVED');
    expect(m.get('s2')!.status).toBe('FAILED');
    expect(m.get('s2')!.error).toMatch(/provider exploded/);
    expect(m.get('s3')!.status).toBe('NOT_STARTED');
  });
});

describe('production HTTP surface + honest degradation (Claude off in tests)', () => {
  it('creates a project+production from an idea and fails the concept stage honestly without Claude', async () => {
    const r = await call('POST', '/api/productions', { name: 'Tides explainer', idea: 'A 30s explainer about how ocean tides work.' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const pid = r.body.id as string;
    expect(r.body.scenario).toBe('idea_only');

    await A.worker!.drain(); // runs the concept stage through the real registry

    const view = await call('GET', `/api/productions/${pid}`);
    expect(view.status).toBe(200);
    const concept = view.body.stages.find((s: { stage_key: string }) => s.stage_key === 'concept');
    expect(concept.status).toBe('FAILED');
    expect(concept.error).toMatch(/Claude/i);

    // Media capabilities are reported, with the local image provider available offline.
    const caps = view.body.capabilities as { kind: string; available: boolean; remote: boolean }[];
    expect(caps.find((c) => c.kind === 'image')!.available).toBe(true);
    expect(caps.find((c) => c.kind === 'image')!.remote).toBe(false);
    // Keyless TTS: available only via a local Piper voice (if installed), and then strictly local — a
    // run with no API key must never report a remote TTS provider.
    const tts = caps.find((c) => c.kind === 'tts')!;
    expect(tts.available).toBe(!!loadConfig({ openaiApiKey: '' }).piperPath);
    if (tts.available) expect(tts.remote).toBe(false);
  });

  it('lists productions for the user', async () => {
    const list = await call('GET', '/api/productions');
    expect(list.status).toBe(200);
    expect(Array.isArray(list.body)).toBe(true);
    expect(list.body.length).toBeGreaterThan(0);
  });

  it('links each production back from its project (unified workspace)', async () => {
    const [prod] = (await call('GET', '/api/productions')).body as { id: string; project_id: string }[];
    const one = await call('GET', `/api/projects/${prod!.project_id}`);
    expect(one.body.production_id).toBe(prod!.id);
    const listed = ((await call('GET', '/api/projects')).body as { id: string; production_id: string | null }[]).find((p) => p.id === prod!.project_id);
    expect(listed?.production_id).toBe(prod!.id);
  });
});

// Regression: the analyze stage joined analysis_results and assets (both have a `kind` column) and
// selected `kind` unqualified, so the query threw "column reference kind is ambiguous" — which failed
// the first stage of EVERY footage edit. This drives the real analyze executor and asserts it runs.
describe('analyze stage runs without an ambiguous-column error (footage edit regression)', () => {
  it('completes analyze for a video project instead of failing on the join', async () => {
    const projectId = await newProject();
    const assetId = crypto.randomUUID();
    await A.ctx.db.query(
      `INSERT INTO assets(id, project_id, kind, role, name, original_name, storage_key, size, sha256, mime, status, metadata)
       VALUES ($1,$2,'video','aroll','clip','clip.mp4',$3,100,$4,'video/mp4','ready',$5)`,
      [assetId, projectId, `test/${assetId}.mp4`, assetId, JSON.stringify({ duration: 8, hasAudio: true })],
    );
    // Seed an analysis result so the stage treats the asset as analysed (no real analysis job needed) and
    // still runs the previously-ambiguous `analysis_results JOIN assets` query.
    await A.ctx.db.query(
      `INSERT INTO analysis_results(asset_id, kind, method, provider, source, data)
       VALUES ($1,'silence','ffmpeg','ffmpeg','rule',$2)`,
      [assetId, JSON.stringify({ silences: [], noiseDb: -60 })],
    );
    const prod = await createProductionRecord(A.ctx, {
      projectId, title: 'Edit', scenario: 'video_only', config: {}, inputs: {}, userId: null,
      stages: [{ key: 'analyze', title: 'Analyze', kind: 'technical', requiresApproval: false, applies: true, dependsOn: [] }],
    });
    await enqueueStage(A.ctx, prod, 'analyze');
    await A.worker!.drain(60_000);
    const [stage] = (await getStages(A.ctx, prod.id)).filter((s) => s.stage_key === 'analyze');
    expect(stage!.status).not.toBe('FAILED');
    expect(stage!.error ?? '').not.toMatch(/ambiguous/i);
  });
});
