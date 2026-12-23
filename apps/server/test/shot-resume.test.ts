import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { testApp, session } from './helpers';
import type { App } from '../src/app';
import type { Config } from '../src/config';
import { UsageLimitError, type ClaudeController, type ClaudeRunResult } from '../src/claude/controller';
import type { StudioJob, StudioResult } from '../src/claude/studio';
import { Worker } from '../src/jobs';
import { buildHandlers } from '../src/processing';
import { buildProductionHandler, buildProductionResumeHandler } from '../src/ai/production/handler';
import { createProductionRecord, decideStage, enqueueStage, failStage, getProduction, getStages, maybeAdvance, pauseProduction, type ExecCtx, type StageRegistry } from '../src/ai/production/engine';
import { ideaVisuals, shotMaker } from '../src/ai/production/ideaVisuals';
import type { StudioShotDeps } from '../src/ai/production/studioShot';

// Keep finished shots across a usage-limit pause (spec 2026-12-10 §3b "Keep finished work"): a resume of a paused
// visuals/QC run reuses the shots already made from the same inputs; any other run makes every shot again.

let A: App;
let cleanup: () => Promise<void>;
let call: Awaited<ReturnType<typeof session>>['call'];
beforeAll(async () => {
  const t = await testApp({ visualEngine: 'render' }); // the Three.js author runs without a browser check
  A = t.A; cleanup = t.cleanup;
  ({ call } = await session(A, 'shot-resume@example.com'));
  fs.mkdirSync(A.ctx.cfg.tmpDir, { recursive: true });
}, 120_000);
afterAll(() => cleanup());

const LIMIT = "You've hit your weekly limit · resets Dec 10, 4:30pm (Asia/Kolkata)";
const reply: ClaudeRunResult = { ok: true, text: 'no shot code here', isError: false, model: 'fake', costUsd: 0, durationMs: 1, notes: [] };
/** A fake Claude whose "shot code" never validates and whose reviews never parse. */
const claude = { run: async () => reply, runJson: async () => ({ data: null, result: reply }) } as unknown as ClaudeController;

const CONCEPT = {
  concept: 'The Moon pulls the sea into two bulges.', mode: 'explainer',
  direction: {
    palette: ['#0B1020', '#1E2A4A', '#E8EEF8', '#FF6B35'], typeface: 'Segoe UI', lighting: '', motionLanguage: '', editingLanguage: '',
    rationale: '', grade: 'auto', preset: 'blue-professional', motionPersonality: 'calm and precise', texture: 'none',
  },
};
const blueprint = (n: number) => [...Array(n)].map((_, i) => ({
  index: i, durationSec: 2, render: 'motion2d', kit: 'diagram', purpose: 'mechanism', textRole: 'caption', narration: `Line ${i}.`,
  visual: `Shot ${i} visual.`, shot: { size: 'wide', camera: 'push-in', subjectMotion: 'swells', composition: 'centred', lighting: '' },
}));

