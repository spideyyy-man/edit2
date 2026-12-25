import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { Config } from '../../config';
import { extractJsonObject, rethrowIfLimit, type ClaudeController } from '../../claude/controller';
import { classify, ffmpeg, probe, SAFE_INPUT } from '../../media/ffmpeg';
import { downloadStock, isAllowedLicence, safeStockFetch, type StockCandidate, type StockProvider } from '../../providers/stock';
import { proposeBroll, type BrollCandidate } from '../../editing';
import { loadCraftPacks } from '../craft';
import { stillToMotion } from '../shotDirector';

/**
 * Real B-roll: cutaways planned on the spoken lines, searched as TEXT only (uploaded media never
 * leaves the machine) on licence-clean stock, picked against the line, fitted to the frame at the
 * exact length, and ingested with provenance so they show in Sources & rights.
 */

export interface Cutaway { atSec: number; durationSec: number; line: string; query: string }
export interface BrollItem {
  assetId: string; atSec: number; durationSec: number; provider: string; licence: string; sourceUrl: string; author?: string; title?: string;
  /** What it was chosen for, so the one cutaway can be searched again. */
  line?: string; query?: string;
}
export interface BrollDeps {
  cfg: Config; ctl: ClaudeController | null; providers: StockProvider[];
  frame: { width: number; height: number; fps: number }; dir: string; signal: AbortSignal;
  /** The model that picks among candidates; the controller's default when absent. */
  model?: string;
  /** Source pages already turned down, so a new search does not bring them back. */
  exclude?: string[];
}
export interface FoundClip { file: string; candidate: StockCandidate }

const STOP = new Set(('this that with from into over under about after before their there these those then than them they were been being have '
  + 'every while where which what when your yours ours just like very more most some such only also even ever much many each what will would '
  + 'could should shall cannot never always here because through again still back down make made does done doing').split(' '));

