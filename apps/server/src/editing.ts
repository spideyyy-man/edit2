import {
  clipEnd, makeClip, overlaps, segmentWords, splitLongCue, secondsToFrames, timelineDuration, type Clip, type Timeline, type Word,
} from '@cutroom/shared';

// Deterministic editing logic. Every output carries a human-readable reason and the method that produced it.

export interface Range { start: number; end: number }
export interface CutProposal extends Range { kind: 'silence' | 'filler' | 'retake' | 'head' | 'tail' | 'words'; reason: string }
/** Relative vocal energy (0..1) of a source-time window; higher = louder/more emphatic delivery. */
export type EnergyAt = (startSec: number, endSec: number) => number | null;

// Hesitation sounds that read as filler in any language (incl. romanised Tamil "aa"/"mm"): pure
// vowel/nasal disfluencies plus the usual English crutch sounds. Kept deliberately conservative —
// meaningful words (Tamil particles like "na"/"da", English "so"/"like") are NOT removed, so the
// editor never silently deletes content. Stutters are handled separately (language-agnostic).
const FILLERS = new Set([
  'um', 'uh', 'erm', 'er', 'ah', 'hmm', 'mm', 'uhm', 'umm', 'ehm', 'uhh', 'ahh', 'mmm', 'aa', 'aaa', 'mhm', 'hm', 'eh', 'uhhh',
]);
const norm = (s: string) => s.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]/g, '');
const fmt = (s: number) => `${Math.floor(s / 60)}:${(s % 60).toFixed(1).padStart(4, '0')}`;
const clamp01 = (x: number) => Math.max(0, Math.min(1, x));

/**
 * Deterministic emphasis (0..1) of the phrase ENDING at `atTime`, from the transcript word timings:
 * sentence-final punctuation, how content-heavy the last few words are (vs. function words), and how
 * long the speaker themselves dwelt (the pause they left). Used to decide how long a BEAT to hold after
 * a line — it never changes the speech, only how much of the following pause is kept. `STOP` (defined
 * below) is the function-word set; it is initialised by the time this runs.
 */
function phraseEmphasis(words: Word[], atTime: number, minSilence: number, pauseLen: number, energyAt?: EnergyAt): number {
  const before = words.filter((w) => w.end <= atTime + 0.08).slice(-3);
  if (!before.length) return 0;
  const lastW = before[before.length - 1]!;
  const sentenceEnd = /[.!?？！。]['"')\]]?$/.test(lastW.text.trim()) ? 1 : 0;
  const content = before.filter((w) => { const t = norm(w.text); return t.length > 2 && !STOP.has(t); }).length / before.length;
  const dwell = clamp01((pauseLen - minSilence) / 1.2);
  // Vocal energy of the delivered line (relative loudness, 0..1), when an audio envelope is available:
  // a line said with energy earns a beat even with no sentence-final punctuation. Null → score without it.
  const energy = energyAt ? energyAt(before[0]!.start, lastW.end) : null;
  if (energy == null) return clamp01(0.4 * sentenceEnd + 0.35 * content + 0.25 * dwell);
  return clamp01(0.3 * sentenceEnd + 0.25 * content + 0.2 * dwell + 0.25 * clamp01(energy));
}

/**
 * Proposes cuts for long silences (keeping `padding` around speech), isolated filler sounds, and
 * stutters (a word immediately repeated — "naan naan", "the the"). Times are in seconds. Filler and
 * stutter removal need word timings; silence trimming works without them. This is the pacing brain of
 * the rough cut: it tightens dead air and disfluencies so a raw talking-head reads as an edited reel.
 */
