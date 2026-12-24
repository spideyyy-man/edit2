import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { localImageProvider, selectImageProvider, resolveImageChoice } from '../../providers/media';
import { renderSceneToVideo, resolveVisualEngine, sceneRenderStatus } from '../../providers/sceneRender';
import { buildSceneHtml } from '../sceneCode';
import { authorShot, reviewShot, sampleFrames, stillToMotion, type ShotBrief, type ShotReview } from '../shotDirector';
import { ideaShotTimings } from './ideaTiming';
import { ingestGenerated, projectFrame, type VisualItem } from './compose';
import { findClip, queryFrom } from './broll';
import { stockProviders, type StockCandidate } from '../../providers/stock';
import { sceneRequest, stageFeedback, type ExecCtx, type StageOutcome } from './engine';
import { buildDesign } from '../design';
import { recipeFor } from './recipes';
import { brandDirection, brandFor } from './brand';
import { studioShot, type StudioShotDeps } from './studioShot';
import { rethrowIfLimit } from '../../claude/controller';

/**
 * Idea-only visuals: every shot of the blueprint becomes a moving clip of its REAL length (from the
 * measured narration), made by the best engine available for that shot:
 *   - scene3d / motion2d → Claude authors the shot from the shot spec + art direction, Chromium renders it
 *     offline, a reviewer scores frames of the render; a weak shot is rewritten with the notes and
 *     the better render is kept;
 *   - still → a generated image (API provider) given the planned camera move;
 *   - nothing works → the local procedural card, ALSO with the camera move, labelled as a fallback.
 * Renders are serial (a 4-core laptop) with budgets proportional to the frames they must capture.
 */

const RENDER_FPS = 24;
const MS_PER_FRAME_HW = 450;    // generous per-frame budget on the GPU path
const MS_PER_FRAME_SW = 1_200;  // SwiftShader is several times slower
const REVIEW_ROUNDS = Math.max(0, Number(process.env.SHOT_REVIEW_ROUNDS ?? 1));

export interface IdeaShotItem extends VisualItem { review: ShotReview | null; engine: string; attempts: number }
export interface MadeShot { item: IdeaShotItem; produced: NonNullable<StageOutcome['producedAssets']>[number]; /** Kept from the paused run, not made again. */ reused?: boolean }

/** A hash of everything that shapes a shot; object keys are sorted so the same inputs always give the same hash. */
export const shotHash = (inputs: unknown) => crypto.createHash('sha256').update(JSON.stringify(inputs, (_k, v) =>
  v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v)).digest('hex');

/**
 * A shot maker bound to one production: resolves engines once and remembers what this machine can do
 * (once GPU rendering proves unviable it is not retried). Used by the visuals stage for every shot and
 * by QC to re-make a single shot with the reviewer's notes.
 */
