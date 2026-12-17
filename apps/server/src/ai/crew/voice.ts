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
