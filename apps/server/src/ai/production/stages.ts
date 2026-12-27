import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { RoughCutRequestSchema, type AssetRole } from '@cutroom/shared';
import type { AssetRow, Ctx } from '../../http';
import type { Providers } from '../../providers';
import { enqueue, type JobContext } from '../../jobs';
import { rethrowIfLimit } from '../../claude/controller';
import { loadTimeline } from '../../routes/projects';
import { projectQc } from '../../qc';
import { blackEdgeCuts, greetingCut, keepRanges, proposeCuts, type EnergyAt, type TranscriptSeg } from '../../editing';
import { ffmpeg, loudnessEnvelope, probe, SAFE_INPUT } from '../../media/ffmpeg';
import { computeSync } from '../../processing';
import { localImageProvider, piperTtsProvider, renderAmbientBed, resolveImageChoice, selectImageProvider, selectTtsProvider, withVoice, type TtsProvider } from '../../providers/media';
import { downloadStock, stockProviders } from '../../providers/stock';
import { proposeIdeaBlueprint, type Capabilities } from '../blueprint';
import { renderSceneToVideo, resolveVisualEngine, sceneRenderStatus, SCENE_HW_MS, SCENE_SW_MS, SCENE_AUTHOR_MS, SCENE_RENDER_MAX } from '../../providers/sceneRender';
import { authorSceneCode, buildSceneHtml } from '../sceneCode';
import { briefBlock, proposeConcept, reviseScenes } from '../creative';
import { classifyIntake, isMusicSummary, type AssetSummary, type IntakeResult } from '../intake';
import { ideaVisuals } from './ideaVisuals';
import { recipeFor } from './recipes';
import { linesOnCut, placeOwnBroll, planCutaways, sourceCutaways, tidyCutaways, type Line } from './broll';
import { graphicsPrompt, tidyGraphics, type GraphicItem } from './graphics';
import { planSfxCues, type CueShot } from './sfxCues';
import { decidedItems, liveItems, mergeItems, openSlots, readItems, type StageItem } from '@cutroom/shared';
import { synthSfx } from '../../media/sfxSynth';
import { adoptedGrade } from '../../render/grade';
import { renderPreview } from './preview';
import { engagementIssues, engagementMisses, measureEngagement, type EngagementReport } from './engagement';
import { ideaQc } from './ideaQc';
import { crewConcept, wordForWord } from '../crew/director';
import { crewRhythm } from '../crew/rhythm';
import { crewDesign } from '../crew/design';
import { crewVisuals } from '../crew/visuals';
import { crewEdit } from '../crew/edit';
import { crewSound } from '../crew/sound';
import { crewQc } from '../crew/qc';
import { brandFor } from './brand';
import { ideaShotTimings, timingTotal, voicedText } from './ideaTiming';
import { filmDir } from '../crew/film';
import { knownPictures } from '../crew/pictures';
import { alignVoiced, finishVoice, isCrew, linesInRecording, resetVoiceDir, spread, syncBlueprint } from '../crew/voice';
import type { WordsFile } from '../crew/timeline';
import { renderScore, sanitizeScore, varyScore } from '../../media/scoreSynth';
import { composeProductionTimeline, ingestGenerated, projectFrame, type ComposeScene, type VisualItem } from './compose';
import { getStages, invalidateStages, logEvent, sceneRequest, stageFeedback, upstreamOutputs, type ExecCtx, type ProductionRow, type StageDef, type StageExecutor, type StageOutcome, type StageRow } from './engine';

// ---------------------------------------------------------------------------
// Stage catalog — one definition per stage key (title, kind, whether a human must approve).
// ---------------------------------------------------------------------------

interface Meta { title: string; kind: 'technical' | 'creative'; approval: boolean }

const META: Record<string, Meta> = {
  analyze: { title: 'Media analysis', kind: 'technical', approval: false },
  transcribe: { title: 'Transcription', kind: 'technical', approval: false },
  sync: { title: 'Audio synchronisation', kind: 'technical', approval: true },
  concept: { title: 'Creative direction', kind: 'creative', approval: true },
  script: { title: 'Script', kind: 'creative', approval: true },
  storyboard: { title: 'Storyboard', kind: 'creative', approval: true },
  visuals: { title: 'Visual generation', kind: 'creative', approval: true },
  roughcut: { title: 'Rough cut', kind: 'creative', approval: true },
  voiceover: { title: 'Voiceover', kind: 'creative', approval: true },
  music: { title: 'Music', kind: 'creative', approval: true },
  broll: { title: 'B-roll', kind: 'creative', approval: true },
  rhythm: { title: 'Rhythm and score', kind: 'creative', approval: true },
  design: { title: 'Look and style frames', kind: 'creative', approval: true },
  edit: { title: 'Edit', kind: 'creative', approval: true },
  graphics: { title: 'Motion graphics', kind: 'creative', approval: true },
  captions: { title: 'Captions', kind: 'creative', approval: true },
  sound: { title: 'Sound design', kind: 'technical', approval: true },
  compose: { title: 'Composition', kind: 'technical', approval: false },
  qc: { title: 'Quality check', kind: 'technical', approval: true },
  export: { title: 'Export', kind: 'technical', approval: false },
};

/**
 * Builds the persisted stage plan for a scenario. Applicability (and skip reasons) come from the
 * deterministic intake classifier, so irrelevant stages are never forced on the user. Dependencies
 * are linear over the *applicable* stages, which keeps downstream invalidation exact.
 */
export function planProductionStages(intake: IntakeResult, stages?: string[]): StageDef[] {
  const scenario = intake.scenario;
  const keys = stages ?? recipeFor(scenario)?.stages ?? [];
  const plan = new Map(intake.stagePlan.map((s) => [s.key, s]));
  const hasSpeech = intake.stagePlan.find((s) => s.key === 'transcript')?.applies ?? false;

  const applies = (key: string): { ok: boolean; why?: string } => {
    switch (key) {
      case 'transcribe':
      case 'captions':
        return hasSpeech ? { ok: true } : { ok: false, why: plan.get('transcript')?.reason ?? 'No speech to transcribe/caption.' };
      case 'concept':
        // A talking-head (footage that already carries speech) is edited + captioned from its own words —
        // it doesn't need an invented creative concept. Silent footage still gets a concept to work from.
        return scenario === 'video_only' && hasSpeech
          ? { ok: false, why: 'Footage already has spoken content — captioning it instead of inventing a concept.' }
          : { ok: true };
      case 'voiceover':
        // Never generate narration over footage that already has its own voice.
        return scenario === 'video_only' && hasSpeech
          ? { ok: false, why: 'Footage already has its own voice — not generating narration over it.' }
          : { ok: true };
      case 'sync':
        return plan.get('sync')?.applies ? { ok: true } : { ok: false, why: plan.get('sync')?.reason ?? 'No separate clean audio to align.' };
      case 'roughcut':
        return scenario === 'idea_only' ? { ok: false, why: 'No source footage to rough-cut.' } : { ok: true };
      default:
        return { ok: true };
    }
  };

  const defs: StageDef[] = [];
  let prevApplicable: string | null = null;
  for (const key of keys) {
    const m = META[key]!;
    const a = applies(key);
    defs.push({
      key, title: m.title, kind: m.kind, requiresApproval: m.approval && a.ok,
      applies: a.ok, skipReason: a.why, dependsOn: prevApplicable ? [prevApplicable] : [],
    });
    if (a.ok) prevApplicable = key;
  }
  return defs;
}

// ---------------------------------------------------------------------------
// Executors — the real per-stage work. Reuse existing infra; degrade honestly.
// ---------------------------------------------------------------------------

export async function assets(ctx: Ctx, projectId: string): Promise<AssetRow[]> {
  return ctx.db.query<AssetRow>(`SELECT * FROM assets WHERE project_id=$1 AND deleted_at IS NULL ORDER BY created_at`, [projectId]);
}

function summaries(list: AssetRow[]): AssetSummary[] {
  return list.map((a) => ({
    id: a.id, kind: a.kind, role: (a.role as AssetRole) ?? 'other',
    hasAudio: a.kind === 'audio' ? true : !!a.metadata?.hasAudio, durationSec: Number(a.metadata?.duration) || 0,
    audioClass: a.metadata?.audioClass?.kind,
  }));
}

/**
 * One line per asset for the creative plan: what the measurements found in it (sound, shots, unusable
 * picture, what the vision provider saw), so the plan is built around the real footage, not its type.
 */
export function describeAsset(a: AssetRow, analysis: { scenes?: any; quality?: any; vision?: any }, hasTranscript: boolean): string {
  const s = summaries([a])[0]!;
  const parts = [`${s.kind}/${s.role}, ${Math.round(s.durationSec)}s`];
  if (s.audioClass && s.audioClass !== 'uncertain') parts.push(`its audio sounds like ${s.audioClass}`);
  if (hasTranscript) parts.push('has a transcript');
  const shots = analysis.scenes?.shots?.length;
  if (shots) parts.push(`${shots} shot${shots === 1 ? '' : 's'}`);
  // Frozen spans that run to the end are stored with a null end (JSON has no Infinity).
  const secs = (rs?: { start: number; end: number | null }[]) =>
    (rs ?? []).reduce((n, r) => n + Math.max(0, Math.min(r.end ?? s.durationSec, s.durationSec) - r.start), 0);
  const black = secs(analysis.quality?.black), still = secs(analysis.quality?.frozen);
  if (black >= 0.5) parts.push(`${black.toFixed(1)}s of black picture`);
  if (still >= 0.5) parts.push(`${still.toFixed(1)}s with no motion (static shot or frozen)`);
  const v = analysis.vision;
  if (v?.summary) parts.push(`content: ${String(v.summary).slice(0, 300)}`);
  if (Array.isArray(v?.shots) && v.shots.length)
    parts.push(`seen: ${v.shots.slice(0, 6).map((x: any) => `${Number(x.time).toFixed(1)}s ${String(x.description).slice(0, 120)}`).join('; ')}`);
  return parts.join(', ');
}

/** Same rule as intake: the user's music role, or measured music on a track with no speech role. */
const isMusicAsset = (a: AssetRow) => isMusicSummary(summaries([a])[0]!);

/** The person's own footage to cut, in upload order: clips marked as main footage, else every video not marked B-roll, graphic or logo, else every video. */
export function arollClips(list: AssetRow[]): AssetRow[] {
  const videos = list.filter((a) => a.kind === 'video' && a.status === 'ready');
  const main = videos.filter((a) => a.role === 'aroll');
  if (main.length) return main;
  const unmarked = videos.filter((a) => !['broll', 'graphic', 'logo'].includes(a.role ?? ''));
  return unmarked.length ? unmarked : videos;
}

type CutRange = { assetId: string; start: number; end: number };
/** The rough cut's ranges in timeline order, each on its clip. A rough cut stored before several clips were cut has one clip's keep ranges. */
export function cutRanges(rc: any): CutRange[] | undefined {
  if (Array.isArray(rc?.segments)) return rc.segments;
  return rc?.videoAssetId && Array.isArray(rc.keep) ? rc.keep.map((k: { start: number; end: number }) => ({ assetId: rc.videoAssetId, start: k.start, end: k.end })) : undefined;
}

/**
 * Waits for the given jobs to reach a terminal state, so a stage does not report completion while a
 * required upstream job (analysis/transcription) is still running. Bounded; proceeds on timeout.
 */
