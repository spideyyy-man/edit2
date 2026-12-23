import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { MIGRATIONS } from './migrations';

/** Minimal parameterized-SQL interface implemented by both node-postgres and PGlite. */
export interface Db {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  tx<T>(fn: (db: Db) => Promise<T>): Promise<T>;
  close(): Promise<void>;
  /** A copy of the whole database as a .tar.gz (embedded database only). */
  dump?(): Promise<Blob>;
  kind: 'pg' | 'pglite';
}

pg.types.setTypeParser(20, Number); // int8 -> number (sizes < 2^53)

export async function openDb(databaseUrl: string, dataDir: string): Promise<Db> {
  if (databaseUrl) {
    // DATABASE_SSL=require verifies the server certificate; no-verify encrypts without verifying
    // (needed for hosted Postgres whose CA isn't in Node's trust store, e.g. Supabase poolers).
    const mode = process.env.DATABASE_SSL;
    const ssl = mode === 'require' ? { rejectUnauthorized: true } : mode === 'no-verify' ? { rejectUnauthorized: false } : undefined;
    const pool = new pg.Pool({ connectionString: databaseUrl.replace(/[?&]sslmode=[^&]*/g, ''), max: 10, ssl });
    // A resting connection the database closed (a restart, an idle limit). Without a listener Node ends the whole server.
    pool.on('error', (e) => console.error('database connection lost, a new one is made when needed:', e.message));
    const wrap = (q: { query: pg.Pool['query'] }): Db['query'] =>
      async (sql, params) => (await q.query(sql, params as unknown[])).rows;
    const db: Db = {
      kind: 'pg',
      query: wrap(pool),
      async tx(fn) {
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          const inner: Db = { ...db, query: wrap(client as unknown as pg.Pool), tx: (f) => f(inner) };
          const out = await fn(inner);
          await client.query('COMMIT');
          return out;
        } catch (e) {
          await client.query('ROLLBACK');
          throw e;
        } finally {
          client.release();
        }
      },
      close: () => pool.end(),
    };
    return db;
  }
  // shortcut: embedded PGlite is single-process; set DATABASE_URL for a separate worker or production.
  const { PGlite, types } = await import('@electric-sql/pglite');
  const dir = dataDir === 'memory://' ? undefined : path.join(dataDir, 'pglite');
  if (dir) fs.mkdirSync(dir, { recursive: true });
  // relaxedDurability: don't block each commit on a disk flush (seconds per write on Windows). Acceptable for the
  // dev-only embedded DB; production requires DATABASE_URL (real Postgres, full durability).
  const lite = new PGlite(dir, { relaxedDurability: true, parsers: { [types.INT8]: (v: string) => Number(v) } });
  type Q = { query: (s: string, p?: unknown[]) => Promise<{ rows: unknown[] }> };
  const wrap = (q: Q): Db['query'] => async <T>(sql: string, params?: unknown[]) => (await q.query(sql, params)).rows as T[];
  const db: Db = {
    kind: 'pglite',
    query: wrap(lite),
    tx: (fn) =>
      lite.transaction(async (t) => {
        const inner: Db = { ...db, query: wrap(t as unknown as Q), tx: (f) => f(inner) };
        return fn(inner);
      }),
    close: () => lite.close(),
    async dump() {
      await lite.exec('CHECKPOINT');
      return lite.dumpDataDir('gzip');
    },
  };
  return db;
}

export async function migrate(db: Db): Promise<number> {
  await db.query(`CREATE TABLE IF NOT EXISTS schema_migrations (version int PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
  const done = new Set((await db.query<{ version: number }>('SELECT version FROM schema_migrations')).map((r) => r.version));
  let applied = 0;
  for (const [i, sql] of MIGRATIONS.entries()) {
    const version = i + 1;
    if (done.has(version)) continue;
    await db.tx(async (t) => {
      for (const stmt of sql.split(/;\s*$/m).map((s) => s.trim()).filter(Boolean)) await t.query(stmt);
      await t.query('INSERT INTO schema_migrations(version) VALUES ($1)', [version]);
    });
    applied++;
  }
  return applied;
}
