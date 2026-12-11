import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { rethrowIfLimit } from '../../claude/controller';
import { runStudio, studioPreflight, type StudioResult, type StudioShot } from '../../claude/studio';
import { craftFor } from '../craft';
import type { ShotBrief } from '../shotDirector';
import type { ShotKit } from '../skills';
import { projectFrame } from './compose';
import { END_CARD_SEC, longestStaticSpan } from './engagement';
import type { ExecCtx } from './engine';
import { recipeFor } from './recipes';

/**
 * One idea_only shot made by the HyperFrames studio worker (spec 2026-12-07 §5.6). EDIT2 measures the
 * render's longest near-still stretch itself, because the spike's shot 3 passed the worker's own "keep
 * moving" rule and failed the checker; a frozen take buys one re-make with the measurement as critique.
 */

/** Turn cap for one worker: the spike's shots took 22–37 turns. */
const MAX_TURNS = 60;

export interface StudioShotDeps { runStudio?: typeof runStudio; preflight?: typeof studioPreflight; staticSpan?: typeof longestStaticSpan }
export type StudioShotBrief = ShotBrief & { kit: ShotKit; onScreenText?: string; critique?: string };

/** What EDIT2 itself sets over the shot, so the worker leaves room for it instead of drawing it twice. */
function textOverShot(b: StudioShotBrief): string {
  if ((b.textRole === 'headline' || b.textRole === 'cta') && b.onScreenText?.trim())
    return `EDIT2 sets "${b.onScreenText.trim()}" large across the centre of this shot as a title. Don't draw it; keep the centre calm behind it.`;
  if (b.textRole === 'caption') return 'EDIT2 captions the narration in the bottom band of this shot.';
  return 'EDIT2 sets no text over this shot.';
}

export async function studioShot(ec: ExecCtx, brief: StudioShotBrief, designDir: string, dir: string,
  deps: StudioShotDeps = {}): Promise<{ file: string; shot: StudioShot; attempts: number } | null> {
  const n = brief.index + 1;
  const skip = async (why: string) => { await ec.log(`Shot ${n}: studio not used (${why}).`, 'warn'); return null; };
  const recipe = recipeFor(ec.production.scenario);
  if (!recipe?.engines.includes('studio')) return skip(`the ${ec.production.scenario} recipe does not use it`);
  const ctl = ec.providers.claude;
  if (!ctl) return skip('local Claude Code is not available');
  const cfg = ec.ctx.cfg;
  const pre = (deps.preflight ?? studioPreflight)(cfg);
  if (!pre.ok) return skip(pre.reason ?? 'the preflight refused');
  const run = deps.runStudio ?? runStudio;
  const measure = deps.staticSpan ?? longestStaticSpan;
  const bar = recipe.engagement.maxStaticSec;
  const { width, height } = await projectFrame(ec.ctx, ec.production.project_id);
  const s = brief.shot;
  const workerBrief = {
    shot: `${n} of ${brief.total}`, purpose: brief.purpose ?? 'story beat', film: brief.concept, shows: brief.visual,
    ...(brief.imagePrompt ? { frame: brief.imagePrompt } : {}), ...(brief.mood ? { mood: brief.mood } : {}),
    look: brief.render === 'scene3d' ? 'stylised 3D: depth, perspective and light' : '2D motion graphics',
    ...(s ? { camera: { size: s.size, move: s.camera, subjectMotion: s.subjectMotion, composition: s.composition, lighting: s.lighting } } : {}),
    textOverShot: textOverShot(brief),
    craft: craftFor('shot', ec.production.scenario, ec.upstream.concept?.mode),
  };
  // The film's last shot may hold its closing card, as engagement QC allows.
  const endCard = brief.index === brief.total - 1;
  const frozen = (spans: { start: number; end: number }[]) =>
    spans.filter((x) => !(endCard && x.end >= brief.durationSec - 0.2 && x.end - x.start <= END_CARD_SEC));

  let best: { file: string; shot: StudioShot; sec: number } | null = null;
  let attempts = 0;
  let critique = brief.critique;
  for (let take = 1; take <= 2 && !ec.signal.aborted; take++) {
    attempts = take;
    const r = await run(ctl, cfg, {
      brief: { ...workerBrief, ...(critique ? { critique } : {}) }, kit: brief.kit, designDir, assets: [],
      durationSec: brief.durationSec, width, height, timeoutMs: cfg.studioTimeoutMs, maxTurns: MAX_TURNS, signal: ec.signal,
    }).catch((e): StudioResult => (rethrowIfLimit(e), { ok: false, shot: null, reason: e instanceof Error ? e.message : String(e), jobDir: '', costUsd: null }));
    try {
      const cost = r.costUsd != null ? ` ($${r.costUsd.toFixed(2)})` : '';
      if (!r.ok || !r.shot) { await ec.log(`Shot ${n}: studio take ${take} failed${cost}: ${(r.reason ?? 'no reason given').slice(0, 300)}`, 'warn'); continue; }
      const file = path.join(dir, `studio-${brief.index}-${take}-${crypto.randomBytes(3).toString('hex')}.mp4`);
      await fsp.copyFile(r.shot.file, file);
      const spans = frozen((await measure(cfg, file, ec.signal)).spans);
      const worst = spans.reduce((a, x) => (x.end - x.start > a.end - a.start ? x : a), { start: 0, end: 0 });
      const sec = worst.end - worst.start;
      await ec.log(`Shot ${n}: studio take ${take}${cost}; its longest still stretch is ${sec.toFixed(1)} s (bar ${bar} s).`);
      if (!best || sec < best.sec) best = { file, shot: { ...r.shot, file }, sec };
      if (sec <= bar) break;
      critique = `Frozen from ${worst.start.toFixed(1)}s to ${worst.end.toFixed(1)}s (${sec.toFixed(1)} s). Keep something moving: no span over ${bar} s.`;
    } finally {
      if (r.jobDir) await fsp.rm(r.jobDir, { recursive: true, force: true }).catch(() => {});
    }
  }
  if (!best) return skip(`${attempts} studio take(s) failed`);
  return { file: best.file, shot: best.shot, attempts };
}
