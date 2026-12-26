import fs from 'node:fs';
import path from 'node:path';
import type { ProjectSettings } from '@cutroom/shared';
import { blueprintProblems, isPlaceholderCopy, sanitizeBlueprint, SHAPE, type Capabilities } from '../blueprint';
import { briefBlock, type CreativeConcept } from '../creative';
import { presetMenu } from '../design';
import { brandFor } from '../production/brand';
import type { ExecCtx, StageOutcome } from '../production/engine';
import { projectFrame } from '../production/compose';
import { filmRecording, ideaCapabilities, stageFeedback } from '../production/stages';
import { filmDir, filmTakeMs, type FileRef } from './film';
import { gatherPictures, pictureProblems, PICTURES_DIR, type FilmPicture } from './pictures';
import { ROLES } from './roles';
import { runRole, type RoleCheck, type RunnerDeps } from './runner';
import { plain } from './voice';

/**
 * The director stage (film-crew spec §6): the director role writes `brief/treatment.md` and `brief/blueprint.json`,
 * replacing today's one-shot blueprint call for a crew production. The outputs keep the concept stage's shape, so
 * `script`, `storyboard` and the UI work unchanged; the treatment, the benchmark and the files are added.
 */

export interface Benchmark { work: string; learn: string; avoid: string }

const BLUEPRINT = 'brief/blueprint.json';
const TREATMENT = 'brief/treatment.md';

/** What the treatment's `## Benchmark` lines (`Work:`, `Learn:`, `Avoid:`) say; a missing one is empty. */
function benchmarkOf(treatment: string): Benchmark {
  const line = (key: string) => new RegExp(`^[ \\t]*[-*]?[ \\t]*${key}[ \\t]*:[ \\t]*(.+)$`, 'im').exec(treatment)?.[1]?.trim() ?? '';
  return { work: line('Work'), learn: line('Learn'), avoid: line('Avoid') };
}

/** The director's two files in `dir` (a job folder or the film), with what is wrong with them. Never throws: a bad file is a problem. */
function readDirection(dir: string, target: number, caps: Capabilities, spoken: string | undefined, pictures: FilmPicture[]): { concept: CreativeConcept | null; treatment: string; benchmark: Benchmark; problems: string[] } {
  const problems: string[] = [];
  const read = (rel: string) => { try { return fs.readFileSync(path.join(dir, rel), 'utf8'); } catch { return ''; } };
  let concept: CreativeConcept | null = null;
  try {
    const data = JSON.parse(read(BLUEPRINT));
    if (!Array.isArray(data?.scenes) || !data.scenes.length) problems.push(`${BLUEPRINT} has no scenes: write the whole blueprint in the shape brief.json gives.`);
    else {
      concept = sanitizeBlueprint(data);
      // A film under 10 s may have two shots; blueprintProblems asks for three, and still does for every longer film.
      const shortFilm = target < 10 && concept.scenes.length >= 2;
      // A recording was spoken in the time it took, however fast.
      // Stock phrases the person really says are theirs, spoken or shown; any other text on screen is still checked for them.
      const quoted = !!spoken && !concept.scenes.some((s) => isPlaceholderCopy(s.onScreenText) && !plain(spoken).includes(plain(s.onScreenText!)));
      problems.push(...blueprintProblems(concept, target, caps).filter((p) => !(shortFilm && p.startsWith('Only ')) && !(spoken && p.includes('cannot be spoken')) && !(quoted && p.startsWith('Placeholder copy'))));
      if (pictures.length) problems.push(...pictureProblems(data.scenes, pictures));
      if (spoken) problems.push(...wordForWord(concept.scenes, spoken));
      // The crew cuts on the voiced words (timing/words.json), so a film with no narration cannot be timed; a silent scene is fine.
      if (!concept.scenes.some((s) => String(s.narration ?? '').trim())) problems.push('No scene has narration: a crew film is cut on its voiced lines, so give at least one scene a narration line.');
    }
  } catch {
    problems.push(`${BLUEPRINT} is missing or is not valid JSON.`);
  }
  const treatment = read(TREATMENT).trim();
  const benchmark = benchmarkOf(treatment);
  if (!treatment) problems.push(`${TREATMENT} is missing or empty.`);
  else {
    const missing = (['work', 'learn', 'avoid'] as const).filter((k) => !benchmark[k]);
    if (missing.length) problems.push(`The treatment must name a benchmark film in a "## Benchmark" section with the lines "Work: …", "Learn: …" and "Avoid: …"; missing: ${missing.map((k) => `${k[0]!.toUpperCase()}${k.slice(1)}:`).join(' ')}`);
  }
  return { concept, treatment, benchmark, problems };
}

