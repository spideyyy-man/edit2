import { formatClock } from './time';

export interface Word {
  text: string;
  /** seconds */
  start: number;
  end: number;
}

export interface Cue {
  start: number; // seconds
  end: number;
  text: string;
  words?: Word[];
}

export interface SegmentOptions {
  maxChars: number;
  maxDuration: number; // seconds
  maxGap: number; // seconds of silence that forces a break
}

export const DEFAULT_SEGMENT: SegmentOptions = { maxChars: 42, maxDuration: 5, maxGap: 0.6 };

/** The last word of a sentence, in Latin, Indic, Arabic and CJK punctuation, with any closing quote or bracket. */
export const SENTENCE_END = /[.!?\u2026\u0964\u0965\u06d4\u061f\u3002\uff01\uff1f]["'\u201d\u2019\u00bb)\]]*$/;

/** Groups timed words into caption cues. Breaks on length, duration, pauses and sentence ends; a sentence's last cue is never a leftover word when the cue before can share. */
export function segmentWords(words: Word[], opts: SegmentOptions = DEFAULT_SEGMENT): Cue[] {
  const groups: Word[][] = [];
  let cur: Word[] = [];
  let split = false; // the cue before this one is the same sentence, cut only for its length
  const chars = (ws: Word[]) => ws.reduce((n, w) => n + w.text.trim().length + 1, -1);
  const flush = (forLength = false) => {
    if (!cur.length) return;
    const prev = groups.at(-1);
    while (split && !forLength && prev && prev.length > 1) {
      const more = [prev.at(-1)!, ...cur];
      if (chars(more) > opts.maxChars || chars(more) > chars(prev.slice(0, -1)) || more.at(-1)!.end - more[0]!.start > opts.maxDuration) break;
      prev.pop();
      cur = more;
    }
    groups.push(cur);
    split = forLength;
    cur = [];
  };
  for (const w of words) {
    if (!w.text.trim()) continue;
    if (cur.length) {
      const last = cur[cur.length - 1]!;
      if (w.start - last.end > opts.maxGap || SENTENCE_END.test(last.text.trim())) flush();
      else if (chars([...cur, w]) > opts.maxChars || w.end - cur[0]!.start > opts.maxDuration) flush(true);
    }
    cur.push(w);
  }
  flush();
  return groups.map((g) => ({ start: g[0]!.start, end: g.at(-1)!.end, text: g.map((w) => w.text.trim()).join(' '), words: g }));
}

/** Splits a plain sentence-level cue into length-limited cues, distributing time by character count. */
export function splitLongCue(cue: Cue, maxChars = DEFAULT_SEGMENT.maxChars): Cue[] {
  const words = cue.text.split(/\s+/).filter(Boolean);
  if (cue.text.length <= maxChars || words.length < 2) return [cue];
  const total = cue.text.replace(/\s+/g, '').length || 1;
  const span = cue.end - cue.start;
  let t = cue.start;
  const timed: Word[] = words.map((w) => {
    const d = (w.length / total) * span;
    const out = { text: w, start: t, end: t + d };
    t += d;
    return out;
  });
  return segmentWords(timed, { maxChars, maxDuration: Infinity, maxGap: Infinity }).map(({ words: _w, ...c }) => c);
}

export function toSrt(cues: Cue[]): string {
  return cues
    .map((c, i) => `${i + 1}\n${formatClock(c.start, ',')} --> ${formatClock(c.end, ',')}\n${c.text}\n`)
    .join('\n');
}

export function toVtt(cues: Cue[]): string {
  return 'WEBVTT\n\n' + cues.map((c) => `${formatClock(c.start, '.')} --> ${formatClock(c.end, '.')}\n${c.text}\n`).join('\n');
}

const CLOCK = /(?:(\d+):)?(\d{1,2}):(\d{2})[.,](\d{1,3})/;
function clockToSeconds(s: string): number | null {
  const m = CLOCK.exec(s);
  if (!m) return null;
  return Number(m[1] ?? 0) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number(m[4]!.padEnd(3, '0')) / 1000;
}

/** Parses SRT or WebVTT. Ignores cue settings, styling blocks and NOTE blocks. Throws on no cues. */
export function parseSubtitles(input: string): Cue[] {
  const text = input.replace(/^﻿/, '').replace(/\r\n?/g, '\n');
  const cues: Cue[] = [];
  for (const block of text.split(/\n{2,}/)) {
    const lines = block.split('\n').filter((l) => l.length);
    const idx = lines.findIndex((l) => l.includes('-->'));
    if (idx < 0) continue;
    const [a, b] = lines[idx]!.split('-->');
    const start = clockToSeconds(a ?? '');
    const end = clockToSeconds(b ?? '');
    if (start === null || end === null || end <= start) continue;
    const body = lines
      .slice(idx + 1)
      .join('\n')
      .replace(/<[^>]+>/g, '')
      .trim();
    if (body) cues.push({ start, end, text: body });
  }
  if (!cues.length) throw new Error('No valid subtitle cues found');
  return cues.sort((x, y) => x.start - y.start);
}
