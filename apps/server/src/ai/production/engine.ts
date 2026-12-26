import crypto from 'node:crypto';
import { FEEDBACK_STAGES, type ApprovalDecision, type ApprovalMode, type ApprovalPreset, type ProductionScenario, type StageState } from '@cutroom/shared';
import type { Ctx } from '../../http';
import type { Providers } from '../../providers';
import { enqueue } from '../../jobs';
import type { UsageLimitError } from '../../claude/controller';
import { MAX_REMAKES } from './recipes';
import { rememberNote } from './brand';
import { filmDir, filmTakeMs, restoreStageFiles, type FileRef } from '../crew/film';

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
  status: 'active' | 'paused' | 'completed' | 'failed' | 'cancelled';
  /** Set while status is 'paused': why, and when the production resumes by itself. */
  pause_reason: string | null;
  resume_at: Date | null;
  /** Consecutive low-memory pauses of the current heavy stage. */
  memory_pauses: number;
  config: Record<string, any>;
  inputs: Record<string, any>;
  current_stage: string | null;
  approval_preset: ApprovalPreset;
  /** The client whose brand profile shapes this film; null when none (or the client was deleted). */
  client_id: string | null;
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
  /** How a gate is approved; null on non-gate stages (see migration 6). */
  approval_mode: ApprovalMode | null;
  needs_review: boolean;
  depends_on: string[];
  inputs: Record<string, any> | null;
  outputs: Record<string, any> | null;
  reasoning: string;
  feedback: string | null;
  job_id: string | null;
  error: string | null;
  version: number;
  stale: boolean;
  /** The last run of this stage ended in a usage-limit pause, so its next run is a resume that keeps finished shots. */
  paused_run: boolean;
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

/** Left out by the plan, so it never runs. A stage that ran and found nothing to do (version > 0) can run again, e.g. once a voice is installed. */
export const plannedSkip = (s: Pick<StageRow, 'status' | 'version'>): boolean => s.status === 'SKIPPED' && s.version === 0;

/** Film-level gates: always the person's, whatever the preset. Every other gate is a department with a mode. */
const FILM_STAGES = ['concept', 'qc'];
export const isDepartment = (s: Pick<StageRow, 'stage_key' | 'approval_mode'>): boolean => s.approval_mode !== null && !FILM_STAGES.includes(s.stage_key);

export function presetMode(preset: ApprovalPreset, stageKey: string): ApprovalMode {
  if (FILM_STAGES.includes(stageKey) || preset === 'approval') return 'decide';
  if (preset === 'autonomous') return 'trust';
  return stageKey === 'storyboard' || stageKey === 'design' ? 'decide' : 'review';
}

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

/**
 * An idea_only visuals stage may spend two studio takes on each motion shot, and QC two takes on each shot it
 * re-makes, so those jobs get that time on top of the default; every other stage keeps the default.
 */
