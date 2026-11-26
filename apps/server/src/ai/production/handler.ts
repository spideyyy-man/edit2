import { PermanentError, type Handler } from '../../jobs';
import type { Providers } from '../../providers';
import {
  completeStage, failStage, getProduction, getStages, upstreamOutputs, type ExecCtx, type StageRegistry, type StageRow,
} from './engine';
import { defaultRegistry } from './stages';

/**
 * Background handler for one production stage. It is restart-safe: if the process died mid-stage, the
 * worker re-queues the job and this re-runs the (idempotent) executor. Executor failures are recorded
 * on the stage (status FAILED) rather than crashing the job, so a user can re-run just that stage.
 *
 * A fake `registry` can be injected in tests to drive the state machine without Claude or ffmpeg.
 */
export function buildProductionHandler(providers: Providers, registry: StageRegistry = defaultRegistry): Handler {
  return async (jc) => {
    const { productionId, stageId } = jc.job.payload as { productionId: string; stageId: string };
    const production = await getProduction(jc, productionId);
    const [stage] = await jc.db.query<StageRow>('SELECT * FROM production_stages WHERE id=$1', [stageId]);
    if (!production || !stage) throw new PermanentError('Production or stage no longer exists');
    if (stage.status !== 'PROCESSING') return { skipped: stage.status }; // cancelled or invalidated while queued

    const exec = registry[stage.stage_key];
    if (!exec) {
      await failStage(jc, stageId, `No executor registered for stage "${stage.stage_key}"`);
      return { stage: stage.stage_key, failed: true };
    }
    const stages = await getStages(jc, productionId);
    const ec: ExecCtx = {
      ctx: jc, providers, production, stage, signal: jc.signal,
      upstream: upstreamOutputs(stages),
      log: (m, l) => jc.log(m, l),
      progress: (f) => jc.progress(f),
    };
    try {
      const outcome = await exec(ec);
      await completeStage(jc, providers, stageId, outcome);
      return { stage: stage.stage_key, ok: true };
    } catch (e) {
      await failStage(jc, stageId, e instanceof Error ? e.message : String(e));
      return { stage: stage.stage_key, failed: true };
    }
  };
}
