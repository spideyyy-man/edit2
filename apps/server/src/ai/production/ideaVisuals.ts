import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { localImageProvider, selectImageProvider, resolveImageChoice } from '../../providers/media';
import { renderSceneToVideo, resolveVisualEngine, sceneRenderStatus } from '../../providers/sceneRender';
import { buildSceneHtml } from '../sceneCode';
import { authorShot, reviewShot, sampleFrames, stillToMotion, type ShotBrief, type ShotReview } from '../shotDirector';
import { ideaShotTimings } from './ideaTiming';
import { ingestGenerated, projectFrame, type VisualItem } from './compose';
import type { ExecCtx, StageOutcome } from './engine';

/**
 * Idea-only visuals: every shot of the blueprint becomes a moving clip of its REAL length (from the
 * measured narration), made by the best engine available for that shot:
 *   - scene3d / motion2d → Claude authors the shot from the shot spec + art direction, Chromium renders it
 *     offline, a reviewer scores frames of the render; a weak shot is rewritten once with the notes and
 *     the better of the two renders is kept;
 *   - still → a generated image (API provider) given the planned camera move;
 *   - nothing works → the local procedural card, ALSO with the camera move, labelled as a fallback.
 * Renders are serial (a 4-core laptop) with budgets proportional to the frames they must capture.
 */

const RENDER_FPS = 24;
const MS_PER_FRAME_HW = 450;    // generous per-frame budget on the GPU path
const MS_PER_FRAME_SW = 1_200;  // SwiftShader is several times slower
const REVIEW_ROUNDS = Math.max(0, Number(process.env.SHOT_REVIEW_ROUNDS ?? 1));

