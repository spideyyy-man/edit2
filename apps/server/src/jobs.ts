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
  /** Runs `fn`, which only waits for other jobs, without holding this job's place: those jobs may need it to start. */
  whileWaiting?<T>(fn: () => Promise<T>): Promise<T>;
}

export type Handler = (jc: JobContext) => Promise<unknown>;

/** Errors that retrying cannot fix (bad input, missing provider). */
export class PermanentError extends Error {}

/** Why a job's signal is aborted when the server is closing: the job goes back to the queue, as if it had not run. */
export class ShutdownError extends Error {
  constructor() { super('EDIT2 is closing; this runs again when it starts.'); }
}

/** Why a job's signal is aborted when it has used its time. */
export class TimeLimitError extends Error {
  constructor(ms: number) { super(`Stopped after ${Math.round(ms / 60_000)} minutes, the longest this may take.`); }
}

/** Times a job may be found half-done after a crash, on top of its own attempts, before it is taken for the cause. */
const CRASH_RETRIES = 2;
const RECOVER_EVERY_MS = 60_000;
/** Short jobs people wait for: one of them may run beside a full house of long film work. */
const QUICK: JobType[] = ['probe', 'production_resume'];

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

/**
 * A production's export step is done once its render is queued. A render that then fails opens the step again, so the
 * production does not call itself finished without a film; a retry of that render that works closes it.
 */
export async function settleExport(db: Ctx['db'], exportId: string, error: string | null): Promise<void> {
  const [s] = await db.query<{ production_id: string }>(
    `UPDATE production_stages SET status=$2, error=$3, updated_at=now()
      WHERE stage_key='export' AND status=$4 AND outputs->>'exportId'=$1 RETURNING production_id`,
    [exportId, error ? 'FAILED' : 'APPROVED', error?.slice(0, 2000) ?? null, error ? 'APPROVED' : 'FAILED']);
  if (!s) return;
  await db.query('UPDATE productions SET status=$2, updated_at=now() WHERE id=$1 AND status=$3',
    [s.production_id, error ? 'active' : 'completed', error ? 'completed' : 'active']);
  await db.query(`INSERT INTO production_events(production_id, stage_key, level, message) VALUES ($1,'export',$2,$3)`,
    [s.production_id, error ? 'error' : 'info', error ? `The export could not be rendered: ${error}`.slice(0, 2000) : 'The export was rendered.']);
}

export class Worker {
  readonly id = `${os.hostname()}:${process.pid}:${Math.random().toString(36).slice(2, 6)}`;
  private running = new Map<string, { ac: AbortController; done: Promise<void> }>();
  /** The job in the extra place for QUICK ones, if any. */
  private quick: string | null = null;
  /** Running jobs that wait for other jobs (their place is free), and those done waiting that want a place back. */
  private waiting = 0;
  private returning = 0;
  private timer: NodeJS.Timeout | null = null;
  private recoveredAt = 0;
  private stopped = false;

  constructor(
    private ctx: Ctx, private handlers: Partial<Record<JobType, Handler>>, private concurrency: number,
    /** Runs before each job, e.g. to pick up settings changed in another process. */
    private beforeJob?: () => Promise<void>,
  ) {}

  async start(opts: { recoverAll?: boolean } = {}) {
    await this.recover(!!opts.recoverAll);
    this.timer = setInterval(() => void this.poll().catch((e) => console.error('worker:', e)), 750);
  }

  /** Jobs left 'running' by a dead worker go back to the queue (counted as an attempt), unless they keep bringing it down. */
  private async recover(all: boolean) {
    this.recoveredAt = Date.now();
    const left = await this.ctx.db.query<JobRow>(
      `UPDATE jobs SET status='queued', locked_at=NULL, locked_by=NULL
        WHERE status='running' AND NOT (id = ANY($2::uuid[])) AND ($1 OR locked_at < now() - (timeout_ms + 60000) * interval '1 millisecond') RETURNING *`,
      [all, [...this.running.keys()]],
    );
    for (const job of left) if (job.attempts >= job.max_attempts + CRASH_RETRIES)
      await this.fail(job, `EDIT2 stopped ${job.attempts} times while this was running, so it was not started again. Close other apps, then run it again.`);
  }

  private async poll() {
    if (Date.now() - this.recoveredAt > RECOVER_EVERY_MS) await this.recover(false); // another worker may have died since
    await this.tick();
  }

  /** Stops claiming, puts running jobs back in the queue and waits a little for them, so the database can close after. */
  async stop() {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    const jobs = [...this.running.values()];
    for (const j of jobs) j.ac.abort(new ShutdownError());
    let t: NodeJS.Timeout | undefined;
    await Promise.race([Promise.allSettled(jobs.map((j) => j.done)), new Promise((r) => { t = setTimeout(r, 5000); })]);
    clearTimeout(t);
  }

  cancel(jobId: string): boolean {
    const j = this.running.get(jobId);
    j?.ac.abort();
    return !!j;
  }

  private get active() { return this.running.size - this.waiting - this.returning - (this.quick ? 1 : 0); }

  private async whileWaiting<T>(signal: AbortSignal, fn: () => Promise<T>): Promise<T> {
    this.waiting++;
    try { return await fn(); } finally {
      this.waiting--;
      this.returning++; // tick starts nothing new until this job has its place back
      while (this.active >= this.concurrency && !signal.aborted) await new Promise((r) => setTimeout(r, 200));
      this.returning--;
    }
  }

