import os from 'node:os';
import { PermanentError, settleExport, ShutdownError, TimeLimitError, type Handler } from '../../jobs';
import { rethrowIfLimit, UsageLimitError } from '../../claude/controller';
import { providersFor, type Providers } from '../../providers';
import {
  completeStage, failStage, getProduction, getStages, logEvent, maybeAdvance, pauseForMemory, pauseProduction, resumeProduction, upstreamOutputs,
  type ExecCtx, type StageExecutor, type StageOutcome, type StageRegistry, type StageRow,
} from './engine';
import { isCrew } from '../crew/voice';
import { defaultRegistry } from './stages';
import { projectFrame } from './compose';
import { recipeFor, type CriticId } from './recipes';
import { briefBlock } from '../creative';
import { brandFor } from './brand';
import { ensureRenderRoom } from '../../routes/assets';
import { runCritics, summarizeForCritic } from '../critique';

/**
 * Reviews a finished stage with its recipe's critics before it waits for the person (spec 2026-12-07 §5.5).
 * A "must" issue is recorded as a reviewer change request (user_id NULL, so the executor reads it through
 * stageFeedback like any other) and the executor runs once more. The critics never re-review the
 * revision, and a revision that throws keeps the first output: the person always gets something to judge.
 */
async function critiqueAndRevise(ec: ExecCtx, exec: StageExecutor, first: StageOutcome, ids: CriticId[]): Promise<StageOutcome> {
  const { settings } = await projectFrame(ec.ctx, ec.production.project_id);
  const summary = summarizeForCritic(ec.stage.stage_key, first.outputs ?? {}, briefBlock(settings, await brandFor(ec.ctx, ec.production)));
  const critique = await runCritics(ec.providers.claude, ids, { stageKey: ec.stage.stage_key, summary }, ec.signal,
    (id, why) => void logEvent(ec.ctx, ec.production.id, ec.stage.stage_key, 'warn', `The ${id} critic skipped this stage: ${why}`.slice(0, 500)));
  let outcome = first;
  if (critique.verdict === 'revise') {
    await ec.ctx.db.query('INSERT INTO production_approvals(stage_id, decision, feedback, stage_version, user_id) VALUES ($1,$2,$3,$4,NULL)', [
      ec.stage.id, 'changes', critique.issues.map((i) => `Reviewer notes (${i.critic}): ${i.note}`).join('\n'), ec.stage.version,
    ]);
    await logEvent(ec.ctx, ec.production.id, ec.stage.stage_key, 'info',
      `Reviewers asked for ${critique.issues.filter((i) => i.severity === 'must').length} fix(es); revising once before approval.`);
    try {
      outcome = await exec(ec);
      critique.revised = true;
    } catch (e) {
      rethrowIfLimit(e);
      await logEvent(ec.ctx, ec.production.id, ec.stage.stage_key, 'warn',
        `The reviewers' revision failed (${e instanceof Error ? e.message : String(e)}); keeping the first version.`.slice(0, 500));
    }
  }
  return { ...outcome, outputs: { ...(outcome.outputs ?? {}), critique } };
}

/** A stage's error is seen by everyone on the project, so it does not say "your" Claude. */
const CREATOR_NOT_CONNECTED = 'This production runs on its creator\'s Claude, which is not connected. The creator can connect it in Settings, under "Your Claude", then run this again.';

/** Stages that render or encode, so they need free RAM before they start. */
const HEAVY_STAGES = new Set(['visuals', 'qc', 'compose', 'export', 'rhythm', 'design', 'edit']);
/** `sound` renders and mixes only in a crew production; every other recipe keeps its stage ungated. */
/** Minutes to wait after each consecutive low-memory pause; once spent, the stage fails. */
const MEMORY_BACKOFF_MIN = [2, 5, 10, 15, 30, 30];

/**
 * Background handler for one production stage. It is restart-safe: if the process died mid-stage, the
 * worker re-queues the job and this re-runs the (idempotent) executor. Executor failures are recorded
 * on the stage (status FAILED) rather than crashing the job, so a user can re-run just that stage.
 *
 * A fake `registry` can be injected in tests to drive the state machine without Claude or ffmpeg.
 */