export function proposeCuts(
  duration: number,
  silences: Range[],
  opts: { minSilence: number; padding: number; removeFillers: boolean; pacing?: { maxHold: number } },
  words: Word[] = [],
  energyAt?: EnergyAt,
): CutProposal[] {
  const cuts: CutProposal[] = [];
  for (const s of silences) {
    const len = Math.min(s.end, duration) - s.start;
    if (len < opts.minSilence) continue;
    const atHead = s.start <= 0.05;
    const atTail = s.end >= duration - 0.05;
    // Emphasis-aware pacing: after an emphasised / high-information line, keep a longer BEAT (breathing
    // room) before cutting; in flat stretches trim the pause tight. The hold varies only how much of an
    // existing pause is RETAINED — the speech is never sped up or stretched, so sync and pitch are
    // untouched. Head/tail dead air is always trimmed fully. Falls back to a fixed pad without pacing.
    let holdAfter = opts.padding;
    let beat = false;
    if (opts.pacing && words.length && !atHead && !atTail) {
      const emph = phraseEmphasis(words, s.start, opts.minSilence, len, energyAt);
      holdAfter = opts.padding + emph * Math.max(0, opts.pacing.maxHold - opts.padding);
      beat = holdAfter - opts.padding > 0.12;
    }
    const start = atHead ? 0 : s.start + holdAfter;
    const end = atTail ? duration : Math.min(duration, s.end) - opts.padding;
    if (end - start < 0.1) continue;
    cuts.push({
      start, end,
      kind: atHead ? 'head' : atTail ? 'tail' : 'silence',
      reason: atHead ? `Dead air at the start (${len.toFixed(1)} s)` : atTail ? `Dead air at the end (${len.toFixed(1)} s)`
        : `Pause of ${len.toFixed(1)} s at ${fmt(s.start)}${beat ? ` — held a ${holdAfter.toFixed(2)} s beat after an emphasised line` : ''}`,
    });
  }
  const covered = (start: number, end: number) => cuts.some((c) => c.start <= start + 0.001 && c.end >= end - 0.001);
  if (opts.removeFillers) {
    for (const w of words) {
      if (!FILLERS.has(norm(w.text))) continue;
      const start = Math.max(0, w.start - 0.03);
      const end = Math.min(duration, w.end + 0.03);
      if (covered(start, end)) continue;
      cuts.push({ start, end, kind: 'filler', reason: `Filler sound "${w.text.trim()}" at ${fmt(w.start)}` });
    }
    // Stutters: an immediately repeated word (same token, <0.6 s apart) — drop the first take.
    for (let i = 1; i < words.length; i++) {
      const a = norm(words[i - 1]!.text), b = norm(words[i]!.text);
      if (!a || a !== b || words[i]!.start - words[i - 1]!.end > 0.6) continue;
      const start = Math.max(0, words[i - 1]!.start - 0.02);
      const end = Math.min(duration, words[i - 1]!.end + 0.02);
      if (covered(start, end)) continue;
      cuts.push({ start, end, kind: 'filler', reason: `Repeated word "${words[i]!.text.trim()}" at ${fmt(words[i - 1]!.start)}` });
    }
    for (const r of retakes(words)) if (!covered(r.start, r.end)) cuts.push(r);
  }
  return cuts.sort((a, b) => a.start - b.start);
}

const SENTENCE_END = /[.!?？！。]['"')\]]?$/;

/**
 * Retakes: a speaker starts a line, abandons it and says it again ("So today I want to… so today I want to show
 * you"). The attempt (L words) goes when the restart right after it repeats its opening (p words): p ≥ 3, or the
 * whole attempt, and p ≥ 60% of the attempt. So "we will fight on the beaches, we will fight in the fields" stays
 * (3 of 6), and a complete sentence said twice on purpose ("Thank you. Thank you.") stays too. Several takes in a
 * row leave only the last.
 */
