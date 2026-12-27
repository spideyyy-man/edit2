import fs from 'node:fs';
import path from 'node:path';
import { rethrowIfLimit } from '../../claude/controller';
import { projectFrame } from '../production/compose';
import type { ExecCtx, StageOutcome } from '../production/engine';
import { engagementMisses, measureEngagement } from '../production/engagement';
import { hardRejects, technicalScore } from '../production/ideaQc';
import { renderPreview, type WaitForJobs } from '../production/preview';
import { MAX_REMAKES, recipeFor } from '../production/recipes';
import { loadTimeline } from '../../routes/projects';
import { crewEdit, type EditDeps } from './edit';
import { filmDir, filmTakeMs } from './film';
import { runRole, type RoleCheck, type RunnerDeps } from './runner';
import { crewSound, type SoundDeps } from './sound';
import { liveItems } from '@cutroom/shared';
import { plain } from './voice';
import { crewVisuals, type VisualsDeps } from './visuals';
import { filmIntent } from './director';
import { sceneWords } from '../../../studio/checks.mjs';

/**
 * The final check (film-crew spec §6): the preview of the saved timeline is reviewed once by the final-check role, its findings go
 * to their owners once (scenes, then the editor, then the sound), every deterministic check runs again and the film is reviewed again.
 * Only the hard rules block export, as in `ideaQc`; a finding that is still open is a warning. This round is separate from a role's own retake.
 */

const REVIEW = 'review/review.json';
const PREVIEW = 'review/preview.mp4';

export interface Finding { owner: string; scene?: number; target: string; note: string; severity: 'fix' | 'note' }
type Stage<D> = (ec: ExecCtx, deps?: D) => Promise<StageOutcome>;
export interface QcDeps extends RunnerDeps {
  /** The render queue's wait, as the idea QC takes it (the stage module keeps its own private). */
  waitForJobs: WaitForJobs;
  /** Today's checks on the timeline (the stage executor computes them), kept in the issues as the idea QC keeps them. */
  baseIssues?: { severity: string; code: string; message: string }[];
  renderPreview?: typeof renderPreview;
  visuals?: Stage<VisualsDeps>;
  edit?: Stage<EditDeps>;
  sound?: Stage<SoundDeps>;
}

const isObj = (v: unknown): v is Record<string, any> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The role's `review/review.json`, and what is wrong with it. A missing severity counts as `fix`. Bad worker data is a problem, never a throw. */
function readReview(dir: string): { summary: string; findings: Finding[]; problems: string[] } {
  let raw: unknown;
  try { raw = JSON.parse(fs.readFileSync(path.join(dir, REVIEW), 'utf8')); } catch { return { summary: '', findings: [], problems: [`${REVIEW} is missing or is not valid JSON.`] }; }
  if (!isObj(raw) || !Array.isArray(raw.findings)) return { summary: '', findings: [], problems: [`${REVIEW} must be an object with a findings list (empty when there is nothing to change).`] };
  const problems: string[] = [];
  const findings: Finding[] = [];
  raw.findings.forEach((f: unknown, i: number) => {
    if (!isObj(f)) { problems.push(`Finding ${i + 1} is not an object.`); return; }
    const note = typeof f.note === 'string' ? f.note.trim() : '';
    if (!note) { problems.push(`Finding ${i + 1} has no note.`); return; }
    findings.push({ owner: String(f.owner), ...(Number.isInteger(f.scene) ? { scene: f.scene } : {}), target: typeof f.target === 'string' ? f.target : '', note, severity: f.severity === 'note' ? 'note' : 'fix' });
  });
  return { summary: typeof raw.summary === 'string' ? raw.summary : '', findings, problems };
}

const reviewCheck: RoleCheck = async (dir, manifest) => {
  const r = readReview(dir);
  if (!manifest.files.some((f) => path.posix.normalize(f.replace(/\\/g, '/')) === REVIEW)) r.problems.push(`The manifest does not list ${REVIEW}.`);
  return { ok: !r.problems.length, problems: r.problems };
};

