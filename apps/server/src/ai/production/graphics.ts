import { z } from 'zod';
import type { Line } from './broll';

/** A graphic over footage: what it is, what it says and when, in seconds on the cut. */
export interface GraphicItem { kind: 'hook' | 'name' | 'point' | 'number' | 'cta'; text: string; atSec: number; durationSec: number }

const Raw = z.object({ graphics: z.array(z.unknown()) });
const RawItem = z.object({ kind: z.enum(['hook', 'name', 'point', 'number', 'cta']), text: z.string(), atSec: z.number().min(0), durationSec: z.number().positive() });
export const GRAPHICS_SHAPE = '{ "graphics": [{"kind": "hook" | "name" | "point" | "number" | "cta", "text": "…", "atSec": s, "durationSec": s}] }';

const MAX_CHARS = { hook: 48, name: 60, point: 42, number: 32, cta: 60 } as const;
const MAX_SEC = 6;
const GAP_SEC = 0.2;
/** The reading time QC asks of a title (qc.ts), and never a flash. */
const readSec = (text: string) => Math.max(1.4, 0.6 + text.length / 20);
/** Lower case, with every script's digits as 0-9 (a script's ten digits are consecutive code points). */
const flat = (s: string) => s.normalize('NFKC').toLowerCase().replace(/(?![0-9])\p{Nd}/gu, (d) => {
  let n = 0;
  while (n < 9 && /\p{Nd}/u.test(String.fromCodePoint(d.codePointAt(0)! - n - 1))) n++;
  return String(n);
});
const FIGURE = /\d+(?:[.,:]\d+)*/g;
const figure = (f: string) => f.replace(/,/g, '');
/** Phone numbers and the like, however they are spaced: the digits alone. */
const longNumbers = (s: string) => (s.match(/\d[\d\s-]{5,}\d/g) ?? []).map((n) => n.replace(/\D/g, '')).filter((n) => n.length >= 7);
/** Mail and web addresses and handles, without scheme, "www." or the punctuation around them. */
const addresses = (s: string) => s.split(/[\s,;()<>"']+/).map((w) => w.replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/^[^\p{L}\p{N}@]+|[^\p{L}\p{M}\p{N}]+$/gu, ''))
  .filter((w) => /@|[\p{L}\p{M}\d]\.\p{L}{2,}/u.test(w));

/** What `text` states that `facts` does not: a figure, a web or mail address or a handle; for a name strap, any word at all. */
export function inventedParts(text: string, facts: string, everyWord = false): string[] {
  const t = flat(text), have = flat(facts);
  const known = new Set(addresses(have).flatMap((a) => (a.includes('@') ? [a] : [a, a.split('/')[0]!])));
  const bad = addresses(t).filter((a) => !known.has(a));
  const phones = new Set(longNumbers(have));
  // An address is judged whole, and a phone number by its digits; neither again piece by piece.
  const rest = addresses(t).reduce((r, a) => r.replace(a, ' '), t).replace(/\d[\d\s-]{5,}\d/g, (n) => (phones.has(n.replace(/\D/g, '')) ? ' ' : n));
  const figures = new Set((have.match(FIGURE) ?? []).map(figure));
  bad.push(...(rest.match(FIGURE) ?? []).filter((f) => !figures.has(figure(f)) && !phones.has(f)));
  if (everyWord) {
    const words = new Set(have.match(/[\p{L}\p{M}]+/gu) ?? []);
    bad.push(...(rest.match(/[\p{L}\p{M}]+/gu) ?? []).filter((w) => !words.has(w)));
  }
  return bad;
}

/**
 * Claude's list made safe to lay on the film: only facts from the brief or the voice, in time order on one track,
 * inside the cut and up long enough to read. What cannot be kept is dropped, with the reason. Null: not a list at all.
 */
export function tidyGraphics(raw: unknown, cutSec: number, facts: string): { items: GraphicItem[]; dropped: string[] } | null {
  const parsed = Raw.safeParse(raw);
  if (!parsed.success) return null;
  const dropped: string[] = [];
  const wanted = parsed.data.graphics.slice(0, 60).flatMap((raw) => {
    const one = RawItem.safeParse(raw);
    if (!one.success) { dropped.push(`"${String((raw as { text?: unknown } | null)?.text ?? 'one item').slice(0, 60)}" (not a usable graphic)`); return []; }
    const g = { ...one.data, text: one.data.text.replace(/\s+/g, ' ').trim() };
    if (!g.text) return [];
    const invented = inventedParts(g.text, facts, g.kind === 'name');
    const why = invented.length ? `${invented.join(', ')} is not in your brief or the recording`
      : g.text.length > MAX_CHARS[g.kind] ? 'too long to read at a glance' : g.atSec >= cutSec ? 'after the end of the film' : null;
    if (why) dropped.push(`"${g.text.slice(0, 60)}" (${why})`);
    return why ? [] : [g];
  }).sort((x, y) => x.atSec - y.atSec);
  // The closing line starts early enough to be read, and the ones before it make room.
  const last = wanted.at(-1);
  if (last) last.atSec = Math.max(0, Math.min(last.atSec, cutSec - readSec(last.text)));
  wanted.sort((x, y) => x.atSec - y.atSec);
  const items: GraphicItem[] = [];
  let free = 0;
  // The latest the graphics before the closing line may end, for it to start within a second of its moment and still be read.
  const closing = last ? Math.min(last.atSec + 1, cutSec - readSec(last.text)) - GAP_SEC : cutSec;
  for (const [i, g] of wanted.entries()) {
    const need = readSec(g.text);
    const start = Math.max(free, g.atSec);
    const room = Math.min(g === last ? cutSec : closing, wanted[i + 1] ? Math.max(wanted[i + 1]!.atSec - GAP_SEC, start + need) : cutSec) - start;
    if (room < need - 1e-6 || start - g.atSec > 1) { dropped.push(`"${g.text}" (no room to read it)`); continue; }
    const durationSec = Math.min(room, MAX_SEC, Math.max(need, g.durationSec));
    items.push({ kind: g.kind, text: g.text, atSec: start, durationSec });
    free = start + durationSec + GAP_SEC;
  }
  return { items, dropped };
}

export function graphicsPrompt(o: { brief: string; lines: Line[]; cutSec: number; feedback: string[]; previous: unknown }): string {
  return [
    'You are the motion graphics director at a digital marketing agency. Plan the on-screen text for a client\'s filmed video, so it reads as a finished, professional piece.',
    '', o.brief, '',
    `The cut is ${o.cutSec.toFixed(1)} s long. Spoken lines, in seconds on the cut:`,
    o.lines.map((l) => `[${l.start.toFixed(1)}-${l.end.toFixed(1)}] ${l.text}`).join('\n') || '(nothing is said)',
    '', 'Kinds:',
    `- hook: one, in the first 3 seconds. The promise or tension that stops the scroll, at most ${MAX_CHARS.hook} characters.`,
    '- name: the speaker or the product, as "Name, role". Only when the brief or the voice gives it; put it where they first speak or it first appears.',
    `- point: a key idea in 2 to 5 words, on the moment it is said (at most ${MAX_CHARS.point} characters). Sharpen the line, do not repeat it: captions already show every word.`,
    '- number: a price, a date, a result or a count, on the moment it is said.',
    '- cta: one, at the end: what to do next, with the contact, link or offer from the brief.',
    '', 'Rules:',
    '- Use the details in the brief. Everything under "Must include" that the voice does not say belongs on screen.',
    '- State only what the brief or the voice says. Never invent a name, figure, price, date, address, claim or offer. Copy names, figures and addresses exactly as written there, in the same script; never spell a figure out. Leave a kind out when nothing supports it.',
    '- One graphic at a time, 0.2 s apart. Each stays up 0.6 s plus 1 s for every 20 characters, at least 1.4 s, at most 6 s.',
    '- Roughly one graphic every 4 to 7 seconds; leave emotional moments clear. Write in the language of the voice, or of the brief when nothing is said.',
    ...(o.feedback.length ? ['', `Earlier plan: ${JSON.stringify(o.previous ?? [])}`, `Change requests, oldest first; follow all of them:\n${o.feedback.map((f) => `- ${f}`).join('\n')}`] : []),
    '', `Reply with ONLY a JSON object, no markdown fences: ${GRAPHICS_SHAPE}`,
  ].join('\n');
}