export function retakes(words: Word[]): CutProposal[] {
  const t = words.map((w) => norm(w.text));
  const out: CutProposal[] = [];
  for (let i = 0; i < words.length; i++) {
    for (let L = 2; L <= 12 && i + L < words.length; L++) {
      const j = i + L;
      if (!t[i] || t[i] !== t[j]) continue;
      let p = 0;
      while (p < L && j + p < t.length && t[i + p] && t[i + p] === t[j + p]) p++;
      if (!(p >= Math.ceil(0.6 * L) && (p >= 3 || p === L))) continue;
      if (words[j]!.start - words[j - 1]!.end > 2 || words[j - 1]!.end - words[i]!.start > 6) continue; // not a quick restart
      const restartEnds = j + p - 1 < words.length && SENTENCE_END.test(words[j + p - 1]!.text.trim());
      if (p === L && SENTENCE_END.test(words[j - 1]!.text.trim()) && (restartEnds || j + p === words.length)) continue; // said twice on purpose
      out.push({
        start: Math.max(0, words[i]!.start - 0.02), end: words[j]!.start - 0.02, kind: 'retake',
        reason: `Retake at ${fmt(words[i]!.start)}: kept the last take of "${words.slice(i, j).map((w) => w.text.trim()).join(' ')}"`,
      });
      i = j - 1; // the restart may itself be retaken
      break;
    }
  }
  return out;
}

/** The words from `start` to `end`, picked in the transcript, as a cut: it runs to the middle of the pause on each side. */
export function wordsCut(words: Word[], start: number, end: number): CutProposal | null {
  const inside = (w: Word) => w.start >= start - 0.001 && w.end <= end + 0.001;
  const from = words.findIndex(inside), to = from + words.filter(inside).length - 1;
  if (from < 0) return null;
  const a = words[from]!, z = words[to]!, prev = words[from - 1], next = words[to + 1];
  const text = words.slice(from, to + 1).map((w) => w.text.trim()).join(' ');
  return {
    start: prev ? (prev.end + a.start) / 2 : Math.max(0, a.start - 0.02), end: next ? (z.end + next.start) / 2 : z.end + 0.02,
    kind: 'words', reason: `You cut "${text.length > 120 ? `${text.slice(0, 117)}…` : text}" at ${fmt(a.start)}`,
  };
}

const GREETING_OPENERS = /^(hi|hey|hello|yo|hiya|howdy|welcome|greetings|good(morning|afternoon|evening)?|whats|sup)$/;
const GREETING_WORDS = new Set('hi hey hello yo hiya howdy welcome back to my the our this channel guys everyone everybody folks friends all you there and so whats what up sup good morning afternoon evening again its me today another video greetings'.split(' '));

/**
 * A greeting the film opens on ("Hey guys, welcome back to the channel.") is cut so it starts on the first real line,
 * the hook. Only a short opening phrase made almost wholly of greeting words, with speech after it, ever goes.
 */
export function greetingCut(words: Word[]): CutProposal | null {
  if (!words.length || !GREETING_OPENERS.test(norm(words[0]!.text))) return null;
  let end = 0; // the opening phrase: to its first sentence end or a pause of 0.4 s
  while (end < words.length - 1 && end < 14 && !SENTENCE_END.test(words[end]!.text.trim()) && words[end + 1]!.start - words[end]!.end < 0.4) end++;
  const phrase = words.slice(0, end + 1);
  const known = phrase.filter((w) => GREETING_WORDS.has(norm(w.text))).length;
  if (end >= words.length - 1 || phrase.length > 12 || known < 0.7 * phrase.length || phrase.at(-1)!.end - phrase[0]!.start > 5) return null;
  return { start: 0, end: words[end + 1]!.start - 0.05, kind: 'head', reason: `Opens on the hook: cut the greeting "${phrase.map((w) => w.text.trim()).join(' ')}"` };
}

/** [0, duration] minus the cuts; drops fragments shorter than `minKeep` seconds. */
export function keepRanges(duration: number, cuts: Range[], minKeep = 0.25): Range[] {
  const sorted = [...cuts].sort((a, b) => a.start - b.start);
  const out: Range[] = [];
  let cursor = 0;
  for (const c of sorted) {
    if (c.start > cursor) out.push({ start: cursor, end: Math.min(c.start, duration) });
    cursor = Math.max(cursor, c.end);
  }
  if (cursor < duration) out.push({ start: cursor, end: duration });
  return out.filter((r) => r.end - r.start >= minKeep);
}

