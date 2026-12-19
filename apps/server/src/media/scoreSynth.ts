import fsp from 'node:fs/promises';
import type { Config } from '../config';
import { ffmpeg, SAFE_INPUT } from './ffmpeg';

/**
 * An offline, keyless score synthesiser for generated videos. Not a music model: a small additive
 * synth that plays a chord progression in a chosen key, mode and tempo with a few timbres (pad, bass,
 * plucked arpeggio, strings, soft pulse), following an energy curve so the music builds and settles
 * with the edit. Deterministic. The result is labelled as synthesised wherever it is used.
 */

export const SCORE_INSTRUMENTS = ['pad', 'bass', 'pluck', 'strings', 'pulse'] as const;
export type ScoreInstrument = (typeof SCORE_INSTRUMENTS)[number];

export interface ScoreSpec {
  tempo: number;               // BPM
  key: string;                 // C, C#, Db ... B
  mode: 'major' | 'minor' | 'dorian' | 'lydian';
  progression: string[];       // roman numerals, e.g. ['i','VI','III','VII'] — one chord per bar
  instruments: ScoreInstrument[];
  /** Energy 0..1 at points in time (seconds); linearly interpolated. */
  energy: { at: number; level: number }[];
}

const NOTE: Record<string, number> = { C: 0, 'C#': 1, Db: 1, D: 2, 'D#': 3, Eb: 3, E: 4, F: 5, 'F#': 6, Gb: 6, G: 7, 'G#': 8, Ab: 8, A: 9, 'A#': 10, Bb: 10, B: 11 };
const MODES: Record<ScoreSpec['mode'], number[]> = {
  major: [0, 2, 4, 5, 7, 9, 11], minor: [0, 2, 3, 5, 7, 8, 10], dorian: [0, 2, 3, 5, 7, 9, 10], lydian: [0, 2, 4, 6, 7, 9, 11],
};
const ROMAN = ['i', 'ii', 'iii', 'iv', 'v', 'vi', 'vii'];

/** Chord tones (semitones from the key's tonic) for a roman numeral: a diatonic triad on that degree. */
export function chordTones(numeral: string, mode: ScoreSpec['mode']): number[] {
  const deg = ROMAN.indexOf(numeral.replace(/[^ivIV]/g, '').toLowerCase());
  const d = deg < 0 ? 0 : deg;
  const scale = MODES[mode];
  const at = (k: number) => scale[(d + k) % 7]! + 12 * Math.floor((d + k) / 7);
  return [at(0), at(2), at(4)];
}

const midiHz = (m: number) => 440 * Math.pow(2, (m - 69) / 12);

function energyAt(spec: ScoreSpec, t: number): number {
  const pts = spec.energy.length ? spec.energy : [{ at: 0, level: 0.5 }];
  if (t <= pts[0]!.at) return pts[0]!.level;
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1]!, b = pts[i]!;
    if (t <= b.at) return a.level + (b.level - a.level) * ((t - a.at) / Math.max(1e-6, b.at - a.at));
  }
  return pts[pts.length - 1]!.level;
}

