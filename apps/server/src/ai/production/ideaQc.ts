import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { Timeline } from '@cutroom/shared';
import { ffmpeg, SAFE_INPUT } from '../../media/ffmpeg';
import { renderPreview, type Preview, type WaitForJobs } from './preview';
import { engagementMisses, frozenSpans, measureEngagement, type EngagementReport } from './engagement';
import { MAX_REMAKES, recipeFor } from './recipes';
import { loadTimeline, saveTimeline } from '../../routes/projects';
import { isPlaceholderCopy } from '../blueprint';
import { shotMaker } from './ideaVisuals';
import { craftFor } from '../craft';
import { brandBlock, type BrandContext } from '../creative';
import { brandFor } from './brand';
import { projectFrame } from './compose';
import { rethrowIfLimit } from '../../claude/controller';
import type { ExecCtx, StageOutcome } from './engine';
import { voicedText } from './ideaTiming';

/**
 * Idea-only quality control on the ACTUAL render. A successful ffmpeg run is not a quality result:
 *   1. render a preview of the current timeline (captions burned in) and run the render's own file checks;
 *   2. sample frames of every shot from that file and have a reviewer judge the film against the
 *      blueprint on eight weighted dimensions, plus per shot;
 *   3. apply hard-reject rules that no score can outweigh (placeholder copy, no real visuals, missing
 *      narration the plan required, broken file, a film that does not communicate the idea);
 *   4. re-make the weakest shots ONCE with the reviewer's notes, swap them into the timeline and
 *      inspect the new render. Bounded: one revision round, at most three shots.
 * Hard rejects become blocking errors: the export stage refuses to render a rejected film.
 */

export const QC_WEIGHTS = { creative: 15, narrative: 15, visual: 20, cinematography: 10, motion: 10, editing: 10, audio: 10, technical: 10 } as const;
type Dim = keyof typeof QC_WEIGHTS;
const WEAK_SHOT = 5;
const MIN_SCORE = 40;

export interface FilmReview {
  dimensions: Partial<Record<Exclude<Dim, 'technical'>, number>>;
  shots: { shot: number; score: number; notes: string }[];
  communicatesIdea: boolean | null;
  summary: string;
  critical: string[];
}

/** Each shot's visual clip span on the timeline (first clip whose label names the shot). */
function shotSpans(tl: Timeline, n: number): { shot: number; start: number; end: number }[] {
  const clips = tl.tracks.filter((t) => t.kind === 'video' || t.kind === 'broll').flatMap((t) => t.clips);
  const out: { shot: number; start: number; end: number }[] = [];
  for (let i = 0; i < n; i++) {
    const c = clips.find((x) => x.label === `Shot ${i + 1}` || x.label.startsWith(`Shot ${i + 1} `));
    if (c) out.push({ shot: i, start: c.start / tl.fps, end: (c.start + c.duration) / tl.fps });
  }
  return out;
}