/**
 * Black picture at the very start or end of footage (lens cap, camera start/stop), trimmed like dead
 * air. Mid-clip black and frozen frames are left alone: they can be a fade, a night shot or a deliberate
 * static shot. Never cuts a span anyone speaks in, nor a clip that is black from start to end.
 */
export function blackEdgeCuts(duration: number, black: Range[], words: Word[]): CutProposal[] {
  const cuts: CutProposal[] = [];
  for (const b of black) {
    const start = Math.max(0, b.start), end = Math.min(duration, b.end ?? duration);
    const head = start <= 0.05, tail = end >= duration - 0.05;
    if (head === tail || end - start < 0.5) continue; // mid-clip, whole clip, or too short
    if (words.some((w) => w.start < end && w.end > start)) continue;
    cuts.push({
      start: head ? 0 : start, end: tail ? duration : end, kind: head ? 'head' : 'tail',
      reason: `Black picture at the ${head ? 'start' : 'end'} (${(end - start).toFixed(1)} s)`,
    });
  }
  return cuts;
}

export interface SyncInfo { audioAssetId: string; offsetSec: number; audioDuration: number }

/**
 * Rebuilds the main video track (and dialogue track when clean audio is synced) from kept source ranges.
 * Other tracks are left untouched. audioTime = videoTime + offsetSec.
 */
export function buildRoughCut(tl: Timeline, videoAssetId: string, keep: Range[], sync: SyncInfo | null): Timeline {
  const fps = tl.fps;
  const video: Clip[] = [];
  const dialogue: Clip[] = [];
  let cursor = 0;
  for (const r of keep) {
    let { start, end } = r;
    if (sync) {
      // Restrict to the span where both recordings exist.
      start = Math.max(start, -sync.offsetSec);
      end = Math.min(end, sync.audioDuration - sync.offsetSec);
    }
    const inF = secondsToFrames(start, fps);
    const dur = secondsToFrames(end, fps) - inF;
    if (dur < 1) continue;
    video.push(makeClip({ type: 'media', assetId: videoAssetId, start: cursor, duration: dur, sourceIn: inF, volume: sync ? 0 : 1, origin: 'rule' }));
    if (sync)
      dialogue.push(makeClip({ type: 'media', assetId: sync.audioAssetId, start: cursor, duration: dur, sourceIn: secondsToFrames(start + sync.offsetSec, fps), origin: 'rule' }));
    cursor += dur;
  }
  return {
    ...tl,
    tracks: tl.tracks.map((t) =>
      t.kind === 'video' && t.id === firstOf(tl, 'video') ? { ...t, clips: video }
        : t.kind === 'dialogue' && t.id === firstOf(tl, 'dialogue') && sync ? { ...t, clips: dialogue }
          : t),
  };
}

const firstOf = (tl: Timeline, kind: string) => tl.tracks.find((t) => t.kind === kind)?.id;

export interface TranscriptSeg { start: number; end: number; text: string; words?: Word[] }

/**
 * Maps source-time transcript words onto the timeline through the clips that use each asset,
 * so captions follow the edit. Returns timeline-time words (seconds).
 */
export function timelineWords(tl: Timeline, transcripts: Map<string, TranscriptSeg[]>): Word[] {
  const fps = tl.fps;
  const on = (kind: string) => tl.tracks.filter((t) => t.kind === kind && !t.muted).flatMap((t) => t.clips).filter((c) => c.assetId && transcripts.has(c.assetId));
  // The dialogue track speaks first; footage speaks where no dialogue clip does.
  const dialogue = on('dialogue');
  const clips = [...dialogue, ...on('video').filter((v) => !dialogue.some((d) => overlaps(d, v)))];
  const out: Word[] = [];
  for (const c of clips) {
    const srcIn = c.sourceIn / fps;
    const srcOut = (c.sourceIn + c.duration) / fps;
    const shift = c.start / fps - srcIn;
    for (const seg of transcripts.get(c.assetId!)!) {
      if (seg.end <= srcIn || seg.start >= srcOut) continue;
      const words = seg.words?.length ? seg.words : splitLongCue({ start: seg.start, end: seg.end, text: seg.text }, 12).map((x) => ({ text: x.text, start: x.start, end: x.end }));
      for (const w of words) {
        const mid = (w.start + w.end) / 2;
        if (mid < srcIn || mid >= srcOut) continue;
        out.push({ text: w.text, start: Math.max(w.start, srcIn) + shift, end: Math.min(w.end, srcOut) + shift });
      }
    }
  }
  return out.sort((a, b) => a.start - b.start);
}