export async function shotMaker(ec: ExecCtx, sb: any[], studioDeps: StudioShotDeps = {}) {
  const { width, height, settings } = await projectFrame(ec.ctx, ec.production.project_id);
  const cfg = ec.ctx.cfg;
  const concept = ec.upstream.concept ?? {};
  // A client's colours replace the blueprint's palette for every shot and for the film design.
  const brand = await brandFor(ec.ctx, ec.production);
  const direction = brandDirection(concept.direction, brand);
  // VISUAL_ENGINE=image is how a person opts out of browser renders, so it keeps the studio's Chrome off too.
  const studioOn = !!ec.providers.claude && ec.ctx.cfg.visualEngine !== 'image' && !!recipeFor(ec.production.scenario)?.engines.includes('studio');
  let design: Promise<string | null> | undefined;
  /** The film's design (design.md, fonts), built once per stage run, on the first studio shot. */
  const designIn = (dir: string) => (design ??= (async () => {
    if (!direction) { await ec.log('The concept has no art direction, so the studio is not used.', 'warn'); return null; }
    const out = path.join(dir, 'design');
    try {
      const built = await buildDesign(direction, concept.mode ?? 'explainer', out, { signal: ec.signal });
      if (brand?.colors?.length) await ec.log(built.paletteRejected
        ? `The brand palette (${brand.colors.join(', ')}) lacked contrast, so the film design keeps the preset's own palette.`
        : `The film design uses ${brand.name}'s brand palette (${brand.colors.join(', ')}).`);
      return out;
    } catch (e) {
      await ec.log(`The film design could not be built (${(e as Error).message}), so the studio is not used.`, 'warn');
      return null;
    }
  })());
  const browser = await sceneRenderStatus(cfg);
  const engine = resolveVisualEngine(cfg, { claudeAvailable: !!ec.providers.claude, browserAvailable: browser.available });
  const stillProvider = resolveImageChoice(cfg) === 'local' ? null : selectImageProvider(cfg);
  const timings = ideaShotTimings(
    sb.map((s, i) => ({ index: Number.isFinite(s.index) ? s.index : i, durationSec: Number(s.durationSec) || 4, transition: s.transition })),
    Array.isArray(ec.upstream.voiceover?.lines) ? ec.upstream.voiceover.lines : [],
  );
  let hwViable = true;

  /** `critique`: what the film check found wrong with this shot. `asked`: the person's change request. */
  async function make(i: number, dir: string, critique?: string, asked?: string): Promise<MadeShot> {
    const note = [asked, critique].filter(Boolean).join('\n') || undefined;
    const s = sb[i];
    const index = Number.isFinite(s.index) ? s.index : i;
    // Render a touch past the shot's length so a dissolve never runs out of picture.
    const durationSec = Math.min(30, (timings[i]?.length ?? 4) + 0.3);
    const brief: ShotBrief = {
      // A stock shot that finds nothing is rendered as scene3d.
      index: i, total: sb.length, durationSec, render: s.render === 'stock' ? 'scene3d' : (s.render ?? 'scene3d'), purpose: s.purpose, visual: String(s.visual ?? ''),
      imagePrompt: s.imagePrompt, mood: s.mood, shot: s.shot, textRole: s.textRole,
      concept: String(concept.concept ?? ''), direction, scenario: ec.production.scenario,
    };
    // A resume of a paused run keeps a shot already made from the same inputs; any other run makes every shot.
    const hash = shotHash({ i, s, durationSec, concept: concept.concept, direction, mode: concept.mode, scenario: ec.production.scenario, critique: critique ?? null, ...(asked ? { asked } : {}) });
    const cache = [ec.production.id, ec.stage.stage_key, hash];
    if (ec.stage.paused_run) {
      const [hit] = await ec.ctx.db.query<{ made: MadeShot }>(
        `SELECT c.made FROM production_shot_cache c JOIN assets a ON a.id=c.asset_id AND a.deleted_at IS NULL
         WHERE c.production_id=$1 AND c.stage_key=$2 AND c.shot_hash=$3`, cache);
      if (hit && !hit.made.item.fallback) { await ec.log(`Shot ${i + 1}: kept from the paused run.`); return { ...hit.made, reused: true }; }
    }
    const out = path.join(dir, `shot-${i}-${crypto.randomBytes(3).toString('hex')}.mp4`);
    let made: { engine: string; provider: string; source: 'real' | 'rule'; fallback: boolean; review?: ShotReview | null; attempts: number; stock?: StockCandidate; text?: string[] } | null = null;

    // 0. Real stock footage, when the blueprint asked for it and a stock source is on. A QC re-make
    // (critique) renders instead: a second search would find the same clip.
    const stock = stockProviders(cfg).filter((p) => p.kinds.includes('video') || p.kinds.includes('image'));
    if (s.render === 'stock' && !critique && stock.length) {
      const r = await findClip({ cfg, ctl: ec.providers.claude, providers: stock, frame: { width, height, fps: settings.fps }, dir: path.join(dir, `stock-${i}`), signal: ec.signal },
        String(s.stockQuery || queryFrom(String(s.visual ?? ''))), [s.narration || s.visual || '', ec.providers.claude ? asked : ''].filter(Boolean).join('\n'), durationSec, out);
      if (r.clip) made = { engine: 'stock', provider: r.clip.candidate.provider, source: 'real', fallback: false, attempts: 1, stock: r.clip.candidate };
      else await ec.log(`Shot ${i + 1}: no stock clip fits (${r.reason.slice(0, 200)}); rendering it instead.`, 'warn');
    }

    // 1. A generated still with a camera move, when the blueprint asked for one and a real image source exists.
    if (!made && brief.render === 'still' && stillProvider) {
      try {
        const png = path.join(dir, `shot-${i}.png`);
        const prompt = [s.imagePrompt || s.visual, direction ? `Palette ${direction.palette.join(' ')}` : '', asked ?? '', critique ? `Avoid: ${critique}` : '', 'no text'].filter(Boolean).join('. ');
        await stillProvider.generate({ prompt, width, height, index: i }, png, cfg, ec.signal);
        await stillToMotion(cfg, png, out, { width, height, fps: settings.fps, durationSec, camera: s.shot?.camera }, ec.signal);
        made = { engine: 'still', provider: stillProvider.name, source: 'real', fallback: false, attempts: 1 };
      } catch (e) {
        await ec.log(`Shot ${i + 1}: still from ${stillProvider.name} failed (${(e as Error).message}).`, 'warn');
      }
    }

    // 2a. A HyperFrames studio shot: a confined worker with the shot's skill kit and the film's design.
    if (!made && (brief.render === 'motion2d' || brief.render === 'scene3d') && studioOn) {
      const designDir = await designIn(dir);
      const r = designDir ? await studioShot(ec, { ...brief, kit: s.kit ?? 'base', onScreenText: s.onScreenText, critique: note }, designDir, dir, studioDeps) : null;
      if (r) {
        await fsp.copyFile(r.file, out);
        const fdir = path.join(dir, `review-${i}-studio-${crypto.randomBytes(2).toString('hex')}`);
        const review = await reviewShot(ec.providers.claude, brief, await sampleFrames(cfg, out, durationSec, fdir), fdir, ec.signal).catch((e) => { rethrowIfLimit(e); return null; });
        await ec.log(`Shot ${i + 1}: studio shot reviewed ${review ? `${review.score}/10 — ${review.notes.slice(0, 160)}` : '(review unavailable)'}.`);
        made = { engine: 'studio', provider: 'hyperframes-studio', source: 'real', fallback: false, review, attempts: r.attempts, text: r.shot.text };
      }
    }

    // 2b. An authored, rendered, reviewed Three.js motion shot.
    if (!made && engine === 'render') {
      let best: { file: string; review: ShotReview | null } | null = null;
      let notes: { notes: string; previous: string } | undefined = note ? { notes: note, previous: '' } : undefined;
      let attempts = 0;
      for (let round = 0; round <= REVIEW_ROUNDS && !ec.signal.aborted; round++) {
        attempts++;
        const authored = await authorShot(ec.providers.claude, brief, width, height, ec.signal, notes).catch((e) => { rethrowIfLimit(e); return { ok: false, code: null, reason: (e as Error).message }; }); // the usage limit stops the stage; it must not become a card
        if (!authored.ok || !authored.code) { await ec.log(`Shot ${i + 1}: authoring attempt ${attempts} failed (${authored.reason}).`, 'warn'); continue; }
        const file = path.join(dir, `shot-${i}-r${round}-${crypto.randomBytes(3).toString('hex')}.mp4`);
        const html = await buildSceneHtml(authored.code, { width, height });
        const frames = Math.round(durationSec * RENDER_FPS);
        let ok = false;
        if (hwViable) {
          try {
            await renderSceneToVideo({ html, width, height, fps: RENDER_FPS, durationSec, outPath: file, cfg, signal: ec.signal, glBackend: 'hardware', timeoutMs: 20_000 + frames * MS_PER_FRAME_HW });
            ok = true;
          } catch (e) {
            if (ec.signal.aborted) break;
            const msg = (e as Error).message;
            // A scene error is the code's fault, not the GPU's; only a budget/GL failure rules hardware out.
            if (!/scene not ready/.test(msg)) { hwViable = false; await ec.log(`Shot ${i + 1}: GPU rendering not viable (${msg}); using software rendering from here.`, 'warn'); }
            else await ec.log(`Shot ${i + 1}: the shot code failed in the browser (${msg}).`, 'warn');
          }
        }
        if (!ok && !hwViable) {
          try {
            await renderSceneToVideo({ html, width, height, fps: RENDER_FPS, durationSec, outPath: file, cfg, signal: ec.signal, glBackend: 'software', timeoutMs: 30_000 + frames * MS_PER_FRAME_SW });
            ok = true;
          } catch (e) {
            if (ec.signal.aborted) break;
            await ec.log(`Shot ${i + 1}: software render failed (${(e as Error).message}).`, 'warn');
          }
        }
        if (!ok) { notes = { notes: 'The code did not render (it threw or exceeded its time budget). Simplify geometry and per-frame work.', previous: authored.code }; continue; }
        const fdir = path.join(dir, `review-${i}-${round}-${crypto.randomBytes(2).toString('hex')}`);
        const sampled = await sampleFrames(cfg, file, durationSec, fdir);
        const review = await reviewShot(ec.providers.claude, brief, sampled, fdir, ec.signal).catch((e) => { rethrowIfLimit(e); return null; });
        await ec.log(`Shot ${i + 1}: render ${round + 1} reviewed ${review ? `${review.score}/10${review.textInFrame ? ' (text in frame)' : ''} — ${review.notes.slice(0, 160)}` : '(review unavailable)'}.`);
        if (!best || (review?.score ?? 0) > (best.review?.score ?? 0)) best = { file, review };
        if (!review || review.accept) break;
        notes = { notes: review.notes, previous: authored.code };
      }
      if (best) {
        await fsp.copyFile(best.file, out);
        made = { engine: brief.render === 'motion2d' ? 'motion2d' : 'scene3d', provider: 'claude-render', source: 'real', fallback: false, review: best.review, attempts };
      }
    }

    // 3. Honest fallback: the local procedural card, still given the camera move.
    if (!made) {
      const png = path.join(dir, `shot-${i}-card.png`);
      await localImageProvider().generate({ prompt: String(s.imagePrompt || s.visual || ''), width, height, index: i }, png, cfg, ec.signal);
      await stillToMotion(cfg, png, out, { width, height, fps: settings.fps, durationSec, camera: s.shot?.camera }, ec.signal);
      made = { engine: 'card', provider: 'local:cosmic-card', source: 'rule', fallback: true, attempts: 0 };
      await ec.log(`Shot ${i + 1}: no real visual could be made; using a labelled local card.`, 'warn');
    }

    const ing = await ingestGenerated(ec.ctx, ec.production.project_id, out, `Shot ${i + 1} — ${String(s.purpose ?? 'scene')}`, 'broll');
    const item: IdeaShotItem = { sceneIndex: index, assetId: ing.assetId, kind: 'video', durationSec, provider: made.provider, fallback: made.fallback, prompt: brief.imagePrompt ?? brief.visual, review: made.review ?? null, engine: made.engine, attempts: made.attempts };
    const result: MadeShot = { item, produced: { assetId: ing.assetId, provider: made.provider, source: made.source, meta: { sceneIndex: index, engine: made.engine, fallback: made.fallback, review: made.review ?? null, attempts: made.attempts, ...(note ? { revisedFor: note.slice(0, 300) } : {}),
      ...(made.stock ? { title: made.stock.title, author: made.stock.author, sourceUrl: made.stock.sourceUrl, license: made.stock.license } : {}),
      ...(made.text ? { text: made.text } : {}) } } };
    // Stored the moment it is made, so a pause later in the stage keeps it. A fallback card is never kept: a resume tries it again.
    if (!made.fallback)
      await ec.ctx.db.query(
        `INSERT INTO production_shot_cache(production_id, stage_key, shot_hash, asset_id, made) VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (production_id, stage_key, shot_hash) DO UPDATE SET asset_id=EXCLUDED.asset_id, made=EXCLUDED.made, created_at=now()`,
        [...cache, ing.assetId, JSON.stringify(result)]);
    return result;
  }

  return { make, engine, browser, stillProvider };
}