async function filmReview(ec: ExecCtx, preview: Preview, tl: Timeline, sb: any[], facts: string[], dir: string, brand: BrandContext | null): Promise<FilmReview | null> {
  const ctl = ec.providers.claude;
  if (!ctl) return null;
  const spans = shotSpans(tl, sb.length);
  const frames: string[] = [];
  for (const sp of spans) {
    // One motion strip per shot: three frames (early, middle, late) side by side, so motion reads at a glance.
    const len = Math.max(0.3, sp.end - sp.start);
    const file = path.join(dir, `s${sp.shot + 1}-strip.jpg`);
    await ffmpeg(ec.ctx.cfg, [...SAFE_INPUT, '-ss', sp.start.toFixed(2), '-t', len.toFixed(2), '-i', preview.file, '-frames:v', '1',
      '-vf', `fps=${(3 / len).toFixed(4)},scale=360:-2,tile=3x1`, '-q:v', '3', file], { timeoutMs: 30_000, signal: ec.signal });
    frames.push(`- ${file}  (shot ${sp.shot + 1}, ${sp.start.toFixed(1)}-${sp.end.toFixed(1)}s)`);
  }
  const c = ec.upstream.concept ?? {};
  const prompt = [
    'You are the independent quality director of a video production company. You did not make this film. Read every',
    'JPEG below: one strip per shot, in order, each holding three frames left to right (early, middle, late in the shot),',
    'captions burned in. Judge the FINISHED film as a demanding client would.',
    '',
    `The idea: ${c.analysis?.message || c.concept || ''}`,
    `Concept: ${c.concept ?? ''}`,
    `Intended format: ${c.analysis?.format ?? '-'}; audience: ${c.analysis?.audience ?? '-'}.`,
    brand ? brandBlock(brand) : '',
    brand ? 'Judge brand fit too: the film should use this client\'s colours and tone and avoid what they rejected.' : '',
    '',
    'The planned shots:',
    ...sb.map((s, i) => `${i + 1}. [${s.purpose ?? '-'}] ${s.visual ?? ''} | narration: "${s.narration ?? ''}" | on-screen: "${s.onScreenText ?? ''}"`),
    '',
    'Measured facts about the render and its audio (you cannot hear it; score audio from these):',
    ...facts.map((f) => `- ${f}`),
    '',
    `Frames:\n${frames.join('\n')}`,
    '',
    'Score each dimension 0-10 (10 = premium agency work, 5 = generic but coherent, 2 = placeholder-like or broken):',
    'creative (relevance and originality for THIS idea), narrative (is the story understandable, does every shot contribute,',
    'is the ending meaningful), visual (asset quality, relevance, variety, colour consistency), cinematography (composition,',
    'framing, lighting), motion (compare the three frames of each strip: intentional movement vs static or chaotic), editing',
    '(pacing, transitions, text placement and readability), audio (from the facts).',
    'Score every shot 0-10 with the single most important fix. communicatesIdea: would a viewer get the idea from this film?',
    'critical: defects that should stop delivery (placeholder text, illegible or overlapping text, broken frames, off-topic',
    'imagery, text drawn inside the picture). Empty list if none.',
    '',
    craftFor('film-review', ec.production.scenario),
    '',
    'Reply with ONLY JSON, no fences: {"dimensions": {"creative": n, "narrative": n, "visual": n, "cinematography": n, "motion": n,',
    '"editing": n, "audio": n}, "shots": [{"shot": 1, "score": n, "notes": ""}], "communicatesIdea": true, "summary": "<2 sentences>", "critical": []}',
  ].join('\n');
  const { data, result } = await ctl.runJson<any>(prompt, { allowReadFiles: true, addDirs: [dir], cwd: dir, model: 'claude-opus-5-6', timeoutMs: 360_000, signal: ec.signal });
  if (!result.ok) throw new Error(result.error || 'Claude Code failed without a reason');
  if (!data || typeof data.dimensions !== 'object') return null;
  const n = (v: unknown) => Math.max(0, Math.min(10, Number(v) || 0));
  const dims: FilmReview['dimensions'] = {};
  for (const k of Object.keys(QC_WEIGHTS) as Dim[]) if (k !== 'technical' && data.dimensions[k] != null) dims[k as Exclude<Dim, 'technical'>] = n(data.dimensions[k]);
  return {
    dimensions: dims,
    shots: Array.isArray(data.shots) ? data.shots.map((s: any) => ({ shot: Math.round(Number(s.shot) || 0), score: n(s.score), notes: String(s.notes ?? '').slice(0, 600) })).filter((s: any) => s.shot >= 1 && s.shot <= sb.length) : [],
    communicatesIdea: typeof data.communicatesIdea === 'boolean' ? data.communicatesIdea : null,
    summary: String(data.summary ?? '').slice(0, 800),
    critical: Array.isArray(data.critical) ? data.critical.map((x: unknown) => String(x).slice(0, 300)).filter(Boolean).slice(0, 8) : [],
  };
}

/** Technical score from the render's own file checks: start at 10, lose points per failed/warned check. */
export function technicalScore(checks: Preview['checks']): number {
  let s = 10;
  for (const c of checks) { if (!c.ok) s -= c.id === 'black_frames' ? 3 : 4; else if (c.warn) s -= 1; }
  return Math.max(0, s);
}

export function weightedScore(dims: Partial<Record<Dim, number>>): number | null {
  const have = (Object.keys(QC_WEIGHTS) as Dim[]).filter((k) => typeof dims[k] === 'number');
  if (have.length < 4) return null;
  const w = have.reduce((s, k) => s + QC_WEIGHTS[k], 0);
  return Math.round((have.reduce((s, k) => s + QC_WEIGHTS[k] * dims[k]!, 0) / w) * 10);
}

/** Delivery-blocking defects, independent of any score. */
export function hardRejects(o: {
  texts: string[]; items: { fallback?: boolean }[]; needsVoice: boolean; ttsAvailable: boolean; narrated: boolean;
  duration: number; target: number; checks: Preview['checks']; review: FilmReview | null; score: number | null;
}): string[] {
  const out: string[] = [];
  if (o.texts.some(isPlaceholderCopy)) out.push('Placeholder copy is on screen or in the narration.');
  const fb = o.items.filter((x) => x.fallback).length;
  if (o.items.length && fb === o.items.length) out.push('No real visual was produced: every shot is a procedural fallback card.');
  else if (o.items.length && fb / o.items.length > 0.5) out.push(`${fb} of ${o.items.length} shots are procedural fallback cards.`);
  if (o.needsVoice && o.ttsAvailable && !o.narrated) out.push('The plan needs narration but the film has none.');
  if (o.target > 0 && o.duration < o.target * 0.5) out.push(`The film runs ${o.duration.toFixed(1)}s, under half the ${o.target}s brief.`);
  for (const c of o.checks) if (!c.ok && ['decodable', 'duration', 'resolution', 'black_frames'].includes(c.id)) out.push(`Render check failed: ${c.id} (${c.detail}).`);
  if (o.review?.communicatesIdea === false) out.push('The reviewer judged that the film does not communicate the idea.');
  for (const c of o.review?.critical ?? []) out.push(`Reviewer: ${c}`);
  if (o.score != null && o.score < MIN_SCORE) out.push(`Overall quality ${o.score}/100 is below the ${MIN_SCORE}/100 delivery bar.`);
  return out;
}