export async function ideaVisuals(ec: ExecCtx, sb: any[]): Promise<StageOutcome> {
  const { width, height, settings } = await projectFrame(ec.ctx, ec.production.project_id);
  const cfg = ec.ctx.cfg;
  const concept = ec.upstream.concept ?? {};
  const browser = await sceneRenderStatus(cfg);
  const engine = resolveVisualEngine(cfg, { claudeAvailable: !!ec.providers.claude, browserAvailable: browser.available });
  const stillProvider = resolveImageChoice(cfg) === 'local' ? null : selectImageProvider(cfg);
  const timings = ideaShotTimings(
    sb.map((s, i) => ({ index: Number.isFinite(s.index) ? s.index : i, durationSec: Number(s.durationSec) || 4, transition: s.transition })),
    Array.isArray(ec.upstream.voiceover?.lines) ? ec.upstream.voiceover.lines : [],
  );

  const dir = path.join(cfg.tmpDir, `ideavis-${crypto.randomBytes(4).toString('hex')}`);
  await fsp.mkdir(dir, { recursive: true });
  const items: (VisualItem & { review?: ShotReview | null; engine: string; attempts: number })[] = [];
  const produced: NonNullable<StageOutcome['producedAssets']> = [];
  let hwViable = true;
  let renderedCount = 0, stillCount = 0, fallbackCount = 0, rewrites = 0;

  try {
    for (const [i, s] of sb.entries()) {
      await ec.progress(i / sb.length);
      const index = Number.isFinite(s.index) ? s.index : i;
      // Render a touch past the shot's length so a dissolve never runs out of picture.
      const durationSec = Math.min(30, (timings[i]?.length ?? 4) + 0.3);
      const brief: ShotBrief = {
        index: i, total: sb.length, durationSec, render: s.render ?? 'scene3d', purpose: s.purpose, visual: String(s.visual ?? ''),
        imagePrompt: s.imagePrompt, mood: s.mood, shot: s.shot, textRole: s.textRole,
        concept: String(concept.concept ?? ''), direction: concept.direction,
      };
      const out = path.join(dir, `shot-${i}.mp4`);
      let made: { engine: string; provider: string; source: 'real' | 'rule'; fallback: boolean; review?: ShotReview | null; attempts: number } | null = null;

      // 1. A generated still with a camera move, when the blueprint asked for one and a real image source exists.
      if (brief.render === 'still' && stillProvider) {
        try {
          const png = path.join(dir, `shot-${i}.png`);
          await stillProvider.generate({ prompt: [s.imagePrompt || s.visual, concept.direction ? `Palette ${concept.direction.palette.join(' ')}` : '', 'no text'].filter(Boolean).join('. '), width, height, index: i }, png, cfg, ec.signal);
          await stillToMotion(cfg, png, out, { width, height, fps: settings.fps, durationSec, camera: s.shot?.camera }, ec.signal);
          made = { engine: 'still', provider: stillProvider.name, source: 'real', fallback: false, attempts: 1 };
        } catch (e) {
          await ec.log(`Shot ${i + 1}: still from ${stillProvider.name} failed (${(e as Error).message}).`, 'warn');
        }
      }

      // 2. An authored, rendered, reviewed motion shot.
      if (!made && engine === 'render') {
        let best: { file: string; review: ShotReview | null; code: string } | null = null;
        let critique: { notes: string; previous: string } | undefined;
        let attempts = 0;
        for (let round = 0; round <= REVIEW_ROUNDS && !ec.signal.aborted; round++) {
          attempts++;
          const authored = await authorShot(ec.providers.claude, brief, width, height, ec.signal, critique).catch((e) => ({ ok: false, code: null, reason: (e as Error).message }));
          if (!authored.ok || !authored.code) { await ec.log(`Shot ${i + 1}: authoring attempt ${attempts} failed (${authored.reason}).`, 'warn'); continue; }
          const file = path.join(dir, `shot-${i}-r${round}.mp4`);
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
          if (!ok) { critique = { notes: 'The code did not render (it threw or exceeded its time budget). Simplify geometry and per-frame work.', previous: authored.code }; continue; }
          const fdir = path.join(dir, `review-${i}-${round}`);
          const frames3 = await sampleFrames(cfg, file, durationSec, fdir);
          const review = await reviewShot(ec.providers.claude, brief, frames3, fdir, ec.signal).catch(() => null);
          await ec.log(`Shot ${i + 1}: render ${round + 1} reviewed ${review ? `${review.score}/10${review.textInFrame ? ' (text in frame)' : ''} — ${review.notes.slice(0, 160)}` : '(review unavailable)'}.`);
          if (!best || (review?.score ?? 0) > (best.review?.score ?? 0)) best = { file, review, code: authored.code };
          if (!review || review.accept) break;
          critique = { notes: review.notes, previous: authored.code };
          if (round < REVIEW_ROUNDS) rewrites++;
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
      items.push({ sceneIndex: index, assetId: ing.assetId, kind: 'video', durationSec, provider: made.provider, fallback: made.fallback, prompt: brief.imagePrompt ?? brief.visual, review: made.review ?? null, engine: made.engine, attempts: made.attempts });
      produced.push({ assetId: ing.assetId, provider: made.provider, source: made.source, meta: { sceneIndex: index, engine: made.engine, fallback: made.fallback, review: made.review ?? null, attempts: made.attempts } });
      if (made.fallback) fallbackCount++; else if (made.engine === 'still') stillCount++; else renderedCount++;
    }
  } finally {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }

  const scores = items.map((x) => x.review?.score).filter((x): x is number => typeof x === 'number');
  const avg = scores.length ? scores.reduce((a, b) => a + b, 0) / scores.length : null;
  const parts = [
    renderedCount ? `${renderedCount} shot(s) authored and rendered locally` : '',
    stillCount ? `${stillCount} generated still(s) with camera moves` : '',
    fallbackCount ? `${fallbackCount} local card fallback(s)` : '',
  ].filter(Boolean);
  return {
    outputs: { items, engine, rendered: renderedCount, stills: stillCount, fallbacks: fallbackCount, rewrites, reviewAverage: avg, provider: renderedCount ? 'claude-render' : stillProvider?.name ?? 'local:cosmic-card', remote: !!stillProvider?.remote && stillCount > 0 },
    reasoning: `${parts.join(', ') || 'No visuals produced'}.${avg != null ? ` Reviewer average ${avg.toFixed(1)}/10 after ${rewrites} rewrite(s).` : ''}${engine !== 'render' ? ` Local motion rendering is off: ${browser.reason}` : ''}`,
    producedAssets: produced,
  };
}