export async function ideaVisuals(ec: ExecCtx, sb: any[], studioDeps: StudioShotDeps = {}): Promise<StageOutcome> {
  const maker = await shotMaker(ec, sb, studioDeps);
  const dir = path.join(ec.ctx.cfg.tmpDir, `ideavis-${crypto.randomBytes(4).toString('hex')}`);
  await fsp.mkdir(dir, { recursive: true });
  const items: IdeaShotItem[] = [];
  const produced: NonNullable<StageOutcome['producedAssets']> = [];
  let kept = 0;
  const feedback = await stageFeedback(ec);
  try {
    for (let i = 0; i < sb.length; i++) {
      await ec.progress(i / sb.length);
      const m = await maker.make(i, dir, undefined, sceneRequest(feedback, i, sb.length));
      items.push(m.item); produced.push(m.produced);
      if (m.reused) kept++;
    }
  } finally {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
  const rendered = items.filter((x) => !x.fallback && x.engine !== 'still').length;
  const stills = items.filter((x) => x.engine === 'still').length;
  const fallbacks = items.filter((x) => x.fallback).length;
  const rewrites = items.reduce((s, x) => s + Math.max(0, x.attempts - 1), 0);
  const scores = items.map((x) => x.review?.score).filter((x): x is number => typeof x === 'number');
  const avg = scores.length ? scores.reduce((a, b) => a + b, 0) / scores.length : null;
  const parts = [
    rendered ? `${rendered} shot(s) authored and rendered locally` : '',
    stills ? `${stills} generated still(s) with camera moves` : '',
    fallbacks ? `${fallbacks} local card fallback(s)` : '',
  ].filter(Boolean);
  return {
    outputs: { items, engine: maker.engine, rendered, stills, fallbacks, rewrites, reviewAverage: avg, provider: rendered ? 'claude-render' : maker.stillProvider?.name ?? 'local:cosmic-card', remote: !!maker.stillProvider?.remote && stills > 0 },
    reasoning: `${parts.join(', ') || 'No visuals produced'}.${kept ? ` ${kept} of ${sb.length} shot(s) kept from the paused run.` : ''}${avg != null ? ` Reviewer average ${avg.toFixed(1)}/10 after ${rewrites} rewrite(s).` : ''}${maker.engine !== 'render' ? ` Local motion rendering is off: ${maker.browser.reason}` : ''}`,
    producedAssets: produced,
  };
}
