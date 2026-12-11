import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { emptyTimeline } from '@cutroom/shared';
import type { ClaudeController } from '../claude/controller';
import type { Config } from '../config';
import { ffmpeg, measureLoudnessR128, SAFE_INPUT } from '../media/ffmpeg';
import { runCritics, type Critique } from './critique';
import type { Scenario } from './intake';
import { engagementMisses, measureEngagement } from './production/engagement';
import { recipeFor } from './production/recipes';
import { SKILLS_DIR } from './skills';

/**
 * The scorecard (spec 2026-12-07 §5.8): scores a finished film on what the file itself shows (motion,
 * silence, loudness) and, optionally, the motion, sound and colour critics' verdicts. Each row carries the
 * skills lock's hash, so a skill refresh is kept only if the benchmark rows after it do not drop.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
export const SCORECARD_FILE = path.resolve(here, '../../../../e2e-artifacts/scorecard.jsonl');

export interface BenchBrief { id: string; brief: string; durationSec: number; scenario: Scenario }
export const BRIEFS: BenchBrief[] = JSON.parse(fs.readFileSync(path.resolve(here, '../../bench/briefs.json'), 'utf8'));

export interface ScoreRow {
  at: string;
  file: string;
  briefId: string | null;
  lockHash: string;
  engagement: { hookHasMotion: boolean; longestStaticSec: number; staticTotalSec: number; maxSilenceSec: number };
  misses: { hard: string[]; soft: string[] };
  /** Null when the film has no measurable audio. */
  lufs: number | null;
  truePeakDb: number | null;
  critics: Critique | null;
}

const CRITICS = ['motion-designer', 'sound-designer', 'colourist'] as const;
const SHEET_FRAMES = 12;
const f1 = (n: number) => n.toFixed(1);

/** One text line per sampled frame: its average luma (0-255), saturation and hue (degrees). */
async function contactSheet(cfg: Config, file: string, durationSec: number): Promise<string[]> {
  const rate = (SHEET_FRAMES / Math.max(durationSec, 1)).toFixed(4);
  const q = await ffmpeg(cfg, [...SAFE_INPUT, '-i', file, '-an', '-vf', `fps=${rate},scale=160:-2,signalstats,metadata=print`, '-f', 'null', '-'], { timeoutMs: cfg.jobTimeoutMs });
  const frames: { t: number; y?: number; s?: number; h?: number }[] = [];
  for (const l of q.stderr.split('\n')) {
    const t = /pts_time:([\d.]+)/.exec(l);
    if (t) { frames.push({ t: Number(t[1]) }); continue; }
    const m = /signalstats\.(YAVG|SATAVG|HUEAVG)=([\d.]+)/.exec(l);
    const f = frames.at(-1);
    if (m && f) f[m[1] === 'YAVG' ? 'y' : m[1] === 'SATAVG' ? 's' : 'h'] = Number(m[2]);
  }
  return frames.filter((f) => f.y != null).map((f) => `t=${f1(f.t)}s  luma ${Math.round(f.y!)}  saturation ${Math.round(f.s ?? 0)}  hue ${Math.round(f.h ?? 0)}`);
}

export async function scoreFilm(cfg: Config, file: string, o: { briefId?: string; critics?: boolean; ctl?: ClaudeController | null } = {}): Promise<ScoreRow> {
  const brief = o.briefId ? BRIEFS.find((b) => b.id === o.briefId) : undefined;
  if (o.briefId && !brief) throw new Error(`Unknown brief "${o.briefId}"; the briefs are ${BRIEFS.map((b) => b.id).join(', ')}.`);
  const recipe = recipeFor(brief?.scenario ?? 'idea_only');
  if (!recipe) throw new Error(`No recipe for ${brief?.scenario}.`);
  // A mixed file cannot show which of its sounds are effects, so the sfx bar is not scored here.
  const bar = { ...recipe.engagement, minSfxPerMin: 0 };
  // A film has no edit to read: the empty timeline's size is unused, its empty tracks mean no text or sfx clips.
  const r = await measureEngagement(cfg, file, emptyTimeline(30, 1920, 1080), bar.hookSec);
  const loud = await measureLoudnessR128(cfg, file);
  const lockHash = crypto.createHash('sha256').update(fs.readFileSync(path.join(SKILLS_DIR, 'skills.lock.json'))).digest('hex');
  const row: ScoreRow = {
    at: new Date().toISOString(), file, briefId: brief?.id ?? null, lockHash,
    engagement: {
      hookHasMotion: r.hookHasMotion, longestStaticSec: r.longestStaticSec,
      staticTotalSec: r.staticSpans.reduce((s, x) => s + (x.end - x.start), 0), maxSilenceSec: r.longestSilenceSec,
    },
    misses: engagementMisses(r, bar), lufs: loud.lufs, truePeakDb: loud.truePeakDb, critics: null,
  };
  if (o.critics === false) return row;
  const frozen = r.staticSpans.map((s) => `${f1(s.start)}-${f1(s.end)} s`).join(', ') || 'none';
  const summary = [
    `A finished film, ${f1(r.durationSec)} s.`,
    brief ? `Its brief: ${brief.brief}` : '',
    `Motion: ${f1(r.cutsPer10s)} visual changes per 10 s; near-still stretches: ${frozen}; the first ${bar.hookSec} s ${r.hookHasMotion ? 'move' : 'are frozen'}.`,
    `Sound: ${loud.lufs != null ? `${f1(loud.lufs)} LUFS integrated` : 'no measurable loudness'}, true peak ${loud.truePeakDb != null ? `${f1(loud.truePeakDb)} dBTP` : 'n/a'}, loudness range ${loud.lra != null ? `${f1(loud.lra)} LU` : 'n/a'}; longest silence ${f1(r.longestSilenceSec)} s.`,
    `Contact sheet (${SHEET_FRAMES} frames across the film; luma 0-255, hue in degrees):`,
    ...(await contactSheet(cfg, file, r.durationSec)),
  ].filter(Boolean).join('\n');
  return { ...row, critics: await runCritics(o.ctl ?? null, [...CRITICS], { stageKey: 'finished film', summary }) };
}

/** Appends one row to the scorecard (JSON Lines). */
export async function appendScore(row: ScoreRow, jsonl = SCORECARD_FILE): Promise<void> {
  await fsp.mkdir(path.dirname(jsonl), { recursive: true });
  await fsp.appendFile(jsonl, `${JSON.stringify(row)}\n`);
}
