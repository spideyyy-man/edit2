import crypto from 'node:crypto';
import type { ApprovalDecision, ProductionScenario, StageState } from '@cutroom/shared';
import type { Ctx } from '../../http';
import type { Providers } from '../../providers';
import { enqueue } from '../../jobs';

/**
 * AI Production workflow engine.
 *
 * A production is a persistent, resumable, approval-driven state machine stored in Postgres. Each
 * stage carries its own status, IO, dependency edges, versioned output history and persisted
 * approvals. The engine:
 *   - plans scenario-appropriate stages (irrelevant ones are SKIPPED, not forced),
 *   - auto-advances by enqueuing the next runnable stage as a background job, pausing at any stage
 *     that needs a human approval (Claude never approves its own creative work),
 *   - persists every approval/rejection/change-request and the exact stage version it applies to,
 *   - invalidates downstream work when an earlier approved decision is re-run (dependency tracking),
 *   - resumes cleanly after a server restart (the job worker re-queues interrupted stage jobs).
 *
 * This module is the pure state machine + persistence. The actual per-stage work lives in a
 * StageRegistry of executors (see stages.ts); the job handler (handler.ts) runs them. Tests inject a
 * fake registry to exercise the machine deterministically without Claude or ffmpeg.
 */

export interface ProductionRow {
  id: string;
  project_id: string;
  title: string;
  scenario: ProductionScenario;
  status: 'active' | 'completed' | 'failed' | 'cancelled';
  config: Record<string, any>;
  inputs: Record<string, any>;
  current_stage: string | null;
  created_by: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface StageRow {
  id: string;
  production_id: string;
  stage_key: string;
  seq: number;
  title: string;
  kind: 'technical' | 'creative';
  status: StageState;
  requires_approval: boolean;
  depends_on: string[];
  inputs: Record<string, any> | null;
  outputs: Record<string, any> | null;
  reasoning: string;
  feedback: string | null;
  job_id: string | null;
  error: string | null;
  version: number;
  stale: boolean;
  created_at: Date;
  updated_at: Date;
}

/** A planned stage before it is persisted. */
export interface StageDef {
  key: string;
  title: string;
  kind: 'technical' | 'creative';
  requiresApproval: boolean;
  /** False => persisted immediately as SKIPPED with `skipReason`. */
  applies: boolean;
  skipReason?: string;
  dependsOn: string[];
}

export interface StageOutcome {
  outputs: Record<string, unknown>;
  reasoning: string;
  /** Assets the stage generated/sourced (recorded for provenance). */
  producedAssets?: { assetId: string | null; provider: string; source: 'real' | 'rule' | 'manual' | 'unavailable'; meta?: object }[];
  /** The stage decided there was nothing to do (e.g. provider unavailable) — persisted as SKIPPED. */
  skip?: boolean;
  skipReason?: string;
}

export interface ExecCtx {
  ctx: Ctx;
  providers: Providers;
  production: ProductionRow;
  stage: StageRow;
  signal: AbortSignal;
  /** Outputs of upstream stages that are APPROVED or SKIPPED, keyed by stage_key. */
  upstream: Record<string, Record<string, any>>;
  log(message: string, level?: 'info' | 'warn' | 'error'): Promise<void>;
  progress(fraction: number): Promise<void>;
}

export type StageExecutor = (ec: ExecCtx) => Promise<StageOutcome>;
export type StageRegistry = Record<string, StageExecutor>;

const SATISFIED: StageState[] = ['APPROVED', 'SKIPPED'];

export async function logEvent(ctx: Ctx, productionId: string, stageKey: string | null, level: string, message: string) {
  await ctx.db.query('INSERT INTO production_events(production_id, stage_key, level, message) VALUES ($1,$2,$3,$4)', [
    productionId, stageKey, level, message.slice(0, 2000),
  ]);
}

export async function getProduction(ctx: Ctx, id: string): Promise<ProductionRow | null> {
  const [p] = await ctx.db.query<ProductionRow>('SELECT * FROM productions WHERE id=$1', [id]);
  return p ?? null;
}

export async function getStages(ctx: Ctx, productionId: string): Promise<StageRow[]> {
  return ctx.db.query<StageRow>('SELECT * FROM production_stages WHERE production_id=$1 ORDER BY seq', [productionId]);
}

async function getStage(ctx: Ctx, productionId: string, stageKey: string): Promise<StageRow | null> {
  const [s] = await ctx.db.query<StageRow>('SELECT * FROM production_stages WHERE production_id=$1 AND stage_key=$2', [productionId, stageKey]);
  return s ?? null;
}

/** Outputs of upstream stages that are satisfied (APPROVED/SKIPPED), for an executor to read. */
function upstreamOutputs(stages: StageRow[]): Record<string, Record<string, any>> {
  const out: Record<string, Record<string, any>> = {};
  for (const s of stages) if (SATISFIED.includes(s.status) && s.outputs) out[s.stage_key] = s.outputs;
  return out;
}

function depsSatisfied(stages: StageRow[], stage: StageRow): boolean {
  const byKey = new Map(stages.map((s) => [s.stage_key, s]));
  return stage.depends_on.every((k) => {
    const d = byKey.get(k);
    return !d || SATISFIED.includes(d.status);
  });
}

/** Creates a production and persists its planned stages. Skipped stages are stored as SKIPPED up front. */
export async function createProductionRecord(
  ctx: Ctx,
  args: { projectId: string; title: string; scenario: ProductionScenario; config: object; inputs: object; userId: string | null; stages: StageDef[] },
): Promise<ProductionRow> {
  return ctx.db.tx(async (t) => {
    const [p] = await t.query<ProductionRow>(
      `INSERT INTO productions(project_id, title, scenario, config, inputs, created_by)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
      [args.projectId, args.title, args.scenario, JSON.stringify(args.config), JSON.stringify(args.inputs), args.userId],
    );
    let seq = 0;
    for (const s of args.stages) {
      await t.query(
        `INSERT INTO production_stages(production_id, stage_key, seq, title, kind, status, requires_approval, depends_on, reasoning)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [p!.id, s.key, seq++, s.title, s.kind, s.applies ? 'NOT_STARTED' : 'SKIPPED', s.requiresApproval, s.dependsOn,
          s.applies ? '' : (s.skipReason ?? 'Not applicable to this scenario.')],
      );
    }
    await t.query('INSERT INTO production_events(production_id, level, message) VALUES ($1,$2,$3)', [
      p!.id, 'info', `Production created (${args.scenario}). ${args.stages.filter((s) => s.applies).length} active stages.`,
    ]);
    return p!;
  });
}

