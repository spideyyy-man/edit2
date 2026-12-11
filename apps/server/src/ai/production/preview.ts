import crypto from 'node:crypto';
import type { Timeline } from '@cutroom/shared';
import type { Ctx } from '../../http';
import { enqueue } from '../../jobs';
import type { ExecCtx } from './engine';

/** A QC preview render of the current timeline (captions burned in, mastered) with the render's own file checks. */
export interface Preview { file: string; duration: number; checks: { id: string; ok: boolean; warn?: boolean; detail: string }[]; exportId: string }

export type WaitForJobs = (ctx: Ctx, ids: string[], signal: AbortSignal, timeoutMs?: number) => Promise<void>;

export async function renderPreview(ec: ExecCtx, tl: { data: Timeline; revision: number }, waitForJobs: WaitForJobs): Promise<Preview> {
  const exportId = crypto.randomUUID();
  const settings = { resolution: '720p', quality: 'draft', audioBitrateKbps: 128, burnCaptions: true, preview: true };
  await ec.ctx.db.query('INSERT INTO exports(id, project_id, settings, timeline_revision) VALUES ($1,$2,$3,$4)', [exportId, ec.production.project_id, JSON.stringify(settings), tl.revision]);
  const job = await enqueue(ec.ctx, 'render', { projectId: ec.production.project_id, payload: { exportId, settings, timeline: tl.data }, maxAttempts: 1 });
  await ec.ctx.db.query('UPDATE exports SET job_id=$2 WHERE id=$1', [exportId, job.id]);
  await waitForJobs(ec.ctx, [job.id], ec.signal, 30 * 60_000);
  const [row] = await ec.ctx.db.query<{ status: string; error: string | null; storage_key: string | null; probe: any; qc: any }>('SELECT status, error, storage_key, probe, qc FROM exports WHERE id=$1', [exportId]);
  if (!row || row.status !== 'succeeded' || !row.storage_key) throw new Error(`QC preview render failed: ${row?.error ?? row?.status ?? 'missing'}`);
  return { file: ec.ctx.storage.pathFor(row.storage_key), duration: Number(row.probe?.duration ?? 0), checks: row.qc?.checks ?? [], exportId };
}