export async function ideaQc(ec: ExecCtx, baseIssues: { severity: string; code: string; message: string }[], waitForJobs: WaitForJobs): Promise<StageOutcome> {
  const say = voicedText(ec.upstream.voiceover);
  const sb = ((ec.upstream.storyboard?.scenes ?? []) as any[]).map((s) => (s?.narration ? { ...s, narration: say(String(s.narration)) } : s));
  const items = ((ec.upstream.visuals?.items ?? []) as any[]).map((x) => ({ ...x }));
  const c = ec.upstream.concept ?? {};
  const { settings } = await projectFrame(ec.ctx, ec.production.project_id);
  const brand = await brandFor(ec.ctx, ec.production);
  const target = Number(settings.targetDurationSec) || 0;
  const dir = path.join(ec.ctx.cfg.tmpDir, `ideaqc-${crypto.randomBytes(4).toString('hex')}`);
  await fsp.mkdir(dir, { recursive: true });
  const recipe = recipeFor(ec.production.scenario) ?? recipeFor('idea_only')!;
  const rounds: { round: number; score: number | null; review: FilmReview | null; checks: Preview['checks']; duration: number; rejects: string[]; engagement: EngagementReport; soft: string[] }[] = [];
  const remade: { shot: number; before: number; notes: string; assetId: string }[] = [];
  const produced: NonNullable<StageOutcome['producedAssets']> = [];
  let reviewError = '';
  try {
    for (let round = 0; round < 2; round++) {
      const tl = await loadTimeline(ec.ctx, ec.production.project_id);
      await ec.log(`QC round ${round + 1}: rendering a preview of timeline revision ${tl.revision} to inspect…`);
      const preview = await renderPreview(ec, tl, waitForJobs);
      const dialogue = tl.data.tracks.filter((t) => t.kind === 'dialogue').flatMap((t) => t.clips).length;
      const music = tl.data.tracks.filter((t) => t.kind === 'music').flatMap((t) => t.clips).length;
      const loud = preview.checks.find((x) => x.id === 'loudness')?.detail ?? 'unknown';
      const facts = [
        `duration ${preview.duration.toFixed(1)}s (brief: ${target || 'unspecified'}s)`,
        `${dialogue} narration line(s) placed, one per shot that speaks; voice ${ec.upstream.voiceover?.source ?? 'none'}`,
        music ? `music bed: ${ec.upstream.music?.source ?? 'present'} (ducked under narration)` : 'no music',
        `loudness ${loud}`,
        ...preview.checks.filter((x) => !x.ok || x.warn).map((x) => `render check ${x.id}: ${x.detail}`),
      ];
      const eng = await measureEngagement(ec.ctx.cfg, preview.file, tl.data, recipe.engagement.hookSec, ec.signal);
      const misses = engagementMisses(eng, recipe.engagement);
      facts.push(`engagement (measured): ${eng.cutsPer10s.toFixed(1)} visual changes per 10 s, longest frozen stretch ${eng.longestStaticSec.toFixed(1)} s, `
        + `opening moves: ${eng.hookHasMotion ? 'yes' : 'NO'}, ${eng.sfxPerMin.toFixed(1)} sound effects per minute, text on screen ${Math.round(eng.textShare * 100)}% of the time`);
      const rdir = path.join(dir, `r${round}`);
      await fsp.mkdir(rdir, { recursive: true });
      const review = await filmReview(ec, preview, tl.data, sb, facts, rdir, brand).catch(async (e) => { rethrowIfLimit(e); reviewError = (e as Error).message; await ec.log(`Film review failed: ${reviewError}`, 'warn'); return null; });
      const dims = { ...(review?.dimensions ?? {}), technical: technicalScore(preview.checks) };
      const score = review ? weightedScore(dims) : null;
      const texts = [...sb.map((s) => String(s.narration ?? '')), ...tl.data.tracks.flatMap((t) => t.clips.map((x) => x.text ?? ''))];
      const rejects = hardRejects({
        texts, items, needsVoice: !!c.needsVoiceover, ttsAvailable: !!c.capabilities?.tts, narrated: dialogue > 0,
        duration: preview.duration, target, checks: preview.checks, review, score,
      }).concat(recipe.engagementBlocks ? misses.hard : []);
      rounds.push({ round, score, review, checks: preview.checks, duration: preview.duration, rejects, engagement: eng, soft: recipe.engagementBlocks ? misses.soft : [...misses.hard, ...misses.soft] });
      await ec.log(`QC round ${round + 1}: ${score != null ? `${score}/100` : 'no review score'}; ${rejects.length ? `${rejects.length} reject reason(s): ${rejects[0]}` : 'no hard rejects'}.`);

      // Targeted revision: the weakest shots, once, with the reviewer's own notes, plus any shot the
      // render shows frozen past the bar (a mechanical defect, re-made automatically).
      const weak = (review?.shots ?? []).filter((s) => s.score < WEAK_SHOT);
      const spans = shotSpans(tl.data, sb.length);
      for (const f of frozenSpans(eng, recipe.engagement)) {
        const mid = (f.start + f.end) / 2;
        const sp = spans.find((x) => mid >= x.start && mid < x.end);
        if (!sp || weak.some((w) => w.shot === sp.shot + 1)) continue;
        weak.push({ shot: sp.shot + 1, score: 0, notes: `The render is frozen from ${f.start.toFixed(1)} to ${f.end.toFixed(1)} s. Keep the picture moving through the whole shot: a clear camera move plus motion inside the frame.` });
      }
      weak.sort((a, b) => a.score - b.score).splice(MAX_REMAKES);
      if (round > 0 || !weak.length || ec.signal.aborted) break;
      const maker = await shotMaker(ec, sb);
      let data = tl.data;
      for (const w of weak) {
        const i = w.shot - 1;
        await ec.log(`QC: re-making shot ${w.shot} (${w.score}/10): ${w.notes.slice(0, 160)}`);
        const m = await maker.make(i, dir, w.notes).catch(async (e) => { rethrowIfLimit(e); await ec.log(`QC: re-making shot ${w.shot} failed (${(e as Error).message}).`, 'warn'); return null; });
        if (!m || m.item.fallback) continue; // never swap a real shot for a fallback
        data = { ...data, tracks: data.tracks.map((t) => (t.kind === 'video' || t.kind === 'broll') ? { ...t, clips: t.clips.map((cl) => (cl.label === `Shot ${w.shot}` || cl.label.startsWith(`Shot ${w.shot} `)) ? { ...cl, assetId: m.item.assetId, label: `Shot ${w.shot}` } : cl) } : t) };
        items[i] = m.item;
        remade.push({ shot: w.shot, before: w.score, notes: w.notes, assetId: m.item.assetId });
        produced.push(m.produced);
      }
      if (!remade.length) break;
      await saveTimeline(ec.ctx, ec.production.project_id, data, { baseRevision: tl.revision, snapshotLabel: `Before QC re-made shot(s) ${remade.map((r) => r.shot).join(', ')}` });
    }
  } finally {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
  const last = rounds[rounds.length - 1]!;
  const issues = [
    ...last.rejects.map((m) => ({ severity: 'error', code: 'qc_reject', message: m })),
    ...(last.review ? last.review.shots.filter((s) => s.score < 7).map((s) => ({ severity: 'warning', code: 'weak_shot', message: `Shot ${s.shot} scored ${s.score}/10: ${s.notes}` })) : [{ severity: 'warning', code: 'no_review', message: `The visual review could not run${reviewError ? ` (${reviewError})` : ''}; only technical checks were applied.` }]),
    ...last.soft.map((m) => ({ severity: 'warning', code: 'engagement', message: m })),
    ...baseIssues,
  ];
  const errors = issues.filter((i) => i.severity === 'error').length;
  return {
    outputs: { revision: (await loadTimeline(ec.ctx, ec.production.project_id)).revision, score: last.score, dimensions: { ...(last.review?.dimensions ?? {}), technical: technicalScore(last.checks) }, review: last.review, rounds, remade, hardRejects: last.rejects, engagement: last.engagement, issues, errorCount: errors, warningCount: issues.filter((i) => i.severity === 'warning').length },
    reasoning: last.rejects.length
      ? `Rejected for delivery: ${last.rejects.join(' ')}`
      : `Inspected the rendered film: ${last.score != null ? `${last.score}/100` : `technical checks only${reviewError ? ` (film review failed: ${reviewError})` : ''}`}${remade.length ? `, after re-making shot(s) ${remade.map((r) => r.shot).join(', ')}` : ''}. ${last.review?.summary ?? ''}`.trim(),
    producedAssets: produced,
  };
}