/**
 * Enqueues a stage to run as a background job. Guards that upstream deps are satisfied. Bumps the
 * stage version so approvals/history pin to this exact run. Re-running a stage that was already
 * APPROVED invalidates everything downstream (dependency invalidation).
 */
export async function enqueueStage(ctx: Ctx, production: ProductionRow, stageKey: string): Promise<{ ok: boolean; reason?: string; jobId?: string }> {
  const stages = await getStages(ctx, production.id);
  const stage = stages.find((s) => s.stage_key === stageKey);
  if (!stage) return { ok: false, reason: 'Unknown stage' };
  if (stage.status === 'SKIPPED') return { ok: false, reason: 'Stage is skipped for this scenario' };
  if (stage.status === 'PROCESSING') return { ok: false, reason: 'Stage is already running' };
  if (!depsSatisfied(stages, stage)) return { ok: false, reason: 'Upstream stages are not approved yet' };

  const wasApproved = stage.status === 'APPROVED';
  const nextVersion = stage.version + 1;
  const job = await enqueue(ctx, 'production_stage', {
    projectId: production.project_id,
    payload: { productionId: production.id, stageId: stage.id, version: nextVersion },
    dedupeKey: `prodstage:${stage.id}:v${nextVersion}`,
    maxAttempts: 1,
  });
  await ctx.db.query(
    `UPDATE production_stages SET status='PROCESSING', version=$2, job_id=$3, error=NULL, stale=false, updated_at=now() WHERE id=$1`,
    [stage.id, nextVersion, job.id],
  );
  await ctx.db.query('UPDATE productions SET current_stage=$2, status=$3, updated_at=now() WHERE id=$1', [
    production.id, stageKey, production.status === 'completed' ? 'active' : production.status,
  ]);
  await logEvent(ctx, production.id, stageKey, 'info', `Stage "${stage.title}" started (v${nextVersion}).`);
  if (wasApproved) await invalidateDownstream(ctx, production.id, stageKey, stages);
  return { ok: true, jobId: job.id };
}

