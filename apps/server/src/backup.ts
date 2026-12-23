import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Ctx } from './http';

const KEEP = 7;
const MIN_FREE_MB = 400; // room for the copy; far less than a film stage needs, so a small laptop still gets one
const NAME = /^edit2-\d{4}-\d{2}-\d{2}\.tar\.gz$/;

/**
 * Once a day, a copy of the embedded database in `<data folder>/backups` (restore steps: DEPLOYMENT.md). It holds
 * accounts, so it stays in the data folder. The copy is built in memory, so it waits for a moment with free memory and
 * no work running; the hourly sweep asks again. Returns the new file, or null when none was made.
 */
export async function backupDatabase(ctx: Ctx, freeMemBytes: () => number = os.freemem): Promise<string | null> {
  if (!ctx.db.dump) return null; // a Postgres server has backups of its own
  const dir = path.join(ctx.cfg.dataDir, 'backups');
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, `edit2-${new Date().toISOString().slice(0, 10)}.tar.gz`);
  const have = (await fsp.readdir(dir)).filter((f) => NAME.test(f)).sort();
  if (have.includes(path.basename(file))) return null;
  const [busy] = await ctx.db.query(`SELECT 1 FROM jobs WHERE status='running' LIMIT 1`);
  if (busy || freeMemBytes() / 1024 / 1024 < MIN_FREE_MB) {
    const newest = have.at(-1);
    if (newest && Date.now() - (await fsp.stat(path.join(dir, newest))).mtimeMs > KEEP * 86400_000)
      console.warn(`The last database backup is ${newest}. A new one needs ${MIN_FREE_MB} MB of free memory and no work running.`);
    return null;
  }
  const part = `${file}.part`; // a copy cut off half-way never looks like a backup
  try {
    await fsp.writeFile(part, Buffer.from(await (await ctx.db.dump()).arrayBuffer()), { mode: 0o600 });
    await fsp.rename(part, file);
  } finally {
    await fsp.rm(part, { force: true });
  }
  for (const old of [...have, path.basename(file)].slice(0, -KEEP)) await fsp.rm(path.join(dir, old), { force: true });
  return file;
}
