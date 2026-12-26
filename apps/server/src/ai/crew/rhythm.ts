import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Config } from '../../config';
import { ffmpeg, measureLoudnessR128, run, SAFE_INPUT, tail } from '../../media/ffmpeg';
import { renderScore, sanitizeScore } from '../../media/scoreSynth';
import { cueCheck } from '../../../studio/checks.mjs';
import type { ExecCtx, StageOutcome } from '../production/engine';
import { projectFrame } from '../production/compose';
import { filmMusic, stageFeedback } from '../production/stages';
import { filmDir, filmTakeMs, ownedFiles, storeFiles } from './film';
import { runRole, type RoleCheck, type RunnerDeps } from './runner';
import { parseTimeline, type FilmTimeline, type WordsFile } from './timeline';
import { filmIntent } from './director';

/**
 * The rhythm stage (film-crew spec §6): the rhythm role writes `timeline.json`, `audio/score.json` and a sampled
 * `audio/score.wav`. The check renders the authoritative score itself from `score.json` (the worker's own render is
 * for listening), so `score.wav` always matches `score.json`. Without instrument samples the score is synthesised.
 * A person's own track is the score instead when they gave one with their recordings; the role then writes only the timeline.
 */

const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../scripts/render_score.py');
const TIMELINE = 'timeline.json';
const SCORE = 'audio/score.json';
const WAV = 'audio/score.wav';
const WORDS = 'timing/words.json';
const LENGTH_TOLERANCE = 0.1; // s
const LOW_BAND_MAX_DB = -3 + 1.5; // the 20-120 Hz band against the rest: at least 1.5 dB under, to leave the voice room
/** How far before the film's end the score's last note may end. */
const SHORT_SCORE_SEC = 1;
/** The person's track is brought to this level first, so the mixer's fader can always place it under the voice. */
const OWN_MUSIC_LUFS = -20;
export const SYNTH_REASON = 'score synthesised: instrument samples not installed';

const hasSamples = (cfg: Config) => fs.existsSync(path.join(cfg.samplesDir, 'index.json'));

/** Parsed JSON of a job file; `undefined`, with a problem, when it is missing or not JSON. Never throws. */
function readJson(dir: string, rel: string, problems: string[]): unknown {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, rel), 'utf8'));
  } catch {
    problems.push(`${rel} is missing or is not valid JSON.`);
    return undefined;
  }
}