/**
 * Resets stages that (transitively) depend on `changedKey` and had already progressed, so a changed
 * upstream decision never leaves stale approved work in place. They return to NOT_STARTED with a flag.
 */
export async function invalidateDownstream(ctx: Ctx, productionId: string, changedKey: string, stages?: StageRow[]): Promise<string[]> {
  const all = stages ?? (await getStages(ctx, productionId));
  const dependents = new Set<string>();
  let grew = true;
  while (grew) {
    grew = false;
    for (const s of all) {
      if (s.stage_key === changedKey) continue;
      if (dependents.has(s.stage_key)) continue;
      if (s.depends_on.some((k) => k === changedKey || dependents.has(k))) {
        dependents.add(s.stage_key);
        grew = true;
      }
    }
  }
  const reset: string[] = [];
  for (const s of all) {
    if (!dependents.has(s.stage_key)) continue;
    if (s.status === 'SKIPPED' || s.status === 'NOT_STARTED') continue;
    await ctx.db.query(
      `UPDATE production_stages SET status='NOT_STARTED', stale=true, outputs=NULL, reasoning='', error=NULL, job_id=NULL, updated_at=now() WHERE id=$1`,
      [s.id],
    );
    reset.push(s.stage_key);
  }
  if (reset.length) await logEvent(ctx, productionId, changedKey, 'warn', `Re-running "${changedKey}" invalidated downstream: ${reset.join(', ')}.`);
  return reset;
}

/** Called by the job handler when an executor finishes. Persists outputs, versions and next state. */
export async function completeStage(ctx: Ctx, providers: Providers, stageId: string, outcome: StageOutcome): Promise<void> {
  const [stage] = await ctx.db.query<StageRow>('SELECT * FROM production_stages WHERE id=$1', [stageId]);
  if (!stage) return;
  // If the stage was cancelled/invalidated while running, don't clobber it.
  if (stage.status !== 'PROCESSING') return;
  const status: StageState = outcome.skip ? 'SKIPPED' : stage.requires_approval ? 'AWAITING_APPROVAL' : 'APPROVED';
  const reasoning = outcome.skip ? (outcome.skipReason ?? outcome.reasoning) : outcome.reasoning;
  await ctx.db.tx(async (t) => {
    await t.query(
      `UPDATE production_stages SET status=$2, outputs=$3, reasoning=$4, error=NULL, job_id=NULL, updated_at=now() WHERE id=$1`,
      [stageId, status, JSON.stringify(outcome.outputs ?? {}), reasoning],
    );
    await t.query('INSERT INTO production_stage_versions(stage_id, version, outputs, reasoning) VALUES ($1,$2,$3,$4)', [
      stageId, stage.version, JSON.stringify(outcome.outputs ?? {}), reasoning,
    ]);
    for (const a of outcome.producedAssets ?? [])
      await t.query('INSERT INTO production_assets(production_id, stage_key, asset_id, provider, source, meta) VALUES ($1,$2,$3,$4,$5,$6)', [
        stage.production_id, stage.stage_key, a.assetId, a.provider, a.source, JSON.stringify(a.meta ?? {}),
      ]);
  });
  await logEvent(ctx, stage.production_id, stage.stage_key, 'info',
    outcome.skip ? `Stage "${stage.title}" skipped: ${reasoning}` : `Stage "${stage.title}" ${status === 'APPROVED' ? 'completed' : 'awaiting approval'}.`);
  const prod = await getProduction(ctx, stage.production_id);
  if (prod) await maybeAdvance(ctx, providers, prod);
}

