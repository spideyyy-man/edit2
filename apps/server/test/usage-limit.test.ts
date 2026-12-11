import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { testApp, session } from './helpers';
import type { App } from '../src/app';
import { ClaudeController, UsageLimitError, parseUsageLimitReset, type ClaudeSpawner } from '../src/claude/controller';
import { Worker } from '../src/jobs';
import { buildHandlers } from '../src/processing';
import { buildProductionHandler, buildProductionResumeHandler } from '../src/ai/production/handler';
import {
  createProductionRecord, enqueueStage, getProduction, getStages, maybeAdvance, pauseProduction,
  type StageDef, type StageRegistry,
} from '../src/ai/production/engine';

// Pause and resume on the Claude usage limit (spec 2026-12-10 §3b): the controller throws a typed error, every
// Claude caller lets it through, and the stage handler parks the production until the limit resets.

let A: App;
let cleanup: () => Promise<void>;
let call: Awaited<ReturnType<typeof session>>['call'];
beforeAll(async () => {
  const t = await testApp();
  A = t.A; cleanup = t.cleanup;
  ({ call } = await session(A, 'limit-owner@example.com'));
}, 120_000);
afterAll(() => cleanup());
afterEach(() => vi.useRealTimers());

const LIMIT = "You've hit your weekly limit · resets Dec 10, 4:30pm (Asia/Kolkata)";
const iso = (d: Date) => d.toISOString();

describe('parseUsageLimitReset', () => {
  const now = new Date('2026-12-08T10:00:00Z'); // 15:30 on Dec 8 in Asia/Kolkata (UTC+5:30)

  it('reads a dated reset in the named zone', () => {
    expect(iso(parseUsageLimitReset(LIMIT, now))).toBe('2026-12-10T11:00:00.000Z');
  });

  it('reads a time today, or tomorrow when it has already passed', () => {
    expect(iso(parseUsageLimitReset('resets 4:40pm (Asia/Kolkata)', now))).toBe('2026-12-08T11:10:00.000Z');
    expect(iso(parseUsageLimitReset("You've hit your session limit · resets 12:40am (Asia/Kolkata)", now))).toBe('2026-12-08T19:10:00.000Z');
  });

  it('rolls a dated reset that already passed into next year, and reads a bare hour', () => {
    expect(iso(parseUsageLimitReset('resets Jan 2, 9am (UTC)', new Date('2026-12-30T00:00:00Z')))).toBe('2027-01-02T09:00:00.000Z');
  });

  it('falls back to 30 minutes from now when it cannot read the time or the zone', () => {
    const later = '2026-12-08T10:30:00.000Z';
    expect(iso(parseUsageLimitReset("You've hit your weekly limit", now))).toBe(later);
    expect(iso(parseUsageLimitReset('resets whenever', now))).toBe(later);
    expect(iso(parseUsageLimitReset('resets 4:30pm (Mars/Olympus)', now))).toBe(later);
  });
});

describe('the controller latch', () => {
  /** A controller whose CLI always answers with the limit; counts real spawns (not the --version probe). */
  function limited() {
    let spawned = 0;
    const spawner = (async (_exe: string, args: string[]) => {
      if (args[0] === '--version') return { code: 0, stdout: '2.1.0', stderr: '', timedOut: false };
      spawned++;
      return { code: 0, stdout: JSON.stringify({ is_error: true, subtype: 'success', result: LIMIT }), stderr: '', timedOut: false };
    }) as unknown as ClaudeSpawner;
    return { ctl: new ClaudeController('claude', null, spawner), spawned: () => spawned };
  }

  it('throws UsageLimitError with the reset time, then fails fast without spawning until it passes', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-08T10:00:00Z'));
    const { ctl, spawned } = limited();
    const first = await ctl.run('hi').catch((e) => e);
    expect(first).toBeInstanceOf(UsageLimitError);
    expect(iso(first.resetsAt)).toBe('2026-12-10T11:00:00.000Z');
    expect(first.message).toMatch(/usage limit/i);
    expect(spawned()).toBe(1);

    await expect(ctl.run('again')).rejects.toBeInstanceOf(UsageLimitError);
    await expect(ctl.runJson('again')).rejects.toBeInstanceOf(UsageLimitError);
    await expect(ctl.runAgent('again', { cwd: '.', tools: '', allowedTools: '', maxTurns: 1, timeoutMs: 1000 })).rejects.toBeInstanceOf(UsageLimitError);
    expect(spawned()).toBe(1);

    vi.setSystemTime(new Date('2026-12-10T11:00:01Z')); // the limit has reset: ask the CLI again
    await expect(ctl.run('later')).rejects.toBeInstanceOf(UsageLimitError);
    expect(spawned()).toBe(2);
  });

  it('clearUsageLimit lifts the latch for a manual resume', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-08T10:00:00Z'));
    const { ctl, spawned } = limited();
    await ctl.run('hi').catch(() => {});
    ctl.clearUsageLimit();
    await ctl.run('retry').catch(() => {});
    expect(spawned()).toBe(2);
  });

  it('leaves other failures as results, not throws', async () => {
    const spawner = (async (_e: string, args: string[]) => args[0] === '--version'
      ? { code: 0, stdout: '2.1.0', stderr: '', timedOut: false }
      : { code: 0, stdout: JSON.stringify({ is_error: true, subtype: 'error_max_turns', result: 'too many turns' }), stderr: '', timedOut: false }) as unknown as ClaudeSpawner;
    const r = await new ClaudeController('claude', null, spawner).run('hi');
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/too many turns/);
  });
});