  /** Claims and runs jobs until concurrency is full. Exposed for tests. */
  async tick(): Promise<void> {
    if (this.running.size) { // cancelled in the database: by another process, or because an earlier step is made again
      const gone = await this.ctx.db.query<{ id: string }>(`SELECT id FROM jobs WHERE id = ANY($1::uuid[]) AND status='cancelled'`, [[...this.running.keys()]]);
      for (const { id } of gone) this.cancel(id);
    }
    while (!this.stopped && this.active + this.returning < this.concurrency) if (!await this.claim(false)) return;
    if (!this.stopped && !this.quick) await this.claim(true);
  }

  /** Starts the oldest job that is due, or the oldest QUICK one in the extra place. False when there is none. */
  private async claim(quick: boolean): Promise<boolean> {
    const [job] = await this.ctx.db.query<JobRow>(
      `UPDATE jobs SET status='running', locked_at=now(), locked_by=$1, attempts=attempts+1, started_at=coalesce(started_at, now())
        WHERE id = (SELECT id FROM jobs WHERE status='queued' AND run_after <= now() AND ($2::text[] IS NULL OR type = ANY($2)) ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED)
        RETURNING *`,
      [this.id, quick ? QUICK : null],
    );
    if (!job) return false;
    if (quick) this.quick = job.id;
    const ac = new AbortController();
    const done = this.execute(job, ac).catch((e) => console.error(`job ${job.id}:`, e)).finally(() => {
      this.running.delete(job.id);
      if (this.quick === job.id) this.quick = null;
    });
    this.running.set(job.id, { ac, done });
    if (this.stopped) ac.abort(new ShutdownError()); // stop() ran while this job was being claimed
    return true;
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
    const timer = setTimeout(() => ac.abort(new TimeLimitError(job.timeout_ms)), job.timeout_ms);
    const handler = this.handlers[job.type];
    try {
      if (!handler) throw new PermanentError(`No handler for job type ${job.type}`);
      await this.beforeJob?.();
      await log(`Started (attempt ${job.attempts}/${job.max_attempts})`);
      const result = await handler({ ...this.ctx, job, signal: ac.signal, log, progress, whileWaiting: (fn) => this.whileWaiting(ac.signal, fn) });
      const [cur] = await db.query<{ status: string }>('SELECT status FROM jobs WHERE id=$1', [job.id]);
      if (cur?.status === 'cancelled') return;
      await db.query(`UPDATE jobs SET status='succeeded', result=$2, progress=1, error=NULL, finished_at=now(), locked_at=NULL WHERE id=$1`, [
        job.id, JSON.stringify(result ?? null),
      ]);
      if (job.type === 'render' && job.payload.exportId) await settleExport(db, job.payload.exportId, null);
      await log('Succeeded');
    } catch (e) {
      const cause = ac.signal.reason instanceof TimeLimitError ? ac.signal.reason : e;
      const msg = cause instanceof Error ? cause.message : String(cause);
      const [cur] = await db.query<{ status: string }>('SELECT status FROM jobs WHERE id=$1', [job.id]);
      if (cur?.status === 'cancelled') {
        await log('Cancelled', 'warn');
        return;
      }
      if (ac.signal.reason instanceof ShutdownError) {
        await db.query(`UPDATE jobs SET status='queued', attempts=greatest(attempts-1, 0), locked_at=NULL, locked_by=NULL WHERE id=$1`, [job.id]);
        await log(ac.signal.reason.message, 'warn');
        return;
      }
      // A second go at work that used all its time would only take as long again.
      const retry = !(cause instanceof PermanentError) && !(cause instanceof TimeLimitError) && job.attempts < job.max_attempts;
      await log(`${retry ? 'Failed, will retry' : 'Failed'}: ${msg}`, 'error');
      if (retry) await db.query(`UPDATE jobs SET status='queued', error=$2, locked_at=NULL, locked_by=NULL, run_after = now() + interval '5 seconds' WHERE id=$1`, [job.id, msg.slice(0, 2000)]);
      else await this.fail(job, msg);
    } finally {
      clearTimeout(timer);
    }
  }

  /** A job that will not run again: whatever waits for it says so, too. */
  private async fail(job: JobRow, msg: string) {
    const db = this.ctx.db;
    await db.query(`UPDATE jobs SET status='failed', error=$2, finished_at=now(), locked_at=NULL WHERE id=$1`, [job.id, msg.slice(0, 2000)]);
    if (job.type === 'probe' && job.asset_id)
      await db.query(`UPDATE assets SET status='failed', error=$2, updated_at=now() WHERE id=$1`, [job.asset_id, msg.slice(0, 500)]);
    if (job.type === 'render' && job.payload.exportId) {
      await db.query(`UPDATE exports SET status='failed', error=$2, finished_at=now() WHERE id=$1`, [job.payload.exportId, msg.slice(0, 500)]);
      await settleExport(db, job.payload.exportId, msg);
    }
    if (job.type === 'production_stage')
      await db.query(`UPDATE production_stages SET status='FAILED', error=$2, job_id=NULL, updated_at=now() WHERE job_id=$1 AND status='PROCESSING'`, [job.id, msg.slice(0, 2000)]);
  }
}
