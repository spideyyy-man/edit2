/**
 * Scores a finished film and appends the row to e2e-artifacts/scorecard.jsonl (spec 2026-12-07 §5.8).
 *
 * Usage: npx tsx apps/server/scripts/scorecard.mts <film.mp4> [--brief <id>] [--no-critics]
 * The critics run on the local Claude CLI and cost a few cents; --no-critics scores the file alone.
 */
import path from 'node:path';
import { loadConfig } from '../src/config';
import { makeClaudeController } from '../src/claude/controller';
import { appendScore, scoreFilm } from '../src/ai/scorecard';

const [file, ...rest] = process.argv.slice(2);
const at = rest.indexOf('--brief');
const briefId = at >= 0 ? rest[at + 1] : undefined;
const critics = !rest.includes('--no-critics');
if (!file || (at >= 0 && !briefId)) {
  console.error('usage: scorecard.mts <film.mp4> [--brief <id>] [--no-critics]');
  process.exit(2);
}
try {
  const cfg = loadConfig();
  const row = await scoreFilm(cfg, path.resolve(file), { briefId, critics, ctl: critics ? makeClaudeController(cfg) : null });
  await appendScore(row);
  console.log(JSON.stringify(row, null, 2));
} catch (e) {
  console.error(e instanceof Error ? e.message : String(e));
  process.exit(1);
}