/** Renders `seconds` of score as 48 kHz stereo float samples. */
export function synthScore(spec: ScoreSpec, seconds: number, rate = 48_000): [Float32Array, Float32Array] {
  const n = Math.round(seconds * rate);
  const L = new Float32Array(n), R = new Float32Array(n);
  const beat = 60 / Math.max(40, Math.min(160, spec.tempo));
  const bar = beat * 4;
  const tonic = 48 + (NOTE[spec.key] ?? 9); // octave-3 tonic
  const has = (i: ScoreInstrument) => spec.instruments.includes(i);
  const bars = Math.ceil(seconds / bar);
  const add = (buf: Float32Array, i: number, v: number) => { if (i >= 0 && i < n) buf[i]! += v; };

  for (let b = 0; b < bars; b++) {
    const t0 = b * bar;
    const tones = chordTones(spec.progression[b % Math.max(1, spec.progression.length)] ?? 'i', spec.mode);
    const e = energyAt(spec, t0 + bar / 2);
    const s0 = Math.round(t0 * rate), s1 = Math.min(n, Math.round((t0 + bar) * rate) + Math.round(1.5 * rate));
    // Pad / strings: sustained chord with slow attack, overlapping into the next bar (legato).
    if (has('pad') || has('strings')) {
      for (const [k, semi] of tones.entries()) {
        const f = midiHz(tonic + semi + 12);
        for (let i = s0; i < s1; i++) {
          const t = (i - s0) / rate;
          const env = Math.min(1, t / 1.2) * Math.min(1, Math.max(0, (bar + 1.5 - t) / 1.5));
          let v = 0;
          if (has('pad')) v += (Math.sin(2 * Math.PI * f * t) + 0.35 * Math.sin(2 * Math.PI * f * 2.003 * t) + 0.5 * Math.sin(2 * Math.PI * f * 0.997 * t)) * 0.05;
          if (has('strings') && e > 0.45) {
            const vib = 1 + 0.004 * Math.sin(2 * Math.PI * 5.2 * t);
            v += (Math.sin(2 * Math.PI * f * 2 * vib * t) + 0.4 * Math.sin(2 * Math.PI * f * 4 * vib * t)) * 0.04 * Math.min(1, (e - 0.45) * 3);
          }
          v *= env * (0.55 + 0.45 * e);
          add(L, i, v * (k === 0 ? 1 : k === 1 ? 0.7 : 1.15)); add(R, i, v * (k === 0 ? 1 : k === 1 ? 1.15 : 0.7));
        }
      }
    }
    // Bass: chord root an octave down, on the bar, with a soft decay.
    if (has('bass')) {
      const f = midiHz(tonic + tones[0]! - 12);
      const end = Math.min(n, s0 + Math.round(bar * rate));
      for (let i = s0; i < end; i++) {
        const t = (i - s0) / rate;
        const v = (Math.sin(2 * Math.PI * f * t) + 0.25 * Math.sin(4 * Math.PI * f * t)) * 0.16 * Math.min(1, t / 0.02) * Math.exp(-t / (bar * 0.6)) * (0.5 + 0.5 * e);
        add(L, i, v); add(R, i, v);
      }
    }
    // Plucked arpeggio: eighth notes up the chord; density follows energy.
    if (has('pluck')) {
      const steps = e > 0.55 ? 8 : 4;
      for (let k = 0; k < steps; k++) {
        const semi = tones[k % 3]! + 12 * (1 + Math.floor(k / 3) % 2);
        const f = midiHz(tonic + semi + 12);
        const st = Math.round((t0 + (k * bar) / steps) * rate);
        const len = Math.round(1.2 * rate);
        const pan = 0.5 + 0.35 * Math.sin(k * 1.7);
        for (let i = st; i < Math.min(n, st + len); i++) {
          const t = (i - st) / rate;
          const v = (Math.sin(2 * Math.PI * f * t) + 0.3 * Math.sin(4 * Math.PI * f * t) * Math.exp(-t / 0.08)) * 0.07 * Math.min(1, t / 0.004) * Math.exp(-t / 0.35) * (0.4 + 0.6 * e);
          add(L, i, v * (1 - pan) * 2); add(R, i, v * pan * 2);
        }
      }
    }
    // Soft pulse on each beat when the energy is up.
    if (has('pulse') && e > 0.55) {
      for (let k = 0; k < 4; k++) {
        const st = Math.round((t0 + k * beat) * rate);
        for (let i = st; i < Math.min(n, st + Math.round(0.3 * rate)); i++) {
          const t = (i - st) / rate;
          const f = 45 + 75 * Math.exp(-t / 0.03);
          const v = Math.sin(2 * Math.PI * f * t) * 0.22 * Math.exp(-t / 0.09) * Math.min(1, (e - 0.55) * 3);
          add(L, i, v); add(R, i, v);
        }
      }
    }
  }
  // Master fades and peak normalisation to -3 dBFS.
  let peak = 0;
  for (let i = 0; i < n; i++) {
    const t = i / rate;
    const g = Math.min(1, t / 1.5) * Math.min(1, Math.max(0, (seconds - t) / 2.5));
    L[i]! *= g; R[i]! *= g;
    peak = Math.max(peak, Math.abs(L[i]!), Math.abs(R[i]!));
  }
  const norm = peak > 0 ? 0.707 / peak : 1;
  for (let i = 0; i < n; i++) { L[i]! *= norm; R[i]! *= norm; }
  return [L, R];
}