export async function failStage(ctx: Ctx, stageId: string, error: string): Promise<void> {
  const [stage] = await ctx.db.query<StageRow>('SELECT * FROM production_stages WHERE id=$1', [stageId]);
  if (!stage || stage.status !== 'PROCESSING') return;
  await ctx.db.query(`UPDATE production_stages SET status='FAILED', error=$2, job_id=NULL, updated_at=now() WHERE id=$1`, [stageId, error.slice(0, 2000)]);
  await logEvent(ctx, stage.production_id, stage.stage_key, 'error', `Stage "${stage.title}" failed: ${error}`);
}

/**
 * Enqueues the next runnable stage (first NOT_STARTED stage whose deps are satisfied). Technical and
 * creative stages both auto-run; creative ones then pause at AWAITING_APPROVAL, which stops the chain
 * until a human decides. When nothing is runnable and all applicable stages are satisfied, the
 * production is marked completed.
 */
export async function maybeAdvance(ctx: Ctx, providers: Providers, production: ProductionRow): Promise<void> {
  const stages = await getStages(ctx, production.id);
  if (stages.some((s) => s.status === 'PROCESSING')) return;
  if (stages.some((s) => s.status === 'AWAITING_APPROVAL')) {
    await ctx.db.query('UPDATE productions SET current_stage=$2, updated_at=now() WHERE id=$1', [
      production.id, stages.find((s) => s.status === 'AWAITING_APPROVAL')!.stage_key]);
    return; // wait for the human
  }
  const next = stages.find((s) => s.status === 'NOT_STARTED' && depsSatisfied(stages, s));
  if (next) {
    await enqueueStage(ctx, production, next.stage_key);
    return;
  }
  // Nothing runnable. If every applicable stage is satisfied, the production is done.
  const pending = stages.filter((s) => !SATISFIED.includes(s.status));
  if (!pending.length) {
    await ctx.db.query(`UPDATE productions SET status='completed', current_stage=NULL, updated_at=now() WHERE id=$1 AND status='active'`, [production.id]);
    await logEvent(ctx, production.id, null, 'info', 'Production completed: all stages approved.');
  }
}

/**
 * Resets a stage and every later applicable stage back to NOT_STARTED (stale), preserving SKIPPED
 * stages. Used when inputs change after a production has started (post-start media management), so the
 * pipeline re-runs from the affected point without silently keeping work that no longer matches.
 */
export async function resetFrom(ctx: Ctx, productionId: string, stageKey: string): Promise<string[]> {
  const stages = await getStages(ctx, productionId);
  const start = stages.find((s) => s.stage_key === stageKey);
  if (!start) return [];
  const reset: string[] = [];
  for (const s of stages) {
    if (s.seq < start.seq || s.status === 'SKIPPED' || s.status === 'NOT_STARTED') continue;
    await ctx.db.query(
      `UPDATE production_stages SET status='NOT_STARTED', stale=true, outputs=NULL, reasoning='', error=NULL, job_id=NULL, updated_at=now() WHERE id=$1`,
      [s.id]);
    reset.push(s.stage_key);
  }
  if (reset.length) {
    await ctx.db.query(`UPDATE productions SET status='active', updated_at=now() WHERE id=$1`, [productionId]);
    await logEvent(ctx, productionId, stageKey, 'warn', `Inputs changed — reset from "${stageKey}": ${reset.join(', ')}.`);
  }
  return reset;
}

/** The first applicable (non-skipped) stage in the plan — where a media change must re-run from. */
export function firstApplicableStage(stages: StageRow[]): string | null {
  return stages.find((s) => s.status !== 'SKIPPED')?.stage_key ?? null;
}

/**
 * The stages that genuinely consume an asset of a given role — so changing (e.g.) a music track only
 * invalidates composition/export, not the concept, storyboard or generated images. Intersected with
 * the production's applicable stages by the caller.
 */
export function consumingStages(role: string): string[] {
  switch (role) {
    case 'music':
    case 'sfx':
      return ['compose', 'qc', 'export'];
    case 'voiceover':
      return ['voiceover', 'compose', 'qc', 'export'];
    case 'broll':
    case 'graphic':
    case 'logo':
      return ['broll', 'compose', 'qc', 'export'];
    // Primary footage / speech feeds everything that reads the footage.
    default:
      return ['analyze', 'transcribe', 'sync', 'roughcut', 'broll', 'captions', 'compose', 'qc', 'export'];
  }
}