export function buildProductionHandler(providers: Providers, registry: StageRegistry = defaultRegistry, freeMemBytes: () => number = os.freemem): Handler {
  return async (jc) => {
    const { productionId, stageId, version } = jc.job.payload as { productionId: string; stageId: string; version?: number };
    const production = await getProduction(jc, productionId);
    const [stage] = await jc.db.query<StageRow>('SELECT * FROM production_stages WHERE id=$1', [stageId]);
    if (!production || !stage) throw new PermanentError('Production or stage no longer exists');
    if (stage.status !== 'PROCESSING' || (version !== undefined && stage.version !== version)) { // cancelled or invalidated while queued
      // Or finished by this very job, just before a crash kept the chain from going on.
      if (stage.version === version && (stage.status === 'APPROVED' || stage.status === 'SKIPPED') && production.status === 'active') await maybeAdvance(jc, providers, production);
      return { skipped: stage.status };
    }

    const exec = registry[stage.stage_key];
    if (!exec) {
      await failStage(jc, stageId, `No executor registered for stage "${stage.stage_key}"`);
      return { stage: stage.stage_key, failed: true };
    }
    // The creator's Claude, also when a teammate approved the step before. An export renders an approved film and needs none.
    const mine = await providersFor(providers, production.created_by);
    if (mine.connect && stage.stage_key !== 'export') {
      await failStage(jc, stageId, CREATOR_NOT_CONNECTED);
      return { stage: stage.stage_key, failed: true };
    }
    const inCloud = stage.stage_key === 'export' && (await projectFrame(jc, production.project_id)).settings.renderIn === 'cloud';
    if (!inCloud && (HEAVY_STAGES.has(stage.stage_key) || (stage.stage_key === 'sound' && isCrew(production)))) {
      const free = Math.floor(freeMemBytes() / 1024 / 1024);
      const floor = jc.cfg.stageMinFreeMb;
      if (free < floor) {
        const reason = `Waiting for free memory: ${free} MB free, ${stage.stage_key} needs ${floor} MB. Close other apps, or press Resume now.`;
        if (production.memory_pauses >= MEMORY_BACKOFF_MIN.length) {
          await failStage(jc, stageId, reason);
          return { stage: stage.stage_key, failed: true };
        }
        await jc.db.query('UPDATE productions SET memory_pauses=memory_pauses+1 WHERE id=$1', [productionId]);
        await pauseForMemory(jc, stageId, reason, new Date(Date.now() + MEMORY_BACKOFF_MIN[production.memory_pauses]! * 60_000));
        return { stage: stage.stage_key, paused: true };
      }
      try { await ensureRenderRoom(jc); } catch (e) {
        await failStage(jc, stageId, (e as Error).message);
        return { stage: stage.stage_key, failed: true };
      }
      if (production.memory_pauses) await jc.db.query('UPDATE productions SET memory_pauses=0 WHERE id=$1', [productionId]);
    }
    // Only a resume of a paused run may reuse shots; any other run starts the stage's shot cache afresh.
    // The mark goes on while it runs, so a run cut off by a closing server or a crash is a resume too when it runs again.
    if (!stage.paused_run) {
      await jc.db.query('DELETE FROM production_shot_cache WHERE production_id=$1 AND stage_key=$2', [productionId, stage.stage_key]);
      await jc.db.query('UPDATE production_stages SET paused_run=true WHERE id=$1', [stageId]);
    }
    const stages = await getStages(jc, productionId);
    const ec: ExecCtx = {
      ctx: jc, providers: mine, production, stage, signal: jc.signal,
      upstream: upstreamOutputs(stages),
      log: (m, l) => jc.log(m, l),
      progress: (f) => jc.progress(f),
    };
    try {
      let outcome = await exec(ec);
      const critics = stage.requires_approval && !outcome.skip ? recipeFor(production.scenario)?.critics?.[stage.stage_key] ?? [] : [];
      if (critics.length) outcome = await critiqueAndRevise(ec, exec, outcome, critics);
      // Work cut off by the signal may have come back as a poorer result instead of an error.
      if (jc.signal.aborted) throw jc.signal.reason;
      await completeStage(jc, mine, stageId, outcome, version);
      if (outcome.outputs?.exportId) { // the render may have failed before this step was marked done
        const [x] = await jc.db.query<{ error: string | null }>(`SELECT error FROM exports WHERE id=$1 AND status='failed'`, [outcome.outputs.exportId]);
        if (x) await settleExport(jc.db, String(outcome.outputs.exportId), x.error ?? 'The render failed.');
      }
      return { stage: stage.stage_key, ok: true };
    } catch (e) {
      if (jc.signal.reason instanceof ShutdownError) throw e; // the worker queues it again
      if (e instanceof UsageLimitError) {
        await pauseProduction(jc, stageId, e, version);
        return { stage: stage.stage_key, paused: true };
      }
      const cause = jc.signal.reason instanceof TimeLimitError ? jc.signal.reason : e;
      await failStage(jc, stageId, cause instanceof Error ? cause.message : String(cause), version);
      return { stage: stage.stage_key, failed: true };
    }
  };
}

/** Runs once the usage limit has reset: un-pauses the production and lets the chain carry on. */
export function buildProductionResumeHandler(providers: Providers): Handler {
  return async (jc) => {
    const { productionId } = jc.job.payload as { productionId: string };
    return { resumed: await resumeProduction(jc, providers, productionId, 'usage limit reset') };
  };
}
