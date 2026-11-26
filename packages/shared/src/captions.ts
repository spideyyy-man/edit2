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

/** Groups timed words into caption cues. Breaks on length, duration, pauses and sentence ends. */
export function segmentWords(words: Word[], opts: SegmentOptions = DEFAULT_SEGMENT): Cue[] {
  const cues: Cue[] = [];
  let cur: Word[] = [];
  const flush = () => {
    if (!cur.length) return;
    cues.push({ start: cur[0]!.start, end: cur[cur.length - 1]!.end, text: cur.map((w) => w.text.trim()).join(' '), words: cur });
    cur = [];
  };
  for (const w of words) {
    if (!w.text.trim()) continue;
    if (cur.length) {
      const first = cur[0]!;
      const last = cur[cur.length - 1]!;
      const text = cur.map((x) => x.text.trim()).join(' ');
      if (
        text.length + 1 + w.text.trim().length > opts.maxChars ||
        w.end - first.start > opts.maxDuration ||
        w.start - last.end > opts.maxGap ||
        /[.!?]$/.test(last.text.trim())
      )
        flush();
    }
    cur.push(w);
  }
  flush();
  return cues;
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