/** Resets exactly the named stages (that are applicable and have progressed), leaving the rest intact. */
export async function invalidateStages(ctx: Ctx, productionId: string, keys: string[], cause: string): Promise<string[]> {
  const stages = await getStages(ctx, productionId);
  const set = new Set(keys);
  const reset: string[] = [];
  for (const s of stages) {
    if (!set.has(s.stage_key) || s.status === 'SKIPPED' || s.status === 'NOT_STARTED') continue;
    await ctx.db.query(
      `UPDATE production_stages SET status='NOT_STARTED', stale=true, outputs=NULL, reasoning='', error=NULL, job_id=NULL, updated_at=now() WHERE id=$1`,
      [s.id]);
    reset.push(s.stage_key);
  }
  if (reset.length) {
    await ctx.db.query(`UPDATE productions SET status='active', updated_at=now() WHERE id=$1 AND status<>'cancelled'`, [productionId]);
    await logEvent(ctx, productionId, null, 'warn', `${cause} — invalidated: ${reset.join(', ')}.`);
  }
  return reset;
}

/** Records a user approval decision and advances or invalidates accordingly. Claude never calls this. */
export async function decideStage(
  ctx: Ctx, providers: Providers, productionId: string, stageKey: string, decision: ApprovalDecision, feedback: string | undefined, userId: string | null,
): Promise<{ ok: boolean; reason?: string }> {
  const production = await getProduction(ctx, productionId);
  if (!production) return { ok: false, reason: 'Production not found' };
  const stage = await getStage(ctx, productionId, stageKey);
  if (!stage) return { ok: false, reason: 'Stage not found' };
  if (stage.status !== 'AWAITING_APPROVAL')
    return { ok: false, reason: `Stage is ${stage.status}, not awaiting approval` };

  await ctx.db.query('INSERT INTO production_approvals(stage_id, decision, feedback, stage_version, user_id) VALUES ($1,$2,$3,$4,$5)', [
    stage.id, decision, feedback ?? null, stage.version, userId,
  ]);
  const nextStatus: StageState = decision === 'approved' ? 'APPROVED' : decision === 'rejected' ? 'REJECTED' : 'REVISION_REQUESTED';
  await ctx.db.query('UPDATE production_stages SET status=$2, feedback=$3, updated_at=now() WHERE id=$1', [stage.id, nextStatus, feedback ?? null]);
  await logEvent(ctx, productionId, stageKey, 'info', `User ${decision}${feedback ? `: ${feedback}` : ''} (v${stage.version}).`);

  if (decision === 'approved') await maybeAdvance(ctx, providers, production);
  // A change request with feedback is an instruction to revise: run the stage again with it.
  // 'rejected' (and 'changes' without feedback) leave the chain paused for the person.
  else if (decision === 'changes' && feedback?.trim()) await enqueueStage(ctx, production, stageKey);
  return { ok: true };
}

/** Cancels a production: stops the chain and marks it cancelled (in-flight jobs are cancelled by the worker). */
export async function cancelProduction(ctx: Ctx, app: { worker?: { cancel(id: string): void } }, productionId: string): Promise<void> {
  const running = await ctx.db.query<{ job_id: string | null }>(
    `SELECT job_id FROM production_stages WHERE production_id=$1 AND status='PROCESSING' AND job_id IS NOT NULL`, [productionId]);
  for (const r of running) if (r.job_id) {
    await ctx.db.query(`UPDATE jobs SET status='cancelled', finished_at=now() WHERE id=$1 AND status IN ('queued','running')`, [r.job_id]);
    app.worker?.cancel(r.job_id);
  }
  await ctx.db.query(`UPDATE production_stages SET status='NOT_STARTED', job_id=NULL WHERE production_id=$1 AND status='PROCESSING'`, [productionId]);
  await ctx.db.query(`UPDATE productions SET status='cancelled', updated_at=now() WHERE id=$1`, [productionId]);
  await logEvent(ctx, productionId, null, 'warn', 'Production cancelled by user.');
}

export { upstreamOutputs, depsSatisfied, getStage };
export const randomId = () => crypto.randomUUID();