async function waitForJobs(ctx: Ctx, jobIds: string[], signal: AbortSignal, timeoutMs = ctx.cfg.jobTimeoutMs): Promise<void> {
  if (!jobIds.length) return;
  const wait = async () => {
    const until = Date.now() + timeoutMs;
    for (;;) {
      if (signal.aborted) return;
      const [{ n } = { n: 0 }] = await ctx.db.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM jobs WHERE id = ANY($1::uuid[]) AND status IN ('queued','running')`, [jobIds]);
      if (n === 0 || Date.now() > until) return;
      await new Promise((r) => setTimeout(r, 400));
    }
  };
  const { whileWaiting } = ctx as Partial<JobContext>; // a stage runs inside a job
  return whileWaiting ? whileWaiting(wait) : wait();
}

/** Why jobs a stage waited for did not work, or '' when all did. */
async function jobErrors(ctx: Ctx, jobIds: string[]): Promise<string> {
  const bad = await ctx.db.query<{ error: string | null }>(`SELECT error FROM jobs WHERE id = ANY($1::uuid[]) AND status <> 'succeeded'`, [jobIds]);
  return bad.length ? `${bad.length} of ${jobIds.length} did not work: ${bad[0]!.error ?? 'cancelled or still running'}` : '';
}

async function transcriptsFor(ctx: Ctx, projectId: string): Promise<Map<string, TranscriptSeg[]>> {
  const rows = await ctx.db.query<{ asset_id: string; segments: TranscriptSeg[] }>(
    'SELECT t.asset_id, t.segments FROM transcripts t JOIN assets a ON a.id=t.asset_id WHERE a.project_id=$1 AND a.deleted_at IS NULL', [projectId]);
  return new Map(rows.map((r) => [r.asset_id, r.segments]));
}

const analyze: StageExecutor = async (ec) => {
  const list = await assets(ec.ctx, ec.production.project_id);
  const done = await ec.ctx.db.query<{ asset_id: string; kind: string }>(
    `SELECT r.asset_id, r.kind FROM analysis_results r JOIN assets a ON a.id=r.asset_id WHERE a.project_id=$1`, [ec.production.project_id]);
  const media = list.filter((a) => a.kind === 'video' || a.kind === 'audio');
  const analysed = new Set(done.map((d) => d.asset_id));
  const pending = media.filter((a) => a.status === 'ready' && !analysed.has(a.id));
  const jobs: string[] = [];
  for (const a of pending) jobs.push((await enqueue(ec.ctx, 'analyze', { projectId: ec.production.project_id, assetId: a.id, dedupeKey: `analyze:${a.id}` })).id);
  await ec.log(`Analysing ${pending.length} asset(s)…`);
  await waitForJobs(ec.ctx, jobs, ec.signal); // don't complete until analysis actually finishes (roughcut depends on it)
  const after = await ec.ctx.db.query<{ asset_id: string }>(
    `SELECT DISTINCT asset_id FROM analysis_results r JOIN assets a ON a.id=r.asset_id WHERE a.project_id=$1`, [ec.production.project_id]);
  const trouble = await jobErrors(ec.ctx, jobs);
  if (trouble) await ec.log(`Analysis: ${trouble}`, 'warn');
  return {
    outputs: { assets: summaries(list), analysed: after.map((d) => d.asset_id) },
    reasoning: `Analysed ${after.length} of ${media.length} media asset(s) (scenes, silence, loudness, quality).${trouble ? ` ${trouble}` : ''}`,
  };
};

/** Transcribes the assets that have no transcript yet and waits for it; returns what went wrong, if anything did. */
async function transcribeMissing(ec: ExecCtx, list: AssetRow[]): Promise<Awaited<ReturnType<typeof jobErrors>>> {
  const have = await ec.ctx.db.query<{ asset_id: string }>(
    `SELECT t.asset_id FROM transcripts t JOIN assets a ON a.id=t.asset_id WHERE a.project_id=$1`, [ec.production.project_id]);
  const haveSet = new Set(have.map((h) => h.asset_id));
  const todo = list.filter((a) => a.status === 'ready' && !haveSet.has(a.id));
  const jobs: string[] = [];
  for (const a of todo)
    jobs.push((await enqueue(ec.ctx, 'transcribe', { projectId: ec.production.project_id, assetId: a.id, dedupeKey: `transcribe:${a.id}`, maxAttempts: 1 })).id);
  if (todo.length) await ec.log(`Transcribing ${todo.length} asset(s) with ${ec.providers.transcription!.name}…`);
  await waitForJobs(ec.ctx, jobs, ec.signal); // captions depend on the transcript existing
  return jobErrors(ec.ctx, jobs);
}

const transcribe: StageExecutor = async (ec) => {
  const list = await assets(ec.ctx, ec.production.project_id);
  const speechy = list.filter((a) => (a.kind === 'audio' || (a.kind === 'video' && a.metadata?.hasAudio)) && a.role !== 'music' && a.role !== 'sfx');
  if (!ec.providers.transcription) {
    return { outputs: { provider: null, transcribed: [] }, reasoning: ec.providers.status.transcription.reason, skip: true, skipReason: 'No transcription provider; import SRT/VTT to add a transcript.' };
  }
  const trouble = await transcribeMissing(ec, speechy);
  const after = await ec.ctx.db.query<{ asset_id: string }>(
    `SELECT t.asset_id FROM transcripts t JOIN assets a ON a.id=t.asset_id WHERE a.project_id=$1`, [ec.production.project_id]);
  // Going on without a word of it would make a film with no captions and cuts blind to what is said.
  if (trouble && !after.length) throw new Error(`Transcription failed (${trouble}). Run this again, or import an SRT or VTT file first.`);
  if (trouble) await ec.log(`Transcription: ${trouble}`, 'warn');
  return {
    outputs: { provider: ec.providers.transcription.name, transcribed: after.map((a) => a.asset_id) },
    reasoning: `Transcribed ${after.length} asset(s) via ${ec.providers.transcription.name}.${trouble ? ` ${trouble}` : ''}`,
  };
};

const sync: StageExecutor = async (ec) => {
  const list = await assets(ec.ctx, ec.production.project_id);
  const clips = arollClips(list);
  const speech = list.filter((a) => a.kind === 'audio' && a.status === 'ready' && a.role !== 'sfx' && !isMusicAsset(a));
  if (!clips.length || !speech.length) return { outputs: {}, reasoning: 'No video+clean-audio pair to synchronise.', skip: true, skipReason: 'Missing a video/clean-audio pair.' };
  // Compute the alignment INLINE so the sync record exists before the user approves and before compose.
  const pairs: { videoAssetId: string; audioAssetId: string; offsetMs: number; usable: boolean; confidence: number | null }[] = [];
  const said: string[] = [];
  for (const [i, video] of clips.entries()) {
    await ec.progress(i / clips.length);
    // One recorder can run across every clip, so with several clips the match may sit anywhere in the recording.
    const align = (audio: AssetRow) => computeSync(ec.ctx, ec.production.project_id, video.id, audio.id,
      clips.length > 1 ? Math.min(600, Math.max(60, Number(audio.metadata?.duration) || 0)) : 60, ec.signal);
    let best: { audio: AssetRow; res: Awaited<ReturnType<typeof align>> } | null = null;
    let last: AssetRow | null = null;
    for (const audio of speech) {
      await ec.log(`Aligning "${audio.name}" to "${video.name}"…`);
      const res = await align((last = audio));
      const score = (r: typeof res) => (r.usable ? 1 : 0) + (r.confidence ?? 0);
      if (!best || score(res) > score(best.res)) best = { audio, res };
    }
    const { audio, res } = best!;
    if (last !== audio) await align(audio); // each try overwrote the clip's record: leave the best one there
    pairs.push({ videoAssetId: video.id, audioAssetId: audio.id, offsetMs: res.offsetMs, usable: res.usable, confidence: res.confidence });
    said.push(`${clips.length > 1 ? `"${video.name}" with "${audio.name}": ` : ''}${res.reason} Detected offset ${(res.offsetMs / 1000).toFixed(2)}s${res.confidence != null ? ` (confidence ${Math.round(res.confidence * 100)}%)` : ''}.${clips.length > 1 && !res.usable ? ' This clip keeps its own sound unless you align it by hand on the Sync page.' : ''}`);
  }
  return { outputs: { ...pairs[0]!, pairs }, reasoning: `${said.join('\n')} Approve to use the clean audio.` };
};

/**
 * The longest recording the crew films. shortcut: a storyboard keeps 60 scenes (sanitizeScenes), about 5 s each at 5 min, and one
 * worker writes every word's time and renders the whole film; go longer when those are split into parts.
 */
const CREW_RECORDING_MAX_SEC = 300;
/** A sound the crew made; one left by a stage that failed is in no production's list, and must not pass for the person's. */
const fromCrew = (a: AssetRow) => !!a.role?.startsWith('crew-');
const spokenAudio = (list: AssetRow[]) => list.filter((a) => a.kind === 'audio' && !fromCrew(a) && a.status === 'ready' && a.role !== 'sfx' && !isMusicAsset(a));

/** Why the crew cannot make the film of this project's audio; null when it can: spoken recordings, with or without the person's own music, and a transcriber. */
export async function crewCannotFilm(ctx: Ctx, providers: Providers, projectId: string): Promise<string | null> {
  const made = await madeByStages(ctx, projectId);
  const audio = (await assets(ctx, projectId)).filter((a) => a.kind === 'audio' && !made.has(a.id) && !fromCrew(a));
  const spoken = spokenAudio(audio), seconds = spoken.map((a) => Number(a.metadata?.duration) || 0);
  const total = seconds.reduce((n, x) => n + x, 0), several = spoken.length > 1;
  if (audio.some((a) => a.role === 'sfx')) return 'it makes its own sound effects, and there are some of yours';
  if (!spoken.length || audio.some((a) => a.status !== 'ready') || seconds.some((x) => !(x > 0))) return 'an audio file is not a finished recording';
  // Music taken for speech would put words in the narration that nobody says.
  const unsure = several && spoken.find((a) => a.metadata?.audioClass?.kind === 'uncertain' && a.role !== 'voiceover' && a.role !== 'aroll');
  if (unsure) return `it cannot tell whether "${unsure.name}" is speech or music (set its role under Media)`;
  if (Math.floor(total) > CREW_RECORDING_MAX_SEC) return `the recording${several ? 's are together' : ' is'} ${Math.floor(total / 60)}:${String(Math.floor(total % 60)).padStart(2, '0')} minutes long, and it films up to ${CREW_RECORDING_MAX_SEC / 60}:00${several ? ' (only the first one spoken is used)' : ''}`;
  return providers.transcription && ctx.cfg.whisperPython ? null : 'it needs Whisper transcription, which is not set up';
}

/** The person's spoken recordings a crew film is made from, in upload order. */
async function filmRecordings(ec: ExecCtx): Promise<AssetRow[]> {
  const made = await madeByStages(ec.ctx, ec.production.project_id);
  return spokenAudio(await assets(ec.ctx, ec.production.project_id)).filter((a) => !made.has(a.id));
}

/** The person's own track under a film made from their recordings (the first, as in the music stage); null when the crew scores the film. */
export async function filmMusic(ec: ExecCtx): Promise<AssetRow | null> {
  if (ec.production.scenario !== 'audio_only') return null;
  const made = await madeByStages(ec.ctx, ec.production.project_id);
  return (await assets(ec.ctx, ec.production.project_id)).find((a) => a.kind === 'audio' && a.status === 'ready' && !fromCrew(a) && isMusicAsset(a) && !made.has(a.id)) ?? null;
}

/** Recordings end to end as one narration: where each starts in it, and its transcript in the narration's time. One in which nothing is said is left out. */
async function endToEnd(ec: ExecCtx, recordings: AssetRow[]): Promise<{ asset: AssetRow; offset: number; durationSec: number; segments: TranscriptSeg[] }[]> {
  const said = await transcriptsFor(ec.ctx, ec.production.project_id);
  const unheard = recordings.length > 1 && recordings.find((a) => !said.has(a.id));
  if (unheard) throw new Error(`"${unheard.name}" has no transcript, so its words would be missing from the film. Run Transcription again.`);
  let next = 0;
  return recordings.filter((a) => said.get(a.id)?.length).map((asset) => {
    const own = said.get(asset.id)!, offset = next, sec = Number(asset.metadata?.duration) || 0;
    // A header can give a file less than its length: nothing said may fall past the part it gets.
    const durationSec = recordings.length > 1 ? Math.max(sec, ...own.map((s) => s.end)) : sec;
    next += durationSec;
    const moved = <T extends { start: number; end: number }>(x: T): T => ({ ...x, start: x.start + offset, end: x.end + offset });
    return { asset, offset, durationSec, segments: own.map((s) => ({ ...moved(s), ...(s.words ? { words: s.words.map(moved) } : {}) })) };
  });
}

/** What the recordings a crew film is made from say, as one narration. Null for a film from an idea. */
export async function filmRecording(ec: ExecCtx): Promise<{ durationSec: number; text: string; lines: Line[] } | null> {
  if (ec.production.scenario !== 'audio_only') return null;
  const parts = await endToEnd(ec, await filmRecordings(ec));
  const lines = parts.flatMap((p) => p.segments).map((s) => ({ start: s.start, end: s.end, text: s.text.trim() }));
  const text = lines.map((s) => s.text).join(' ').trim();
  if (!text) throw new Error('The recording this film is made from is gone, or nothing is said in it.');
  return { durationSec: parts.reduce((n, p) => n + p.durationSec, 0), text, lines };
}

/** What an idea-only production can make on this machine right now (the blueprint is planned against it). */
export async function ideaCapabilities(ec: Pick<ExecCtx, 'ctx' | 'providers'>): Promise<Capabilities> {
  const cfg = ec.ctx.cfg;
  const browser = await sceneRenderStatus(cfg);
  const engine = resolveVisualEngine(cfg, { claudeAvailable: !!ec.providers.claude, browserAvailable: browser.available });
  const stock = stockProviders(cfg).filter((p) => p.kinds.includes('video') || p.kinds.includes('image'));
  return {
    motionScenes: engine === 'render',
    stills: resolveImageChoice(cfg) === 'local' ? null : selectImageProvider(cfg).name,
    stock: stock.length ? stock.map((p) => p.name).join(', ') : null,
    tts: selectTtsProvider(cfg)?.name ?? null,
  };
}

async function runConcept(ec: ExecCtx): Promise<StageOutcome> {
  const { settings } = await projectFrame(ec.ctx, ec.production.project_id);
  if (ec.production.scenario === 'idea_only') {
    const caps = await ideaCapabilities(ec);
    const res = await proposeIdeaBlueprint(ec.providers.claude, { settings, caps, brand: await brandFor(ec.ctx, ec.production), feedback: await stageFeedback(ec) }, ec.signal);
    if (!res.ok || !res.concept) throw new Error(res.reason);
    return { outputs: { ...res.concept, capabilities: caps, problems: res.problems, model: res.model, costUsd: res.costUsd }, reasoning: res.reason };
  }
  const list = await assets(ec.ctx, ec.production.project_id);
  const found = await ec.ctx.db.query<{ asset_id: string; kind: string; data: any }>(
    `SELECT r.asset_id, r.kind, r.data FROM analysis_results r JOIN assets a ON a.id=r.asset_id
     WHERE a.project_id=$1 AND r.source='real' AND r.kind IN ('scenes','quality','vision')`, [ec.production.project_id]);
  const spoken = new Set((await transcriptsFor(ec.ctx, ec.production.project_id)).keys());
  const descriptions = list.map((a) => describeAsset(a,
    Object.fromEntries(found.filter((r) => r.asset_id === a.id).map((r) => [r.kind, r.data])), spoken.has(a.id)));
  const [tr] = await ec.ctx.db.query<{ segments: { text: string }[] }>(
    'SELECT t.segments FROM transcripts t JOIN assets a ON a.id=t.asset_id WHERE a.project_id=$1 ORDER BY t.created_at LIMIT 1', [ec.production.project_id]);
  const transcriptExcerpt = tr?.segments?.length ? tr.segments.map((s) => s.text).join(' ').slice(0, 4000) : undefined;
  const res = await proposeConcept(ec.providers.claude, {
    scenario: ec.production.scenario, settings, brand: await brandFor(ec.ctx, ec.production), assetSummaries: descriptions, transcriptExcerpt, feedback: await stageFeedback(ec),
  }, ec.signal);
  if (!res.ok || !res.concept) throw new Error(res.reason);
  return {
    outputs: { ...res.concept, model: res.model, costUsd: res.costUsd },
    reasoning: res.reason,
  };
}

const concept = runConcept;

export { stageFeedback };

/**
 * The person's change requests on a stage that works by rule (voice, rough cut, B-roll), read by Claude as that stage's
 * own settings. The stage still does its work when they cannot be applied; `said` then tells the person so, in its reasoning.
 */
async function askedFor<T>(ec: ExecCtx, schema: z.ZodType<T, z.ZodTypeDef, unknown>, context: string[], shape: string): Promise<{ asked: T | null; said: string }> {
  const feedback = await stageFeedback(ec);
  if (!feedback.length) return { asked: null, said: '' };
  const no = (why: string) => ({ asked: null, said: ` Your request was not applied: ${why}` });
  if (!ec.providers.claude) return no('it needs Claude Code, which is not available.');
  const { data, result } = await ec.providers.claude.runJson<{ cannot?: unknown }>([
    'You are a video editor. Turn the change requests below into settings for one step of the edit.',
    'Change only what they ask for. If this step cannot do something they ask, say so in "cannot"; never pretend.',
    '', ...context, '',
    `Change requests, oldest first:\n${feedback.map((f) => `- ${f}`).join('\n')}`, '',
    `Reply with ONLY a JSON object, no markdown fences: ${shape}`,
    'Add "cannot": "<one plain sentence>" only for what this step cannot do, and leave out the other keys when nothing changes.',
  ].join('\n'), { model: 'claude-sonnet-5-6', timeoutMs: 180_000, signal: ec.signal });
  if (!data) return no(result.error || 'Claude Code returned no usable answer.');
  const { cannot, ...rest } = data;
  const why = typeof cannot === 'string' && cannot.trim() ? cannot.trim().slice(0, 300) : '';
  const parsed = Object.keys(rest).length ? schema.safeParse(rest) : null;
  if (!parsed?.success) return no(why || 'Claude Code returned no change this step can make.');
  return { asked: parsed.data, said: ` Changed as you asked: "${feedback.at(-1)!.slice(0, 160)}".${why ? ` Not possible here: ${why}` : ''}` };
}

/** Applies change requests to the scenes, or returns them unchanged when there are none. */
async function revisedScenes(ec: ExecCtx, scenes: any[], focus: 'script' | 'storyboard'): Promise<{ scenes: any[]; revised: number }> {
  const feedback = await stageFeedback(ec);
  if (!feedback.length) return { scenes, revised: 0 };
  const { settings } = await projectFrame(ec.ctx, ec.production.project_id);
  const c = ec.upstream.concept ?? {};
  const res = await reviseScenes(ec.providers.claude, { settings, brand: await brandFor(ec.ctx, ec.production), concept: c, scenes, feedback, focus, scenario: ec.production.scenario }, ec.signal);
  // Never hand back the same version as if the feedback had been applied.
  if (!res.ok) throw new Error(`Could not apply your feedback: ${res.reason}`);
  const recording = isCrew(ec.production) ? await filmRecording(ec) : null;
  const lost = recording ? wordForWord(res.scenes, recording.text) : [];
  if (lost.length) throw new Error(`Could not apply your feedback without losing words of your recording. ${lost[0]} Run this again, or word the change differently.`);
  return { scenes: res.scenes, revised: feedback.length };
}

const script: StageExecutor = async (ec) => {
  const c = ec.upstream.concept;
  if (!c) throw new Error('Concept stage output is missing.');
  const { scenes, revised } = await revisedScenes(ec, Array.isArray(c.scenes) ? c.scenes : [], 'script');
  const lines = scenes.map((s: any, i: number) => ({ scene: i, text: String(s.narration ?? '').trim() })).filter((l: any) => l.text);
  const fullScript = lines.map((l: any) => l.text).join('\n\n') || String(c.narrative ?? '');
  return {
    // `scenes` carries the revised lines forward so the storyboard (and captions) use them.
    outputs: { fullScript, lines, needsVoiceover: !!c.needsVoiceover, ...(revised ? { scenes } : {}) },
    reasoning: revised
      ? `Revised the script to address ${revised} change request(s); ${lines.length} narration lines.`
      : `Assembled a ${lines.length}-line script from the approved concept narration.`,
  };
};

const storyboard: StageExecutor = async (ec) => {
  const c = ec.upstream.concept;
  if (!c || !Array.isArray(c.scenes)) throw new Error('Concept scenes are missing.');
  // A revised script supersedes the concept's narration.
  const base: any[] = Array.isArray(ec.upstream.script?.scenes) ? ec.upstream.script.scenes : c.scenes;
  const { scenes: source, revised } = await revisedScenes(ec, base, 'storyboard');
  const scenes = source.map((s: any, i: number) => ({
    index: Number.isFinite(s.index) ? s.index : i,
    durationSec: Math.max(1, Number(s.durationSec) || 3),
    visual: String(s.visual ?? ''),
    onScreenText: s.onScreenText ? String(s.onScreenText) : undefined,
    narration: s.narration ? String(s.narration) : undefined,
    sourceHint: s.sourceHint,
    purpose: s.purpose ? String(s.purpose) : undefined,
    imagePrompt: s.imagePrompt ? String(s.imagePrompt) : undefined,
    mood: s.mood ? String(s.mood) : undefined,
    stockQuery: s.stockQuery ? String(s.stockQuery) : undefined,
    sfx: s.sfx ? String(s.sfx) : undefined,
    transition: s.transition,
    // Idea-only blueprint fields (shot spec, text role, render kind) carry through to visuals and compose.
    ...(s.textRole ? { textRole: s.textRole } : {}),
    ...(s.render ? { render: s.render } : {}),
    ...(s.shot ? { shot: s.shot } : {}),
    ...(typeof s.energy === 'number' ? { energy: s.energy } : {}),
    // Always given when the film has pictures: an empty list takes one away from the film brief.
    ...(c.pictures?.length ? { pictures: knownPictures(s.pictures, c.pictures) } : {}),
  }));
  return {
    outputs: { scenes },
    reasoning: revised
      ? `Revised the storyboard to address ${revised} change request(s) — ${scenes.length} scenes.`
      : `Storyboard of ${scenes.length} scenes derived from the approved ${base === c.scenes ? 'concept' : 'script'} — each with an image prompt, mood and transition.`,
  };
};

/** Builds a rich image prompt from the scene blueprint + overall tone, for consistent, relevant visuals. */
export function buildImagePrompt(scene: any, tone: string, request?: string): string {
  const subject = String(scene?.imagePrompt || scene?.visual || 'abstract background').trim();
  const base = request ? `${subject.slice(0, 500)} ${request.slice(0, 400)}` : subject; // both survive the cut below
  const mood = scene?.mood ? ` Mood: ${String(scene.mood)}.` : '';
  const style = tone ? ` Style: ${tone}.` : '';
  return `${base}${mood}${style}`.slice(0, 1000);
}

/**
 * Produces the scene visuals. Two engines, chosen by resolveVisualEngine:
 *   - render: local Claude authors an animated Three.js scene per shot, rendered OFFLINE to an MP4
 *             clip with the bundled Chromium — genuine motion video, no API key, nothing leaves the
 *             machine. (This is what makes an idea become a rich moving picture, not a flat card.)
 *   - image:  one still per scene via the image provider (OpenAI/Pollinations/local gradient card).
 * Each scene degrades independently: a failed render falls back to a still, a failed still to a
 * local gradient card — every outcome is labelled honestly (source 'real' vs 'rule').
 * Text (titles, captions) is NOT baked into the clips; the composer lays it on the timeline so it
 * stays editable and consistent.
 */
const visuals: StageExecutor = async (ec) => {
  const sb = ec.upstream.storyboard?.scenes ?? ec.upstream.concept?.scenes;
  if (!Array.isArray(sb) || !sb.length) throw new Error('No storyboard scenes to generate visuals for.');
  // Idea-only blueprints (shot specs present) get the shot-directed, reviewed engine.
  if (ec.production.scenario === 'idea_only' && sb.some((s: any) => s?.shot)) return ideaVisuals(ec, sb);
  const { width, height } = await projectFrame(ec.ctx, ec.production.project_id);
  const tone = String(ec.upstream.concept?.toneAndStyle ?? '').slice(0, 300);
  const cfg = ec.ctx.cfg;
  const provider = selectImageProvider(cfg);
  const localFallback = localImageProvider();
  const browser = await sceneRenderStatus(cfg);
  const engine = resolveVisualEngine(cfg, { claudeAvailable: !!ec.providers.claude, browserAvailable: browser.available });

  const dir = path.join(cfg.tmpDir, `prodvis-${crypto.randomBytes(4).toString('hex')}`);
  await fsp.mkdir(dir, { recursive: true });
  const items: VisualItem[] = [];
  const producedAssets: NonNullable<StageOutcome['producedAssets']> = [];
  let rendered = 0, stills = 0, fallbacks = 0;
  const feedback = await stageFeedback(ec);

  // Still image for a scene via the image provider, falling back to a local gradient card.
  async function stillFor(i: number, scene: any, prompt: string): Promise<void> {
    const out = path.join(dir, `scene-${i}.png`);
    let used = provider;
    try {
      await provider.generate({ prompt, width, height, index: i }, out, cfg, ec.signal);
    } catch (e) {
      await ec.log(`Scene ${i + 1}: image provider ${provider.name} failed (${(e as Error).message}); using a local card.`, 'warn');
      used = localFallback;
      await used.generate({ prompt, width, height, index: i }, out, cfg, ec.signal);
    }
    const fallback = used.source === 'rule';
    const ing = await ingestGenerated(ec.ctx, ec.production.project_id, out, `AI visual — scene ${i + 1}`, 'broll');
    items.push({
      sceneIndex: Number.isFinite(scene.index) ? scene.index : i, assetId: ing.assetId, kind: 'image',
      durationSec: Math.max(1, Number(scene.durationSec) || 3), provider: used.name, fallback, prompt,
    });
    producedAssets.push({ assetId: ing.assetId, provider: used.name, source: used.source, meta: { sceneIndex: i, prompt, fallback } });
    if (fallback) fallbacks++; else stills++;
  }

  // Graceful-degradation render strategy, combined across time budgets: hardware WebGL first (fast
  // when the GPU cooperates, short budget), then lean software WebGL (longer budget), then a still
  // card. "Learn once" so a doomed path is not re-paid on every scene: once hardware proves unviable
  // we stop trying it, and if software also fails before any scene has rendered we fall to cards for
  // the rest — bounding the worst case to ~one probe instead of a per-scene hang.
  let hwViable = true, renderGaveUp = false, anyRendered = false, renderAttempts = 0;
  try {
    for (const [i, scene] of sb.entries()) {
      await ec.progress(i / sb.length);
      const request = sceneRequest(feedback, i, sb.length);
      const prompt = buildImagePrompt(scene, tone, request);
      let done = false;
      // Cap how many scenes get the expensive author+render path; the rest fall to stills. Bounds
      // total authoring + render load so the stage always finishes in bounded time.
      if (engine === 'render' && !renderGaveUp && renderAttempts < SCENE_RENDER_MAX) {
        renderAttempts++;
        const durationSec = Math.max(2, Math.min(15, Number(scene.durationSec) || 5));
        // Author the scene code (one retry — Claude's first generation can fail validation). Each
        // attempt is time-boxed so a stalled generation falls back to a still instead of hanging.
        let html: string | null = null;
        for (let attempt = 1; attempt <= 2 && !html && !ec.signal.aborted; attempt++) {
          try {
            const authored = await authorSceneCode(
              ec.providers.claude,
              { index: i, imagePrompt: scene.imagePrompt, visual: scene.visual, mood: scene.mood, purpose: scene.purpose, transition: scene.transition, request },
              tone, width, height, AbortSignal.any([ec.signal, AbortSignal.timeout(SCENE_AUTHOR_MS)]),
            );
            if (!authored.ok || !authored.code) throw new Error(authored.reason);
            html = await buildSceneHtml(authored.code, { width, height });
          } catch (e) {
            rethrowIfLimit(e);
            await ec.log(`Scene ${i + 1}: scene-code attempt ${attempt} failed (${(e as Error).message})${attempt < 2 ? ' — retrying' : '; using a still instead'}.`, 'warn');
          }
        }
        const out = path.join(dir, `scene-${i}.mp4`);
        const onProgress = (f: number) => { void ec.progress((i + f) / sb.length); };
        // Tier 1 — hardware WebGL (short budget). Skipped once proven non-viable on this machine.
        if (html && hwViable && !ec.signal.aborted) {
          try {
            await renderSceneToVideo({ html, width, height, fps: 24, durationSec, outPath: out, cfg, signal: ec.signal, onProgress, glBackend: 'hardware', timeoutMs: SCENE_HW_MS });
            done = true;
          } catch (e) {
            if (ec.signal.aborted) break;
            hwViable = false;
            await ec.log(`Scene ${i + 1}: hardware GPU rendering not viable (${(e as Error).message}); using software for the rest.`, 'warn');
          }
        }
        // Tier 2 — lean software WebGL (longer budget, fewer frames).
        if (html && !done && !ec.signal.aborted) {
          try {
            await renderSceneToVideo({ html, width, height, fps: 15, durationSec, outPath: out, cfg, signal: ec.signal, onProgress, glBackend: 'software', timeoutMs: SCENE_SW_MS });
            done = true;
          } catch (e) {
            if (ec.signal.aborted) break;
            if (!anyRendered) { renderGaveUp = true; await ec.log(`Scene ${i + 1}: software render exceeded its budget (${(e as Error).message}); using still cards for the remaining scenes.`, 'warn'); }
            else await ec.log(`Scene ${i + 1}: render exceeded its budget; using a still for this scene.`, 'warn');
          }
        }
        if (done) {
          const ing = await ingestGenerated(ec.ctx, ec.production.project_id, out, `AI visual — scene ${i + 1}`, 'broll');
          items.push({
            sceneIndex: Number.isFinite(scene.index) ? scene.index : i, assetId: ing.assetId, kind: 'video',
            durationSec, provider: 'claude-render:three', fallback: false, prompt,
          });
          producedAssets.push({ assetId: ing.assetId, provider: 'claude-render:three', source: 'real', meta: { sceneIndex: i, prompt, fallback: false, animated: true } });
          rendered++; anyRendered = true;
        }
      }
      if (!done) await stillFor(i, scene, prompt);
    }
  } finally {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }

  const total = items.length;
  const parts: string[] = [];
  if (rendered) parts.push(`${rendered} animated scene(s) rendered locally by Claude (Three.js, offline, keyless)`);
  if (stills) parts.push(`${stills} still(s) via ${provider.name}`);
  if (fallbacks) parts.push(`${fallbacks} local cosmic card(s)`);
  let note = (parts.join(', ') || 'No visuals produced') + '.';
  if (engine === 'image' && !browser.available && cfg.visualEngine === 'auto')
    note += ` (Local animated rendering is off: ${browser.reason})`;
  if (fallbacks === total && total)
    note += ' Install a Chromium for local animated rendering, or set OPENAI_API_KEY / MEDIA_REMOTE_ENABLED, for real visuals.';

  return {
    outputs: { items, engine, provider: rendered ? 'claude-render:three' : provider.name, remote: rendered ? false : provider.remote, rendered, stills, fallbacks },
    reasoning: note,
    producedAssets,
  };
};

const Span = z.object({ clip: z.number().int().min(0), start: z.number().min(0), end: z.number().min(0) }).refine((s) => s.end > s.start);
const CutRequest = RoughCutRequestSchema.pick({ minSilence: true, padding: true, removeFillers: true, maxHold: true }).partial()
  .extend({ cut: z.array(Span).max(60).optional(), keep: z.array(Span).max(60).optional() });
type CutRequest = z.infer<typeof CutRequest>;

/** One clip's keep ranges (source time): pauses, filler words and black edges trimmed. `full` when it has no silence analysis yet and is kept whole. */
async function cutClip(ec: ExecCtx, video: AssetRow, clip: number, asked: CutRequest | null) {
  const duration = Number(video.metadata?.duration ?? 0);
  const hasAudio = !!video.metadata?.hasAudio;
  const [sil] = await ec.ctx.db.query<{ data: { silences: { start: number; end: number }[]; noiseDb: number | null } }>(
    `SELECT data FROM analysis_results WHERE asset_id=$1 AND kind='silence'`, [video.id]);
  // Silent footage has no silence analysis; it can still lose black picture at its edges below.
  if (duration <= 0 || (!sil && hasAudio))
    return { keep: [{ start: 0, end: duration }], full: true, removed: 0, fillers: 0, retakes: 0, pauses: 0, beats: 0, black: [] as string[], hook: null as string | null, words: 0 };
  const { cut: _cut, keep: _keep, ...settings } = asked ?? {};
  const opts = RoughCutRequestSchema.parse({ ...settings, videoAssetId: video.id });
  const mine = (spans?: z.infer<typeof Span>[]) => (spans ?? []).filter((s) => s.clip === clip);
  const wanted = (c: { start: number; end: number }) => !mine(asked?.keep).some((k) => k.start < c.end && c.start < k.end); // no automatic cut in a part they want kept
  // Transcript-aware pacing: feed the word timings in so filler sounds and stutters are trimmed too,
  // not just raw silence. The transcript is in source time, like the silence ranges and keep ranges.
  const [tr] = await ec.ctx.db.query<{ segments: { words?: { text: string; start: number; end: number }[] }[] }>(
    `SELECT t.segments FROM transcripts t WHERE t.asset_id=$1 ORDER BY t.created_at DESC LIMIT 1`, [video.id]);
  const words = (tr?.segments ?? []).flatMap((s) => s.words ?? []);
  // Vocal-energy signal for pacing: a loudness envelope of the footage audio lets an emphatically
  // DELIVERED line earn a beat even without sentence-final punctuation. Keyless (one low-rate PCM
  // decode); entirely optional — any failure falls back to transcript-only emphasis.
  let energyAt: EnergyAt | undefined;
  if (words.length) {
    try {
      await ec.ctx.storage.ensureLocal(video.storage_key);
      const env = await loudnessEnvelope(ec.ctx.cfg, ec.ctx.storage.pathFor(video.storage_key), duration, ec.signal);
      const audible = env.rms.filter((v) => v > 0.004).sort((a, b) => a - b);
      const ref = audible.length ? audible[Math.floor(audible.length * 0.5)]! : 0; // median speech level
      if (ref > 0) {
        const at = (t: number) => env.rms[Math.max(0, Math.min(env.rms.length - 1, Math.floor(t / env.hopSec)))] ?? 0;
        energyAt = (s0, e0) => {
          let sum = 0, cnt = 0;
          for (let t = s0; t < e0; t += env.hopSec) { sum += at(t); cnt++; }
          if (!cnt) return null;
          return Math.max(0, Math.min(1, ((sum / cnt) / ref - 0.85) / 0.75)); // 0 at/below typical, 1 well above
        };
      }
    } catch { /* energy is optional; pacing uses transcript-only emphasis */ }
  }
  // Emphasis-aware pacing: hold a longer beat after an emphasised line, tighten flat stretches. Only
  // varies how much of each pause is kept (never the speech), so it is safe with synced clean audio.
  const cuts = proposeCuts(duration, sil?.data.silences ?? [], {
    minSilence: opts.minSilence, padding: opts.padding, removeFillers: opts.removeFillers,
    pacing: opts.maxHold > 0 ? { maxHold: opts.maxHold } : undefined,
  }, words, energyAt).filter(wanted);
  // Black picture at the edges goes only when we know where the speech is: from the transcript, or
  // because the footage has no voice of its own (with separate clean audio, only a transcript will do).
  const speechKnown = words.length > 0
    || (ec.production.scenario !== 'video_plus_audio' && (!hasAudio || video.metadata?.audioClass?.kind === 'silence'));
  const [q] = speechKnown ? await ec.ctx.db.query<{ data: { black: { start: number; end: number }[] } }>(
    `SELECT data FROM analysis_results WHERE asset_id=$1 AND kind='quality'`, [video.id]) : [];
  const blackCuts = blackEdgeCuts(duration, q?.data.black ?? [], words).filter(wanted);
  const greeting = clip === 0 ? greetingCut(words) : null; // the film opens on its first real line
  const hook = greeting && wanted(greeting) ? greeting : null;
  const keep = keepRanges(duration, [...cuts, ...blackCuts, ...(hook ? [hook] : []), ...mine(asked?.cut)].map((c) => ({ start: c.start, end: c.end })));
  // Count removed time once (union of kept gaps), not the naive sum of possibly-overlapping cut spans.
  const removed = Math.max(0, duration - keep.reduce((s, r) => s + (r.end - r.start), 0));
  const fillers = cuts.filter((c) => c.kind === 'filler').length;
  const retakes = cuts.filter((c) => c.kind === 'retake').length;
  const pauses = cuts.filter((c) => c.kind === 'silence' || c.kind === 'head' || c.kind === 'tail').length;
  const beats = cuts.filter((c) => /beat/.test(c.reason)).length;
  return { keep, full: false, removed, fillers, retakes, pauses, beats, black: blackCuts.map((c) => c.reason.toLowerCase()), hook: hook?.reason ?? null, words: words.length };
}

const roughcut: StageExecutor = async (ec) => {
  const list = await assets(ec.ctx, ec.production.project_id);
  // shortcut: clips play in upload order; order them by recording time or content when people upload out of order.
  const clips = arollClips(list);
  if (!clips.length) return { outputs: {}, reasoning: 'No footage to rough-cut.', skip: true, skipReason: 'No video asset.' };
  const spoken = await transcriptsFor(ec.ctx, ec.production.project_id);
  let { asked, said } = await askedFor(ec, CutRequest, [
    'The step: the rough cut. It removes pauses, filler words, retakes and black edges, and joins what is left in clip order.',
    'Clips, with each spoken line and its seconds in that clip:',
    ...clips.map((v, i) => `Clip ${i}, ${Number(v.metadata?.duration ?? 0).toFixed(1)} s:\n${(spoken.get(v.id) ?? []).map((s) => `  [${s.start.toFixed(1)}-${s.end.toFixed(1)}] ${s.text}`).join('\n') || '  (no transcript)'}`),
    `The cut they saw, in order (seconds in each clip): ${JSON.stringify((cutRanges(ec.stage.outputs) ?? []).map((r) => ({ clip: clips.findIndex((v) => v.id === r.assetId), start: r.start, end: r.end })))}`,
    'Defaults: minSilence 0.7 (pauses longer than this are cut), padding 0.15 (seconds left around speech), removeFillers true, maxHold 0.6 (longest beat held after an emphasised line).',
  ], '{ "minSilence"?: 0.2-10, "padding"?: 0-2, "removeFillers"?: bool, "maxHold"?: 0-2, "cut"?: [{"clip":n,"start":s,"end":s}] (parts to take out), "keep"?: [same shape] (parts the automatic cuts must leave alone) }');
  const cutAll = async (request: CutRequest | null) => {
    const out: ({ id: string } & Awaited<ReturnType<typeof cutClip>>)[] = [];
    for (const [i, v] of clips.entries()) out.push({ id: v.id, ...(await cutClip(ec, v, i, request)) });
    return out;
  };
  let done = await cutAll(asked);
  if (asked && done.every((c) => c.full || !c.keep.length)) {
    said = ` Your request was not applied: ${done.some((c) => c.full) ? 'the footage has not been analysed yet.' : 'it would cut out all of the footage.'}`;
    done = await cutAll(null);
  }
  const segments: CutRange[] = done.flatMap((c) => c.keep.map((k) => ({ assetId: c.id, start: k.start, end: k.end })));
  const total = (f: (c: (typeof done)[number]) => number) => done.reduce((n, c) => n + f(c), 0);
  const removed = total((c) => c.removed), fillers = total((c) => c.fillers), retakes = total((c) => c.retakes), pauses = total((c) => c.pauses), beats = total((c) => c.beats);
  const black = done.flatMap((c) => c.black);
  const many = clips.length > 1;
  return {
    outputs: { segments, clips: clips.map((c) => c.id), removedSeconds: Math.round(removed), fillerCuts: fillers, retakeCuts: retakes, pauseCuts: pauses, beatsHeld: beats, blackCuts: black.length, hook: done[0]?.hook ?? null },
    reasoning: (done.every((c) => c.full)
      ? `No silence analysis yet; keeping the full clip${many ? 's' : ''}. Re-run after analysis to trim silences.`
      : `Tightened ${many ? `${clips.length} clips ` : ''}to ${segments.length} segment(s): trimmed ~${Math.round(removed)}s — ${pauses} pause(s)`
        + (done.some((c) => c.words) ? ` and ${fillers} filler/stutter cut(s) from the transcript.` : ` (no transcript, so pauses only).`)
        + (retakes ? ` Dropped ${retakes} retaken line(s), keeping the last take.` : '')
        + (done[0]?.hook ? ` ${done[0].hook}.` : '')
        + (beats ? ` Held a longer beat after ${beats} emphasised line(s) for pacing.` : '')
        + (black.length ? ` Removed black picture: ${black.join('; ')}.` : '')) + said,
  };
};

interface Reworded { rewrites: { from: string; to: string }[]; said: string }

/** The narration lines a change request on the voiceover rewords. The voice itself is a setting, so a request about it is answered, not faked. */
async function rewordedLines(ec: ExecCtx): Promise<Reworded> {
  const idea = ec.production.scenario === 'idea_only';
  const scenes = (ec.upstream.storyboard?.scenes ?? ec.upstream.script?.scenes ?? ec.upstream.concept?.scenes ?? []) as any[];
  const lines = (idea ? scenes.map((s) => String(s.narration ?? '')) : scriptLines(ec)).map((t) => t.trim()).filter(Boolean);
  const { asked, said } = await askedFor(ec, z.object({ lines: z.array(z.object({ index: z.number().int(), text: z.string().trim().min(1).max(8000) })).min(1) }), [
    'The step: a text-to-speech voice reads the narration. You can reword, shorten or respell lines (spell a word as it should sound, punctuate for pauses).',
    'You cannot change which voice speaks (the person picks it in the Voice list on this step), its speed or its volume, and you cannot add or remove a line.',
    `Narration lines (JSON): ${JSON.stringify(lines.map((text, index) => ({ index, text })))}`,
  ], '{ "lines"?: [{"index": n, "text": "<the whole new line>"}] } (only the lines that change)');
  const rewrites = (asked?.lines ?? []).filter((l) => lines[l.index] !== undefined && lines[l.index] !== l.text).map((l) => ({ from: lines[l.index]!, to: l.text }));
  return { rewrites, said: asked && !rewrites.length ? ' Your request was not applied: it changed none of the narration lines.' : said };
}

/** The script's lines; a script without any is one line. */
function scriptLines(ec: ExecCtx): string[] {
  const from = ec.upstream.script?.lines ?? (Array.isArray(ec.upstream.concept?.scenes) ? ec.upstream.concept.scenes.map((s: any) => ({ text: s.narration })) : []);
  const lines = (Array.isArray(from) ? from : []).map((l: any) => String(l?.text ?? '').trim()).filter(Boolean);
  return lines.length ? lines : [String(ec.upstream.script?.fullScript ?? '').trim()].filter(Boolean);
}

const AS_IT_IS = ' Your request was not applied: a recording is used as it is. Remove it from the project to have the script voiced instead.';

/**
 * Voiceover: an uploaded one wins; otherwise the configured TTS voices the narration. A Kokoro failure
 * redoes the whole narration with Piper (when configured), so the film never mixes two voices.
 */
export function voiceoverExecutor(deps: { select?: typeof selectTtsProvider; piper?: typeof piperTtsProvider } = {}): StageExecutor {
  return async (run) => {
    const { settings } = await projectFrame(run.ctx, run.production.project_id);
    const ec = { ...run, ctx: { ...run.ctx, cfg: withVoice(run.ctx.cfg, settings.voice) } };
    const list = await assets(ec.ctx, ec.production.project_id);
    const made = await madeByStages(ec.ctx, ec.production.project_id);
    const uploaded = list.filter((a) => a.role === 'voiceover' && a.status === 'ready' && !made.has(a.id)).at(-1); // the newest: a second try replaces the first
    const cfg = ec.ctx.cfg;
    const tts = (deps.select ?? selectTtsProvider)(cfg);
    // A crew film is cut on its voiced lines' words (timing/words.json), so it voices the storyboard itself or stops here, saying why.
    if (isCrew(ec.production)) {
      const recordings = ec.production.scenario === 'audio_only' ? await filmRecordings(ec) : uploaded ? [uploaded] : [];
      if (recordings.length) return voiceRecording(ec, recordings);
      if (!tts) throw new Error('A crew film needs a voice, and no text-to-speech is set up (Piper, Kokoro or OPENAI_API_KEY).');
      if (!cfg.whisperPython) throw new Error('A crew film needs word timings from local Whisper (set WHISPER_PYTHON), and none is installed.');
    }
    if (uploaded) return { outputs: { assetId: uploaded.id, source: 'uploaded' }, reasoning: `Using uploaded voiceover "${uploaded.name}".${(await stageFeedback(ec)).length ? AS_IT_IS : ''}` };
    if (!tts) {
      return {
        outputs: { source: 'unavailable' },
        reasoning: 'No text-to-speech provider configured (set OPENAI_API_KEY, or upload a voiceover). Narration stays a written script — the video will not be voiced.',
        skip: true, skipReason: 'No TTS provider configured.',
      };
    }
    const reworded = await rewordedLines(ec);
    const voice = (t: TtsProvider) => (ec.production.scenario === 'idea_only' ? voiceIdeaLines(ec, t, reworded) : voiceScript(ec, t, reworded));
    if (!tts.name.startsWith('kokoro:') || !(cfg.piperPath && cfg.piperVoice)) return voice(tts);
    try {
      return await voice(tts);
    } catch (e) {
      if (ec.signal.aborted) throw e;
      const why = e instanceof Error ? e.message : String(e);
      const out = await voice((deps.piper ?? piperTtsProvider)(cfg)).catch((p: unknown) => {
        throw new Error(`Kokoro failed (${why}); Piper also failed (${p instanceof Error ? p.message : String(p)}).`);
      });
      await ec.log(`Kokoro failed (${why}); used Piper.`, 'warn');
      return out;
    }
  };
}

/** Voices the whole script as one narration file (every scenario but idea_only). */
async function voiceScript(ec: ExecCtx, tts: TtsProvider, { rewrites, said }: Reworded): Promise<StageOutcome> {
  const script = rewrites.length ? scriptLines(ec).map(voicedText({ rewrites })).join('\n\n') : String(
    ec.upstream.script?.fullScript
      ?? (Array.isArray(ec.upstream.concept?.scenes) ? ec.upstream.concept.scenes.map((s: any) => s.narration).filter(Boolean).join(' ') : ''),
  ).trim();
  if (!script) return { outputs: { source: 'none' }, reasoning: 'No narration text to voice.', skip: true, skipReason: 'No narration text.' };
  const dir = path.join(ec.ctx.cfg.tmpDir, `tts-${crypto.randomBytes(4).toString('hex')}`);
  await fsp.mkdir(dir, { recursive: true });
  try {
    const out = path.join(dir, 'narration.mp3');
    await ec.log(`Synthesizing narration with ${tts.name}…`);
    await tts.synthesize({ text: script, voice: ec.ctx.cfg.ttsVoice }, out, ec.ctx.cfg, ec.signal);
    const ing = await ingestGenerated(ec.ctx, ec.production.project_id, out, 'AI narration', 'voiceover');
    return {
      outputs: { assetId: ing.assetId, source: tts.name, remote: tts.remote, ...(rewrites.length ? { rewrites } : {}) },
      reasoning: `Generated spoken narration with ${tts.name} (${tts.remote ? 'remote' : 'local'}).${said}`,
      producedAssets: [{ assetId: ing.assetId, provider: tts.name, source: 'real' }],
    };
  } finally {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/** The storyboard's narration lines, as they will be spoken. A crew film's brief takes the storyboard's revisions first. */
async function linesToVoice(ec: ExecCtx, say = (t: string) => t): Promise<{ scene: number; text: string }[]> {
  const scenes = ((ec.upstream.storyboard?.scenes ?? ec.upstream.script?.scenes ?? ec.upstream.concept?.scenes ?? []) as any[])
    .map((s) => (s.narration ? { ...s, narration: say(String(s.narration)) } : s));
  const todo = scenes.map((s, i) => ({ scene: Number.isFinite(s.index) ? Number(s.index) : i, text: String(s.narration ?? '').trim() })).filter((l) => l.text);
  if (isCrew(ec.production)) {
    if (!todo.length) throw new Error('A crew film is cut on its narration, and no storyboard scene has any. Request changes on the storyboard to give at least one scene a line.');
    // The picture follows brief/blueprint.json, so it takes the storyboard's revisions before the voice speaks them.
    if (await syncBlueprint(filmDir(ec.ctx.cfg, ec.production.id), scenes)) await ec.log('The film brief now follows the revised storyboard.');
  }
  return todo;
}

/** Writes the recordings one after the other into `out`, each exactly as long as its part, so the words' times hold across the joins. */
async function joinRecordings(ec: ExecCtx, parts: { asset: AssetRow; durationSec: number }[], out: string): Promise<void> {
  const files = await Promise.all(parts.map((p) => ec.ctx.storage.ensureLocal(p.asset.storage_key!)));
  const graph = parts.map((p, i) => `[${i}:a:0]asetpts=PTS-STARTPTS,aresample=48000,aformat=sample_fmts=s16:channel_layouts=mono,apad=whole_dur=${p.durationSec},atrim=end=${p.durationSec}[a${i}]`);
  await ffmpeg(ec.ctx.cfg, [...files.flatMap((f) => [...SAFE_INPUT, '-i', f]), '-filter_complex', `${graph.join(';')};${parts.map((_, i) => `[a${i}]`).join('')}concat=n=${parts.length}:v=0:a=1[a]`,
    '-map', '[a]', '-c:a', 'pcm_s16le', out], { signal: ec.signal, timeoutMs: 600_000 });
}

/** A crew film in the person's own voice: each narration line is cut out of their recordings, joined in upload order, where it is said, with its words' times. */
async function voiceRecording(ec: ExecCtx, recordings: AssetRow[]): Promise<StageOutcome> {
  const several = recordings.length > 1;
  const named = several ? `Your ${recordings.length} recordings` : `"${recordings[0]!.name}"`;
  const todo = await linesToVoice(ec);
  if (!ec.providers.transcription) throw new Error(`Finding the lines in ${several ? 'your recordings' : named} needs transcription, and none is available: ${ec.providers.status.transcription.reason}`);
  const trouble = await transcribeMissing(ec, recordings);
  if (trouble && several) throw new Error(`Transcription failed (${trouble}). Run this again.`);
  const parts = await endToEnd(ec, recordings);
  if (!parts.length) throw new Error(trouble ? `Transcription failed (${trouble}). Run this again.` : `Nothing is said in ${several ? 'your recordings' : named}.`);
  const segments = parts.flatMap((p) => p.segments);
  // A recording added after the script was approved would otherwise be left out without a word.
  const lost = several ? wordForWord(todo.map((l) => ({ narration: l.text })), segments.map((s) => s.text).join(' ')) : [];
  if (lost.length) throw new Error(`The storyboard is not what your recordings say; one may have been added or removed since. ${lost[0]} Run Creative direction again.`);
  const heard = segments.flatMap((s) => (s.words?.length ? s.words : spread(s.text.split(/\s+/).filter(Boolean), s.start, s.end)));
  const last = parts.at(-1)!;
  const { lines: cuts, missing } = linesInRecording(todo.map((l) => l.text), heard, last.offset + last.durationSec || Infinity);
  if (missing.length) {
    const list = missing.slice(0, 3).map((k) => `line ${k + 1} ("${todo[k]!.text.slice(0, 80)}")`).join(', ');
    throw new Error(`${named} ${several ? 'do' : 'does'} not say ${list}${missing.length > 3 ? ` and ${missing.length - 3} more` : ''}. Record the storyboard's lines as written, or request changes on the storyboard so its lines are the ones you said.`);
  }
  const film = filmDir(ec.ctx.cfg, ec.production.id);
  const dir = await resetVoiceDir(film);
  const words: WordsFile = { lines: [] };
  const joined = parts.length > 1 ? path.join(ec.ctx.cfg.tmpDir, `narration-${crypto.randomBytes(4).toString('hex')}.wav`) : null;
  try {
    if (joined) { await fsp.mkdir(ec.ctx.cfg.tmpDir, { recursive: true }); await joinRecordings(ec, parts, joined); }
    const source = joined ?? await ec.ctx.storage.ensureLocal(parts[0]!.asset.storage_key!);
    for (const [k, c] of cuts.entries()) {
      await ec.progress(k / cuts.length);
      await ffmpeg(ec.ctx.cfg, [...SAFE_INPUT, '-ss', c.start.toFixed(3), '-t', (c.end - c.start).toFixed(3), '-i', source,
        '-vn', '-ac', '1', '-ar', '48000', '-c:a', 'pcm_s16le', path.join(dir, `line-${k}.wav`)], { signal: ec.signal, timeoutMs: 60_000 });
      words.lines.push({ line: k, scene: todo[k]!.scene, durationSec: c.end - c.start, text: todo[k]!.text, words: c.words });
    }
    const files = await finishVoice(film, words);
    const assetId = joined ? (await ingestGenerated(ec.ctx, ec.production.project_id, joined, 'Your recordings, joined', 'crew-voice')).assetId : parts[0]!.asset.id;
    const silent = recordings.filter((a) => !parts.some((p) => p.asset.id === a.id));
    return {
      outputs: { assetId, source: 'uploaded', lines: cuts.map((c, k) => ({ scene: todo[k]!.scene, offset: c.start, duration: c.end - c.start, text: todo[k]!.text })), wordsFile: 'timing/words.json', files },
      reasoning: `Using your ${several ? `${parts.length} recordings in upload order (${parts.map((p) => `"${p.asset.name}"`).join(', ')})` : `recording ${named}`}: found all ${cuts.length} line(s) in ${several ? 'them' : 'it'}, so each shot cuts on your own words.${silent.length ? ` Nothing is said in ${silent.map((a) => `"${a.name}"`).join(', ')}, so it is left out.` : ''}${(await stageFeedback(ec)).length ? AS_IT_IS : ''}`,
      ...(joined ? { producedAssets: [{ assetId, provider: 'joined-recordings', source: 'real' as const }] } : {}),
    };
  } finally {
    if (joined) await fsp.rm(joined, { force: true }).catch(() => {});
  }
}

/**
 * Idea-only narration, voiced LINE BY LINE so the edit can cut on the words: each storyboard line is
 * synthesised and measured, then the lines are joined into one narration asset. The stage records
 * where every line sits in that file; compose places one dialogue clip per shot from it.
 */
async function voiceIdeaLines(ec: ExecCtx, tts: NonNullable<ReturnType<typeof selectTtsProvider>>, { rewrites, said }: Reworded): Promise<StageOutcome> {
  const todo = await linesToVoice(ec, voicedText({ rewrites }));
  const crew = isCrew(ec.production);
  const film = filmDir(ec.ctx.cfg, ec.production.id);
  if (!todo.length) return { outputs: { source: 'none' }, reasoning: 'No narration text to voice.', skip: true, skipReason: 'No narration text.' };
  const dir = path.join(ec.ctx.cfg.tmpDir, `tts-${crypto.randomBytes(4).toString('hex')}`);
  await fsp.mkdir(dir, { recursive: true });
  try {
    await ec.log(`Voicing ${todo.length} narration line(s) with ${tts.name}…`);
    const files: string[] = [];
    const lines: { scene: number; offset: number; duration: number; text: string }[] = [];
    let offset = 0;
    // A crew film keeps each line in its film folder, with the words' times (voice owns audio/voice/** and timing/**).
    const voiceDir = crew ? await resetVoiceDir(film) : dir;
    const words: WordsFile = { lines: [] };
    for (const [k, l] of todo.entries()) {
      await ec.progress(k / todo.length);
      const f = path.join(voiceDir, `line-${k}.wav`);
      const mp3 = path.join(dir, `line-${k}.mp3`);
      const speak = async () => {
        await tts.synthesize({ text: l.text, voice: ec.ctx.cfg.ttsVoice }, mp3, ec.ctx.cfg, ec.signal);
        // Decode to PCM so the joined file's line offsets are sample-exact (no mp3 priming gaps).
        await ffmpeg(ec.ctx.cfg, [...SAFE_INPUT, '-i', mp3, '-ac', '1', '-ar', '48000', '-c:a', 'pcm_s16le', f], { signal: ec.signal, timeoutMs: 60_000 });
        const sec = Number((await probe(ec.ctx.cfg, f)).format?.duration ?? 0);
        if (!(sec > 0)) throw new Error(`Narration line ${k + 1} came back empty from ${tts.name}.`);
        return sec;
      };
      let duration = await speak();
      if (crew) {
        const a = await alignVoiced({ cfg: ec.ctx.cfg, wav: f, text: l.text, language: '', line: k, duration, signal: ec.signal, revoice: speak, log: ec.log });
        duration = a.duration;
        words.lines.push({ line: k, scene: l.scene, durationSec: duration, text: l.text, words: a.words });
      }
      files.push(f);
      lines.push({ scene: l.scene, offset, duration, text: l.text });
      offset += duration;
    }
    const voiceFiles = crew ? await finishVoice(film, words) : [];
    const out = path.join(dir, 'narration.m4a');
    const inputs = files.flatMap((f) => ['-i', f]);
    await ffmpeg(ec.ctx.cfg, [...SAFE_INPUT, ...inputs, '-filter_complex', `${files.map((_, i) => `[${i}:a]`).join('')}concat=n=${files.length}:v=0:a=1[a]`,
      '-map', '[a]', '-c:a', 'aac', '-b:a', '192k', out], { signal: ec.signal, timeoutMs: 120_000 });
    const ing = await ingestGenerated(ec.ctx, ec.production.project_id, out, 'AI narration', 'voiceover');
    return {
      outputs: { assetId: ing.assetId, source: tts.name, remote: tts.remote, lines, ...(rewrites.length ? { rewrites } : {}), ...(crew ? { wordsFile: 'timing/words.json', files: voiceFiles } : {}) },
      reasoning: `Voiced ${lines.length} line(s) with ${tts.name} (${tts.remote ? 'remote' : 'local'}), ${offset.toFixed(1)}s of speech; each shot will cut on its own line.${said}`,
      producedAssets: [{ assetId: ing.assetId, provider: tts.name, source: 'real', meta: { lines: lines.length } }],
    };
  } finally {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Idea-only score: the blueprint's music direction (key, mode, tempo, progression, instruments) played
 * by the offline synthesiser, with an energy curve that follows the shots' planned intensity on the
 * edit's real timings, so the music builds into the reveal and settles on the ending.
 */
async function scoreIdea(ec: ExecCtx, shots: any[], take = 0): Promise<StageOutcome> {
  const timings = ideaShotTimings(
    shots.map((x, i) => ({ index: Number.isFinite(x.index) ? x.index : i, durationSec: Number(x.durationSec) || 4, transition: x.transition })),
    Array.isArray(ec.upstream.voiceover?.lines) ? ec.upstream.voiceover.lines : [],
  );
  const total = timingTotal(timings) + 1;
  const energy = timings.map((t, i) => ({ at: t.start + t.length / 2, level: typeof shots[i]?.energy === 'number' ? shots[i].energy : 0.5 }));
  const spec = sanitizeScore({ ...(ec.upstream.concept?.score ?? {}), energy: [{ at: 0, level: energy[0]?.level ?? 0.3 }, ...energy] }, total);
  return synthesisedScore(ec, varyScore(spec, take), total, "following the shots' energy");
}

/** The person's own footage with no music uploaded: a quiet score as long as the cut (compose sits it low and ducks it under the voice). */
const SCORE_MAX_SEC = 300;
async function scoreFootage(ec: ExecCtx, list: AssetRow[], take = 0): Promise<StageOutcome> {
  const ranges = cutRanges(ec.upstream.roughcut) ?? arollClips(list).map((v) => ({ assetId: v.id, start: 0, end: Number(v.metadata?.duration ?? 0) }));
  const cutSec = ranges.reduce((t, r) => t + Math.max(0, r.end - r.start), 0);
  if (cutSec <= 0) return { outputs: { source: 'unavailable' }, reasoning: 'No footage to score.', skip: true, skipReason: 'No footage to score.' };
  if (cutSec > SCORE_MAX_SEC) return {
    outputs: { source: 'unavailable' }, reasoning: `The cut runs ${Math.round(cutSec / 60)} min: a long talk is left without a music bed. Upload a track to score it.`,
    skip: true, skipReason: 'A long talk gets no music bed; upload a track to score it.',
  };
  const total = cutSec + 1;
  const spec = sanitizeScore({ mode: 'major', tempo: 84, ...(ec.upstream.concept?.score ?? {}), energy: [{ at: 0, level: 0.3 }, { at: total * 0.6, level: 0.5 }, { at: total, level: 0.3 }] }, total);
  return synthesisedScore(ec, varyScore(spec, take), total, 'as long as the cut, kept low under the voice');
}

/** Another take of a production's synthesised score (a redo of its music item). */
export async function scoreTake(ec: ExecCtx, take: number): Promise<StageOutcome> {
  const shots = (ec.upstream.storyboard?.scenes ?? []) as any[];
  if (ec.production.scenario !== 'idea_only') return scoreFootage(ec, await assets(ec.ctx, ec.production.project_id), take);
  if (!shots.some((x) => x?.shot)) return { outputs: {}, reasoning: '', skip: true, skipReason: 'This music bed has only one version; swap it for a track instead.' };
  return scoreIdea(ec, shots, take);
}

/** What the project's productions made: a run must not take it for the person's uploads. Stock they picked themselves is theirs. */
export async function madeByStages(ctx: Ctx, projectId: string): Promise<Set<string>> {
  const rows = await ctx.db.query<{ asset_id: string }>(
    `SELECT m.asset_id FROM production_assets m JOIN productions p ON p.id=m.production_id WHERE p.project_id=$1 AND m.stage_key<>'stock' AND m.asset_id IS NOT NULL`, [projectId]);
  return new Set(rows.map((r) => r.asset_id));
}

async function synthesisedScore(ec: ExecCtx, spec: ReturnType<typeof sanitizeScore>, total: number, how: string): Promise<StageOutcome> {
  const dir = path.join(ec.ctx.cfg.tmpDir, `score-${crypto.randomBytes(4).toString('hex')}`);
  await fsp.mkdir(dir, { recursive: true });
  try {
    const out = path.join(dir, 'score.m4a');
    await ec.log(`Synthesising the score: ${spec.key} ${spec.mode}, ${spec.tempo} BPM, ${spec.progression.join('-')}, ${spec.instruments.join(' + ')}…`);
    await renderScore(ec.ctx.cfg, spec, total, out, ec.signal);
    const ing = await ingestGenerated(ec.ctx, ec.production.project_id, out, 'Score (synthesised)', 'music');
    return {
      outputs: { assetId: ing.assetId, source: 'local:score-synth', remote: false, spec },
      reasoning: `Synthesised an original score offline: ${spec.key} ${spec.mode} at ${spec.tempo} BPM (${spec.progression.join('-')}), ${spec.instruments.join(', ')}, ${how}. Synthesised, not a licensed recording.`,
      producedAssets: [{ assetId: ing.assetId, provider: 'local:score-synth', source: 'rule', meta: { spec } }],
    };
  } finally { await fsp.rm(dir, { recursive: true, force: true }).catch(() => {}); }
}

const music: StageExecutor = async (ec) => {
  const list = await assets(ec.ctx, ec.production.project_id);
  const [kept] = decidedItems('music', ec.stage.outputs);
  if (kept?.decision === 'removed') return { outputs: ec.stage.outputs!, reasoning: 'No music, as you chose.' };
  if (kept && list.some((a) => a.id === kept.assetId)) return { outputs: ec.stage.outputs!, reasoning: 'Kept the track you approved.' };
  const made = await madeByStages(ec.ctx, ec.production.project_id);
  const track = list.find((a) => a.kind === 'audio' && isMusicAsset(a) && !made.has(a.id));
  if (track) return { outputs: { assetId: track.id, source: 'uploaded' }, reasoning: `Using uploaded music "${track.name}".` };
  // Keyless ambient bed so an otherwise-silent GENERATED video (idea-only) is scored instead of mute.
  // Genuinely-synthesised audio (labelled 'rule', not a licensed track); the loudness QC pass levels it.
  const shots = (ec.upstream.storyboard?.scenes ?? []) as any[];
  if (ec.production.scenario === 'idea_only' && shots.some((x) => x?.shot)) return scoreIdea(ec, shots);
  if (ec.production.scenario === 'idea_only') {
    const { settings } = await projectFrame(ec.ctx, ec.production.project_id);
    const seconds = Math.max(8, Math.min(90, Number(settings.targetDurationSec) || 20)) + 2;
    const dir = path.join(ec.ctx.cfg.tmpDir, `bed-${crypto.randomBytes(4).toString('hex')}`);
    await fsp.mkdir(dir, { recursive: true });
    try {
      const out = path.join(dir, 'ambient.m4a');
      await ec.log('Synthesising a keyless ambient music bed (offline) to score the piece…');
      await renderAmbientBed(ec.ctx.cfg, out, seconds, ec.signal, ec.production.id.charCodeAt(0) + ec.production.id.charCodeAt(1));
      const ing = await ingestGenerated(ec.ctx, ec.production.project_id, out, 'Ambient bed (generated)', 'music');
      return {
        outputs: { assetId: ing.assetId, source: 'local:ambient-bed', remote: false },
        reasoning: 'Generated a keyless ambient music bed (offline synthesis) — no licensed track needed.',
        producedAssets: [{ assetId: ing.assetId, provider: 'local:ambient-bed', source: 'rule' }],
      };
    } finally { await fsp.rm(dir, { recursive: true, force: true }).catch(() => {}); }
  }
  if (ec.production.scenario === 'video_only' || ec.production.scenario === 'video_plus_audio') return scoreFootage(ec, list);
  const dir = ec.upstream.concept?.musicDirection ?? ec.upstream.storyboard?.musicDirection ?? '';
  return {
    outputs: { source: 'unavailable', musicDirection: dir },
    reasoning: `No music-generation provider is wired. Music direction recorded${dir ? `: "${String(dir).slice(0, 160)}"` : ''}. Upload a track to score the piece.`,
    skip: true, skipReason: 'No music generator; upload a track to use one.',
  };
};

const broll: StageExecutor = async (ec) => {
  const pid = ec.production.project_id;
  const list = await assets(ec.ctx, pid);
  const main = arollClips(list);
  // Cutaways land on spoken lines, mapped from source time onto the rough cut (every main clip whole when there is none).
  const { cutSec, lines } = await spokenCut(ec);
  // The person's own B-roll comes first, placed on the lines it matches; stock is only searched when they uploaded none.
  const mainIds = new Set(main.map((v) => v.id));
  const made = await madeByStages(ec.ctx, ec.production.project_id);
  // The cutaways the person approved or removed stay as they are; only the rest is made again.
  const decided = decidedItems('broll', ec.stage.outputs);
  const keepDecided = (why: string): StageOutcome => ({ outputs: { items: decided }, reasoning: `Kept the ${decided.length} cutaway(s) you decided on. ${why}` });
  const own = (await ec.ctx.db.query<AssetRow & { vision: { summary?: string; tags?: string[] } | null }>(
    `SELECT a.*, v.data AS vision FROM assets a LEFT JOIN analysis_results v ON v.asset_id=a.id AND v.kind='vision' AND v.source='real'
      WHERE a.project_id=$1 AND a.deleted_at IS NULL AND a.status='ready' AND a.kind IN ('video','image') AND a.role='broll' ORDER BY a.created_at`, [pid]))
    .filter((a) => !mainIds.has(a.id) && !made.has(a.id));
  const shown = readItems('broll', ec.stage.outputs).filter((i) => i.decision !== 'removed') as (StageItem & { line?: string; query?: string })[];
  const context = [
    `The step: B-roll cutaways over a ${cutSec.toFixed(1)} s cut. Each covers the picture for 0.5 to 6 s; the voice goes on under it. They never overlap.`,
    `Spoken lines (seconds on the cut):\n${lines.map((l) => `  [${l.start.toFixed(1)}-${l.end.toFixed(1)}] ${l.text}`).join('\n') || '  (none)'}`,
    `The cutaways they saw: ${JSON.stringify(shown.map((i) => ({ atSec: i.atSec, durationSec: i.durationSec, title: i.title, query: i.query })))}`,
    ...(decided.length ? [`These stay as they are, because the person already decided on them: ${JSON.stringify(decided.map((i) => ({ atSec: i.atSec, durationSec: i.durationSec, decision: i.decision })))}`] : []),
  ];
  const at = { atSec: z.number().min(0), durationSec: z.number().min(0) };
  if (own.length) {
    const free = own.filter((a) => !decided.some((d) => d.assetId === a.id));
    const { asked, said } = await askedFor(ec, z.object({ cutaways: z.array(z.object({ ...at, clip: z.number().int().min(0).max(Math.max(0, free.length - 1)) })).max(60) }),
      [...context, `The person's own B-roll to place: ${JSON.stringify(free.map((a, clip) => ({ clip, name: a.name, kind: a.kind, seconds: a.kind === 'video' ? Number(a.metadata?.duration ?? 0) : undefined, shows: a.description || a.vision?.summary })))}`],
      '{ "cutaways"?: [{"clip": n, "atSec": s, "durationSec": s}] } (the full new list; [] for none)');
    const wanted = asked && free.length ? tidyCutaways(asked.cutaways.map((c) => {
      const a = free[c.clip]!, long = Number(a.metadata?.duration ?? 0);
      return { assetId: a.id, atSec: c.atSec, durationSec: a.kind === 'video' && long > 0 ? Math.min(c.durationSec, long) : c.durationSec };
    }), cutSec) : null;
    if (wanted && !wanted.length) return { outputs: { items: decided }, reasoning: `No ${decided.length ? 'other ' : ''}cutaways.${said}` };
    const items = openSlots(decided, wanted ?? placeOwnBroll(lines, free.map((a) => ({
      id: a.id, name: a.name, kind: a.kind as 'video' | 'image', duration: Number(a.metadata?.duration ?? 0),
      text: [a.description ?? '', (a.tags ?? []).join(' '), a.vision?.summary ?? '', (a.vision?.tags ?? []).join(' ')].join(' '),
    })), cutSec));
    const name = new Map(own.map((a) => [a.id, a.name]));
    if (!items.length && decided.length) return keepDecided(`None of your other uploads fits the rest of the cut.${said}`);
    if (!items.length) return { outputs: { items: [] }, reasoning: `${own.length} B-roll upload(s), but the cut is too short to place any.`, skip: true, skipReason: 'The cut is too short for a cutaway.' };
    return {
      outputs: { items: mergeItems(decided, items.map((i) => ({ ...i, provider: 'uploaded', title: name.get(i.assetId) }))) },
      reasoning: `${decided.length ? `Kept the ${decided.length} cutaway(s) you decided on. ` : ''}Placed ${items.length} cutaway(s) from your ${own.length} B-roll upload(s)${lines.length ? ' on the spoken lines' : ', spaced through the cut (no spoken lines to match)'}.${said}`,
    };
  }
  const providers = stockProviders(ec.ctx.cfg).filter((p) => p.kinds.includes('video') || p.kinds.includes('image'));
  if (!providers.length && decided.length) return keepDecided('No stock source is on to look for others.');
  if (!providers.length) return { outputs: { items: [] }, reasoning: 'No B-roll uploaded and no stock source is on.', skip: true, skipReason: 'No B-roll: upload some, or turn on stock (PEXELS_API_KEY or MEDIA_REMOTE_ENABLED=true).' };
  const { asked, said } = await askedFor(ec, z.object({ cutaways: z.array(z.object({ ...at, query: z.string().trim().min(1).max(80), fresh: z.boolean().optional() })).max(60) }),
    [...context, 'Each cutaway is found on stock sites by its query: two or three plain words for what is on screen.'],
    '{ "cutaways"?: [{"atSec": s, "durationSec": s, "query": "<words>", "fresh"?: true when they did not like the clip shown there}] } (the full new list; [] for none)');
  const wanted = asked && tidyCutaways(asked.cutaways, cutSec);
  if (wanted && !wanted.length) return { outputs: { items: decided }, reasoning: `No ${decided.length ? 'other ' : ''}cutaways.${said}` };
  const cuts = openSlots(decided, wanted?.map((c) => ({ ...c, line: lines.find((l) => l.start < c.atSec + c.durationSec && c.atSec < l.end)?.text ?? c.query })) ?? planCutaways(lines));
  // A clip they turned down must not come back from the same search.
  const exclude = shown.filter((i) => i.sourceUrl && wanted?.some((c) => c.fresh && c.atSec < Number(i.atSec) + Number(i.durationSec) && Number(i.atSec) < c.atSec + c.durationSec)).map((i) => i.sourceUrl!);
  if (!cuts.length && decided.length) return keepDecided(`There was no other line to cut away on.${said}`);
  if (!cuts.length) return { outputs: { items: [] }, reasoning: 'No spoken lines to cut away on.', skip: true, skipReason: 'No transcript lines to place B-roll on.' };
  const { width, height, settings } = await projectFrame(ec.ctx, ec.production.project_id);
  const dir = path.join(ec.ctx.cfg.tmpDir, `broll-${crypto.randomBytes(4).toString('hex')}`);
  await ec.log(`Searching stock (${providers.map((p) => p.name).join(', ')}) for ${cuts.length} cutaway(s)…`);
  try {
    const r = await sourceCutaways({ cfg: ec.ctx.cfg, ctl: ec.providers.claude, providers, frame: { width, height, fps: settings.fps }, dir, signal: ec.signal, exclude }, cuts,
      async (file, name) => (await ingestGenerated(ec.ctx, ec.production.project_id, file, name, 'broll')).assetId);
    if (!r.items.length && decided.length) return { ...keepDecided(`Nothing else fit: ${r.misses[0] ?? 'no results'}.`), outputs: { items: decided, misses: r.misses } };
    if (!r.items.length) return { outputs: { items: [], misses: r.misses }, reasoning: `No usable B-roll found: ${r.misses[0] ?? 'no results'}.`, skip: true, skipReason: `No usable B-roll found (${(r.misses[0] ?? 'no results').slice(0, 200)}).` };
    return {
      outputs: { items: mergeItems(decided, r.items), misses: r.misses },
      reasoning: `${decided.length ? `Kept the ${decided.length} cutaway(s) you decided on. ` : ''}Placed ${r.items.length} stock cutaway(s) from ${[...new Set(r.items.map((i) => i.provider))].join(', ')}${r.misses.length ? `; ${r.misses.length} line(s) had nothing that fit` : ''}.${said}`,
      producedAssets: r.items.map((i) => ({ assetId: i.assetId, provider: i.provider, source: 'real' as const, meta: { kind: 'broll', title: i.title, author: i.author, sourceUrl: i.sourceUrl, license: i.licence, atSec: i.atSec } })),
    };
  } finally {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
};

/** The clean recordings the cut uses, each with its offset (audio time = video time + offset). */
async function cleanAudio(ec: ExecCtx, list: AssetRow[], footage: AssetRow[]): Promise<{ id: string; videoAssetId: string; audioAsset: AssetRow; offsetSec: number }[]> {
  const recs = await ec.ctx.db.query<{ id: string; video_asset_id: string; audio_asset_id: string; offset_ms: number }>(
    `SELECT id, video_asset_id, audio_asset_id, offset_ms FROM sync_records WHERE project_id=$1 AND video_asset_id = ANY($2::uuid[])
        AND ($3 OR approved OR method='manual' OR (detail->>'usable')::boolean)`,
    // A lone clip has always taken the offset that was approved, found or not; of several, only the matched ones do.
    [ec.production.project_id, footage.map((f) => f.id), footage.length === 1]);
  return recs.flatMap((r) => {
    const audioAsset = list.find((a) => a.id === r.audio_asset_id);
    return audioAsset ? [{ id: r.id, videoAssetId: r.video_asset_id, audioAsset, offsetSec: r.offset_ms / 1000 }] : [];
  });
}

/** The cut as compose will lay it, and what is said on it: a synced clip keeps only the part its clean audio covers and speaks that audio's words. */
async function spokenCut(ec: ExecCtx): Promise<{ ranges: CutRange[]; cutSec: number; lines: Line[] }> {
  const list = await assets(ec.ctx, ec.production.project_id);
  const main = arollClips(list);
  const transcripts = await transcriptsFor(ec.ctx, ec.production.project_id);
  const sync = ec.production.scenario === 'video_plus_audio' ? await cleanAudio(ec, list, main) : [];
  let ranges = cutRanges(ec.upstream.roughcut) ?? main.map((v) => ({ assetId: v.id, start: 0, end: Number(v.metadata?.duration ?? 0) }));
  for (const s of sync) {
    const long = Number(s.audioAsset.metadata?.duration) || Infinity;
    ranges = ranges.map((r) => (r.assetId === s.videoAssetId ? { ...r, start: Math.max(r.start, -s.offsetSec), end: Math.min(r.end, long - s.offsetSec) } : r)).filter((r) => r.end > r.start);
    const said = transcripts.get(s.audioAsset.id);
    if (said?.length) transcripts.set(s.videoAssetId, said.map((x) => ({ ...x, start: x.start - s.offsetSec, end: x.end - s.offsetSec })));
  }
  const cutSec = ranges.reduce((t, r) => t + (r.end - r.start), 0);
  const lines = linesOnCut(transcripts, ranges);
  const voice = !lines.length && !sync.length ? list.find((a) => a.id === ec.upstream.voiceover?.assetId) : undefined;
  if (!voice) return { ranges, cutSec, lines };
  // Footage nobody speaks in: the narration runs over it from the start. A made voice has no transcript, so its lines are spread over its length.
  const say = voicedText(ec.upstream.voiceover);
  const heard = transcripts.get(voice.id) ?? spread(((ec.upstream.concept?.scenes ?? []) as any[]).map((s) => say(String(s.narration ?? '')).trim()).filter(Boolean), 0, Number(voice.metadata?.duration) || 0);
  return { ranges, cutSec, lines: heard.filter((l) => l.start < cutSec).map((l) => ({ start: l.start, end: Math.min(l.end, cutSec), text: l.text })) };
}

/** Titles, name straps, key points and the call to action over footage, from the brief and what is said. */
async function footageGraphics(ec: ExecCtx): Promise<StageOutcome> {
  const none = (why: string): StageOutcome => ({ outputs: { titles: [], items: [] }, reasoning: why });
  const { settings } = await projectFrame(ec.ctx, ec.production.project_id);
  const brand = await brandFor(ec.ctx, ec.production);
  const { cutSec, lines } = await spokenCut(ec);
  const feedback = await stageFeedback(ec);
  // What a graphic may state: the person's own words, what they asked for since, and what is said. Not what they want avoided.
  const details = [settings.objective, settings.audience, settings.brief, settings.mustInclude, settings.reference, brand?.name, brand?.notes, brand?.references, ...feedback].filter((s) => s?.trim()).join('\n');
  if (!details && !lines.length) return none('No on-screen graphics: nothing is said in the footage and the brief is empty. Add the details to the brief and run this stage again.');
  if (!ec.providers.claude) return none('No on-screen graphics: planning them needs Claude Code, which is not available.');
  const { data, result } = await ec.providers.claude.runJson(
    graphicsPrompt({ brief: briefBlock(settings, brand), lines, cutSec, feedback, previous: ec.stage.outputs?.items }),
    { model: 'claude-opus-5-6', timeoutMs: 240_000, signal: ec.signal });
  const plan = tidyGraphics(data, cutSec, `${details}\n${lines.map((l) => l.text).join('\n')}`);
  if (!plan) return none(`No on-screen graphics: ${result.error || 'Claude Code returned no usable plan'}. Run this stage again to retry.`);
  const left = plan.dropped.length ? ` Left out: ${plan.dropped.join('; ')}.` : '';
  return {
    outputs: { titles: plan.items.map((i) => i.text), items: plan.items },
    reasoning: `${plan.items.length ? `${plan.items.length} graphic(s) planned by Claude from your brief and what is said.` : 'Claude planned no on-screen graphics.'}${left}`,
  };
}

const graphics: StageExecutor = async (ec) => {
  if (ec.production.scenario === 'video_only' || ec.production.scenario === 'video_plus_audio') return footageGraphics(ec);
  const sb = ec.upstream.storyboard?.scenes ?? ec.upstream.concept?.scenes ?? [];
  const titles = (Array.isArray(sb) ? sb : []).filter((s: any) => s.onScreenText).map((s: any) => String(s.onScreenText));
  return { outputs: { titles }, reasoning: titles.length ? `${titles.length} on-screen title/lower-third(s) planned from the storyboard.` : 'No on-screen graphics planned.' };
};

const captions: StageExecutor = async (ec) => {
  // For footage with speech, captions come from the transcript at compose time; for idea/audio they
  // come from scene narration. This stage records the intended source so the user can approve it.
  const hasTranscript = (await ec.ctx.db.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM transcripts t JOIN assets a ON a.id=t.asset_id WHERE a.project_id=$1`, [ec.production.project_id]))[0]?.n ?? 0;
  const narration = (ec.upstream.script?.lines ?? ec.upstream.concept?.scenes ?? []) as any[];
  // A person's recording says its own words: the concept's invented narration must never be captioned over it.
  const recorded = ec.production.scenario === 'audio_only' && ec.production.config?.intake?.audioContent !== 'music';
  if (recorded && !hasTranscript) return { outputs: { from: 'none' }, reasoning: 'No captions: the recording has no transcript. Set up transcription or import an SRT/VTT file, then run this stage again.' };
  const from = hasTranscript ? 'transcript' : narration.length ? 'narration' : 'none';
  return { outputs: { from }, reasoning: from === 'none' ? 'No speech or narration to caption.' : `Captions will be built from the ${from}.` };
};

const sound: StageExecutor = async (ec) => {
  const base = { musicDirection: ec.upstream.concept?.musicDirection ?? '', ducking: true };
  const layout = 'Sound layout: dialogue over a ducked music bed; limiter on the master at export.';
  const scenario = ec.production.scenario;
  const cfg = ec.ctx.cfg;
  // Where the cuts are: the storyboard's shots for generated films, the B-roll cutaways over footage.
  const sb = (ec.upstream.storyboard?.scenes ?? ec.upstream.concept?.scenes ?? []) as any[];
  let shots: CueShot[];
  let durationSec: number | undefined;
  if ((scenario === 'idea_only' || scenario === 'audio_only') && Array.isArray(sb) && sb.length) {
    const timings = ideaShotTimings(sb.map((s, i) => ({ index: Number.isFinite(s.index) ? s.index : i, durationSec: Number(s.durationSec) || 4, transition: s.transition })),
      Array.isArray(ec.upstream.voiceover?.lines) ? ec.upstream.voiceover.lines : []);
    shots = sb.map((s, i) => ({ start: timings[i]?.start ?? 0, length: timings[i]?.length ?? 4, textRole: s.textRole, purpose: s.purpose, transition: s.transition, sfx: s.sfx }));
  } else {
    const items = liveItems('broll', ec.upstream.broll).filter((i) => Number.isFinite(i.atSec));
    shots = [{ start: 0, length: items[0]?.atSec ?? 0 }, ...items.map((i: any) => ({ start: Number(i.atSec), length: Number(i.durationSec) || 2 }))];
    const ranges = cutRanges(ec.upstream.roughcut);
    if (ranges?.length) durationSec = ranges.reduce((t, k) => t + (k.end - k.start), 0);
  }
  const decided = decidedItems('sound', ec.stage.outputs); // effects the person approved or removed stay as they are
  const cues = openSlots(decided, planSfxCues(shots, { maxPerMin: (recipeFor(scenario)?.engagement.minSfxPerMin ?? 2) * 2, durationSec }));
  if (!cues.length && decided.length) return { outputs: { ...base, cues: decided }, reasoning: `${layout} Kept the ${decided.length} sound effect(s) you decided on.` };
  if (!cues.length) return { outputs: { ...base, cues: [] }, reasoning: `${layout} No cut points to cue effects on.` };

  const dir = path.join(cfg.tmpDir, `sfx-${crypto.randomBytes(4).toString('hex')}`);
  await fsp.mkdir(dir, { recursive: true });
  const synthAsset = new Map<string, string>();
  const placed: { atSec: number; kind?: string; assetId: string; gainDb: number; durationSec: number; label: string }[] = [];
  const notes: string[] = [];
  const produced: NonNullable<StageOutcome['producedAssets']> = [];
  try {
    for (const c of cues) {
      if (c.kind) {
        if (!synthAsset.has(c.kind)) {
          const f = path.join(dir, `${c.kind}.wav`);
          await synthSfx(cfg, c.kind, f);
          const ing = await ingestGenerated(ec.ctx, ec.production.project_id, f, `SFX — ${c.kind}`, 'sfx');
          synthAsset.set(c.kind, ing.assetId);
          produced.push({ assetId: ing.assetId, provider: 'local:sfx-synth', source: 'rule', meta: { kind: 'sfx', effect: c.kind } });
        }
        placed.push({ atSec: c.atSec, kind: c.kind, assetId: synthAsset.get(c.kind)!, gainDb: c.gainDb, durationSec: c.durationSec, label: `SFX ${c.kind}` });
        continue;
      }
      // A storyboard cue no synth matches: search licence-clean effects when remote media is allowed.
      const search = stockProviders(cfg).find((p) => p.kinds.includes('sfx'));
      if (!search) { notes.push(`"${c.query}" skipped: sound-effect search is off (MEDIA_REMOTE_ENABLED).`); continue; }
      try {
        const [hit] = await search.search(c.query!, 'sfx', ec.signal, 3);
        if (!hit) { notes.push(`"${c.query}": no licence-clean effect found.`); continue; }
        const file = await downloadStock(cfg, hit.downloadUrl, path.join(dir, `q-${placed.length}`), ec.signal);
        const ing = await ingestGenerated(ec.ctx, ec.production.project_id, file, `SFX — ${hit.title ?? c.query}`.slice(0, 120), 'sfx');
        placed.push({ atSec: c.atSec, assetId: ing.assetId, gainDb: c.gainDb, durationSec: Math.min(3, hit.durationSec ?? c.durationSec), label: `SFX ${c.query}` });
        produced.push({ assetId: ing.assetId, provider: hit.provider, source: 'real', meta: { kind: 'sfx', title: hit.title, author: hit.author, sourceUrl: hit.sourceUrl, license: hit.license } });
      } catch (e) {
        if (ec.signal.aborted) throw e;
        notes.push(`"${c.query}": search failed (${(e as Error).message}).`);
      }
    }
  } finally {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
  return {
    outputs: { ...base, cues: mergeItems(decided, placed), notes },
    reasoning: `${layout} ${placed.length} sound effect(s) cued on the cut at -6 dB${notes.length ? `; ${notes.length} cue(s) skipped` : ''}.`,
    producedAssets: produced,
  };
};

const compose: StageExecutor = async (ec) => {
  // Sound effects arrive as cues by asset id; left in the list, a 0.7 s whoosh could be picked as the main audio.
  const list = (await assets(ec.ctx, ec.production.project_id)).filter((a) => a.role !== 'sfx');
  const scenario = ec.production.scenario;
  const sb = (ec.upstream.storyboard?.scenes ?? ec.upstream.concept?.scenes ?? []) as any[];
  const visualItems = (ec.upstream.visuals?.items ?? []) as VisualItem[];
  const say = voicedText(ec.upstream.voiceover);
  const scenes: ComposeScene[] = (Array.isArray(sb) ? sb : []).map((s: any, i: number) => ({
    index: Number.isFinite(s.index) ? s.index : i,
    durationSec: Math.max(1, Number(s.durationSec) || 3),
    onScreenText: s.onScreenText ? String(s.onScreenText) : undefined,
    narration: s.narration ? say(String(s.narration)) : undefined,
    title: i === 0,
    ...(s.textRole ? { textRole: s.textRole } : {}),
    ...(s.transition ? { transition: String(s.transition) } : {}),
  }));
  const footage = arollClips(list);
  // The music stage's choice. Only a recipe with no music stage, or a stage that found none, falls back to the first track uploaded.
  const [chosen] = readItems('music', ec.upstream.music);
  const music = chosen?.decision === 'removed' ? null
    : list.find((a) => a.id === chosen?.assetId && a.status === 'ready') ?? list.find((a) => a.kind === 'audio' && isMusicAsset(a) && a.status === 'ready') ?? null;
  // A clip swapped in may be shorter than its slot; it then ends early instead of freezing.
  const clipSec = new Map(list.filter((a) => a.kind === 'video').map((a) => [a.id, Number(a.metadata.duration) || Infinity]));
  const transcripts = await transcriptsFor(ec.ctx, ec.production.project_id);
  const captionsFrom = ec.upstream.captions?.from ?? 'none';
  // The approved art direction's grade becomes the project's, unless the person picked one.
  const { settings: cur } = await projectFrame(ec.ctx, ec.production.project_id);
  const grade = adoptedGrade(cur.grade, ec.upstream.concept?.direction?.grade);
  if (grade) {
    await ec.ctx.db.query('UPDATE projects SET settings=$2 WHERE id=$1', [ec.production.project_id, JSON.stringify({ ...cur, grade })]);
    await ec.log(`Colour grade set to ${grade} from the art direction.`);
  }

  // Scenario-specific audio sources.
  let primaryAudio: AssetRow | null = null;
  let audioIsSpeech = false;
  const sync: Awaited<ReturnType<typeof cleanAudio>> = [];
  let voiceover: AssetRow | null = null;

  if (scenario === 'audio_only') {
    // Narration first: with narration + a music bed, upload order must never make the music the primary
    // track (that dropped the narration). Music-only falls back to the music itself.
    primaryAudio = list.find((a) => a.kind === 'audio' && !isMusicAsset(a)) ?? list.find((a) => a.kind === 'audio') ?? null;
    const content = ec.production.config?.intake?.audioContent as string | undefined;
    audioIsSpeech = content ? ['narration', 'podcast', 'mixed'].includes(content) : true;
  }
  if (scenario === 'video_plus_audio') {
    sync.push(...await cleanAudio(ec, list, footage));
    // The production's sync stage was approved to reach compose, so mark the records approved for QC too.
    await ec.ctx.db.query('UPDATE sync_records SET approved=true WHERE id = ANY($1::uuid[])', [sync.map((r) => r.id)]);
  }
  if (scenario === 'video_only' || scenario === 'idea_only') {
    // The voiceover stage's choice first: an earlier take of the narration is still in the project.
    const voices = list.filter((a) => a.role === 'voiceover' && a.status === 'ready');
    voiceover = voices.find((a) => a.id === ec.upstream.voiceover?.assetId) ?? voices[0] ?? null;
  }

  const footageSegments = cutRanges(ec.upstream.roughcut);
  // Where each clip's speaker sits, for vertical and square crops and punch-ins (face analysis; absent = centred framing).
  const faceRows = footage.length ? await ec.ctx.db.query<{ asset_id: string; data: { center: { x: number; y: number } | null } }>(
    `SELECT asset_id, data FROM analysis_results WHERE asset_id = ANY($1::uuid[]) AND kind='faces' AND source='real'`, [footage.map((f) => f.id)]) : [];
  const faces = Object.fromEntries(faceRows.filter((r) => r.data?.center).map((r) => [r.asset_id, r.data.center!]));

  const res = await composeProductionTimeline(ec.ctx, ec.production.project_id, ec.production.created_by, {
    scenario, scenes, visuals: visualItems, footage, footageSegments, faces,
    cutaways: liveItems('broll', ec.upstream.broll).filter((i) => Number.isFinite(i.atSec) && i.assetId)
      .map((i) => ({ assetId: i.assetId, atSec: i.atSec!, durationSec: Math.min(i.durationSec ?? 2.5, clipSec.get(i.assetId) ?? Infinity) })),
    sfxCues: liveItems('sound', ec.upstream.sound).filter((c) => Number.isFinite(c.atSec) && c.assetId)
      .map((c) => ({ assetId: c.assetId, atSec: c.atSec!, durationSec: c.durationSec ?? 1, gainDb: Number(c.gainDb ?? -6), label: c.label })),
    graphics: (ec.upstream.graphics?.items ?? []) as GraphicItem[],
    primaryAudio, audioIsSpeech, sync, voiceover, music, brand: await brandFor(ec.ctx, ec.production),
    transcripts, wantCaptions: captionsFrom !== 'none', addCaptionsFromNarration: captionsFrom === 'narration',
    ...(scenario === 'idea_only' ? {
      narrationLines: Array.isArray(ec.upstream.voiceover?.lines) ? ec.upstream.voiceover.lines : undefined,
      direction: ec.upstream.concept?.direction,
    } : {}),
  });
  await ec.ctx.db.query(`UPDATE projects SET stage='timeline' WHERE id=$1`, [ec.production.project_id]);
  const fps = (await projectFrame(ec.ctx, ec.production.project_id)).settings.fps;
  const audioDesc = res.hasAudio ? `audio on ${res.audioTracks.join(' + ')}${res.narrated ? '' : ' (not narrated)'}` : 'no audio (silent)';
  return {
    outputs: { ...res },
    reasoning: `Composed a ${(res.durationFrames / fps).toFixed(1)}s timeline (${res.clipCount} clips, revision ${res.revision}) — ${audioDesc}.${res.warnings.length ? ' ' + res.warnings.join(' ') : ''}`,
  };
};

interface ProdFinding { severity: 'error' | 'warning' | 'info'; code: string; message: string; hint?: string }

/** AI-production-aware quality findings on top of the shared timeline checks — actionable, not pass/fail. */
async function productionFindings(ec: ExecCtx, tl: import('@cutroom/shared').Timeline): Promise<ProdFinding[]> {
  const out: ProdFinding[] = [];
  const fps = tl.fps;
  const duration = Math.max(0, ...tl.tracks.flatMap((t) => t.clips.map((c) => c.start + c.duration))) / fps;
  const { settings, width, height } = await projectFrame(ec.ctx, ec.production.project_id);

  // Aspect ratio of the composed frame must match the project format.
  if (tl.width !== width || tl.height !== height)
    out.push({ severity: 'error', code: 'aspect', message: `Composed frame ${tl.width}×${tl.height} does not match the project format ${width}×${height}.`, hint: 'Re-run composition.' });

  // Placeholder (non-AI) visuals.
  const fallbacks = Number(ec.upstream.visuals?.fallbacks ?? 0);
  const totalVis = Array.isArray(ec.upstream.visuals?.items) ? ec.upstream.visuals.items.length : 0;
  if (fallbacks > 0)
    out.push({
      severity: 'warning', code: 'placeholder_visuals',
      message: `${fallbacks} of ${totalVis} scene visual(s) are local cosmic cards (procedural fallback), not generated/animated.`,
      hint: 'Set OPENAI_API_KEY (IMAGE_PROVIDER=openai) or MEDIA_REMOTE_ENABLED=true, then regenerate the scenes.',
    });

  // Scenario-aware narration / captions expectations.
  const compose = ec.upstream.compose as { narrated?: boolean; hasAudio?: boolean } | undefined;
  const captionCount = tl.tracks.filter((t) => t.kind === 'caption').flatMap((t) => t.clips).length;
  const scenario = ec.production.scenario;
  const expectsSpeech = scenario === 'video_plus_audio' || scenario === 'idea_only'
    || (scenario === 'audio_only' && ec.production.config?.intake?.audioContent !== 'music');
  if (expectsSpeech && compose && !compose.narrated && captionCount === 0)
    out.push({
      severity: 'warning', code: 'no_words',
      message: 'This video has neither spoken narration nor captions, but the scenario expects speech.',
      hint: scenario === 'idea_only' ? 'Set OPENAI_API_KEY to voice the narration, or enable captions.' : 'Add captions or a voiceover.',
    });
  if (scenario === 'audio_only' && ec.production.config?.intake?.audioContent === 'music' && captionCount > 0)
    out.push({ severity: 'info', code: 'music_captions', message: 'Captions were added to music-only content.', hint: 'Usually music videos have no captions.' });

  // Pacing vs the requested target duration.
  const target = scenario === 'audio_only' ? 0 : Number(settings.targetDurationSec ?? 0); // a recording sets its own length
  if (target > 0 && duration > 0 && (duration < target * 0.5 || duration > target * 1.75))
    out.push({ severity: 'info', code: 'pacing', message: `Final length ${duration.toFixed(1)}s differs from the ${target}s target.`, hint: 'Adjust scene durations or the target.' });
  if (duration > 0 && duration < 3)
    out.push({ severity: 'warning', code: 'too_short', message: `The video is only ${duration.toFixed(1)}s long.`, hint: 'Most viewers expect at least a few seconds per idea.' });

  // Audio clipping from loudness analysis of any asset used on the timeline.
  const usedIds = new Set(tl.tracks.flatMap((t) => t.clips.map((c) => c.assetId)).filter(Boolean) as string[]);
  if (usedIds.size) {
    const loud = await ec.ctx.db.query<{ asset_id: string; data: { clipping?: boolean; maxDb?: number } }>(
      `SELECT asset_id, data FROM analysis_results WHERE kind='loudness' AND asset_id = ANY($1::uuid[])`, [[...usedIds]]);
    if (loud.some((l) => l.data?.clipping))
      out.push({ severity: 'warning', code: 'clipping', message: 'Source audio clips (peaks at/over 0 dB) in the mix.', hint: 'Lower the clip volume or replace the source.' });
  }
  return out;
}

const qc: StageExecutor = async (ec) => {
  const tl = await loadTimeline(ec.ctx, ec.production.project_id);
  const base = (await projectQc(ec.ctx, ec.production.project_id, tl.data)).map((i) => ({ severity: i.severity, code: i.stage, message: i.message } as ProdFinding));
  const prod = await productionFindings(ec, tl.data);
  const issues = [...prod, ...base];
  // A film the crew made: its final check, with today's checks as the base issues (the placeholder note is for the old visuals).
  if (isCrew(ec.production)) return crewQc(ec, { ...ec.providers.crewDeps, waitForJobs, baseIssues: issues.filter((i) => i.code !== 'placeholder_visuals') });
  // Idea-only blueprints are judged on the actual render (preview, frame review, hard rejects, re-makes).
  const sbq = (ec.upstream.storyboard?.scenes ?? []) as any[];
  if (ec.production.scenario === 'idea_only' && sbq.some((s) => s?.shot)) return ideaQc(ec, issues.filter((i) => i.code !== 'placeholder_visuals'), waitForJobs);
  // Every other type is measured on a real preview too; for the person's own footage the misses are notes, never rejects.
  const recipe = recipeFor(ec.production.scenario);
  let engagement: EngagementReport | null = null;
  if (recipe) {
    try {
      const preview = await renderPreview(ec, tl, waitForJobs);
      engagement = await measureEngagement(ec.ctx.cfg, preview.file, tl.data, recipe.engagement.hookSec, ec.signal);
      issues.push(...engagementIssues(engagementMisses(engagement, recipe.engagement), recipe.engagementBlocks));
    } catch (e) {
      if (ec.signal.aborted) throw e;
      issues.push({ severity: 'warning', code: 'engagement', message: `The engagement check could not run: ${(e as Error).message}` });
    }
  }
  const errors = issues.filter((i) => i.severity === 'error');
  const warnings = issues.filter((i) => i.severity === 'warning');
  return {
    outputs: { revision: tl.revision, issues, errorCount: errors.length, warningCount: warnings.length, engagement },
    reasoning: errors.length
      ? `${errors.length} blocking issue(s) to fix before export: ${errors[0]!.message}`
      : warnings.length
        ? `No blocking errors, but ${warnings.length} quality note(s) to review — e.g. ${warnings[0]!.message}`
        : `Quality checks passed with ${issues.length} informational note(s). Approve to export.`,
  };
};

const exportStage: StageExecutor = async (ec) => {
  const tl = await loadTimeline(ec.ctx, ec.production.project_id);
  const blocking = (await projectQc(ec.ctx, ec.production.project_id, tl.data)).filter((i) => i.severity === 'error');
  if (blocking.length) throw new Error(`Fix ${blocking.length} QC error(s) before export: ${blocking[0]!.message}`);
  const rejected = ec.upstream.qc?.hardRejects;
  if (Array.isArray(rejected) && rejected.length) throw new Error(`QC rejected this film for delivery: ${rejected.join(' ')} Revise the production and run QC again.`);
  const exportId = crypto.randomUUID();
  // Export at the project's chosen resolution/fps (the renderer takes the aspect from the project and
  // the resolution from these settings) — honour the user's format instead of forcing 1080p.
  const { settings: ps } = await projectFrame(ec.ctx, ec.production.project_id);
  const settings = { resolution: ps.resolution, fps: ps.fps, quality: 'standard', audioBitrateKbps: 192, burnCaptions: true, preview: false, where: ps.renderIn };
  await ec.ctx.db.query('INSERT INTO exports(id, project_id, settings, timeline_revision) VALUES ($1,$2,$3,$4)', [
    exportId, ec.production.project_id, JSON.stringify(settings), tl.revision]);
  const job = await enqueue(ec.ctx, 'render', { projectId: ec.production.project_id, payload: { exportId, settings, timeline: tl.data }, maxAttempts: 2 });
  await ec.ctx.db.query('UPDATE exports SET job_id=$2 WHERE id=$1', [exportId, job.id]);
  await ec.ctx.db.query(`UPDATE projects SET stage='export' WHERE id=$1`, [ec.production.project_id]);
  return { outputs: { exportId, jobId: job.id, revision: tl.revision }, reasoning: `Render queued ${ps.renderIn === 'cloud' ? 'in the cloud ' : ''}(export ${exportId.slice(0, 8)}) at ${ps.resolution} ${ps.aspect}. The MP4 appears in the project exports when it finishes.` };
};

/** A crew production's stage runs the crew executor; any other production keeps today's. */
const crewOr = (crew: (ec: ExecCtx, deps?: Providers['crewDeps']) => Promise<StageOutcome>, today: StageExecutor): StageExecutor =>
  (ec) => (isCrew(ec.production) ? crew(ec, ec.providers.crewDeps) : today(ec));

export const defaultRegistry: Record<string, StageExecutor> = {
  analyze, transcribe, sync, concept: crewOr(crewConcept, concept), script, storyboard, visuals: crewOr(crewVisuals, visuals), roughcut, voiceover: voiceoverExecutor(), music, broll, graphics, captions,
  rhythm: (ec) => crewRhythm(ec, ec.providers.crewDeps), design: (ec) => crewDesign(ec, ec.providers.crewDeps), edit: (ec) => crewEdit(ec, ec.providers.crewDeps),
  sound: crewOr(crewSound, sound), compose, qc, export: exportStage,
};

/** Re-derives intake for a project (used when creating a production). */
export async function intakeForProject(
  ctx: Ctx, projectId: string, idea: string, forceScenario?: IntakeResult['scenario'],
): Promise<IntakeResult> {
  const list = await assets(ctx, projectId);
  return classifyIntake({ assets: summaries(list), idea, forceScenario: forceScenario === 'empty' ? undefined : forceScenario });
}

/** Productions with a scene being re-made in this process: the re-make rewrites the film folder, so only one runs at a time. */
export const remaking = new Set<string>();
/** Whether a person's scene re-make is rewriting this production's film; the stage routes refuse to run, decide or review meanwhile. */
export const sceneBeingRemade = (productionId: string): boolean => remaking.has(productionId);

/** A crew production re-makes the one scene through the crew's visuals stage, with the person's note as that scene's critique. */
async function regenerateCrewScene(
  ctx: Ctx, production: ProductionRow, visualsStage: StageRow, stages: StageRow[], sceneIndex: number, providers: Providers | undefined, note?: string,
): Promise<{ ok: boolean; reason: string; assetId?: string; provider?: string; fallback?: boolean }> {
  if (visualsStage.status !== 'AWAITING_APPROVAL' && visualsStage.status !== 'APPROVED') return { ok: false, reason: 'Scenes can be re-made once the visuals are ready for your review.' };
  const running = stages.find((s) => ['edit', 'sound', 'qc', 'export'].includes(s.stage_key) && s.status === 'PROCESSING');
  if (running) return { ok: false, reason: `The ${running.stage_key} stage is running on these scenes; wait for it to finish.` };
  if (remaking.has(production.id)) return { ok: false, reason: 'A scene is already being re-made for this production.' };
  remaking.add(production.id);
  try {
    const ec: ExecCtx = {
      // paused_run false: a person's re-make always makes a fresh take, never the cached one of a paused run
      ctx, providers: providers as Providers, production, stage: { ...visualsStage, paused_run: false },
      signal: AbortSignal.timeout(20 * 60_000), // one scene is two takes of the designer plus a render; a stuck run must not hold the request forever
      upstream: upstreamOutputs(stages),
      log: (m, l = 'info') => logEvent(ctx, production.id, 'visuals', l, m),
      progress: async () => {},
    };
    let out: Awaited<ReturnType<typeof crewVisuals>>;
    try {
      out = await crewVisuals(ec, { ...providers?.crewDeps, onlyScenes: [sceneIndex], ...(note ? { notes: { [sceneIndex]: note } } : {}) });
    } catch (e) {
      rethrowIfLimit(e);
      return { ok: false, reason: (e as Error).message }; // the page shows the real reason
    }
    const made = (out.outputs.items as any[] | undefined)?.find((it) => Number(it.sceneIndex) === sceneIndex);
    if (!made) return { ok: false, reason: `Scene ${sceneIndex + 1} was not re-made.` };
    // The stage routes wait for this re-make, but the worker does not: a visuals run that finished meanwhile wins.
    const [now] = await ctx.db.query<StageRow>('SELECT * FROM production_stages WHERE id=$1', [visualsStage.id]);
    if (!now || now.version !== visualsStage.version || now.status !== visualsStage.status) return { ok: false, reason: 'The visuals changed while this scene was being re-made, so the new take was not kept. Try again.' };
    const items: any[] = Array.isArray(now.outputs?.items) ? [...now.outputs.items] : [];
    const idx = items.findIndex((it) => Number(it.sceneIndex) === sceneIndex);
    const prev = idx >= 0 ? items[idx] : null;
    const alternates = [...(prev?.alternates ?? []), prev?.assetId].filter(Boolean).slice(-5);
    const newItem = { ...made, alternates };
    if (idx >= 0) items[idx] = newItem; else items.push(newItem);
    await ctx.db.query('UPDATE production_stages SET outputs=$2, updated_at=now() WHERE id=$1', [visualsStage.id, JSON.stringify({ ...(now.outputs ?? {}), items })]);
    await ctx.db.query('INSERT INTO production_assets(production_id, stage_key, asset_id, provider, source, meta) VALUES ($1,$2,$3,$4,$5,$6)', [
      production.id, 'visuals', made.assetId, made.provider, made.fallback ? 'rule' : 'real', JSON.stringify({ sceneIndex, fallback: made.fallback, regenerated: true, ...(note ? { note } : {}) })]);
    await logEvent(ctx, production.id, 'visuals', 'info', `Regenerated scene ${sceneIndex + 1} visual with ${made.provider}${made.fallback ? ' (local fallback)' : ''}${note ? ', with the note' : ''}.`);
    if (visualsStage.status === 'APPROVED') await invalidateStages(ctx, production.id, ['edit', 'sound', 'qc', 'export'], `Scene ${sceneIndex + 1} visual regenerated`);
    return { ok: true, reason: `Regenerated scene ${sceneIndex + 1} with ${made.provider}.`, assetId: made.assetId, provider: made.provider, fallback: !!made.fallback };
  } finally {
    remaking.delete(production.id);
  }
}

/**
 * Regenerates one scene's visual with the configured image provider (a fresh candidate), keeping the
 * previous asset as an alternate. Scene-scoped: only invalidates downstream stages when visuals was
 * already approved (so an approved composition is rebuilt with the new image).
 */
export async function regenerateSceneVisual(
  ctx: Ctx, production: ProductionRow, sceneIndex: number, providers?: Providers, note?: string,
): Promise<{ ok: boolean; reason: string; assetId?: string; provider?: string; fallback?: boolean }> {
  const stages = await getStages(ctx, production.id);
  const visualsStage = stages.find((s) => s.stage_key === 'visuals');
  if (!visualsStage || visualsStage.status === 'SKIPPED') return { ok: false, reason: 'This production has no visual-generation stage.' };
  if (providers?.connect) return { ok: false, reason: providers.connect };
  if (isCrew(production)) return regenerateCrewScene(ctx, production, visualsStage, stages, sceneIndex, providers, note);
  const storyboard = (stages.find((s) => s.stage_key === 'storyboard')?.outputs?.scenes
    ?? stages.find((s) => s.stage_key === 'concept')?.outputs?.scenes ?? []) as any[];
  const scene = storyboard.find((s) => Number(s?.index) === sceneIndex) ?? storyboard[sceneIndex];
  if (!scene) return { ok: false, reason: `Scene ${sceneIndex + 1} not found in the storyboard.` };
  if (visualsStage.status === 'PROCESSING') return { ok: false, reason: 'The visuals are being made; wait for them to finish.' };
  const tone = String(stages.find((s) => s.stage_key === 'concept')?.outputs?.toneAndStyle ?? '').slice(0, 300);
  const { width, height } = await projectFrame(ctx, production.project_id);
  const provider = selectImageProvider(ctx.cfg);
  const prompt = buildImagePrompt(scene, tone, note);
  const dir = path.join(ctx.cfg.tmpDir, `regen-${crypto.randomBytes(4).toString('hex')}`);
  if (remaking.has(production.id)) return { ok: false, reason: 'A scene is already being re-made for this production.' };
  remaking.add(production.id);
  try {
    await fsp.mkdir(dir, { recursive: true });
    const engine = resolveVisualEngine(ctx.cfg, { claudeAvailable: !!providers?.claude, browserAvailable: (await sceneRenderStatus(ctx.cfg)).available });
    let made: { assetId: string; provider: string; source: string; kind: 'image' | 'video'; fallback: boolean; durationSec: number } | null = null;

    // Prefer an animated local render (keeps a regenerated scene consistent with the rest).
    if (engine === 'render' && providers?.claude) {
      try {
        const authored = await authorSceneCode(
          providers.claude,
          { index: sceneIndex, imagePrompt: scene.imagePrompt, visual: scene.visual, mood: scene.mood, purpose: scene.purpose, transition: scene.transition, request: note && `Requested change: ${note}` },
          tone, width, height, AbortSignal.timeout(240_000),
        );
        if (!authored.ok || !authored.code) throw new Error(authored.reason);
        const html = await buildSceneHtml(authored.code, { width, height });
        const out = path.join(dir, 'scene.mp4');
        const dsec = Math.max(2, Math.min(15, Number(scene.durationSec) || 5));
        const rsig = AbortSignal.timeout(300_000);
        // Same tiered strategy as the visuals stage: hardware WebGL first, then lean software.
        try {
          await renderSceneToVideo({ html, width, height, fps: 24, durationSec: dsec, outPath: out, cfg: ctx.cfg, signal: rsig, glBackend: 'hardware', timeoutMs: SCENE_HW_MS });
        } catch {
          await renderSceneToVideo({ html, width, height, fps: 15, durationSec: dsec, outPath: out, cfg: ctx.cfg, signal: rsig, glBackend: 'software', timeoutMs: SCENE_SW_MS });
        }
        const ing = await ingestGenerated(ctx, production.project_id, out, `AI visual — scene ${sceneIndex + 1} (regenerated)`, 'broll');
        made = { assetId: ing.assetId, provider: 'claude-render:three', source: 'real', kind: 'video', fallback: false, durationSec: dsec };
      } catch (e) {
        rethrowIfLimit(e);
        await logEvent(ctx, production.id, 'visuals', 'warn', `Scene ${sceneIndex + 1} re-render failed (${(e as Error).message}); using a still.`);
      }
    }

    // Still-image path (chosen engine, or render fallback).
    if (!made) {
      const out = path.join(dir, 'scene.png');
      let used = provider;
      try { await provider.generate({ prompt, width, height, index: sceneIndex }, out, ctx.cfg, AbortSignal.timeout(120_000)); }
      catch { used = localImageProvider(); await used.generate({ prompt, width, height, index: sceneIndex }, out, ctx.cfg, AbortSignal.timeout(120_000)); }
      const ing = await ingestGenerated(ctx, production.project_id, out, `AI visual — scene ${sceneIndex + 1} (regenerated)`, 'broll');
      made = { assetId: ing.assetId, provider: used.name, source: used.source, kind: 'image', fallback: used.source === 'rule', durationSec: Math.max(1, Number(scene.durationSec) || 3) };
    }

    // Making it takes minutes: what was written to the stage meanwhile is kept, and a run that finished meanwhile wins.
    const [now] = await ctx.db.query<StageRow>('SELECT * FROM production_stages WHERE id=$1', [visualsStage.id]);
    if (!now || now.version !== visualsStage.version || now.status !== visualsStage.status) return { ok: false, reason: 'The visuals changed while this scene was being re-made, so the new take was not kept. Try again.' };
    const items: any[] = Array.isArray(now.outputs?.items) ? [...now.outputs.items] : [];
    const idx = items.findIndex((it) => Number(it.sceneIndex) === sceneIndex);
    const prev = idx >= 0 ? items[idx] : null;
    const alternates = [...(prev?.alternates ?? []), prev?.assetId].filter(Boolean).slice(-5);
    const newItem = { sceneIndex, assetId: made.assetId, kind: made.kind, durationSec: prev?.durationSec ?? made.durationSec, provider: made.provider, fallback: made.fallback, prompt, alternates };
    if (idx >= 0) items[idx] = newItem; else items.push(newItem);
    await ctx.db.query('UPDATE production_stages SET outputs=$2, updated_at=now() WHERE id=$1', [visualsStage.id, JSON.stringify({ ...(now.outputs ?? {}), items })]);
    await ctx.db.query('INSERT INTO production_assets(production_id, stage_key, asset_id, provider, source, meta) VALUES ($1,$2,$3,$4,$5,$6)', [
      production.id, 'visuals', made.assetId, made.provider, made.source, JSON.stringify({ sceneIndex, prompt, fallback: made.fallback, regenerated: true })]);
    await logEvent(ctx, production.id, 'visuals', 'info', `Regenerated scene ${sceneIndex + 1} visual with ${made.provider}${made.fallback ? ' (local fallback)' : ''}.`);
    // Only composition (and its export chain) consumes the generated visuals — not graphics/captions.
    if (visualsStage.status === 'APPROVED') await invalidateStages(ctx, production.id, ['compose', 'qc', 'export'], `Scene ${sceneIndex + 1} visual regenerated`);
    return { ok: true, reason: `Regenerated scene ${sceneIndex + 1} with ${made.provider}.`, assetId: made.assetId, provider: made.provider, fallback: made.fallback };
  } finally {
    remaking.delete(production.id);
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

export { summaries as assetSummaries, assets as projectAssets };
export type { StageRow };
