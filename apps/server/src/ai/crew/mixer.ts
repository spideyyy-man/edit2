import fs from 'node:fs';
import path from 'node:path';
import type { Config } from '../../config';
import { ffmpeg, filterScriptArgs, measureLoudnessR128, SAFE_INPUT } from '../../media/ffmpeg';
import type { FilmTimeline } from './timeline';

/**
 * The mixer (film-crew spec §6), deterministic: voice, score and effects become three 48 kHz stereo stems and a
 * reference mix. The stems carry no overall gain (the editable timeline sets it); the sound rows' own `gainDb` and `pan`
 * are in the effects stem. The voice is compressed, the score is ducked under the voice (baked in), and the reference
 * mix is the three stems at the returned gains, `loudnorm`ed in two passes. Export's loudness master finishes the sound later.
 */

export interface SoundRow {
  id: string; layer: 'ambience' | 'foley' | 'music' | 'silence'; t: number; dur: number;
  source: 'synth' | 'found' | 'score' | 'none'; synth?: string; query?: string; gainDb: number; pan: number; link?: 'J' | 'L'; file?: string;
}
export interface SoundTable { rows: SoundRow[] }
export interface Gains { voice: number; music: number; sfx: number }
export interface Mix {
  stems: { voice: string; music: string; sfx: string };
  reference: string;
  measures: { lufs: number; truePeak: number; voiceOverMusicDb: number };
  /** In dB, as the reference mix used them; the timeline's clips use the same. */
  gains: Gains;
}

export const SFX_DIR = 'audio/sfx';
export const BAND = { min: 7, max: 13 }; // dB the voice must sit over the music
const TARGET = { lufs: -14, truePeak: -1 };
/** loudnorm limits at 192 kHz and its peak lands a little over after resampling to 48 kHz and 16 bit, so it aims lower than the -1 dBTP the mix must measure. */
const TP_MARGIN = 0.5;
const VOICE_OVER_MUSIC_DB = 10;
/** The music gain is a fader, not a repair: past these the stems are too far apart and the mix fails the band instead. */
const MUSIC_GAIN = { min: -30, max: 6 };
const FADE_OUT = 0.05; // s, so an effect cut at its row's end does not click

/** What is wrong with a reference mix's measures against -14 LUFS (within 1) and -1 dBTP (no higher), or null. */
export function referenceMiss(lufs: number, truePeak: number): string | null {
  if (Math.abs(lufs - TARGET.lufs) > 1) return `The reference mix measures ${r1(lufs)} LUFS; it must be within 1 of ${TARGET.lufs}.`;
  if (truePeak > TARGET.truePeak) return `The reference mix peaks at ${r1(truePeak)} dBTP; it must not exceed ${TARGET.truePeak}.`;
  return null;
}

/** The file of a synth or found row: `audio/sfx/<id>.<ext>` (the extension of a found file is its own). `credits.txt` is never one. */
export function sfxFile(film: string, id: string): string | null {
  const dir = path.join(film, SFX_DIR);
  const name = fs.existsSync(dir) ? fs.readdirSync(dir).find((f) => f !== 'credits.txt' && path.parse(f).name === id) : undefined;
  return name ? `${SFX_DIR}/${name}` : null;
}

const fin = (v: unknown, what: string): number => {
  if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error(`${what} is not a number.`);
  return v;
};
const r1 = (n: number) => Math.round(n * 10) / 10;

/** Runs one filter graph (its output labelled `[o]`) over `inputs`, from a script file so a long graph cannot overrun the command line. */
async function render(cfg: Config, tmp: string, inputs: string[], graph: string, out: string[], signal?: AbortSignal) {
  const script = path.join(tmp, `graph-${fs.readdirSync(tmp).length}.txt`);
  await fs.promises.writeFile(script, graph);
  return ffmpeg(cfg, [...inputs.flatMap((f) => [...SAFE_INPUT, '-i', f]), ...await filterScriptArgs(cfg, script), '-map', '[o]', ...out], { timeoutMs: cfg.jobTimeoutMs, signal });
}
const stemOut = (file: string) => ['-ar', '48000', '-ac', '2', '-c:a', 'pcm_s16le', file];
const STEREO = 'aformat=sample_rates=48000:channel_layouts=stereo';

