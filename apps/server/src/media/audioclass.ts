/**
 * Keyless speech-vs-music decision from a short-term RMS envelope (see `loudnessEnvelope`).
 *
 * Intake needs to know whether an unlabelled audio track is speech (narration, a talking head) or
 * music before it picks a scenario: treating music as speech captions the music and, for video +
 * music, syncs to it and mutes the footage's own audio. Two classic, cheap envelope features:
 *  - low-energy-frame ratio (Scheirer & Slaney): share of frames below half the mean RMS of their 1 s
 *    window. Speech pauses between syllables and words (~0.2–0.5); sustained music rarely dips (~0–0.1).
 *  - rhythmicity: peak normalised autocorrelation of the envelope at beat lags (0.3–1.5 s). Music
 *    repeats on a tempo (~0.6–1.0); syllables do not (~0.1–0.4). This catches staccato music, whose
 *    low-energy ratio looks like speech.
 * Calibrated on real speech (camera footage, Piper TTS), speech over a music bed, and synthetic
 * sustained / percussive / staccato music. Anything between the bands is `uncertain`: intake then
 * keeps its previous behaviour and asks the user to confirm the role, rather than guessing.
 */
export type AudioClassKind = 'speech' | 'music' | 'silence' | 'uncertain';

export interface AudioClass {
  kind: AudioClassKind;
  lowEnergyRatio: number;
  rhythmicity: number;
  analysedSec: number;
  method: 'envelope-v1';
}

const SILENT_RMS = 0.003; // ≈ -50 dBFS
const MIN_SECONDS = 4;

export function classifyEnvelope(rms: number[], hopSec: number): AudioClass {
  const analysedSec = rms.length * hopSec;
  const result = (kind: AudioClassKind, lowEnergyRatio = 0, rhythmicity = 0): AudioClass =>
    ({ kind, lowEnergyRatio: round(lowEnergyRatio), rhythmicity: round(rhythmicity), analysedSec: round(analysedSec), method: 'envelope-v1' });

  if (!rms.length || Math.max(...rms) < SILENT_RMS) return result('silence');

  // Low-energy-frame ratio over 1 s windows that carry signal.
  const win = Math.max(1, Math.round(1 / hopSec));
  let low = 0, counted = 0;
  for (let i = 0; i + win <= rms.length; i += win) {
    let sum = 0;
    for (let j = i; j < i + win; j++) sum += rms[j]!;
    const mean = sum / win;
    if (mean < SILENT_RMS) continue;
    for (let j = i; j < i + win; j++) if (rms[j]! < 0.5 * mean) low++;
    counted += win;
  }
  const lowEnergyRatio = counted ? low / counted : 0;

  // Rhythmicity: max normalised autocorrelation of the mean-removed envelope at 0.3–1.5 s lags.
  const mean = rms.reduce((a, b) => a + b, 0) / rms.length;
  const c = rms.map((v) => v - mean);
  const r0 = c.reduce((a, v) => a + v * v, 0);
  let rhythmicity = 0;
  if (r0 > 0) {
    for (let lag = Math.round(0.3 / hopSec); lag <= Math.round(1.5 / hopSec); lag++) {
      let s = 0;
      for (let i = 0; i + lag < c.length; i++) s += c[i]! * c[i + lag]!;
      rhythmicity = Math.max(rhythmicity, s / r0);
    }
  }

  if (analysedSec < MIN_SECONDS) return result('uncertain', lowEnergyRatio, rhythmicity);
  if (lowEnergyRatio < 0.08 || rhythmicity >= 0.6) return result('music', lowEnergyRatio, rhythmicity);
  if (lowEnergyRatio >= 0.15) return result('speech', lowEnergyRatio, rhythmicity);
  return result('uncertain', lowEnergyRatio, rhythmicity);
}

const round = (n: number) => Math.round(n * 1000) / 1000;
