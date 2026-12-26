import type { AssetKind, AssetRole } from '@cutroom/shared';
import type { AudioClassKind } from '../media/audioclass';

/**
 * EDIT2 project intake: identify which of the four creation scenarios applies and produce a
 * scenario-adapted stage plan, so users are never forced through irrelevant stages
 * (e.g. audio-only projects skip A/V sync; music-only skips transcript approval).
 *
 * This is deterministic rule logic over the project's assets. An optional Claude pass can refine
 * the audio content type for ambiguous cases, but the scenario itself never depends on an LLM.
 */

export type Scenario = 'video_plus_audio' | 'audio_only' | 'video_only' | 'idea_only' | 'empty';
export type AudioContent = 'narration' | 'music' | 'podcast' | 'mixed' | 'unknown';

export interface AssetSummary {
  id: string;
  kind: AssetKind;
  role: AssetRole;
  /** Whether this asset carries an audio stream (audio files: always true). */
  hasAudio: boolean;
  durationSec: number;
  /** 0..1 fraction of the asset's audio that is speech-like (from silence analysis), if known. */
  speechRatio?: number;
  /** Measured speech/music class of the asset's audio (probe-time envelope analysis), if known. */
  audioClass?: AudioClassKind;
}

export interface IntakeInput {
  assets: AssetSummary[];
  /** Free-text idea / brief for the project. */
  idea?: string;
  /**
   * When set, use this scenario instead of auto-detecting it (the user picked a mode on the start
   * page). The rest of the plan (audio content, speech, stages) is still computed for that scenario
   * so it stays internally consistent; a mismatch with the uploaded media is reported, not hidden.
   */
  forceScenario?: Exclude<Scenario, 'empty'>;
}

/** One of the 13 workflow stages, with whether it applies to the detected scenario. */
export interface StagePlanItem {
  stage: number;
  key: string;
  title: string;
  applies: boolean;
  reason?: string;
}

export interface IntakeResult {
  scenario: Scenario;
  /** True when the scenario was chosen by the user (forceScenario) rather than auto-detected. */
  selected: boolean;
  /** What auto-detection would have picked — surfaced when the user's choice differs. */
  detectedScenario: Scenario;
  audioContent: AudioContent;
  confidence: number;
  summary: string;
  reasons: string[];
  needsInput: boolean;
  counts: { video: number; audio: number; image: number; subtitle: number; videoWithUsableAudio: number; cleanSpeechAudio: number };
  stagePlan: StagePlanItem[];
}

const SPEECH_ROLES: AssetRole[] = ['voiceover', 'aroll'];
const SPEECH_THRESHOLD = 0.15; // >=15% speech-like audio counts as "has usable speech"

const ALL_STAGES: Omit<StagePlanItem, 'applies' | 'reason'>[] = [
  { stage: 1, key: 'brief', title: 'Project brief' },
  { stage: 2, key: 'upload', title: 'Media upload & confirmation' },
  { stage: 3, key: 'analysis', title: 'Media analysis' },
  { stage: 4, key: 'sync', title: 'Audio synchronization' },
  { stage: 5, key: 'transcript', title: 'Transcript generation & approval' },
  { stage: 6, key: 'roughcut', title: 'Rough-cut generation & approval' },
  { stage: 7, key: 'broll', title: 'B-roll approval' },
  { stage: 8, key: 'graphics', title: 'Motion graphics approval' },
  { stage: 9, key: 'captions', title: 'Captions approval' },
  { stage: 10, key: 'sound', title: 'Sound design approval' },
  { stage: 11, key: 'compose', title: 'Final composition' },
  { stage: 12, key: 'qc', title: 'Final preview & QC approval' },
  { stage: 13, key: 'export', title: 'Export & delivery' },
];

/** Music by the user's label, or — when the user gave no speech role — by measurement. */
export function isMusicSummary(a: AssetSummary): boolean {
  return a.role === 'music' || (!SPEECH_ROLES.includes(a.role) && a.audioClass === 'music');
}

function isCleanSpeechAudio(a: AssetSummary): boolean {
  if (a.kind !== 'audio') return false;
  if (a.role === 'music' || a.role === 'sfx') return false;
  if (SPEECH_ROLES.includes(a.role)) return true; // the user's label wins over measurement
  if (a.audioClass === 'music' || a.audioClass === 'silence') return false;
  // Unlabeled audio: treat as speech unless analysis says it's mostly non-speech.
  return a.speechRatio === undefined || a.speechRatio >= SPEECH_THRESHOLD;
}