function stageTimeoutMs(ctx: Ctx, production: ProductionRow, stageKey: string, stages: StageRow[]): number {
  const base = ctx.cfg.jobTimeoutMs;
  if (production.scenario !== 'idea_only' && production.config?.engine !== 'crew') return base;
  const shot = 2 * ctx.cfg.studioTimeoutMs;
  const up = upstreamOutputs(stages);
  const scenes: any[] = up.storyboard?.scenes ?? up.concept?.scenes ?? [];
  if (production.config?.engine === 'crew') {
    // Every crew role may spend two takes. Visuals makes every scene; edit makes its requested scenes between two editor
    // runs; qc runs the final check twice around its re-makes, the editor and the sound.
    const film = 2 * filmTakeMs(ctx.cfg, scenes.reduce((n, s) => n + (Number(s?.durationSec) || 0), 0)); // a role on the whole film
    if (stageKey === 'visuals') return base + scenes.length * shot;
    if (stageKey === 'edit') return base + scenes.length * shot + 2 * film;
    if (stageKey === 'qc') return base + MAX_REMAKES * shot + 4 * film;
    return base + film - shot;
  }
  if (stageKey === 'qc') return base + MAX_REMAKES * shot;
  if (stageKey !== 'visuals') return base;
  return base + scenes.filter((s) => s?.render === 'motion2d' || s?.render === 'scene3d').length * shot;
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
  args: {
    projectId: string; title: string; scenario: ProductionScenario; config: object; inputs: object; userId: string | null; stages: StageDef[];
    /** Defaults to 'approval' (the person decides every gate). */
    approvalPreset?: ApprovalPreset;
    /** A client of the project's workspace (the caller checks). */
    clientId?: string | null;
  },
): Promise<ProductionRow> {
  const preset = args.approvalPreset ?? 'approval';
  return ctx.db.tx(async (t) => {
    const [p] = await t.query<ProductionRow>(
      `INSERT INTO productions(project_id, title, scenario, config, inputs, created_by, approval_preset, client_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [args.projectId, args.title, args.scenario, JSON.stringify(args.config), JSON.stringify(args.inputs), args.userId, preset, args.clientId ?? null],
    );
    let seq = 0;
    for (const s of args.stages) {
      await t.query(
        `INSERT INTO production_stages(production_id, stage_key, seq, title, kind, status, requires_approval, approval_mode, depends_on, reasoning)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [p!.id, s.key, seq++, s.title, s.kind, s.applies ? 'NOT_STARTED' : 'SKIPPED', s.requiresApproval,
          s.requiresApproval ? presetMode(preset, s.key) : null, s.dependsOn,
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
  if (production.status === 'paused') return { ok: false, reason: production.pause_reason ?? 'The production is paused.' };
  const stages = await getStages(ctx, production.id);
  const stage = stages.find((s) => s.stage_key === stageKey);
  if (!stage) return { ok: false, reason: 'Unknown stage' };
  if (plannedSkip(stage)) return { ok: false, reason: 'Stage is skipped for this scenario' };
  if (stage.status === 'PROCESSING') return { ok: false, reason: 'Stage is already running' };
  if (!depsSatisfied(stages, stage)) return { ok: false, reason: 'Upstream stages are not approved yet' };

  const wasUsed = SATISFIED.includes(stage.status);
  const nextVersion = stage.version + 1;
  // Together: a worker that takes the job first would find a stage that is not running, and leave it running for ever.
  const job = await ctx.db.tx(async (t) => {
    const j = await enqueue({ ...ctx, db: t }, 'production_stage', {
      projectId: production.project_id, userId: production.created_by,
      payload: { productionId: production.id, stageId: stage.id, version: nextVersion },
      dedupeKey: `prodstage:${stage.id}:v${nextVersion}`,
      maxAttempts: 1,
      timeoutMs: stageTimeoutMs(ctx, production, stageKey, stages),
    });
    await t.query(
      `UPDATE production_stages SET status='PROCESSING', version=$2, job_id=$3, error=NULL, stale=false, needs_review=false, updated_at=now() WHERE id=$1`,
      [stage.id, nextVersion, j.id],
    );
    return j;
  });
  await ctx.db.query('UPDATE productions SET current_stage=$2, status=$3, updated_at=now() WHERE id=$1', [
    production.id, stageKey, production.status === 'completed' ? 'active' : production.status,
  ]);
  await logEvent(ctx, production.id, stageKey, 'info', `Stage "${stage.title}" started (v${nextVersion}).`);
  if (wasUsed) await invalidateDownstream(ctx, production.id, stageKey, stages);
  return { ok: true, jobId: job.id };
}

/** Keys of the stages that (transitively) depend on `key`. */
function dependentKeys(all: StageRow[], key: string): Set<string> {
  const dependents = new Set<string>();
  let grew = true;
  while (grew) {
    grew = false;
    for (const s of all) {
      if (s.stage_key === key || dependents.has(s.stage_key)) continue;
      if (s.depends_on.some((k) => k === key || dependents.has(k))) {
        dependents.add(s.stage_key);
        grew = true;
      }
    }
  }
  return dependents;
}

/** Back to NOT_STARTED. A run in progress is cancelled: its result would be about work that no longer exists. */
async function resetStage(ctx: Ctx, s: StageRow): Promise<void> {
  if (s.status === 'PROCESSING' && s.job_id)
    await ctx.db.query(`UPDATE jobs SET status='cancelled', finished_at=now() WHERE id=$1 AND status IN ('queued','running')`, [s.job_id]);
  await ctx.db.query(
    `UPDATE production_stages SET status='NOT_STARTED', stale=true, needs_review=false, paused_run=false, outputs=NULL, reasoning='', error=NULL, job_id=NULL, updated_at=now() WHERE id=$1`,
    [s.id]);
}

/**
 * Resets stages that (transitively) depend on `changedKey` and had already progressed, so a changed
 * upstream decision never leaves stale approved work in place. They return to NOT_STARTED with a flag.
 */
export async function invalidateDownstream(ctx: Ctx, productionId: string, changedKey: string, stages?: StageRow[]): Promise<string[]> {
  const all = stages ?? (await getStages(ctx, productionId));
  const dependents = dependentKeys(all, changedKey);
  const reset: string[] = [];
  for (const s of all) {
    if (!dependents.has(s.stage_key)) continue;
    if (plannedSkip(s) || s.status === 'NOT_STARTED') continue;
    await resetStage(ctx, s);
    reset.push(s.stage_key);
  }
  if (reset.length) await logEvent(ctx, productionId, changedKey, 'warn', `Re-running "${changedKey}" invalidated downstream: ${reset.join(', ')}.`);
  return reset;
}

/** True while the run that asks is still the stage's own: not cancelled, reset, or started again (`version`) since. */
const isRunning = (s: StageRow | undefined, version?: number): s is StageRow =>
  !!s && s.status === 'PROCESSING' && (version === undefined || s.version === version);

/** Called by the job handler when an executor finishes. Persists outputs, versions and next state. */
export async function completeStage(ctx: Ctx, providers: Providers, stageId: string, outcome: StageOutcome, version?: number): Promise<void> {
  const [stage] = await ctx.db.query<StageRow>('SELECT * FROM production_stages WHERE id=$1', [stageId]);
  // If the stage was cancelled/invalidated while running, don't clobber it.
  if (!isRunning(stage, version)) return;
  // A gate waits for the person only in 'decide' mode; a gate with no stored mode stays a decide (the safe default).
  const mode = stage.requires_approval ? stage.approval_mode ?? 'decide' : null;
  const status: StageState = outcome.skip ? 'SKIPPED' : mode === 'decide' ? 'AWAITING_APPROVAL' : 'APPROVED';
  const flagged = !outcome.skip && mode === 'review';
  const reasoning = outcome.skip ? (outcome.skipReason ?? outcome.reasoning) : outcome.reasoning;
  await ctx.db.tx(async (t) => {
    await t.query(
      `UPDATE production_stages SET status=$2, outputs=$3, reasoning=$4, needs_review=$5, paused_run=false, error=NULL, job_id=NULL, updated_at=now() WHERE id=$1`,
      [stageId, status, JSON.stringify(outcome.outputs ?? {}), reasoning, flagged],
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
    outcome.skip ? `Stage "${stage.title}" skipped: ${reasoning}`
      : flagged ? `Stage "${stage.title}" approved, flagged for your review (Show me).`
      : mode === 'trust' ? `Stage "${stage.title}" approved automatically (Trust).`
      : `Stage "${stage.title}" ${status === 'APPROVED' ? 'completed' : 'awaiting approval'}.`);
  const prod = await getProduction(ctx, stage.production_id);
  if (prod) await maybeAdvance(ctx, providers, prod);
}

export async function failStage(ctx: Ctx, stageId: string, error: string, version?: number): Promise<void> {
  const [stage] = await ctx.db.query<StageRow>('SELECT * FROM production_stages WHERE id=$1', [stageId]);
  if (!isRunning(stage, version)) return;
  // A failed visuals run keeps its mark, so running it again keeps the shots that were already made.
  await ctx.db.query(`UPDATE production_stages SET status='FAILED', paused_run=paused_run AND stage_key='visuals', error=$2, job_id=NULL, updated_at=now() WHERE id=$1`, [stageId, error.slice(0, 2000)]);
  await logEvent(ctx, stage.production_id, stage.stage_key, 'error', `Stage "${stage.title}" failed: ${error}`);
}

/** How long after the reset the resume job runs, so the first call does not land on the very second the limit lifts. */
const RESUME_GRACE_MS = 2 * 60_000;

/**
 * A stage hit Claude's usage limit: it goes back to NOT_STARTED (not failed, version kept), the production is
 * paused, and a job resumes it once the limit resets. Nothing else advances while it is paused.
 */
export async function pauseProduction(ctx: Ctx, stageId: string, e: UsageLimitError, version?: number): Promise<void> {
  const at = e.resetsAt.toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' });
  await park(ctx, stageId, `Claude usage limit reached — resumes automatically at ${at}`, e.resetsAt, new Date(e.resetsAt.getTime() + RESUME_GRACE_MS), true, version);
}

/**
 * A heavy stage found too little free RAM before it started: the production waits and retries at `retryAt`.
 * It adds no paused_run marker (the executor never ran), and keeps one an earlier run left. Returns false if the stage is gone.
 */
export async function pauseForMemory(ctx: Ctx, stageId: string, reason: string, retryAt: Date): Promise<boolean> {
  return park(ctx, stageId, reason, retryAt, retryAt, false);
}

async function park(ctx: Ctx, stageId: string, reason: string, resumeAt: Date, jobAt: Date, pausedRun: boolean, version?: number): Promise<boolean> {
  const [stage] = await ctx.db.query<StageRow>('SELECT * FROM production_stages WHERE id=$1', [stageId]);
  if (!isRunning(stage, version)) return false; // cancelled or invalidated while it ran
  await ctx.db.query(`UPDATE production_stages SET status='NOT_STARTED', paused_run=paused_run OR $2, job_id=NULL, error=NULL, updated_at=now() WHERE id=$1`, [stageId, pausedRun]);
  const [p] = await ctx.db.query<ProductionRow>(
    `UPDATE productions SET status='paused', pause_reason=$2, resume_at=$3, updated_at=now() WHERE id=$1 AND status<>'cancelled' RETURNING *`,
    [stage.production_id, reason, resumeAt.toISOString()]);
  if (!p) return false;
  await enqueue(ctx, 'production_resume', {
    projectId: p.project_id, userId: p.created_by, payload: { productionId: p.id }, dedupeKey: `prodresume:${p.id}:${jobAt.getTime()}`,
    maxAttempts: 1, runAfter: jobAt,
  });
  await logEvent(ctx, p.id, stage.stage_key, 'warn', `${reason.replace(/\.$/, '')}. Stage "${stage.title}" will run again then.`);
  return true;
}

/** Un-pauses a production (when the limit resets, or when the person says so) and carries on. False if it was not paused. */
export async function resumeProduction(ctx: Ctx, providers: Providers, productionId: string, how: string): Promise<boolean> {
  const [p] = await ctx.db.query<ProductionRow>(
    `UPDATE productions SET status='active', pause_reason=NULL, resume_at=NULL, updated_at=now() WHERE id=$1 AND status='paused' RETURNING *`, [productionId]);
  if (!p) return false;
  // A resume job still waiting for the reset time is no longer needed (one running now is this one).
  await ctx.db.query(`UPDATE jobs SET status='cancelled', finished_at=now() WHERE type='production_resume' AND status='queued' AND payload->>'productionId'=$1`, [productionId]);
  await logEvent(ctx, productionId, null, 'info', `Production resumed (${how}).`);
  await maybeAdvance(ctx, providers, p);
  return true;
}

/**
 * Enqueues the next runnable stage (first NOT_STARTED stage whose deps are satisfied). Technical and
 * creative stages both auto-run; creative ones then pause at AWAITING_APPROVAL, which stops the chain
 * until a human decides. When nothing is runnable and all applicable stages are satisfied, the
 * production is marked completed.
 */
export async function maybeAdvance(ctx: Ctx, providers: Providers, production: ProductionRow): Promise<void> {
  if (production.status === 'paused' || production.status === 'cancelled') return;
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
    if (s.seq < start.seq || plannedSkip(s) || s.status === 'NOT_STARTED') continue;
    await resetStage(ctx, s);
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
  return stages.find((s) => !plannedSkip(s))?.stage_key ?? null;
}

/**
 * The stages that genuinely consume an asset of a given role — so changing (e.g.) a music track only
 * invalidates composition/export, not the concept, storyboard or generated images. Intersected with
 * the production's applicable stages by the caller.
 */
export function consumingStages(role: string): string[] {
  switch (role) {
    case 'music':
      return ['music', 'compose', 'qc', 'export']; // the music stage picks the track, so a new one must reach it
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
      return ['analyze', 'transcribe', 'sync', 'roughcut', 'broll', 'graphics', 'captions', 'sound', 'compose', 'qc', 'export'];
  }
}

/** Resets exactly the named stages (that are applicable and have progressed), leaving the rest intact. */
export async function invalidateStages(ctx: Ctx, productionId: string, keys: string[], cause: string): Promise<string[]> {
  const stages = await getStages(ctx, productionId);
  const set = new Set(keys);
  const reset: string[] = [];
  for (const s of stages) {
    if (!set.has(s.stage_key) || plannedSkip(s) || s.status === 'NOT_STARTED') continue;
    await resetStage(ctx, s);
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
  remember = false,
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
  if (remember && (decision === 'approved' || decision === 'changes')) await rememberNote(ctx, productionId, decision === 'approved' ? 'liked' : 'disliked', feedback);

  if (decision === 'approved') await maybeAdvance(ctx, providers, production);
  // A change request with feedback is an instruction to revise: run the stage again with it.
  // 'rejected' (and 'changes' without feedback) leave the chain paused for the person.
  else if (decision === 'changes' && feedback?.trim()) await enqueueStage(ctx, production, stageKey);
  return { ok: true };
}

/**
 * The person's change requests on this stage since it was last approved, oldest first. A new request on an approved
 * version also brings back the ones that led to it: a stage works from its inputs again, so it would lose them.
 */
export async function stageFeedback(ec: ExecCtx): Promise<string[]> {
  const rows = await ec.ctx.db.query<{ decision: string; feedback: string | null; stage_version: number }>(
    'SELECT decision, feedback, stage_version FROM production_approvals WHERE stage_id=$1 ORDER BY created_at, id', [ec.stage.id]);
  const lastApproval = rows.map((r) => r.decision).lastIndexOf('approved');
  const asks = (r: (typeof rows)[number]) => r.decision !== 'approved' && !!r.feedback?.trim();
  const asked = rows.slice(lastApproval + 1).filter(asks);
  if (asked.length && lastApproval >= 0) {
    // A request on version n made version n+1; a version nobody asked for was a fresh start.
    for (let v = rows[lastApproval]!.stage_version - 1; ; v--) {
      const led = rows.slice(0, lastApproval).filter((r) => asks(r) && r.stage_version === v);
      if (!led.length) break;
      asked.unshift(...led);
    }
  }
  return asked.map((r) => r.feedback!.trim());
}

/** Those requests as a note for one scene. They are about the whole film, so each scene is told which one it is. */
export const sceneRequest = (feedback: string[], n: number, total: number): string | undefined =>
  feedback.length ? `The person reviewing the film asked for this (you are making scene ${n + 1} of ${total}; apply what concerns it, ignore the rest): ${feedback.join(' / ')}` : undefined;

/** A stage's recorded versions, newest first, with whether the person approved each. */
export async function stageVersions(ctx: Ctx, productionId: string, stageKey: string) {
  const stage = await getStage(ctx, productionId, stageKey);
  if (!stage) return null;
  const rows = await ctx.db.query<{ version: number; outputs: unknown; reasoning: string; created_at: Date; approved: boolean }>(
    `SELECT v.version, v.outputs, v.reasoning, v.created_at,
            EXISTS (SELECT 1 FROM production_approvals a WHERE a.stage_id=v.stage_id AND a.stage_version=v.version AND a.decision='approved') AS approved
       FROM production_stage_versions v WHERE v.stage_id=$1 ORDER BY v.version DESC LIMIT 30`, [stage.id]);
  return { current: stage.version, versions: rows };
}

/**
 * Brings back an earlier version of a stage's work as its newest version. Work that depended on the current version is
 * reset, as a re-run would. A version the person approved comes back approved; any other goes through the stage's mode.
 */
export async function restoreStageVersion(
  ctx: Ctx, providers: Providers, productionId: string, stageKey: string, version: number, userId: string | null,
): Promise<{ ok: boolean; reason?: string }> {
  const production = await getProduction(ctx, productionId);
  if (!production) return { ok: false, reason: 'Production not found' };
  if (production.status === 'cancelled') return { ok: false, reason: 'The production is cancelled.' };
  const stages = await getStages(ctx, productionId);
  const stage = stages.find((s) => s.stage_key === stageKey);
  if (!stage) return { ok: false, reason: 'Stage not found' };
  if (stage.status === 'SKIPPED') return { ok: false, reason: 'Stage is skipped for this scenario' };
  if (stage.status === 'PROCESSING') return { ok: false, reason: `"${stage.title}" is running; restore it when it finishes.` };
  if (!depsSatisfied(stages, stage)) return { ok: false, reason: 'Upstream stages are not approved yet' };
  const busy = stages.find((s) => s.status === 'PROCESSING' && dependentKeys(stages, stageKey).has(s.stage_key));
  if (busy) return { ok: false, reason: `"${busy.title}" is running on this stage's work; restore when it finishes.` };
  if (version === stage.version) return { ok: false, reason: 'That is already the current version.' };
  const [old] = await ctx.db.query<{ outputs: unknown; reasoning: string }>(
    'SELECT outputs, reasoning FROM production_stage_versions WHERE stage_id=$1 AND version=$2', [stage.id, version]);
  if (!old) return { ok: false, reason: `Version ${version} of "${stage.title}" is not recorded.` };
  // A crew stage's work is also files in the film folder; the stages after it read those, not the outputs.
  const files = (old.outputs as { files?: FileRef[] } | null)?.files;
  if (production.config?.engine === 'crew' && Array.isArray(files)) {
    try { await restoreStageFiles(filmDir(ctx.cfg, productionId), stageKey, files); }
    catch (e) { return { ok: false, reason: `Version ${version} of "${stage.title}" cannot be put back: ${(e as Error).message}.` }; }
  }
  const [{ approved }] = await ctx.db.query<{ approved: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM production_approvals WHERE stage_id=$1 AND stage_version=$2 AND decision='approved') AS approved`, [stage.id, version]) as [{ approved: boolean }];
  const mode = stage.requires_approval ? stage.approval_mode ?? 'decide' : null;
  const status: StageState = approved || mode !== 'decide' ? 'APPROVED' : 'AWAITING_APPROVAL';
  const next = Math.max(stage.version, version) + 1;
  const reasoning = `Restored from v${version}. ${old.reasoning}`.trim();
  await ctx.db.tx(async (t) => {
    await t.query(
      `UPDATE production_stages SET status=$2, version=$3, outputs=$4, reasoning=$5, needs_review=$6, stale=false, paused_run=false, error=NULL, job_id=NULL, updated_at=now() WHERE id=$1`,
      [stage.id, status, next, JSON.stringify(old.outputs ?? {}), reasoning, !approved && mode === 'review']);
    await t.query('INSERT INTO production_stage_versions(stage_id, version, outputs, reasoning) VALUES ($1,$2,$3,$4)', [stage.id, next, JSON.stringify(old.outputs ?? {}), reasoning]);
    // Approval carries over with the work it was given for, under the new version number.
    if (approved) await t.query('INSERT INTO production_approvals(stage_id, decision, feedback, stage_version, user_id) VALUES ($1,$2,$3,$4,$5)', [stage.id, 'approved', `Restored v${version}`, next, userId]);
    // A finished production has work to redo again, as after a re-run.
    await t.query(`UPDATE productions SET status='active', current_stage=$2, updated_at=now() WHERE id=$1 AND status='completed'`, [productionId, stageKey]);
  });
  await logEvent(ctx, productionId, stageKey, 'info', `"${stage.title}" restored to v${version} (now v${next}).`);
  await invalidateDownstream(ctx, productionId, stageKey, stages);
  if (status === 'APPROVED') await maybeAdvance(ctx, providers, (await getProduction(ctx, productionId))!);
  return { ok: true };
}

/**
 * Sets a department's approval mode (never the film-level stages). A stage already waiting for the person is
 * released at once through the normal approval path when the new mode is review or trust; otherwise the mode
 * applies the next time the stage completes.
 */
export async function setStageMode(
  ctx: Ctx, providers: Providers, productionId: string, stageKey: string, mode: ApprovalMode, userId: string | null,
): Promise<{ ok: boolean; reason?: string }> {
  const stage = await getStage(ctx, productionId, stageKey);
  if (!stage) return { ok: false, reason: 'Stage not found' };
  if (!isDepartment(stage)) return { ok: false, reason: `"${stage.title}" has no approval level to change` };
  await ctx.db.query('UPDATE production_stages SET approval_mode=$2, updated_at=now() WHERE id=$1', [stage.id, mode]);
  await logEvent(ctx, productionId, stageKey, 'info', `Approval mode for "${stage.title}" changed: ${stage.approval_mode} -> ${mode}.`);
  if (stage.status === 'AWAITING_APPROVAL' && mode !== 'decide') {
    const res = await decideStage(ctx, providers, productionId, stageKey, 'approved', undefined, userId);
    if (res.ok && mode === 'review') {
      await ctx.db.query('UPDATE production_stages SET needs_review=true WHERE id=$1', [stage.id]);
      await logEvent(ctx, productionId, stageKey, 'info', `Stage "${stage.title}" approved, flagged for your review (Show me).`);
    }
  }
  return { ok: true };
}

/**
 * The person's verdict on a "Show me" stage that was approved for them. "ok" clears the flag. "changes" records the
 * request (as a user change request, which the stage executor reads through stageFeedback) and re-runs the stage,
 * which invalidates what depends on it, so it is refused while any dependent stage is running. "changes" also works on
 * a stage approved earlier: that is how a client's comments on the finished film go back into it.
 */
export async function reviewStage(
  ctx: Ctx, providers: Providers, productionId: string, stageKey: string, decision: 'ok' | 'changes', feedback: string | undefined, userId: string | null,
  remember = false,
): Promise<{ ok: boolean; reason?: string }> {
  const production = await getProduction(ctx, productionId);
  if (!production) return { ok: false, reason: 'Production not found' };
  const stages = await getStages(ctx, productionId);
  const stage = stages.find((s) => s.stage_key === stageKey);
  if (!stage) return { ok: false, reason: 'Stage not found' };
  if (!stage.needs_review && !(decision === 'changes' && FEEDBACK_STAGES.includes(stageKey) && stage.status === 'APPROVED')) return { ok: false, reason: `"${stage.title}" is not waiting for your review` };

  if (decision === 'ok') {
    await ctx.db.query('UPDATE production_stages SET needs_review=false, updated_at=now() WHERE id=$1', [stage.id]);
    await logEvent(ctx, productionId, stageKey, 'info', `User reviewed "${stage.title}": looks good (v${stage.version}).`);
    if (remember) await rememberNote(ctx, productionId, 'liked', feedback);
    return { ok: true };
  }
  const note = feedback?.trim();
  if (!note) return { ok: false, reason: 'Say what to change.' };
  if (production.status === 'cancelled') return { ok: false, reason: 'The production is cancelled.' };
  if (production.status === 'paused') return { ok: false, reason: production.pause_reason ?? 'The production is paused.' };
  const dependents = dependentKeys(stages, stageKey);
  const running = stages.find((s) => dependents.has(s.stage_key) && s.status === 'PROCESSING');
  if (running) return { ok: false, reason: `"${running.title}" is running and depends on "${stage.title}". Wait for it to finish, then ask again.` };

  await ctx.db.query('INSERT INTO production_approvals(stage_id, decision, feedback, stage_version, user_id) VALUES ($1,$2,$3,$4,$5)', [
    stage.id, 'changes', note, stage.version, userId,
  ]);
  await ctx.db.query('UPDATE production_stages SET feedback=$2, updated_at=now() WHERE id=$1', [stage.id, note]);
  await logEvent(ctx, productionId, stageKey, 'info', `User requested changes after review: ${note} (v${stage.version}).`);
  if (remember) await rememberNote(ctx, productionId, 'disliked', note);
  const res = await enqueueStage(ctx, production, stageKey);
  return res.ok ? { ok: true } : { ok: false, reason: res.reason };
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

export { upstreamOutputs, depsSatisfied, getStage, dependentKeys };
export const randomId = () => crypto.randomUUID();