/** A fake studio: renders a real clip per take; throws the usage limit on take number `limitAt` (1-based) when given. */
function studio(jobs: StudioJob[], limitAt?: number) {
  return async (_ctl: ClaudeController, cfg: Config, job: StudioJob): Promise<StudioResult> => {
    jobs.push(job);
    if (jobs.length === limitAt) throw new UsageLimitError(new Date(Date.now() + 3_600_000), LIMIT);
    const jobDir = fs.mkdtempSync(path.join(cfg.tmpDir, 'fake studio job '));
    const file = path.join(jobDir, 'shot.mp4');
    execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', `testsrc2=size=${job.width}x${job.height}:rate=30:duration=${job.durationSec}`,
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', file]);
    return { ok: true, shot: { file, durationSec: job.durationSec, shows: 'x', blocks: [], licences: [], text: [] }, jobDir, costUsd: 0.4 };
  };
}
const staticSpan = async () => ({ sec: 0, spans: [] });
/** Which shots (1-based) the fake studio was asked for. */
const shotsAsked = (jobs: StudioJob[]) => jobs.map((j) => Number(String((j.brief as { shot: string }).shot).split(' ')[0]));

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function settle(w: Worker) {
  for (let i = 0; i < 300; i++) {
    await w.tick();
    const [{ n }] = await A.ctx.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM jobs WHERE status='running' OR (status='queued' AND run_after <= now())`) as [{ n: number }];
    if (n === 0) return;
    await sleep(100);
  }
  throw new Error('jobs did not settle');
}

/** A one-stage idea_only production whose visuals stage runs the real ideaVisuals with the fake studio. */
async function visualsProduction(opts: { shots: number; deps: StudioShotDeps; approval?: boolean }) {
  const r = await call('POST', '/api/projects', { name: 'Resume', settings: { brief: 'why the ocean has two tides' } });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  const prod = await createProductionRecord(A.ctx, {
    projectId: r.body.id, title: 'T', scenario: 'idea_only', config: {}, inputs: {}, userId: null,
    stages: [{ key: 'visuals', title: 'Visuals', kind: 'creative', requiresApproval: !!opts.approval, applies: true, dependsOn: [] }],
  });
  const sb = blueprint(opts.shots);
  const logs: string[] = [];
  const reg: StageRegistry = {
    visuals: (ec) => ideaVisuals({ ...ec, upstream: { concept: CONCEPT }, log: async (m, l) => { logs.push(m); await ec.log(m, l); } }, sb, opts.deps),
  };
  const providers = { ...A.providers, claude };
  const w = new Worker(A.ctx, buildHandlers(providers, {
    production_stage: buildProductionHandler(providers, reg),
    production_resume: buildProductionResumeHandler(providers),
  }), 1);
  const cached = async () => (await A.ctx.db.query<{ n: number }>('SELECT count(*)::int AS n FROM production_shot_cache WHERE production_id=$1', [prod.id]))[0]!.n;
  const stage = async () => (await getStages(A.ctx, prod.id))[0]!;
  /** The reset time arrives: the queued resume job is due, and the worker carries on. */
  const resume = async () => {
    await A.ctx.db.query(`UPDATE jobs SET run_after=now() WHERE type='production_resume' AND payload->>'productionId'=$1`, [prod.id]);
    await settle(w);
  };
  return { prod, sb, logs, w, cached, stage, resume };
}

describe('keeping finished shots across a usage-limit pause', () => {
  it('a visuals run that pauses at shot 3 of 4 resumes with shots 1-2 kept and makes 3-4', async () => {
    const jobs: StudioJob[] = [];
    const t = await visualsProduction({ shots: 4, deps: { preflight: () => ({ ok: true }), runStudio: studio(jobs, 3), staticSpan } });
    await maybeAdvance(A.ctx, A.providers, t.prod);
    await settle(t.w);

    expect(shotsAsked(jobs)).toEqual([1, 2, 3]);
    expect((await getProduction(A.ctx, t.prod.id))!.status).toBe('paused');
    expect(await t.stage()).toMatchObject({ status: 'NOT_STARTED', paused_run: true });
    expect(await t.cached()).toBe(2); // shots 1 and 2 were stored as they were made, before the stage finished

    await t.resume();
    expect(shotsAsked(jobs)).toEqual([1, 2, 3, 3, 4]); // the resume asks the studio for 3 and 4 only
    expect(t.logs).toContain('Shot 1: kept from the paused run.');
    expect(t.logs).toContain('Shot 2: kept from the paused run.');
    expect(t.logs.filter((l) => /kept from the paused run/.test(l))).toHaveLength(2);
    const done = await t.stage();
    expect(done).toMatchObject({ status: 'APPROVED', paused_run: false });
    expect(done.reasoning).toMatch(/2 of 4 shot\(s\) kept from the paused run/);
    expect((done.outputs as { items: unknown[] }).items).toHaveLength(4);
    const assets = await A.ctx.db.query('SELECT 1 FROM production_assets WHERE production_id=$1', [t.prod.id]);
    expect(assets).toHaveLength(4); // one record per shot, none doubled by the kept ones
  }, 180_000);

  it('a run cut off by a closing server keeps the shots it had made', async () => {
    const jobs: StudioJob[] = [];
    const make = studio(jobs);
    let closing: Promise<void> | undefined;
    const t = await visualsProduction({ shots: 3, deps: { preflight: () => ({ ok: true }), staticSpan, runStudio: async (ctl, cfg, job) => {
      if (jobs.length === 2 && !closing) { closing = t.w.stop(); throw new UsageLimitError(new Date(), LIMIT); } // the server closes during shot 3
      return make(ctl, cfg, job);
    } } });
    await maybeAdvance(A.ctx, A.providers, t.prod);
    await t.w.tick();
    for (let i = 0; i < 600 && !closing; i++) await sleep(100);
    await closing;
    expect(await t.stage()).toMatchObject({ status: 'PROCESSING', paused_run: true });
    expect(await t.cached()).toBe(2);

    (t.w as unknown as { stopped: boolean }).stopped = false; // the server starts again
    await settle(t.w);
    expect(shotsAsked(jobs)).toEqual([1, 2, 3]);
    expect(await t.stage()).toMatchObject({ status: 'APPROVED', paused_run: false });
  }, 180_000);

  it('a failed run keeps them too, when it is run again', async () => {
    const jobs: StudioJob[] = [];
    const t = await visualsProduction({ shots: 2, deps: { preflight: () => ({ ok: true }), runStudio: studio(jobs), staticSpan } });
    await maybeAdvance(A.ctx, A.providers, t.prod);
    await settle(t.w);
    // As if the run had failed after its last shot.
    await A.ctx.db.query(`UPDATE production_stages SET status='PROCESSING', paused_run=true WHERE id=$1`, [(await t.stage()).id]);
    await failStage(A.ctx, (await t.stage()).id, 'The disk is full.');
    expect(await t.stage()).toMatchObject({ status: 'FAILED', paused_run: true });
    expect((await enqueueStage(A.ctx, (await getProduction(A.ctx, t.prod.id))!, 'visuals')).ok).toBe(true);
    await settle(t.w);
    expect(shotsAsked(jobs)).toEqual([1, 2]); // nothing made twice
  }, 180_000);

  it("a person's change request after a completed run makes every shot again", async () => {
    const jobs: StudioJob[] = [];
    const t = await visualsProduction({ shots: 2, approval: true, deps: { preflight: () => ({ ok: true }), runStudio: studio(jobs), staticSpan } });
    await maybeAdvance(A.ctx, A.providers, t.prod);
    await settle(t.w);
    expect(shotsAsked(jobs)).toEqual([1, 2]);
    expect((await t.stage()).status).toBe('AWAITING_APPROVAL');

    expect((await decideStage(A.ctx, A.providers, t.prod.id, 'visuals', 'changes', 'Make it livelier', null)).ok).toBe(true);
    await settle(t.w);
    expect(shotsAsked(jobs)).toEqual([1, 2, 1, 2]);
    expect(t.logs.some((l) => /kept from the paused run/.test(l))).toBe(false);
  }, 180_000);

  it('a person re-running the stage after a pause and resume makes every shot again', async () => {
    const jobs: StudioJob[] = [];
    const t = await visualsProduction({ shots: 2, deps: { preflight: () => ({ ok: true }), runStudio: studio(jobs, 2), staticSpan } });
    await maybeAdvance(A.ctx, A.providers, t.prod);
    await settle(t.w);
    await t.resume();
    expect(shotsAsked(jobs)).toEqual([1, 2, 2]); // shot 1 kept
    expect((await enqueueStage(A.ctx, (await getProduction(A.ctx, t.prod.id))!, 'visuals')).ok).toBe(true);
    await settle(t.w);
    expect(shotsAsked(jobs)).toEqual([1, 2, 2, 1, 2]);
  }, 180_000);

  it('a changed brief remakes only that shot on resume', async () => {
    const jobs: StudioJob[] = [];
    const t = await visualsProduction({ shots: 4, deps: { preflight: () => ({ ok: true }), runStudio: studio(jobs, 3), staticSpan } });
    await maybeAdvance(A.ctx, A.providers, t.prod);
    await settle(t.w);
    expect(await t.cached()).toBe(2);

    t.sb[1]!.visual = 'A different picture of the second beat.';
    await t.resume();
    expect(shotsAsked(jobs)).toEqual([1, 2, 3, 2, 3, 4]); // shot 1 kept; 2 changed, 3 and 4 never made
    expect(t.logs.filter((l) => /kept from the paused run/.test(l))).toEqual(['Shot 1: kept from the paused run.']);
  }, 180_000);

  it('never keeps a fallback card: the resume tries that shot again', async () => {
    const jobs: StudioJob[] = [];
    let preflights = 0;
    // Shot 1: the studio refuses, the Three.js author's fake code fails, so it is a labelled card. Shot 2 hits the limit.
    const t = await visualsProduction({ shots: 2, deps: { preflight: () => (++preflights === 1 ? { ok: false, reason: 'off' } : { ok: true }), runStudio: studio(jobs, 1), staticSpan } });
    await maybeAdvance(A.ctx, A.providers, t.prod);
    await settle(t.w);
    expect((await getProduction(A.ctx, t.prod.id))!.status).toBe('paused');
    expect(await t.cached()).toBe(0); // the card was not stored

    await t.resume();
    expect(shotsAsked(jobs)).toEqual([2, 1, 2]); // the studio is asked for shot 1 again, not handed the old card
    expect(t.logs.some((l) => /kept from the paused run/.test(l))).toBe(false);
  }, 180_000);

  it('removes the stored shots with the production', async () => {
    const jobs: StudioJob[] = [];
    const t = await visualsProduction({ shots: 3, deps: { preflight: () => ({ ok: true }), runStudio: studio(jobs, 3), staticSpan } });
    await maybeAdvance(A.ctx, A.providers, t.prod);
    await settle(t.w);
    expect(await t.cached()).toBe(2);
    await A.ctx.db.query('DELETE FROM productions WHERE id=$1', [t.prod.id]);
    expect(await t.cached()).toBe(0);
  }, 180_000);
});

describe('a shot re-made with a critique (QC) follows the same rule', () => {
  async function maker() {
    const r = await call('POST', '/api/projects', { name: 'QC resume', settings: { brief: 'tides' } });
    const prod = await createProductionRecord(A.ctx, {
      projectId: r.body.id, title: 'T', scenario: 'idea_only', config: {}, inputs: {}, userId: null,
      stages: [{ key: 'qc', title: 'QC', kind: 'creative', requiresApproval: true, applies: true, dependsOn: [] }],
    });
    const [stage] = await getStages(A.ctx, prod.id);
    const logs: string[] = [];
    const jobs: StudioJob[] = [];
    const ec = (paused: boolean): ExecCtx => ({
      ctx: A.ctx, providers: { ...A.providers, claude }, production: prod, stage: { ...stage!, paused_run: paused }, signal: new AbortController().signal,
      upstream: { concept: CONCEPT }, log: async (m) => { logs.push(m); }, progress: async () => {},
    });
    const deps = { preflight: () => ({ ok: true }), runStudio: studio(jobs), staticSpan };
    const dir = fs.mkdtempSync(path.join(A.ctx.cfg.tmpDir, 'qc shots '));
    return { make: async (paused: boolean, critique?: string) => (await shotMaker(ec(paused), blueprint(2), deps)).make(0, dir, critique), jobs, logs, prod };
  }

  it('reuses a re-make with the same critique on a resume, and not with different or no critique', async () => {
    const t = await maker();
    const first = await t.make(false, 'The render is frozen; keep it moving.'); // the original QC run
    expect(t.jobs).toHaveLength(1);
    const again = await t.make(true, 'The render is frozen; keep it moving.');  // its resume
    expect(t.jobs).toHaveLength(1);
    expect(again.reused).toBe(true);
    expect(again.item.assetId).toBe(first.item.assetId);
    await t.make(true, 'A different note.');
    expect(t.jobs).toHaveLength(2);
    await t.make(true);
    expect(t.jobs).toHaveLength(3);
    await t.make(false, 'The render is frozen; keep it moving.'); // not a resume: made again
    expect(t.jobs).toHaveLength(4);
  }, 180_000);

  it('does not reuse a shot whose asset is gone', async () => {
    const t = await maker();
    const first = await t.make(false);
    await A.ctx.db.query('UPDATE assets SET deleted_at=now() WHERE id=$1', [first.item.assetId]);
    const again = await t.make(true);
    expect(again.reused).toBeUndefined();
    expect(t.jobs).toHaveLength(2);
  }, 180_000);
});

describe('pauseProduction', () => {
  it('marks the stage as a paused run', async () => {
    const r = await call('POST', '/api/projects', { name: 'Mark', settings: {} });
    const prod = await createProductionRecord(A.ctx, {
      projectId: r.body.id, title: 'T', scenario: 'idea_only', config: {}, inputs: {}, userId: null,
      stages: [{ key: 'visuals', title: 'Visuals', kind: 'creative', requiresApproval: false, applies: true, dependsOn: [] }],
    });
    const [s] = await getStages(A.ctx, prod.id);
    expect(s!.paused_run).toBe(false);
    await A.ctx.db.query(`UPDATE production_stages SET status='PROCESSING' WHERE id=$1`, [s!.id]);
    await pauseProduction(A.ctx, s!.id, new UsageLimitError(new Date(Date.now() + 3_600_000), LIMIT));
    expect((await getStages(A.ctx, prod.id))[0]).toMatchObject({ status: 'NOT_STARTED', paused_run: true });
  });
});