function classifyAudioContent(audios: AssetSummary[]): AudioContent {
  if (!audios.length) return 'unknown';
  const musicish = audios.filter((a) => isMusicSummary(a) || (a.speechRatio !== undefined && a.speechRatio < 0.05));
  const speechy = audios.filter((a) => isCleanSpeechAudio(a) && (a.speechRatio === undefined || a.speechRatio >= SPEECH_THRESHOLD));
  if (speechy.length && musicish.length) return 'mixed';
  if (!speechy.length && musicish.length) return 'music';
  if (speechy.length) {
    const longest = Math.max(...speechy.map((a) => a.durationSec));
    // A long, continuous speech asset reads as narration; could be a podcast — Claude can refine.
    return longest > 15 * 60 ? 'podcast' : 'narration';
  }
  return 'unknown';
}

/**
 * Editorial framing decision: the canvas should match the footage, so a vertical reel is never
 * pillarboxed into a landscape frame (and a landscape clip isn't cropped into a vertical one). Given
 * the footage pixel dimensions, returns the aspect to use when the clips share one clear orientation,
 * or null when they are mixed / unknown (leave the user's chosen aspect alone).
 */
export function aspectForFootage(dims: { width: number; height: number }[]): '16:9' | '9:16' | '1:1' | null {
  const ok = dims.filter((d) => d.width > 0 && d.height > 0);
  if (!ok.length) return null;
  const bucket = (d: { width: number; height: number }): '16:9' | '9:16' | '1:1' => {
    const r = d.width / d.height;
    if (r >= 1.15) return '16:9';
    if (r <= 0.87) return '9:16';
    return '1:1';
  };
  const buckets = new Set(ok.map(bucket));
  return buckets.size === 1 ? [...buckets][0]! : null; // only when every clip agrees
}