/** The scenes' narration must be the recording's words: each line is cut out of it by what it says. */
export function wordForWord(scenes: { narration?: string }[], spoken: string): string[] {
  const want = plain(spoken), got = plain(scenes.map((s) => s.narration ?? '').join(' '));
  if (want === got) return [];
  let i = 0;
  while (i < want.length && want[i] === got[i]) i++;
  // Back to the text as written, to show where the two part.
  let seen = 0;
  const at = [...spoken].findIndex((c) => (seen += plain(c).length) > i);
  return [`The scenes' narration is not the recording word for word; it first differs at "${at < 0 ? 'the end of the recording' : [...spoken].slice(Math.max(0, at - 20), at + 40).join('')}". Use every word of recording.text once, in order.`];
}

const RECORDING_RULE = 'The film is cut to this finished recording, and its words are the narration. Give the scenes the text in order as their narration, word for word, with nothing added, left out or reworded, split between sentences or at a pause. A scene lasts as long as its part takes to say; together they run durationSec. `lines` says when each part is spoken: take the scene lengths from it.';

const targetOf = (s: ProjectSettings) => (s.targetDurationSec > 0 ? s.targetDurationSec : 30);

/** What every later role is told of the person's wishes and the director's plan. A film from before this was kept has no `details`. */
export const filmIntent = (concept: any): { details?: string; treatment?: string } => ({ details: concept?.details, treatment: concept?.treatment });

/** Runs the director and returns the concept stage's outputs. A failed director (after its one retake) fails the stage; a usage limit propagates. */
export async function crewConcept(ec: ExecCtx, deps: RunnerDeps = {}): Promise<StageOutcome> {
  const { settings, width, height } = await projectFrame(ec.ctx, ec.production.project_id);
  const recording = await filmRecording(ec);
  const caps = { ...await ideaCapabilities(ec), ...(recording ? { tts: 'the person\'s own recording' } : {}) };
  const brand = await brandFor(ec.ctx, ec.production);
  const target = recording?.durationSec ?? targetOf(settings);
  const details = briefBlock(settings, brand);
  const film = filmDir(ec.ctx.cfg, ec.production.id);
  const pictures = await gatherPictures(ec, film);
  const brief = {
    settings: { aspect: settings.aspect, resolution: settings.resolution, fps: settings.fps, language: settings.language },
    targetDurationSec: target, durationRangeSec: [Math.round(target * 0.7), Math.round(target * 1.3)],
    brief: details, capabilities: caps, brand, feedback: await stageFeedback(ec),
    presets: presetMenu(), shape: SHAPE,
    ...(recording ? { recording: { ...recording, rule: target > 180 ? `${RECORDING_RULE} Use at most 60 scenes.` : RECORDING_RULE } } : {}),
    ...(pictures.length ? { pictures } : {}),
  };
  const check: RoleCheck = async (jobDir) => {
    const { problems } = readDirection(jobDir, target, caps, recording?.text, pictures);
    return { ok: !problems.length, problems };
  };
  const res = await runRole(ec, { role: 'director', brief, inputs: pictures.length ? [PICTURES_DIR] : [], width, height, timeoutMs: filmTakeMs(ec.ctx.cfg, target) }, check, deps);
  if (!res.ok) throw new Error(res.reason ?? 'The director failed.');
  // The check passed on the job folder's copy; the outputs come from the film folder the files were copied into.
  const { concept, treatment, benchmark } = readDirection(film, target, caps, recording?.text, pictures);
  if (!concept) throw new Error(`The director's ${BLUEPRINT} is not in the film folder.`);
  const files: FileRef[] = res.files;
  const unused = pictures.filter((p) => !concept.scenes.some((s) => s.pictures?.includes(p.file)));
  return {
    outputs: { ...concept, capabilities: caps, problems: [], model: ROLES.director.model, costUsd: res.costUsd, treatment, benchmark, details, files, ...(pictures.length ? { pictures } : {}) },
    reasoning: `Director: ${res.manifest?.summary ?? 'blueprint written'} (${res.takes} take${res.takes === 1 ? '' : 's'}).${unused.length ? ` Your pictures not in the film: ${unused.map((p) => `"${p.name}"`).join(', ')}.` : ''}`,
  };
}