const words = (text: string) => (text.toLowerCase().match(/[a-z][a-z'-]{3,}/g) ?? []).filter((w) => !STOP.has(w));

/** A stock search query from a spoken line: its first three content words (a cheap stand-in for nouns). */
export function queryFrom(text: string): string {
  return [...new Set(words(text))].slice(0, 3).join(' ');
}

/** At most one cutaway per `everySec`, each up to `lenSec` long, starting on a line; never overlapping. */
export function planCutaways(segments: { start: number; end: number; text: string }[], o: { everySec: number; lenSec: number } = { everySec: 7, lenSec: 2.5 }): Cutaway[] {
  const out: Cutaway[] = [];
  let next = 0;
  for (const s of [...segments].sort((a, b) => a.start - b.start)) {
    const query = queryFrom(s.text);
    if (!query || s.start < next) continue;
    const durationSec = Math.min(o.lenSec, Math.max(0.5, s.end - s.start));
    out.push({ atSec: s.start, durationSec, line: s.text, query });
    next = s.start + Math.max(o.everySec, durationSec);
  }
  return out;
}

/** Asked-for cutaways as the cut can take them: in order, inside the film, 0.5 to 6 s long, never overlapping. */
export function tidyCutaways<T extends { atSec: number; durationSec: number }>(list: T[], cutSec: number): T[] {
  const out: T[] = [];
  let free = 0;
  for (const c of [...list].sort((a, b) => a.atSec - b.atSec)) {
    const durationSec = Math.min(6, Math.max(0.5, c.durationSec), cutSec - c.atSec);
    if (c.atSec < free || durationSec < 0.5) continue;
    out.push({ ...c, durationSec });
    free = c.atSec + durationSec;
  }
  return out;
}

export type Line = { start: number; end: number; text: string };

/** The spoken lines in timeline time: each cut range, in order and possibly on different clips, maps its clip's source-time transcript onto the cut. */
export function linesOnCut(transcripts: Map<string, Line[]>, cut: { assetId: string; start: number; end: number }[]): Line[] {
  const out: Line[] = [];
  let offset = 0;
  for (const k of cut) {
    for (const s of transcripts.get(k.assetId) ?? []) {
      if (s.end <= k.start || s.start >= k.end) continue;
      out.push({ start: offset + Math.max(s.start, k.start) - k.start, end: offset + Math.min(s.end, k.end) - k.start, text: s.text });
    }
    offset += k.end - k.start;
  }
  return out;
}

export interface OwnBroll extends BrollCandidate { kind: 'image' | 'video' }

/**
 * The person's own B-roll on the cut. A clip goes on the line its name, description, tags or shot description match
 * best (proposeBroll), without overlapping the last one. When no words match, the clips fill the planned cutaway slots
 * in upload order, each once; with no spoken lines, those slots are spaced every 7 s through the cut.
 */
export function placeOwnBroll(lines: Line[], own: OwnBroll[], cutSec: number): { assetId: string; atSec: number; durationSec: number }[] {
  const len = (c: OwnBroll, want: number) => Math.min(Math.max(1.5, Math.min(4, want)), c.kind === 'video' && c.duration > 0 ? c.duration : 4);
  const byId = new Map(own.map((c) => [c.id, c]));
  const out: { assetId: string; atSec: number; durationSec: number }[] = [];
  let free = 0;
  for (const p of proposeBroll(lines, own, Math.max(8, Math.ceil(cutSec / 7)))) {
    const c = byId.get(p.ranked[0]!.assetId)!;
    if (p.moment.start < free) continue;
    const durationSec = len(c, p.moment.end - p.moment.start);
    out.push({ assetId: c.id, atSec: p.moment.start, durationSec });
    free = p.moment.start + durationSec + 1;
  }
  if (out.length) return out;
  const slots: number[] = [];
  if (lines.length) slots.push(...planCutaways(lines).map((c) => c.atSec));
  else for (let t = 2; t + 2 <= cutSec; t += 7) slots.push(t);
  return own.slice(0, slots.length).map((c, i) => ({ assetId: c.id, atSec: slots[i]!, durationSec: len(c, 2.5) }));
}

/**
 * Which candidate shows the line: Claude reads the downloaded thumbnails (thumb-<i>.jpg in `dir`) and
 * replies {"pick": n | null}. Without Claude (or if it fails), the first title sharing a word with the line.
 */
export async function pickCandidate(ctl: ClaudeController | null, line: string, cands: StockCandidate[], dir: string, signal?: AbortSignal, model?: string): Promise<number | null> {
  if (!cands.length) return null;
  if (ctl) {
    const thumb = (i: number) => path.join(dir, `thumb-${i}.jpg`);
    const prompt = [
      'You are picking a B-roll cutaway for a video edit. The line spoken over it:',
      `"${line}"`, '',
      'Candidates (read each thumbnail file before deciding):',
      ...cands.map((c, i) => `${i}. ${c.title ?? '(untitled)'} [${c.provider}]${fs.existsSync(thumb(i)) ? ` thumbnail: ${thumb(i)}` : ' (no thumbnail)'}`), '',
      loadCraftPacks().find((p) => p.id === 'broll')?.body ?? '', '',
      'Pick the one that literally shows what the line is about. If none does, pick null; a wrong cutaway is worse than none.',
      'Reply with ONLY JSON: {"pick": <index> | null}',
    ].join('\n');
    const r = await ctl.run(prompt, { allowReadFiles: true, cwd: dir, timeoutMs: 120_000, signal, model }).catch((e) => { rethrowIfLimit(e); return null; });
    const j = r?.ok ? (extractJsonObject(r.text) as { pick?: unknown } | null) : null;
    if (j && 'pick' in j) return Number.isInteger(j.pick) && (j.pick as number) >= 0 && (j.pick as number) < cands.length ? (j.pick as number) : null;
  }
  const lw = new Set(words(line));
  const i = cands.findIndex((c) => words(c.title ?? '').some((w) => lw.has(w)));
  return i >= 0 ? i : null;
}

/** Fits a stock file to the frame at exactly `durationSec`: video trims its middle (looping a short clip); an image gets a camera move. */
export async function fitClip(cfg: Config, file: string, kind: 'image' | 'video', o: { width: number; height: number; durationSec: number; fps: number }, out: string, signal?: AbortSignal): Promise<void> {
  if (kind === 'image') return stillToMotion(cfg, file, out, o, signal);
  const src = classify(await probe(cfg, file, signal)).duration || 0;
  const start = Math.max(0, (src - o.durationSec) / 2);
  await ffmpeg(cfg, [...SAFE_INPUT, '-stream_loop', '-1', '-ss', start.toFixed(3), '-i', file, '-t', o.durationSec.toFixed(3), '-an',
    '-vf', `scale=${o.width}:${o.height}:force_original_aspect_ratio=increase,crop=${o.width}:${o.height},fps=${o.fps},setsar=1`,
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p', out], { timeoutMs: 180_000, signal });
}

/**
 * Searches video then images, picks against the line and downloads the pick into `dir`. `o.use` runs on the download
 * inside the same try, so a file it rejects falls through to the next kind; `o.misses` collects why nothing was found.
 */
export async function findMedia(d: BrollDeps, query: string, line: string, dir: string,
  o: { misses?: string[]; use?: (file: string, kind: 'image' | 'video') => Promise<void> } = {}): Promise<{ file: string; candidate: StockCandidate; kind: 'image' | 'video' } | null> {
  const misses = o.misses ?? [];
  for (const kind of ['video', 'image'] as const) {
    const cands: StockCandidate[] = [];
    for (const p of d.providers.filter((x) => x.kinds.includes(kind))) {
      try {
        cands.push(...(await p.search(query, kind, d.signal, 4)).filter((c) => isAllowedLicence(c.license) && !d.exclude?.includes(c.sourceUrl)));
      } catch (e) {
        if (d.signal.aborted) throw e;
        misses.push(`${p.name}: ${(e as Error).message}`);
      }
    }
    if (!cands.length) continue;
    const sub = path.join(dir, `pick-${crypto.randomBytes(4).toString('hex')}`);
    await fsp.mkdir(sub, { recursive: true });
    await Promise.all(cands.map(async (c, i) => {
      if (!c.thumbUrl) return;
      try {
        const res = await safeStockFetch(d.cfg, c.thumbUrl, d.signal);
        await fsp.writeFile(path.join(sub, `thumb-${i}.jpg`), Buffer.from(await res.arrayBuffer()));
      } catch { /* a missing thumbnail only weakens the pick; the prompt says which are missing */ }
    }));
    const n = await pickCandidate(d.ctl, line, cands, sub, d.signal, d.model);
    if (n == null) { misses.push(`no candidate matched "${line.slice(0, 60)}" among ${cands.length} ${kind} result(s)`); continue; }
    const c = cands[n]!;
    try {
      const file = await downloadStock(d.cfg, c.downloadUrl, sub, d.signal);
      await o.use?.(file, kind);
      return { file, candidate: c, kind };
    } catch (e) {
      if (d.signal.aborted) throw e;
      misses.push(`${c.provider} clip could not be used: ${(e as Error).message}`);
    }
  }
  return null;
}

/** Finds a clip (see findMedia) and fits it to the frame at `durationSec` into `out`. */
export async function findClip(d: BrollDeps, query: string, line: string, durationSec: number, out: string): Promise<{ clip: FoundClip | null; reason: string }> {
  const misses: string[] = [];
  const found = await findMedia(d, query, line, d.dir, { misses, use: (file, kind) => fitClip(d.cfg, file, kind, { ...d.frame, durationSec }, out, d.signal) });
  return found ? { clip: { file: out, candidate: found.candidate }, reason: '' } : { clip: null, reason: misses.join('; ') || 'no stock source returned a result' };
}

/** Finds and ingests a clip for every cutaway; the ones with nothing usable are reported, not faked. */
export async function sourceCutaways(d: BrollDeps, cuts: Cutaway[], ingest: (file: string, name: string) => Promise<string>): Promise<{ items: BrollItem[]; misses: string[] }> {
  const items: BrollItem[] = [];
  const misses: string[] = [];
  await fsp.mkdir(d.dir, { recursive: true });
  for (const [i, c] of cuts.entries()) {
    const out = path.join(d.dir, `cutaway-${i}-${crypto.randomBytes(3).toString('hex')}.mp4`);
    const r = await findClip(d, c.query, c.line, c.durationSec, out);
    if (!r.clip) { misses.push(`${c.atSec.toFixed(1)} s: ${r.reason}`); continue; }
    const k = r.clip.candidate;
    const assetId = await ingest(out, `B-roll ${i + 1} — ${k.title ?? k.provider}`.slice(0, 120));
    items.push({ assetId, atSec: c.atSec, durationSec: c.durationSec, line: c.line, query: c.query, provider: k.provider, licence: k.license, sourceUrl: k.sourceUrl, ...(k.author ? { author: k.author } : {}), ...(k.title ? { title: k.title } : {}) });
  }
  return { items, misses };
}
