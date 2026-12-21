import os from 'node:os';
import type { JobType } from '@cutroom/shared';
import type { Ctx } from './http';

export interface JobRow {
  id: string;
  project_id: string;
  asset_id: string | null;
  /** Whose Claude the job uses. Null on jobs queued before people had their own. */
  user_id: string | null;
  type: JobType;
  status: string;
  payload: Record<string, any>;
  result: unknown;
  error: string | null;
  progress: number;
  attempts: number;
  max_attempts: number;
  timeout_ms: number;
}

export interface JobContext extends Ctx {
  job: JobRow;
  signal: AbortSignal;
  log(message: string, level?: 'info' | 'warn' | 'error'): Promise<void>;
  progress(fraction: number): Promise<void>;
}

export type Handler = (jc: JobContext) => Promise<unknown>;

/** Errors that retrying cannot fix (bad input, missing provider). */
export class PermanentError extends Error {}

export interface EnqueueOpts {
  projectId: string;
  assetId?: string | null;
  /** The person the work is for. Left out inside a job, it is that job's person. */
  userId?: string | null;
  payload?: object;
  /** While a job with this key is queued/running, enqueue returns the existing job instead of duplicating it. */
  dedupeKey?: string;
  maxAttempts?: number;
  timeoutMs?: number;
  /** Earliest time a worker may claim the job (default: now). */
  runAfter?: Date;
}

export async function enqueue(ctx: Ctx, type: JobType, o: EnqueueOpts): Promise<JobRow> {
  const rows = await ctx.db.query<JobRow>(
    `INSERT INTO jobs(project_id, asset_id, type, payload, dedupe_key, max_attempts, timeout_ms, run_after, user_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,coalesce($8::timestamptz, now()),$9)
     ON CONFLICT (dedupe_key) WHERE status IN ('queued','running') DO NOTHING RETURNING *`,
    [o.projectId, o.assetId ?? null, type, JSON.stringify(o.payload ?? {}), o.dedupeKey ?? null, o.maxAttempts ?? 2, o.timeoutMs ?? ctx.cfg.jobTimeoutMs, o.runAfter?.toISOString() ?? null,
      o.userId ?? (ctx as Partial<JobContext>).job?.user_id ?? null],
  );
  if (rows[0]) return rows[0];
  const [existing] = await ctx.db.query<JobRow>(`SELECT * FROM jobs WHERE dedupe_key = $1 AND status IN ('queued','running')`, [o.dedupeKey]);
  return existing!;
}

export class Worker {
  readonly id = `${os.hostname()}:${process.pid}:${Math.random().toString(36).slice(2, 6)}`;
  private running = new Map<string, AbortController>();
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;

  constructor(
    private ctx: Ctx, private handlers: Partial<Record<JobType, Handler>>, private concurrency: number,
    /** Runs before each job, e.g. to pick up settings changed in another process. */
    private beforeJob?: () => Promise<void>,
  ) {}

  async start(opts: { recoverAll?: boolean } = {}) {
    // Recovery: jobs left 'running' by a dead worker go back to the queue (counted as an attempt).
    await this.ctx.db.query(
      `UPDATE jobs SET status='queued', locked_at=NULL, locked_by=NULL
        WHERE status='running' AND ($1 OR locked_at < now() - (timeout_ms + 60000) * interval '1 millisecond')`,
      [!!opts.recoverAll],
    );
    this.timer = setInterval(() => void this.tick(), 750);
  }

  async stop() {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    for (const c of this.running.values()) c.abort();
  }

  cancel(jobId: string): boolean {
    const c = this.running.get(jobId);
    c?.abort();
    return !!c;
  }

  /** Claims and runs jobs until concurrency is full. Exposed for tests. */
  async tick(): Promise<void> {
    while (!this.stopped && this.running.size < this.concurrency) {
      const [job] = await this.ctx.db.query<JobRow>(
        `UPDATE jobs SET status='running', locked_at=now(), locked_by=$1, attempts=attempts+1, started_at=coalesce(started_at, now())
          WHERE id = (SELECT id FROM jobs WHERE status='queued' AND run_after <= now() ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED)
          RETURNING *`,
        [this.id],
      );
      if (!job) return;
      const ac = new AbortController();
      this.running.set(job.id, ac);
      void this.execute(job, ac).finally(() => this.running.delete(job.id));
    }
  }

  /** Runs queued jobs to completion (tests / CLI). */
  async drain(timeoutMs = 120_000): Promise<void> {
    const until = Date.now() + timeoutMs;
    for (;;) {
      await this.tick();
      const [{ n } = { n: 0 }] = await this.ctx.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM jobs WHERE status IN ('queued','running')`);
      if (n === 0 && this.running.size === 0) return;
      if (Date.now() > until) throw new Error('drain timed out');
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  private async execute(job: JobRow, ac: AbortController) {
    const db = this.ctx.db;
    const log: JobContext['log'] = async (message, level = 'info') => {
      await db.query('INSERT INTO job_events(job_id, level, message) VALUES ($1,$2,$3)', [job.id, level, message.slice(0, 2000)]);
    };
    let lastProgress = 0;
    const progress: JobContext['progress'] = async (f) => {
      const p = Math.max(0, Math.min(1, f));
      if (p - lastProgress < 0.02 && p < 1) return; // throttle writes
      lastProgress = p;
      await db.query('UPDATE jobs SET progress=$2, locked_at=now() WHERE id=$1', [job.id, p]);
    };
    const timer = setTimeout(() => ac.abort(), job.timeout_ms);
    const handler = this.handlers[job.type];
    try {
      if (!handler) throw new PermanentError(`No handler for job type ${job.type}`);
      await this.beforeJob?.();
      await log(`Started (attempt ${job.attempts}/${job.max_attempts})`);
      const result = await handler({ ...this.ctx, job, signal: ac.signal, log, progress });
      const [cur] = await db.query<{ status: string }>('SELECT status FROM jobs WHERE id=$1', [job.id]);
      if (cur?.status === 'cancelled') return;
      await db.query(`UPDATE jobs SET status='succeeded', result=$2, progress=1, error=NULL, finished_at=now(), locked_at=NULL WHERE id=$1`, [
        job.id, JSON.stringify(result ?? null),
      ]);
      await log('Succeeded');
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      const [cur] = await db.query<{ status: string }>('SELECT status FROM jobs WHERE id=$1', [job.id]);
      if (cur?.status === 'cancelled') {
        await log('Cancelled', 'warn');
        return;
      }
      const retry = !(e instanceof PermanentError) && job.attempts < job.max_attempts;
      await log(`${retry ? 'Failed, will retry' : 'Failed'}: ${msg}`, 'error');
      await db.query(
        retry
          ? `UPDATE jobs SET status='queued', error=$2, locked_at=NULL, locked_by=NULL, run_after = now() + interval '5 seconds' WHERE id=$1`
          : `UPDATE jobs SET status='failed', error=$2, finished_at=now(), locked_at=NULL WHERE id=$1`,
        [job.id, msg.slice(0, 2000)],
      );
      if (!retry && job.type === 'probe' && job.asset_id)
        await db.query(`UPDATE assets SET status='failed', error=$2, updated_at=now() WHERE id=$1`, [job.asset_id, msg.slice(0, 500)]);
      if (!retry && job.type === 'render' && job.payload.exportId)
        await db.query(`UPDATE exports SET status='failed', error=$2, finished_at=now() WHERE id=$1`, [job.payload.exportId, msg.slice(0, 500)]);
    } finally {
      clearTimeout(timer);
    }
  }
}