export function classifyIntake(input: IntakeInput): IntakeResult {
  const assets = input.assets ?? [];
  const idea = (input.idea ?? '').trim();
  const videos = assets.filter((a) => a.kind === 'video');
  const audios = assets.filter((a) => a.kind === 'audio');
  const images = assets.filter((a) => a.kind === 'image');
  const subtitles = assets.filter((a) => a.kind === 'subtitle');
  const videoWithUsableAudio = videos.filter((v) => v.hasAudio && v.audioClass !== 'music' && v.audioClass !== 'silence'
    && (v.speechRatio === undefined || v.speechRatio >= SPEECH_THRESHOLD));
  const cleanSpeechAudio = audios.filter(isCleanSpeechAudio);

  const counts = {
    video: videos.length, audio: audios.length, image: images.length, subtitle: subtitles.length,
    videoWithUsableAudio: videoWithUsableAudio.length, cleanSpeechAudio: cleanSpeechAudio.length,
  };

  const reasons: string[] = [];
  let scenario: Scenario;
  let confidence = 0.9;

  if (!videos.length && !audios.length) {
    if (idea) { scenario = 'idea_only'; reasons.push(images.length ? `A text idea/brief is present, with ${images.length} picture(s) for the film.` : 'No media uploaded; a text idea/brief is present.'); }
    else { scenario = 'empty'; reasons.push('No media and no idea provided yet.'); }
  } else if (videos.length && cleanSpeechAudio.length) {
    scenario = 'video_plus_audio';
    reasons.push(`${videos.length} video asset(s) plus ${cleanSpeechAudio.length} separate clean-audio asset(s).`);
  } else if (videos.length && !cleanSpeechAudio.length) {
    scenario = 'video_only';
    reasons.push(`${videos.length} video asset(s) and no separate clean speech audio.`);
    reasons.push(videoWithUsableAudio.length
      ? `${videoWithUsableAudio.length} clip(s) have usable original audio — it will be preserved unless you choose otherwise.`
      : 'Footage has little or no usable original audio — new audio can be generated/sourced.');
    if (audios.some(isMusicSummary)) reasons.push('Music track supplied for the mix.');
  } else {
    scenario = 'audio_only';
    reasons.push(`${audios.length} audio asset(s) and no video — visuals will be planned/sourced to match.`);
  }

  // Say what measurement decided about unlabelled audio, and where it could not decide.
  const unlabelled = audios.filter((a) => !SPEECH_ROLES.includes(a.role) && a.role !== 'music' && a.role !== 'sfx');
  const heardMusic = unlabelled.filter((a) => a.audioClass === 'music').length;
  const unsure = unlabelled.filter((a) => a.audioClass === 'uncertain').length;
  if (heardMusic) reasons.push(`${heardMusic} unlabelled audio track(s) sound like music — treated as music. Set the role if that is wrong.`);
  if (unsure) {
    reasons.push(`Could not tell whether ${unsure} unlabelled audio track(s) are speech or music — treated as speech. Set the role to be sure.`);
    confidence = Math.min(confidence, 0.6);
  }

  // User-selected mode overrides detection. We keep computing everything for the chosen scenario so
  // the plan stays consistent, and we say plainly when the choice doesn't match the uploaded media.
  const detectedScenario = scenario;
  const selected = !!input.forceScenario; // the user explicitly chose a mode (may or may not match detection)
  if (input.forceScenario) {
    scenario = input.forceScenario;
    confidence = 1;
    const MODE_LABEL: Record<Exclude<Scenario, 'empty'>, string> = {
      audio_only: 'Audio only', video_only: 'Video only', video_plus_audio: 'Audio and video', idea_only: 'No audio, no video (idea only)',
    };
    const mismatch: Partial<Record<Exclude<Scenario, 'empty'>, string>> = {
      video_plus_audio: videos.length && cleanSpeechAudio.length ? undefined : 'but no video + separate clean-audio pair was uploaded',
      video_only: videos.length ? undefined : 'but no video was uploaded',
      audio_only: audios.length ? undefined : 'but no audio was uploaded',
      idea_only: videos.length || audios.length ? 'but media was uploaded — it will be ignored for an idea-only build' : undefined,
    };
    const note = mismatch[input.forceScenario];
    reasons.unshift(`You chose "${MODE_LABEL[input.forceScenario]}"${note ? ` — ${note}` : ''}.`);
  }

  const audioContent = scenario === 'audio_only' || scenario === 'video_only'
    ? classifyAudioContent(scenario === 'audio_only' ? audios : [])
    : (videos.length && cleanSpeechAudio.length ? 'narration' : 'unknown');

  if (scenario === 'audio_only') reasons.push(`Audio reads as: ${audioContent}.`);

  const needsInput = scenario === 'empty';
  if (needsInput) confidence = 1;

  const hasSpeech =
    scenario === 'video_plus_audio' ||
    (scenario === 'video_only' && videoWithUsableAudio.length > 0) ||
    (scenario === 'audio_only' && (audioContent === 'narration' || audioContent === 'podcast' || audioContent === 'mixed')) ||
    (scenario === 'idea_only'); // idea-only typically generates a narration script

  const stagePlan = planStages(scenario, { hasSpeech, audioContent, videoCount: videos.length, cleanAudioCount: cleanSpeechAudio.length });

  const summary = {
    video_plus_audio: 'Video + separate clean audio: sync, transcribe, cut, enhance, export.',
    audio_only: `Audio-only (${audioContent}): plan and source visuals to match the audio, then compose.`,
    video_only: 'Video-only: edit the footage and generate/source the audio it needs.',
    idea_only: 'Idea-only: develop concept, script and storyboard, then generate/source media.',
    empty: 'No input yet — upload media or describe an idea to begin.',
  }[scenario];

  return { scenario, selected, detectedScenario, audioContent, confidence, summary, reasons, needsInput, counts, stagePlan };
}

function planStages(
  scenario: Scenario,
  ctx: { hasSpeech: boolean; audioContent: AudioContent; videoCount: number; cleanAudioCount: number },
): StagePlanItem[] {
  return ALL_STAGES.map((s) => {
    let applies = true;
    let reason: string | undefined;
    switch (s.key) {
      case 'sync':
        applies = scenario === 'video_plus_audio' && ctx.cleanAudioCount > 0 && ctx.videoCount > 0;
        if (!applies) reason = 'No separate clean audio to align with footage.';
        break;
      case 'transcript':
      case 'captions':
        applies = ctx.hasSpeech;
        if (!applies) reason = 'No speech in this project (e.g. music-only) — nothing to transcribe/caption.';
        break;
      case 'roughcut':
        applies = scenario !== 'idea_only'; // idea-only assembles from generated media, not a rough cut of footage
        if (!applies) reason = 'No source footage to rough-cut; assembly happens at composition.';
        break;
      case 'broll':
        applies = scenario === 'video_plus_audio' || scenario === 'video_only' || scenario === 'audio_only' || scenario === 'idea_only';
        break;
      default:
        applies = scenario !== 'empty';
    }
    if (scenario === 'empty') applies = s.key === 'brief' || s.key === 'upload';
    return { ...s, applies, reason };
  });
}