const describe = (f: Finding) => `${f.owner}${f.target ? ` (${f.target})` : ''}: ${f.note}`;
const key = (f: Finding) => `${f.owner}|${f.scene ?? ''}|${f.target}|${f.note}`;

/** Every voiced word with its film time, for the reviewer to hold against the picture. */
function spokenWords(film: string, end: number): { text: string; t: number }[] {
  const read = (f: string) => JSON.parse(fs.readFileSync(path.join(film, f), 'utf8'));
  try { return sceneWords(read('timeline.json'), read('timing/words.json'), 0, end).map(({ text, t }) => ({ text, t: Math.round(t * 100) / 100 })); } catch { return []; }
}

/** Runs the final check and its fix round. A usage limit propagates; any other fix-round failure is a warning and the round goes on. */
export async function crewQc(ec: ExecCtx, deps: QcDeps): Promise<StageOutcome> {
  const { waitForJobs, baseIssues = [], renderPreview: render = renderPreview, visuals = crewVisuals, edit = crewEdit, sound = crewSound, ...runner } = deps;
  const cfg = ec.ctx.cfg;
  const film = filmDir(cfg, ec.production.id);
  const { settings, width, height } = await projectFrame(ec.ctx, ec.production.project_id);
  const target = ec.production.scenario === 'audio_only' ? 0 : Number(settings.targetDurationSec) || 0; // a recording sets its own length
  const recipe = recipeFor('idea_only')!; // the crew's bar, also for a film made from a recording
  const c = ec.upstream.concept ?? {};
  let blueprint: { scenes?: { narration?: unknown }[] };
  try { blueprint = JSON.parse(fs.readFileSync(path.join(film, 'brief/blueprint.json'), 'utf8')); } catch (e) { throw new Error(`The film's brief/blueprint.json is missing or unreadable (${(e as Error).message}), so the film cannot be checked.`); }
  const sceneCount = Array.isArray(blueprint.scenes) ? blueprint.scenes.length : 0;
  const items = ((ec.upstream.visuals?.items ?? []) as { sceneIndex?: number; fallback?: boolean }[]).map((x) => ({ ...x }));
  /** A scene's newest item replaces its earlier one (or joins the list), matched on sceneIndex. */
  const putItem = (item: { sceneIndex?: number; fallback?: boolean }) => { const at = items.findIndex((i) => i.sceneIndex === item.sceneIndex); if (at >= 0) items[at] = item; else items.push(item); };
  // Scenes the editor made again are newer than the visuals stage's items.
  for (const r of (ec.upstream.edit?.remade ?? []) as { item?: { sceneIndex?: number; fallback?: boolean } }[]) if (r.item) putItem({ ...r.item });
  let costUsd = 0;
  let upstream = ec.upstream;

  /** One review of the saved timeline: a preview render, the measures, then the final-check role. */
  async function review() {
    const tl = await loadTimeline(ec.ctx, ec.production.project_id);
    const preview = await render(ec, tl, waitForJobs);
    await fs.promises.mkdir(path.join(film, 'review'), { recursive: true });
    await fs.promises.copyFile(preview.file, path.join(film, PREVIEW));
    const eng = await measureEngagement(cfg, preview.file, tl.data, recipe.engagement.hookSec, ec.signal);
    // A crew timeline carries every effect in one stem clip, so the rate comes from the effects the sound stage placed.
    const effects = Array.isArray(upstream.sound?.cues) ? liveItems('sound', upstream.sound).length : (() => { try { return (JSON.parse(fs.readFileSync(path.join(film, 'audio/sound.json'), 'utf8')).rows as { source?: unknown }[]).filter((r) => r?.source === 'synth' || r?.source === 'found').length; } catch { return null; } })();
    if (effects !== null && preview.duration > 0) eng.sfxPerMin = effects / (preview.duration / 60);
    const inputs = ['out/film.mp4', PREVIEW, 'design.md', 'timeline.json', 'cues.json', 'audio/sound.json', 'brief/blueprint.json'].filter((f) => fs.existsSync(path.join(film, f)));
    const brief = { ...filmIntent(ec.upstream.concept), ...(c.pictures ? { pictures: c.pictures } : {}), durationSec: preview.duration, targetSec: target, words: spokenWords(film, preview.duration), renderChecks: preview.checks, engagement: eng };
    const res = await runRole(ec, { role: 'final-check', brief, inputs, width, height, timeoutMs: filmTakeMs(cfg, preview.duration) }, reviewCheck, runner);
    // No take ran (no local Claude, a refused preflight, a cancelled run): the environment, not the film, so the stage fails and can be retried.
    if (!res.ok && res.takes === 0) throw new Error(`The final check could not run: ${res.reason ?? 'the reviewer did not run'}`);
    if (!res.ok) throw new Error(res.reason ?? 'The final check failed its checks.');
    costUsd += res.costUsd ?? 0;
    return { tl, preview, eng, files: res.files, ...readReview(film) };
  }

  const first = await review();
  const routable = (f: Finding) => f.severity === 'fix' && (f.owner === 'editor' || f.owner === 'sound' || (f.owner === 'scene' && Number.isInteger(f.scene) && f.scene! >= 0 && f.scene! < sceneCount));
  const todo = first.findings.filter(routable);
  const remaining = first.findings.filter((f) => !routable(f));
  for (const f of remaining) await ec.log(`Final check: not acted on (${describe(f)}); ${f.severity === 'note' ? 'a note' : f.owner === 'rhythm' ? 'a timeline change re-times every scene, so use Request changes on rhythm' : 'it names no owner or scene that can be fixed here'}.`, 'warn');

  const fixed: Finding[] = [];
  let attempted = false;
  /** One owner's stage; a failure other than the usage limit keeps the findings as remaining. */
  async function attempt(list: Finding[], what: string, run: () => Promise<StageOutcome>): Promise<StageOutcome | null> {
    attempted = true;
    try {
      const out = await run();
      const spent = (out.outputs as { costUsd?: unknown }).costUsd;
      if (typeof spent === 'number') costUsd += spent;
      fixed.push(...list);
      return out;
    } catch (e) {
      rethrowIfLimit(e);
      if (ec.signal.aborted) throw e;
      await ec.log(`Final check: ${what} failed (${(e as Error).message.slice(0, 300)}); its findings stay open.`, 'warn');
      remaining.push(...list);
      return null;
    }
  }

  const byScene = new Map<number, Finding[]>();
  for (const f of todo.filter((x) => x.owner === 'scene')) byScene.set(f.scene!, [...(byScene.get(f.scene!) ?? []), f]);
  const remade: number[] = [];
  const sceneFixes = [...byScene].sort((a, b) => a[0] - b[0]);
  // The stage's time allows MAX_REMAKES re-made scenes (engine stageTimeoutMs); the rest stay open.
  for (const [n, list] of sceneFixes.splice(MAX_REMAKES)) {
    await ec.log(`Final check: scene ${n} was not made again (at most ${MAX_REMAKES} scenes per fix round); its findings stay open.`, 'warn');
    remaining.push(...list);
  }
  for (const [n, list] of sceneFixes) {
    const out = await attempt(list, `making scene ${n} again`, () => visuals(ec, { onlyScenes: [n], notes: { [n]: list.map((f) => f.note).join('\n') } }));
    if (!out) continue;
    const made = ((out.outputs as { items?: { sceneIndex: number; fallback?: boolean }[] }).items ?? []).find((i) => i.sceneIndex === n);
    if (!made) { // the stage ran but did not make this scene: its findings are not fixed
      fixed.splice(fixed.length - list.length, list.length);
      remaining.push(...list);
      continue;
    }
    remade.push(n);
    putItem(made);
  }

  /** A fix-round result replaces that stage's outputs (same version), so its panel shows what the final check saw last. */
  const keep = (stageKey: string, outputs: Record<string, unknown>) =>
    ec.ctx.db.query('UPDATE production_stages SET outputs=$3, updated_at=now() WHERE production_id=$1 AND stage_key=$2', [ec.production.id, stageKey, JSON.stringify(outputs)]);
  if (remade.length) await keep('visuals', { ...(ec.upstream.visuals ?? {}), items });

  const editorFindings = todo.filter((x) => x.owner === 'editor');
  if (remade.length || editorFindings.length) {
    const critique = [...(remade.length ? [`Scenes were made again after the final check: ${remade.map((n) => `scene ${n}`).join(', ')}. Check the seams, captions and titles against the new scenes and render again.`] : []), ...editorFindings.map((f) => f.note)].join('\n');
    const out = await attempt(editorFindings, 'editing the film again', () => edit(ec, critique ? { critique } : {}));
    if (out) { upstream = { ...upstream, edit: out.outputs }; await keep('edit', out.outputs); }
    else remaining.push(...fixed.splice(0)); // the film was not cut again, so the scenes made again are not in it
  }

  const soundFindings = todo.filter((x) => x.owner === 'sound');
  // The sound also runs when the picture changed: its timeline carries the new film.
  if (soundFindings.length || fixed.length) {
    const critique = soundFindings.map((f) => f.note).join('\n');
    const out = await attempt(soundFindings, 'making the sound again', () => sound({ ...ec, upstream }, critique ? { critique } : {}));
    if (out) { upstream = { ...upstream, sound: out.outputs }; await keep('sound', out.outputs); }
  }

  // The film is checked again, in full, only when something was tried: otherwise it is the film already reviewed.
  const last = attempted ? await review() : first;
  for (const f of attempted ? last.findings : []) if (!remaining.some((r) => key(r) === key(f))) remaining.push(f);

  // The hard rules, exactly as the idea QC composes them, on what the crew made.
  const cues = (() => { try { return JSON.parse(fs.readFileSync(path.join(film, 'cues.json'), 'utf8')).cues as { text?: unknown }[]; } catch { return []; } })();
  const narration = (blueprint.scenes ?? []).map((s) => String(s?.narration ?? ''));
  const shown = (Array.isArray(cues) ? cues : []).map((x) => String(x?.text ?? ''));
  // What the person really says in their recording is not placeholder copy, spoken or shown.
  const spoken = ec.production.scenario === 'audio_only' ? plain(narration.join(' ')) : null;
  const texts = spoken === null ? [...narration, ...shown] : shown.filter((t) => !spoken.includes(plain(t)));
  const dialogue = last.tl.data.tracks.filter((t) => t.kind === 'dialogue').flatMap((t) => t.clips).length;
  const misses = engagementMisses(last.eng, recipe.engagement);
  const rejects = hardRejects({
    texts, items, needsVoice: !!c.needsVoiceover, ttsAvailable: !!c.capabilities?.tts, narrated: dialogue > 0,
    duration: last.preview.duration, target, checks: last.preview.checks, review: null, score: null,
  }).concat(recipe.engagementBlocks ? misses.hard : []);
  const soft = recipe.engagementBlocks ? misses.soft : [...misses.hard, ...misses.soft];

  const issues = [
    ...rejects.map((message) => ({ severity: 'error', code: 'qc_reject', message })),
    ...remaining.map((f) => ({ severity: 'warning', code: 'final_check', message: f.severity === 'note' ? `Note: ${describe(f)}` : `Still open: ${describe(f)}` })),
    ...soft.map((message) => ({ severity: 'warning', code: 'engagement', message })),
    ...baseIssues,
  ];
  const errors = issues.filter((i) => i.severity === 'error').length;
  return {
    outputs: {
      revision: last.tl.revision, score: null, dimensions: { technical: technicalScore(last.preview.checks) }, review: { summary: last.summary, findings: last.findings }, remade: [],
      hardRejects: rejects, engagement: last.eng, issues, errorCount: errors, warningCount: issues.filter((i) => i.severity === 'warning').length,
      findings: first.findings, fixed: fixed.map(({ owner, scene, target: t, note }) => ({ owner, ...(scene !== undefined ? { scene } : {}), target: t, note })), remaining, files: last.files, costUsd,
    },
    reasoning: rejects.length
      ? `Rejected for delivery: ${rejects.join(' ')}`
      : `Final check: ${first.findings.length} finding(s), ${fixed.length} fixed${remaining.length ? `, ${remaining.length} left open` : ''}. ${last.summary}`.trim(),
    producedAssets: [],
  };
}