// Caption readability targets. A caption shown too briefly (fast speech or a flash word) can't be read;
// these hold each cue on screen long enough to read at a sane speed, using the pause that follows it,
// without ever overlapping the next cue. CPS = characters per second; the QC check warns above 20.
const CAPTION_TARGET_CPS = 17; // broadcast-style reading speed we try to stay under
const CAPTION_MIN_ON = 1.0; // seconds a caption should stay up, content permitting
const CAPTION_MAX_ON = 7; // never hold a single caption longer than this
const CAPTION_GAP_FRAMES = 2; // blank frames between consecutive cues so the change is visible

export function captionClips(tl: Timeline, words: Word[], maxChars: number, animation: Clip['animation'] = 'none'): Clip[] {
  const fps = tl.fps;
  const cues = segmentWords(words, { maxChars, maxDuration: 5, maxGap: 0.6 });
  const videoEnd = timelineDuration(tl) / fps || Infinity;
  const gap = CAPTION_GAP_FRAMES / fps;
  const clips: Clip[] = [];
  let lastEnd = 0;
  for (let i = 0; i < cues.length; i++) {
    const cue = cues[i]!;
    const nextStart = i + 1 < cues.length ? cues[i + 1]!.start : Infinity;
    const chars = cue.text.replace(/\s/g, '').length;
    // Hold long enough to read at the target speed (and a sensible minimum), but not past the next cue,
    // a hard cap, or the end of the video. Only ever extends the natural end — never shortens it.
    const readable = cue.start + Math.max(CAPTION_MIN_ON, chars / CAPTION_TARGET_CPS);
    const ceiling = Math.min(cue.start + CAPTION_MAX_ON, nextStart - gap, videoEnd);
    const endSec = Math.max(cue.end, Math.min(readable, ceiling));
    const start = Math.max(lastEnd, secondsToFrames(cue.start, fps));
    const end = Math.max(start + 1, secondsToFrames(endSec, fps));
    clips.push(makeClip({
      type: 'text', template: 'caption', animation, start, duration: end - start, text: cue.text, origin: 'rule',
      words: cue.words?.map((w) => ({ text: w.text.trim(), start: Math.max(0, secondsToFrames(w.start, fps) - start), end: Math.max(0, secondsToFrames(w.end, fps) - start) })),
    }));
    lastEnd = end;
  }
  return clips;
}

// ---------- B-roll ----------

const STOP = new Set('a an and are as at be but by for from has have i in is it its of on or so that the this to was we were will with you your our they them then there here what when where which who why how not just very really can about into out up down over also more most some any all do does did'.split(' '));

/** Stemmed content tokens with repeats kept, so callers can weigh term frequency. */
const stemTokens = (s: string): string[] =>
  s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').split(/\s+/)
    .filter((w) => w.length > 2 && !STOP.has(w))
    .map((w) => w.replace(/(ing|ed|es|s)$/, ''))
    .filter((w) => w.length > 2);

export const keywords = (s: string) => [...new Set(stemTokens(s))];

export interface BrollCandidate { id: string; name: string; text: string; duration: number }
export interface Moment { start: number; end: number; text: string }
export interface BrollProposal {
  moment: Moment;
  ranked: { assetId: string; score: number; matched: string[] }[];
  reason: string;
}

// A term in the asset's own name/filename is a deliberate, stronger relevance signal than one that only
// appears in an auto-generated shot description.
const NAME_WEIGHT = 3;