/** The sample libraries installed in `samplesDir` (its folders). */
const installedLibraries = (cfg: Config) => fs.readdirSync(cfg.samplesDir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort();

/** What `render_score.py` made of the job's score: its measures, or a problem (a library that is not installed names the installed ones). */
async function renderChecked(cfg: Config, dir: string, durationSec: number, signal: AbortSignal): Promise<{ measures?: { seconds: number; lowBandDb: number; restDb: number }; problem?: string }> {
  if (!cfg.whisperPython) throw new Error('Rendering the score needs Python with numpy, scipy, soxr and soundfile (set WHISPER_PYTHON), and none is installed.');
  const r = await run(cfg.whisperPython, ['-I', SCRIPT, path.join(dir, SCORE), path.join(dir, WAV), cfg.samplesDir, String(durationSec)], { signal, timeoutMs: cfg.jobTimeoutMs, maxStdoutBytes: 100_000 });
  if (r.code === 3) {
    const lib = /samples missing: (.+)/.exec(r.stderr)?.[1]?.trim() ?? 'unknown';
    return { problem: `${SCORE} uses the sample library "${lib}", which is not installed. Use only instruments from the installed libraries: ${installedLibraries(cfg).join(', ') || '(none)'}.` };
  }
  if (r.code !== 0) return { problem: `Rendering ${SCORE} failed: ${tail(r.stderr)}` };
  try {
    const m = JSON.parse(r.stdout);
    if ([m.seconds, m.lowBandDb, m.restDb].every(Number.isFinite)) return { measures: m };
  } catch { /* falls through */ }
  return { problem: `Rendering ${SCORE} printed no readable measures: ${tail(r.stdout)}` };
}

/** When the score's last note ends: the latest `t + dur` over its events (objects, or the sampler's tuples; a note with no `dur` lasts 0.5 s as in the sampler). */
function contentSeconds(events: unknown[]): number {
  const ends = events.map((e) => {
    const [t, dur] = Array.isArray(e) ? [e[0], e[3]] : [(e as { t?: unknown })?.t, (e as { dur?: unknown })?.dur];
    return typeof t === 'number' && Number.isFinite(t) ? t + (typeof dur === 'number' && Number.isFinite(dur) ? dur : 0.5) : 0;
  });
  return Math.max(0, ...ends);
}

/** What the timeline must fit besides the words: the project's fps, and the director's scenes (how many, and their planned length). */
interface Fit { fps: number; scenes: number; plannedSec: number }

/** Every later stage cuts the film by these: each scene starts at its first section or cut (as visuals reads it), in order, from 0. */
function fitProblems(tl: FilmTimeline, fit: Fit): string[] {
  const p: string[] = [];
  const frame = 1 / fit.fps;
  if (tl.fps !== fit.fps) p.push(`The timeline is at ${tl.fps} fps but the film is ${fit.fps} fps.`);
  if (fit.plannedSec > 0 && Math.abs(tl.durationSec - fit.plannedSec) > fit.plannedSec * 0.3) p.push(`The timeline runs ${tl.durationSec.toFixed(1)} s but the blueprint's scenes add up to ${fit.plannedSec.toFixed(1)} s; stay within 30 % of that.`);
  const stray = [...tl.sections, ...tl.hits].filter((x) => x.scene >= fit.scenes).map((x) => x.id);
  if (stray.length) p.push(`${stray.join(', ')} name a scene past the last one (the film has ${fit.scenes} scene(s), numbered from 0).`);
  const starts = Array.from({ length: fit.scenes }, (_, k) => {
    const t = [...tl.sections.filter((s) => s.scene === k).map((s) => s.t), ...tl.hits.filter((h) => h.scene === k && h.kind === 'cut').map((h) => h.t)];
    return t.length ? Math.min(...t) : null;
  });
  starts.forEach((t, k) => { if (t === null) p.push(`Scene ${k} has no section and no cut hit, so it has no place in the film: give it a section or a cut.`); });
  if (starts[0] != null && starts[0] > frame) p.push(`Scene 0 starts at ${starts[0].toFixed(2)} s; the film must open on it at 0 s.`);
  for (let k = 0; k < starts.length; k++) {
    const t = starts[k], next = k + 1 < starts.length ? starts[k + 1] : tl.durationSec;
    if (t != null && next != null && !(next - t >= frame)) p.push(`Scene ${k} starts at ${t.toFixed(2)} s and ${k + 1 < starts.length ? `scene ${k + 1}` : 'the film ends'} at ${next.toFixed(2)} s: every scene needs a length.`);
  }
  return p;
}

/** The role's check: the timeline against the voice's words and the film's fit, the manifest's files, and (with samples) the rendered score's length and low end. */
function rhythmCheck(cfg: Config, signal: AbortSignal, fit: Fit, ownMusic: boolean): RoleCheck {
  return async (dir, manifest) => {
    const problems: string[] = [];
    const listed = new Set(manifest.files.map((f) => path.posix.normalize(f.replace(/\\/g, '/'))));
    const due = ownMusic ? [TIMELINE] : [TIMELINE, SCORE, WAV];
    for (const f of due) if (!listed.has(f)) problems.push(`The manifest does not list ${f}; it must list ${ownMusic ? TIMELINE : `${TIMELINE}, ${SCORE} and ${WAV}`}.`);

    const raw = readJson(dir, TIMELINE, problems);
    const { timeline, problems: shape } = raw === undefined ? { timeline: null, problems: [] } : parseTimeline(raw);
    problems.push(...shape);
    const words = readJson(dir, WORDS, problems);
    if (timeline && words !== undefined) problems.push(...cueCheck(timeline, words as WordsFile).problems);
    // A slow reader's lines can run longer than the blueprint planned, and the film has to hold them.
    const voiced = (words as WordsFile | undefined)?.lines;
    const voicedSec = (Array.isArray(voiced) ? voiced : []).reduce((n, l) => n + (Number(l.durationSec) || 0), 0);
    if (timeline) problems.push(...fitProblems(timeline, { ...fit, plannedSec: fit.plannedSec && Math.max(fit.plannedSec, voicedSec) }));
    if (ownMusic) return { ok: !problems.length, problems };

    const score = readJson(dir, SCORE, problems);
    const events = Array.isArray(score) ? score : (score as { events?: unknown } | null)?.events;
    if (score !== undefined && !(Array.isArray(events) && events.length)) problems.push(`${SCORE} has no events. Write {"events": [{"t":0,"inst":"cellos","pitch":"D3","dur":4,"vel":0.5,"pan":0}]}.`);
    else if (timeline && Array.isArray(events)) {
      const end = contentSeconds(events);
      if (end < timeline.durationSec - SHORT_SCORE_SEC) problems.push(`The score ends at ${end.toFixed(1)} s but the film runs ${timeline.durationSec.toFixed(1)} s: write music to the end.`);
    }

    const measures: Record<string, unknown> = {};
    if (!problems.length && timeline && hasSamples(cfg)) {
      const r = await renderChecked(cfg, dir, timeline.durationSec, signal);
      if (r.problem) problems.push(r.problem);
      else if (r.measures) {
        Object.assign(measures, r.measures);
        const { seconds, lowBandDb, restDb } = r.measures;
        if (Math.abs(seconds - timeline.durationSec) > LENGTH_TOLERANCE) problems.push(`The score is ${seconds.toFixed(2)} s long but the film is ${timeline.durationSec.toFixed(2)} s.`);
        if (lowBandDb - restDb > LOW_BAND_MAX_DB) problems.push(`The score's low end (20-120 Hz) is ${(lowBandDb - restDb).toFixed(1)} dB against the rest; it must be at least ${-LOW_BAND_MAX_DB} dB under, to leave the voice room. Thin out or lift the bass instruments.`);
      }
    }
    return { ok: !problems.length, problems, measures };
  };
}

/** Synthesises the score from the concept's score fields at the timeline's tempo into `film/audio/score.wav` (48 kHz stereo PCM). */
async function synthesise(ec: ExecCtx, film: string, timeline: FilmTimeline): Promise<void> {
  const cfg = ec.ctx.cfg;
  const spec = sanitizeScore({ ...(ec.upstream.concept?.score ?? {}), tempo: timeline.bpm }, timeline.durationSec);
  await fs.promises.mkdir(cfg.tmpDir, { recursive: true });
  const tmp = await fs.promises.mkdtemp(path.join(cfg.tmpDir, 'score-'));
  try {
    const aac = path.join(tmp, 'score.m4a');
    await renderScore(cfg, spec, timeline.durationSec, aac, ec.signal);
    await fs.promises.mkdir(path.join(film, 'audio'), { recursive: true });
    await ffmpeg(cfg, [...SAFE_INPUT, '-i', aac, '-t', String(timeline.durationSec), '-ar', '48000', '-ac', '2', '-c:a', 'pcm_s16le', path.join(film, WAV)], { signal: ec.signal, timeoutMs: 120_000 });
  } finally {
    await fs.promises.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
}

/** The person's track as `film/audio/score.wav`: as long as the film (repeated when shorter), at an even level, faded out at the end. */
async function layMusic(ec: ExecCtx, film: string, storageKey: string, durationSec: number): Promise<void> {
  const cfg = ec.ctx.cfg;
  const file = await ec.ctx.storage.ensureLocal(storageKey);
  const { lufs } = await measureLoudnessR128(cfg, file, ec.signal);
  if (lufs === null) throw new Error('Your music is silent. Remove it from the project to have the film scored, or upload another track.');
  const fade = Math.min(2, durationSec / 4);
  await fs.promises.mkdir(path.join(film, 'audio'), { recursive: true });
  await ffmpeg(cfg, [...SAFE_INPUT, '-stream_loop', '-1', '-i', file, '-map', '0:a:0', '-t', String(durationSec),
    '-af', `volume=${(OWN_MUSIC_LUFS - lufs).toFixed(1)}dB,alimiter=limit=0.9:level=false,afade=t=out:st=${durationSec - fade}:d=${fade}`,
    '-ar', '48000', '-ac', '2', '-c:a', 'pcm_s16le', path.join(film, WAV)], { signal: ec.signal, timeoutMs: 600_000 });
}

/** Runs the rhythm role. A failed role (after its one retake) fails the stage; a usage limit propagates. */
export async function crewRhythm(ec: ExecCtx, deps: RunnerDeps = {}): Promise<StageOutcome> {
  const cfg = ec.ctx.cfg;
  const { settings, width, height } = await projectFrame(ec.ctx, ec.production.project_id);
  const concept = ec.upstream.concept ?? {};
  const music = await filmMusic(ec);
  const brief = { ...filmIntent(ec.upstream.concept), fps: settings.fps, musicDirection: concept.musicDirection ?? '', score: concept.score ?? null, feedback: await stageFeedback(ec),
    ...(music ? { music: { name: music.name, durationSec: Number(music.metadata?.duration) || null, rule: `The film plays the person's own track, laid under it by the server. Write only ${TIMELINE}: no ${SCORE}, no ${WAV}.` } } : {}) };
  const film = filmDir(cfg, ec.production.id);
  const scenes = (JSON.parse(fs.readFileSync(path.join(film, 'brief/blueprint.json'), 'utf8')) as { scenes?: { durationSec?: unknown }[] }).scenes ?? [];
  const fit: Fit = { fps: settings.fps, scenes: scenes.length, plannedSec: scenes.reduce((a, s) => a + (Number(s?.durationSec) || 0), 0) };
  const res = await runRole(ec, { role: 'rhythm', brief, inputs: ['brief/blueprint.json', WORDS], width, height, timeoutMs: filmTakeMs(cfg, fit.plannedSec) }, rhythmCheck(cfg, ec.signal, fit, !!music), deps);
  if (!res.ok) throw new Error(res.reason ?? 'The rhythm role failed.');
  // The check passed on the job folder's copy; the outputs come from the film folder the files were copied into.
  const { timeline, problems } = parseTimeline(JSON.parse(fs.readFileSync(path.join(film, TIMELINE), 'utf8')));
  if (!timeline) throw new Error(`The rhythm's ${TIMELINE} is not in the film folder: ${problems.join(' ')}`);
  const synth = !music && !hasSamples(cfg);
  if (music) await layMusic(ec, film, music.storage_key!, timeline.durationSec);
  if (synth) await synthesise(ec, film, timeline);
  const files = await ownedFiles(film, 'rhythm'); // after the WAV is made here, so it is among them
  await storeFiles(film, files);
  return {
    outputs: { timeline, scoreSource: music ? 'uploaded' : synth ? 'synth' : 'samples', bpm: timeline.bpm, files, costUsd: res.costUsd, ...(synth ? { reason: SYNTH_REASON } : {}) },
    reasoning: `Rhythm: ${res.manifest?.summary ?? (music ? 'timeline written' : 'timeline and score written')} (${res.takes} take${res.takes === 1 ? '' : 's'}${synth ? '; score synthesised' : ''}).${music ? ` The film plays your music "${music.name}".` : ''}`,
  };
}