// ---- the production pause ----

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const PLAN: StageDef[] = [
  { key: 'concept', title: 'Concept', kind: 'technical', requiresApproval: false, applies: true, dependsOn: [] },
  { key: 'script', title: 'Script', kind: 'technical', requiresApproval: false, applies: true, dependsOn: ['concept'] },
];

async function newProduction(plan: StageDef[] = PLAN) {
  const r = await call('POST', '/api/projects', { name: 'Limit', settings: { brief: 'why the ocean has two tides' } });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  const prod = await createProductionRecord(A.ctx, { projectId: r.body.id, title: 'T', scenario: 'idea_only', config: {}, inputs: {}, userId: null, stages: plan });
  return { prod, projectId: r.body.id as string };
}

function workerFor(reg: StageRegistry, claude?: unknown) {
  const providers = { ...A.providers, ...(claude ? { claude: claude as never } : {}) };
  return new Worker(A.ctx, buildHandlers(providers, {
    production_stage: buildProductionHandler(providers, reg),
    production_resume: buildProductionResumeHandler(providers),
  }), 1);
}

/** Runs claimable jobs until none is running or due (a queued job with a future run_after is left alone). */
async function settle(w: Worker) {
  for (let i = 0; i < 150; i++) {
    await w.tick();
    const [{ n }] = await A.ctx.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM jobs WHERE status='running' OR (status='queued' AND run_after <= now())`) as [{ n: number }];
    if (n === 0) return;
    await sleep(100);
  }
  throw new Error('jobs did not settle');
}

const resumeJobs = (productionId: string) =>
  A.ctx.db.query<{ id: string; status: string; run_after: Date }>(`SELECT id, status, run_after FROM jobs WHERE type='production_resume' AND payload->>'productionId'=$1`, [productionId]);

describe('a stage that hits the usage limit pauses its production', () => {
  it('parks the stage and production, queues a delayed resume, then resumes and finishes', async () => {
    const resetsAt = new Date(Date.now() + 3_600_000);
    let ran = 0;
    const reg: StageRegistry = {
      concept: async () => { if (++ran === 1) throw new UsageLimitError(resetsAt, LIMIT); return { outputs: { concept: 'v2' }, reasoning: 'second run' }; },
      script: async () => ({ outputs: { lines: [] }, reasoning: 'script' }),
    };
    const { prod } = await newProduction();
    const w = workerFor(reg);
    await maybeAdvance(A.ctx, A.providers, prod);
    await settle(w);

    const [concept, script] = await getStages(A.ctx, prod.id);
    expect(concept).toMatchObject({ stage_key: 'concept', status: 'NOT_STARTED', version: 1, error: null, job_id: null });
    expect(script!.status).toBe('NOT_STARTED'); // nothing advanced
    const p = (await getProduction(A.ctx, prod.id))!;
    expect(p.status).toBe('paused');
    expect(p.pause_reason).toMatch(/^Claude usage limit reached — resumes automatically at /);
    expect(p.resume_at!.getTime()).toBe(resetsAt.getTime());
    const ev = await A.ctx.db.query<{ message: string; level: string }>('SELECT message, level FROM production_events WHERE production_id=$1', [prod.id]);
    expect(ev.some((e) => /usage limit/i.test(e.message) && e.level !== 'error')).toBe(true);
    expect(ev.some((e) => /failed/i.test(e.message))).toBe(false);

    const jobs = await resumeJobs(prod.id);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.status).toBe('queued');
    expect(jobs[0]!.run_after.getTime()).toBe(resetsAt.getTime() + 2 * 60_000);

    // A paused production does not advance by any route.
    await maybeAdvance(A.ctx, A.providers, p);
    expect((await enqueueStage(A.ctx, p, 'concept')).ok).toBe(false);
    expect((await getStages(A.ctx, prod.id)).map((s) => s.status)).toEqual(['NOT_STARTED', 'NOT_STARTED']);
    expect((await call('POST', `/api/productions/${prod.id}/stages/concept/run`)).status).toBe(409);
    await settle(w);
    expect(ran).toBe(1);

    // The reset time comes; the worker runs the resume job and the production carries on.
    await A.ctx.db.query('UPDATE jobs SET run_after=now() WHERE id=$1', [jobs[0]!.id]);
    await settle(w);
    expect(ran).toBe(2);
    const after = (await getProduction(A.ctx, prod.id))!;
    expect(after).toMatchObject({ status: 'completed', pause_reason: null, resume_at: null });
    const done = await getStages(A.ctx, prod.id);
    expect(done.map((s) => s.status)).toEqual(['APPROVED', 'APPROVED']);
    expect(done[0]!.version).toBe(2);
    expect((await resumeJobs(prod.id)).map((j) => j.status)).toEqual(['succeeded']);
  }, 60_000);

  it('a critic that hits the limit pauses the stage instead of being skipped', async () => {
    let runs = 0;
    const reg: StageRegistry = { concept: async () => ({ outputs: { concept: `v${++runs}` }, reasoning: '' }) };
    const ctl = { runJson: async () => { throw new UsageLimitError(new Date(Date.now() + 3_600_000), LIMIT); }, run: async () => { throw new Error('unused'); } };
    const { prod } = await newProduction([{ key: 'concept', title: 'Concept', kind: 'creative', requiresApproval: true, applies: true, dependsOn: [] }]);
    const w = workerFor(reg, ctl);
    await maybeAdvance(A.ctx, A.providers, prod);
    await settle(w);
    expect(runs).toBe(1);
    const [stage] = await getStages(A.ctx, prod.id);
    expect(stage).toMatchObject({ status: 'NOT_STARTED', error: null, outputs: null });
    expect((await getProduction(A.ctx, prod.id))!.status).toBe('paused');
    const ev = await A.ctx.db.query<{ message: string }>('SELECT message FROM production_events WHERE production_id=$1', [prod.id]);
    expect(ev.some((e) => /critic skipped/i.test(e.message))).toBe(false);
  }, 60_000);
});

describe('POST /api/productions/:pid/resume', () => {
  it('resumes now, clears the controller latch, cancels the queued resume job, and needs write access', async () => {
    const { prod, projectId } = await newProduction();
    await maybeAdvance(A.ctx, A.providers, prod);
    const [running] = await getStages(A.ctx, prod.id);
    await pauseProduction(A.ctx, running!.id, new UsageLimitError(new Date(Date.now() + 3_600_000), LIMIT));
    expect((await getProduction(A.ctx, prod.id))!.status).toBe('paused');

    // A viewer in the owner's workspace may read but not resume.
    const [ws] = (await call('GET', '/api/workspaces')).body as { id: string }[];
    const inv = (await call('POST', `/api/workspaces/${ws!.id}/invites`, { email: 'limit-viewer@example.com', role: 'viewer' })).body;
    const viewer = await session(A, 'limit-viewer@example.com');
    expect((await viewer.call('POST', `/api/invites/${String(inv.path).split('/').pop()}/accept`)).status).toBe(200);
    expect((await viewer.call('GET', `/api/productions/${prod.id}`)).body.production).toMatchObject({ status: 'paused', pause_reason: expect.stringMatching(/usage limit/i) });
    expect((await viewer.call('POST', `/api/productions/${prod.id}/resume`)).status).toBe(403);
    expect((await getProduction(A.ctx, prod.id))!.status).toBe('paused');

    let cleared = 0;
    const saved = A.providers.claude;
    (A.providers as { claude: unknown }).claude = { clearUsageLimit: () => { cleared++; } };
    try {
      const r = await call('POST', `/api/productions/${prod.id}/resume`);
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      expect(r.body.production).toMatchObject({ status: 'active', pause_reason: null, resume_at: null });
      expect(cleared).toBe(1);
      // Idempotent: a second click on an already-resumed production is not an error.
      expect((await call('POST', `/api/productions/${prod.id}/resume`)).status).toBe(200);
      expect(cleared).toBe(1);
    } finally {
      (A.providers as { claude: unknown }).claude = saved;
    }
    expect((await getStages(A.ctx, prod.id))[0]).toMatchObject({ status: 'PROCESSING', version: 2 });
    expect((await resumeJobs(prod.id)).map((j) => j.status)).toEqual(['cancelled']);
    const audit = await A.ctx.db.query(`SELECT 1 FROM audit_log WHERE project_id=$1 AND action='production.resume'`, [projectId]);
    expect(audit).toHaveLength(1);
  }, 60_000);
});

describe('HTTP routes that call Claude', () => {
  it('answer 429 with the reason when the usage limit is hit', async () => {
    const { projectId } = await newProduction();
    const saved = A.providers.claude;
    const resetsAt = new Date(Date.now() + 3_600_000);
    (A.providers as { claude: unknown }).claude = { runJson: async () => { throw new UsageLimitError(resetsAt, LIMIT); }, cachedStatus: null };
    try {
      const r = await call('POST', `/api/projects/${projectId}/creative/concept`);
      expect(r.status, JSON.stringify(r.body)).toBe(429);
      expect(r.body).toMatchObject({ code: 'usage_limit', resetsAt: iso(resetsAt) });
      expect(r.body.error).toMatch(/usage limit/i);
    } finally {
      (A.providers as { claude: unknown }).claude = saved;
    }
  }, 60_000);
});
