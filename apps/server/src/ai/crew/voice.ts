import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Config } from '../../config';
import { ffmpeg, run, SAFE_INPUT } from '../../media/ffmpeg';
import type { ProductionRow } from '../production/engine';
import { ownedFiles, storeFiles, type FileRef } from './film';
import type { WordsFile } from './timeline';

type Words = WordsFile['lines'][number]['words'];

const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../scripts/align_words.py');

/** Task 14 marks a production as crew-built. */
export const isCrew = (p: ProductionRow): boolean => p.config?.engine === 'crew';

/**
 * The words of one voiced line with times relative to the line, and whether what whisper heard matches the script.
 * `line` numbers the word ids (`l<line>w<i>`), which are unique across the film because the timeline's hits name them.
 */
export async function alignLine(
  cfg: Config, wav: string, text: string, language: string, opts: { line?: number; signal?: AbortSignal } = {},
): Promise<{ words: Words; match: boolean; transcript: string; scriptWords: Words }> {
  if (!cfg.whisperPython) throw new Error('Word timings need local Whisper (set WHISPER_PYTHON), and none is installed.');
  await fs.promises.mkdir(cfg.tmpDir, { recursive: true });
  const tmp = await fs.promises.mkdtemp(path.join(cfg.tmpDir, 'align-'));
  try {
    const wav16 = path.join(tmp, 'line.wav'); // whisper wants 16 kHz; the voice lines are 48 kHz
    await ffmpeg(cfg, [...SAFE_INPUT, '-i', wav, '-ac', '1', '-ar', '16000', wav16], { signal: opts.signal, timeoutMs: 60_000 });
    const r = await run(cfg.whisperPython, ['-I', SCRIPT, wav16, text, cfg.whisperModel, language], { signal: opts.signal, timeoutMs: cfg.jobTimeoutMs, maxStdoutBytes: 5_000_000 });
    if (r.code !== 0) throw new Error(`Word alignment failed: ${r.stderr.trim().split('\n').slice(-3).join(' | ')}`);
    let j: { transcript: string; words: { text: string; start: number; end: number }[]; match: boolean; scriptWords: { text: string; start: number; end: number }[] };
    try { j = JSON.parse(r.stdout); } catch { throw new Error(`Word alignment printed no readable result: ${(r.stdout || r.stderr).trim().slice(-300)}`); }
    const line = opts.line ?? 0;
    const withIds = (ws: { text: string; start: number; end: number }[]): Words => ws.map((w, i) => ({ id: `l${line}w${i}`, ...w }));
    return { transcript: j.transcript, match: j.match, words: withIds(j.words), scriptWords: withIds(j.scriptWords) };
  } finally {
    await fs.promises.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
}

type Said = { text: string; start: number; end: number };
const UNSPACED = /[\u0E00-\u0EFF\u1000-\u109F\u1780-\u17FF\u2E80-\u9FFF\uF900-\uFAFF]/; // as in align_words.py
/** Text as it is compared with speech: letters and digits only, lowercase. */
export const plain = (t: string): string => t.toLowerCase().replace(/[^\p{L}\p{N}\p{M}]/gu, '');
/** The text's words, and one character at a time where the script writes no spaces ("用 Photoshop" is 用, Photoshop). */
const units = (t: string): string[] => t.split(/\s+/).flatMap((w) => w.match(new RegExp(`${UNSPACED.source}|(?:(?!${UNSPACED.source}).)+`, 'gu')) ?? []).filter(plain);
/** Parts of a phrase timed over its span by their length. */
export function spread(parts: string[], start: number, end: number): Said[] {
  const total = parts.reduce((n, p) => n + p.length, 0) || 1;
  let seen = 0;
  const at = () => start + ((end - start) * seen) / total;
  return parts.map((text) => { const from = at(); seen += text.length; return { text, start: from, end: at() }; });
}

/** How much of the recording is kept around a line, where nothing else is said (s). */
const LINE_PAD = 0.25;
/** More unscripted words than this between two words of a line are talk or another take, not part of it. */
const MAX_ASIDE = 3;

/** A line's hits without the ones far from the rest: the longest unbroken reading stays, the last of equals. */
function oneReading(hits: number[]): number[] {
  const runs: number[][] = [];
  let last = -1;
  hits.forEach((h, i) => {
    if (h < 0) return;
    if (last < 0 || h - hits[last]! - (i - last) > MAX_ASIDE) runs.push([]);
    runs.at(-1)!.push(i);
    last = i;
  });
  const keep = new Set(runs.reduce((a, b) => (b.length >= a.length ? b : a), []));
  return hits.map((h, i) => (keep.has(i) ? h : -1));
}

/**
 * Finds each narration line in a recording of someone reading them in order: where to cut it out, and its words (the
 * script's own spelling) with times from that cut. A line read twice gives its last take, and what is said between lines
 * is left out. `missing` lists the lines of which less than half was heard.
 */
export function linesInRecording(texts: string[], heard: Said[], durationSec: number): { lines: { start: number; end: number; words: Words }[]; missing: number[] } {
  const said = heard.filter((w) => plain(w.text)).flatMap((w) => (UNSPACED.test(w.text) ? spread(units(w.text), w.start, w.end) : [w]));
  const perLine = texts.map(units);
  const script = perLine.flat().map(plain), keys = said.map((w) => plain(w.text));
  // Longest common subsequence, read back from the end so the last take wins.
  const best = Array.from({ length: script.length + 1 }, () => new Uint16Array(keys.length + 1));
  script.forEach((x, i) => keys.forEach((y, j) => { best[i + 1]![j + 1] = x === y ? best[i]![j]! + 1 : Math.max(best[i]![j + 1]!, best[i + 1]![j]!); }));
  const at: number[] = new Array(script.length).fill(-1);
  for (let i = script.length, j = keys.length; i && j;) {
    if (script[i - 1] === keys[j - 1]) at[--i] = --j;
    else if (best[i - 1]![j]! >= best[i]![j - 1]!) i--;
    else j--;
  }

  const lines: { start: number; end: number; words: Words }[] = [], missing: number[] = [];
  let k = 0, free = 0; // the next script unit, and the next heard word no line has taken
  perLine.forEach((parts, line) => {
    const hits = oneReading(at.slice(k, (k += parts.length)));
    const found = hits.filter((h) => h >= 0);
    if (!found.length || found.length < parts.length / 2) { missing.push(line); return; }
    // Words heard wrong at either end of the line still belong to it, up to the lines beside it.
    const next = at.slice(k).find((h) => h >= 0) ?? said.length;
    const lo = Math.max(free, found[0]! - hits.indexOf(found[0]!));
    const hi = Math.min(next - 1, found.at(-1)! + (hits.length - 1 - hits.indexOf(found.at(-1)!)));
    free = hi + 1;
    const from = said[lo]!.start, to = Math.max(said[hi]!.end, from + 0.05);
    const start = lo ? Math.min(from, Math.max(from - LINE_PAD, (said[lo - 1]!.end + from) / 2)) : Math.max(0, from - LINE_PAD);
    const end = said[hi + 1] ? Math.max(to, Math.min(to + LINE_PAD, (to + said[hi + 1]!.start) / 2)) : Math.max(to, Math.min(durationSec, to + LINE_PAD));

    const words: Said[] = [];
    for (let i = 0; i < parts.length;) {
      if (hits[i]! >= 0) { words.push({ ...said[hits[i]!]!, text: parts[i]! }); i++; continue; }
      let run: string[] = [];
      while (i < parts.length && hits[i]! < 0) run.push(parts[i++]!);
      let a = words.at(-1)?.end ?? from, b = i < parts.length ? said[hits[i]!]!.start : to;
      if (b - a < 0.05 * run.length) { // no room between the heard words: share the time of the one beside it
        const beside = words.pop();
        if (beside) { run = [beside.text, ...run]; a = beside.start; b = Math.max(b, beside.end); }
        else if (i < parts.length) { run.push(parts[i]!); b = said[hits[i]!]!.end; i++; }
      }
      words.push(...spread(run, a, b));
    }
    const r3 = (n: number) => Math.round(n * 1000) / 1000;
    lines.push({ start, end, words: words.map((w, i) => ({ id: `l${line}w${i}`, text: w.text, start: r3(Math.max(0, w.start - start)), end: r3(Math.max(w.end, w.start + 0.01) - start) })) });
  });
  return { lines, missing };
}

/** Starts a fresh `audio/voice` for this voicing, so lines of an earlier, longer script do not linger. */
export async function resetVoiceDir(film: string): Promise<string> {
  const dir = path.join(film, 'audio', 'voice');
  await fs.promises.rm(dir, { recursive: true, force: true });
  await fs.promises.mkdir(dir, { recursive: true });
  return dir;
}

/**
 * Aligns a voiced line. A line whose transcript does not match the script is voiced once more (`revoice` returns the
 * new duration); if it still does not match it is kept, with the transcript logged. Its words are then the script's own,
 * timed over the line's duration, never the transcript's (captions and word hits name them, so the list is never empty).
 */
export async function alignVoiced(o: {
  cfg: Config; wav: string; text: string; language: string; line: number; duration: number; signal: AbortSignal;
  revoice: () => Promise<number>; log: (message: string, level: 'warn') => Promise<void>;
}): Promise<{ words: Words; duration: number }> {
  let { duration } = o;
  let a = await alignLine(o.cfg, o.wav, o.text, o.language, o);
  if (!a.match) {
    duration = await o.revoice();
    a = await alignLine(o.cfg, o.wav, o.text, o.language, o);
    if (!a.match) {
      await o.log(`Narration line ${o.line + 1} does not match its script after a second voicing; kept as is. Heard: "${a.transcript}"`, 'warn');
      return { words: a.scriptWords, duration };
    }
  }
  return { words: a.words, duration };
}

/**
 * The script and storyboard can revise the director's scenes (a person's change request, the critics), and the crew's
 * workers read `brief/blueprint.json`; so before the voice speaks the storyboard, its scenes take the storyboard's
 * fields (by position; fields only the blueprint has are kept). A changed blueprint is stored again.
 */
export async function syncBlueprint(film: string, storyboard: Record<string, unknown>[]): Promise<boolean> {
  const file = path.join(film, 'brief', 'blueprint.json');
  if (!fs.existsSync(file)) return false; // nothing to follow; the rhythm stage stops on the missing brief
  const bp = JSON.parse(await fs.promises.readFile(file, 'utf8')) as { scenes?: Record<string, unknown>[] };
  const old = Array.isArray(bp.scenes) ? bp.scenes : [];
  // The JSON round trip drops a field the storyboard took away (undefined), as the stored file would.
  const scenes = JSON.parse(JSON.stringify(storyboard.map(({ index: _index, ...s }, k) => ({ ...(old[k] ?? {}), ...s })))) as Record<string, unknown>[];
  if (JSON.stringify(scenes) === JSON.stringify(old)) return false;
  await fs.promises.writeFile(file, JSON.stringify({ ...bp, scenes }, null, 2));
  await storeFiles(film, await ownedFiles(film, 'director'));
  return true;
}

/** Writes `timing/words.json` and keeps a stored copy of every file the voice owns; returns them. */
export async function finishVoice(film: string, words: WordsFile): Promise<FileRef[]> {
  await fs.promises.mkdir(path.join(film, 'timing'), { recursive: true });
  await fs.promises.writeFile(path.join(film, 'timing', 'words.json'), JSON.stringify(words, null, 2));
  const files = await ownedFiles(film, 'voice');
  await storeFiles(film, files);
  return files;
}