/**
 * Ranks user B-roll for each spoken moment by TF-IDF cosine similarity between the sentence and each
 * asset's name/description/tags/AI shot description. Over plain keyword overlap this adds: term
 * specificity (a match on a rare word that few clips share outranks one on a word every clip mentions),
 * aboutness (a clip whose text is dominated by the term outranks one that mentions it in passing),
 * length normalisation (a long auto-summary can't win on verbosity alone), and name weighting. Adjacent
 * moments are then nudged toward *different* clips (`reusePenalty`) so the cut doesn't repeat one shot.
 */
export function proposeBroll(moments: Moment[], candidates: BrollCandidate[], maxPlacements = 8, reusePenalty = 0.6): BrollProposal[] {
  // Weighted term frequency per candidate: name terms carry more weight than description/summary terms.
  const cand = candidates.map((c) => {
    const tf = new Map<string, number>();
    for (const t of stemTokens(c.name)) tf.set(t, (tf.get(t) ?? 0) + NAME_WEIGHT);
    for (const t of stemTokens(c.text)) tf.set(t, (tf.get(t) ?? 0) + 1);
    return { id: c.id, tf };
  });
  // Document frequency across the pool → IDF, so distinctive terms outweigh ones shared by every clip.
  const N = Math.max(1, cand.length);
  const df = new Map<string, number>();
  for (const c of cand) for (const t of c.tf.keys()) df.set(t, (df.get(t) ?? 0) + 1);
  const idf = (t: string) => Math.log(1 + N / ((df.get(t) ?? 0) + 1));
  // Pre-compute each candidate's TF-IDF vector and its norm (for cosine normalisation).
  const cvec = cand.map((c) => {
    const w = new Map<string, number>();
    let sq = 0;
    for (const [t, f] of c.tf) { const v = f * idf(t); w.set(t, v); sq += v * v; }
    return { id: c.id, w, norm: Math.sqrt(sq) || 1 };
  });

  const perMoment = moments.map((m) => {
    const mk = keywords(m.text);
    const mnorm = Math.sqrt(mk.reduce((s, t) => s + idf(t) ** 2, 0)) || 1;
    const ranked = cvec
      .map((c) => {
        let dot = 0;
        const matched: { t: string; w: number }[] = [];
        for (const t of mk) { const cw = c.w.get(t); if (cw) { const contrib = idf(t) * cw; dot += contrib; matched.push({ t, w: contrib }); } }
        return { assetId: c.id, score: dot / (mnorm * c.norm), matched: matched.sort((a, b) => b.w - a.w).map((x) => x.t) };
      })
      .filter((r) => r.matched.length > 0)
      .sort((a, b) => b.score - a.score);
    return { moment: m, ranked };
  }).filter((x) => x.ranked.length);

  // Keep the strongest moments, then walk them in time order nudging away from already-used clips.
  const chosen = [...perMoment].sort((a, b) => b.ranked[0]!.score - a.ranked[0]!.score)
    .slice(0, maxPlacements)
    .sort((a, b) => a.moment.start - b.moment.start);
  const used = new Map<string, number>();
  return chosen.map(({ moment, ranked }) => {
    const adj = ranked
      .map((r) => ({ ...r, score: r.score * reusePenalty ** (used.get(r.assetId) ?? 0) }))
      .sort((a, b) => b.score - a.score);
    const top = adj[0]!;
    used.set(top.assetId, (used.get(top.assetId) ?? 0) + 1);
    return { moment, ranked: adj.slice(0, 5), reason: `Mentions ${top.matched.slice(0, 3).map((k) => `"${k}"`).join(', ')}` };
  });
}

/** Without a transcript: suggest cutaways inside long uninterrupted A-roll clips. */
export function longShotMoments(tl: Timeline, minSec = 8): Moment[] {
  const v = tl.tracks.find((t) => t.kind === 'video');
  if (!v) return [];
  return v.clips
    .filter((c) => c.duration / tl.fps >= minSec)
    .map((c) => {
      const mid = (c.start + clipEnd(c) / 1) / 2 / tl.fps;
      return { start: mid - 1.5, end: mid + 1.5, text: '' };
    });
}