/** Each input's `filters` (ending in its placement), summed and padded or cut to `dur` seconds, then `tail`; silence when there are none. */
const graph = (filters: string[], dur: number, tail = '') => (filters.length
  ? [...filters.map((f, i) => `[${i}:a]${f}[a${i}]`), `${filters.map((_, i) => `[a${i}]`).join('')}amix=inputs=${filters.length}:normalize=0:duration=longest,apad=whole_dur=${dur},atrim=end=${dur}${tail}[o]`].join(';')
  : `anullsrc=r=48000:cl=stereo,atrim=end=${dur}[o]`);

/** Makes the three stems and the reference mix in `film/audio`. Throws when the voice does not sit 7 to 13 dB over the music, or a needed file is missing. */
export async function mixStems(cfg: Config, film: string, sound: SoundTable, tl: FilmTimeline, signal?: AbortSignal): Promise<Mix> {
  const dur = tl.durationSec;
  const at = (rel: string) => path.join(film, rel);
  const stems = { voice: 'audio/stems/voice.wav', music: 'audio/stems/music.wav', sfx: 'audio/stems/sfx.wav' };
  const reference = 'audio/mix.wav';
  await fs.promises.mkdir(at('audio/stems'), { recursive: true });
  await fs.promises.mkdir(cfg.tmpDir, { recursive: true });
  const tmp = await fs.promises.mkdtemp(path.join(cfg.tmpDir, 'mix-'));
  try {
    // Voice: each line at its start, compressed before anything else.
    if (!tl.lines.length) throw new Error('The timeline has no voice lines to mix.');
    const lines = tl.lines.map((l, k) => {
      const rel = `audio/voice/line-${k}.wav`;
      if (!fs.existsSync(at(rel))) throw new Error(`${rel} is missing, so the voice cannot be mixed.`);
      return { rel, ms: Math.round(l.start * 1000) };
    });
    await render(cfg, tmp, lines.map((l) => at(l.rel)), graph(lines.map((l) => `acompressor=threshold=0.1:ratio=3:attack=10:release=120:makeup=1.5,${STEREO},adelay=${l.ms}:all=1`), dur), stemOut(at(stems.voice)), signal);

    // Music: the score, ducked by sidechaincompress keyed on the finished voice stem (the same settings as the renderer's duck).
    if (!fs.existsSync(at('audio/score.wav'))) throw new Error('audio/score.wav is missing, so the music cannot be mixed.');
    await render(cfg, tmp, [at('audio/score.wav'), at(stems.voice)],
      `[0:a]${STEREO},apad=whole_dur=${dur},atrim=end=${dur}[m];[1:a]${STEREO}[v];[m][v]sidechaincompress=threshold=0.03:ratio=6:attack=20:release=400,apad=whole_dur=${dur},atrim=end=${dur}[o]`, stemOut(at(stems.music)), signal);

    // Effects: every synth or found row at its time, `gainDb` and an equal-power `pan`; silence and score rows make no sound here.
    const rows = sound.rows.filter((r) => r.layer !== 'silence' && (r.source === 'synth' || r.source === 'found'));
    const files = rows.map((r) => {
      const rel = sfxFile(film, r.id);
      if (!rel) throw new Error(`Row ${r.id} has no file in ${SFX_DIR}.`);
      return rel;
    });
    const placed = rows.map((r) => {
      const [t, d, gain, pan] = [fin(r.t, `Row ${r.id} t`), fin(r.dur, `Row ${r.id} dur`), fin(r.gainDb, `Row ${r.id} gainDb`), Math.max(-1, Math.min(1, fin(r.pan, `Row ${r.id} pan`)))];
      const theta = ((pan + 1) * Math.PI) / 4;
      const fade = Math.min(FADE_OUT, d);
      return `aformat=sample_rates=48000:channel_layouts=mono,atrim=end=${d},afade=t=out:st=${Math.max(0, d - fade)}:d=${fade},volume=${gain}dB,pan=stereo|c0=${Math.cos(theta).toFixed(4)}*c0|c1=${Math.sin(theta).toFixed(4)}*c0,adelay=${Math.round(t * 1000)}:all=1`;
    });
    await render(cfg, tmp, files.map((f) => at(f)), graph(placed, dur, ',alimiter=limit=0.95'), stemOut(at(stems.sfx)), signal);

    // The music gain puts the voice about 10 dB over the music. Both levels are the stems' integrated R128 loudness (the music
    // after its ducking). Gated integrated loudness shifts exactly with a linear gain, so voice LUFS minus (music LUFS + gain) is
    // derived, not re-measured; it is ~10 dB by construction. The band can only fail when the clamp bites: the score is too quiet
    // or too loud to be placed.
    const lufs = async (rel: string) => {
      const l = (await measureLoudnessR128(cfg, at(rel), signal)).lufs;
      if (l === null) throw new Error(`${rel} is silent, so the mix cannot be balanced.`);
      return l;
    };
    const [voiceLufs, musicLufs] = [await lufs(stems.voice), await lufs(stems.music)];
    const music = Math.max(MUSIC_GAIN.min, Math.min(MUSIC_GAIN.max, r1(voiceLufs - musicLufs - VOICE_OVER_MUSIC_DB)));
    const voiceOverMusicDb = r1(voiceLufs - (musicLufs + music));
    if (voiceOverMusicDb < BAND.min || voiceOverMusicDb > BAND.max) {
      const needed = r1(voiceLufs - musicLufs - VOICE_OVER_MUSIC_DB);
      throw new Error(`The score can't sit ${BAND.min} to ${BAND.max} dB under the voice: it needs ${needed} dB of gain (voice ${r1(voiceLufs)} LUFS, music ${r1(musicLufs)} LUFS), past the ${MUSIC_GAIN.min} to ${MUSIC_GAIN.max} dB limit, so the voice would sit ${voiceOverMusicDb} dB over the music at ${music} dB.`);
    }
    const gains: Gains = { voice: 0, music, sfx: 0 };

    // Reference mix: the stems at those gains, loudnorm in two passes to -14 LUFS / -1 dBTP (pass one measures, pass two is linear).
    const inputs = [stems.voice, stems.music, stems.sfx].map(at);
    const sumStems = `[0:a]volume=${gains.voice}dB[a];[1:a]volume=${gains.music}dB[b];[2:a]volume=${gains.sfx}dB[c];[a][b][c]amix=inputs=3:normalize=0:duration=longest[mix]`;
    const norm = `I=${TARGET.lufs}:TP=${TARGET.truePeak - TP_MARGIN}:LRA=11`;
    const first = await render(cfg, tmp, inputs, `${sumStems};[mix]loudnorm=${norm}:print_format=json[o]`, ['-f', 'null', '-'], signal);
    const m = /\{[^{}]*"input_i"[^{}]*\}/.exec(first.stderr)?.[0];
    const p = m ? JSON.parse(m) : null;
    if (!p || ![p.input_i, p.input_lra, p.input_tp, p.input_thresh, p.target_offset].every((v) => Number.isFinite(Number(v)))) throw new Error('The reference mix is silent or could not be measured, so it cannot be normalised.');
    await render(cfg, tmp, inputs,
      `${sumStems};[mix]loudnorm=${norm}:measured_I=${p.input_i}:measured_LRA=${p.input_lra}:measured_TP=${p.input_tp}:measured_thresh=${p.input_thresh}:offset=${p.target_offset}:linear=true,aresample=48000[o]`,
      stemOut(at(reference)), signal);
    const out = await measureLoudnessR128(cfg, at(reference), signal);
    if (out.lufs === null || out.truePeakDb === null) throw new Error('The reference mix is silent after normalising.');
    const miss = referenceMiss(out.lufs, out.truePeakDb);
    if (miss) throw new Error(miss);
    return { stems, reference, measures: { lufs: out.lufs, truePeak: out.truePeakDb, voiceOverMusicDb }, gains };
  } finally {
    await fs.promises.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
}