function wav(L: Float32Array, R: Float32Array, rate: number): Buffer {
  const n = L.length, buf = Buffer.alloc(44 + n * 4);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + n * 4, 4); buf.write('WAVEfmt ', 8);
  buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(2, 22); buf.writeUInt32LE(rate, 24);
  buf.writeUInt32LE(rate * 4, 28); buf.writeUInt16LE(4, 32); buf.writeUInt16LE(16, 34); buf.write('data', 36); buf.writeUInt32LE(n * 4, 40);
  for (let i = 0; i < n; i++) {
    buf.writeInt16LE(Math.round(Math.max(-1, Math.min(1, L[i]!)) * 32767), 44 + i * 4);
    buf.writeInt16LE(Math.round(Math.max(-1, Math.min(1, R[i]!)) * 32767), 46 + i * 4);
  }
  return buf;
}

/** Writes the score to `outPath` (AAC) with a light room reverb. */
export async function renderScore(cfg: Config, spec: ScoreSpec, seconds: number, outPath: string, signal?: AbortSignal): Promise<void> {
  const rate = 48_000;
  const [L, R] = synthScore(spec, seconds, rate);
  const tmp = `${outPath}.wav`;
  await fsp.writeFile(tmp, wav(L, R, rate));
  try {
    await ffmpeg(cfg, [...SAFE_INPUT, '-i', tmp, '-af', 'aecho=0.8:0.6:60|110|170:0.25|0.18|0.12,lowpass=f=9000', '-c:a', 'aac', '-b:a', '192k', outPath], { signal, timeoutMs: 120_000 });
  } finally {
    await fsp.rm(tmp, { force: true }).catch(() => {});
  }
}

/** Normalises a model-written score spec; anything missing gets a calm, neutral default. */
const TAKES = {
  bright: [['I', 'V', 'vi', 'IV'], ['vi', 'IV', 'I', 'V'], ['I', 'vi', 'IV', 'V'], ['IV', 'I', 'V', 'vi']],
  dark: [['i', 'VI', 'III', 'VII'], ['i', 'iv', 'VI', 'v'], ['VI', 'VII', 'i', 'i'], ['i', 'III', 'VII', 'iv']],
  instruments: [['pad', 'bass', 'pluck'], ['strings', 'bass', 'pulse'], ['pad', 'pluck'], ['strings', 'pad', 'bass'], ['pluck', 'pulse', 'bass']] as ScoreInstrument[][],
  tempo: [0, 8, -8],
};

/** Another take of the same score: same key, mood and energy; other chords, instruments and pace. Take 0 is the score itself. */
export function varyScore(spec: ScoreSpec, take: number): ScoreSpec {
  if (take <= 0) return spec;
  const chords = spec.mode === 'major' || spec.mode === 'lydian' ? TAKES.bright : TAKES.dark;
  return {
    ...spec, progression: chords[take % chords.length]!, instruments: TAKES.instruments[take % TAKES.instruments.length]!,
    tempo: Math.max(50, Math.min(140, spec.tempo + TAKES.tempo[take % TAKES.tempo.length]!)),
  };
}

export function sanitizeScore(raw: any, totalSec: number): ScoreSpec {
  const key = Object.keys(NOTE).includes(String(raw?.key)) ? String(raw.key) : 'A';
  const mode = (['major', 'minor', 'dorian', 'lydian'] as const).includes(raw?.mode) ? raw.mode : 'minor';
  const prog = Array.isArray(raw?.progression) ? raw.progression.map(String).filter((p: string) => ROMAN.includes(p.replace(/[^ivIV]/g, '').toLowerCase())).slice(0, 8) : [];
  const inst = Array.isArray(raw?.instruments) ? raw.instruments.filter((x: string) => (SCORE_INSTRUMENTS as readonly string[]).includes(x)) : [];
  const energy = Array.isArray(raw?.energy) ? raw.energy.map((p: any) => ({ at: Math.max(0, Number(p?.at) || 0), level: Math.max(0, Math.min(1, Number(p?.level) || 0)) })).sort((a: any, b: any) => a.at - b.at) : [];
  return {
    tempo: Math.max(50, Math.min(140, Number(raw?.tempo) || 72)), key, mode,
    progression: prog.length ? prog : mode === 'major' ? ['I', 'V', 'vi', 'IV'] : ['i', 'VI', 'III', 'VII'],
    instruments: inst.length ? inst : ['pad', 'bass', 'pluck'],
    energy: energy.length ? energy : [{ at: 0, level: 0.3 }, { at: totalSec * 0.6, level: 0.7 }, { at: totalSec, level: 0.35 }],
  };
}
