import type { LoudnessR128 } from '../media/ffmpeg';

/**
 * Audio post: master the rendered mix to a delivery loudness target.
 *
 * After a real render we MEASURE the output to EBU R128 (integrated LUFS + true peak). If it misses
 * the target, render.ts runs an audio-only mastering pass (video stream copied, gain + peak limiter on
 * the audio) and keeps whichever file is measurably closer to target, never a worse one. These are the
 * pure decision helpers; the gain is applied to the whole mix, so relative levels (narration over
 * ducked music, the original audio) are untouched.
 */

export interface LoudnessTarget { lufs: number; truePeakDb: number }

/** Below this the file has no meaningful audio (silent render, room tone); boosting it only adds noise. */
const AUDIBLE_LUFS = -50;
export const audible = (m: LoudnessR128): m is LoudnessR128 & { lufs: number } => m.lufs !== null && m.lufs > AUDIBLE_LUFS;

/** On target: integrated loudness within `tol` LU and true peak at or under the ceiling. */
export function onTarget(m: LoudnessR128, t: LoudnessTarget, tol = 1): boolean {
  return audible(m) && Math.abs(m.lufs - t.lufs) <= tol && (m.truePeakDb ?? -Infinity) <= t.truePeakDb;
}

export function needsMastering(m: LoudnessR128, t: LoudnessTarget, tol = 1): boolean {
  return audible(m) && !onTarget(m, t, tol);
}

/** Gain in dB that moves integrated loudness onto target (the limiter then holds the true peak). */
export function masteringGainDb(m: LoudnessR128, t: LoudnessTarget): number {
  if (!audible(m)) return 0;
  return Math.max(-30, Math.min(24, t.lufs - m.lufs));
}

/** Lower is better: LU from target plus a double-weighted true-peak overshoot. Infinity for silence. */
export function loudnessScore(m: LoudnessR128, t: LoudnessTarget): number {
  if (!audible(m)) return Infinity;
  return Math.abs(m.lufs - t.lufs) + 2 * Math.max(0, (m.truePeakDb ?? -Infinity) - t.truePeakDb);
}

/** Sample-peak limit for the mastering limiter: 1 dB under the true-peak ceiling leaves room for
 *  inter-sample peaks and AAC encoding overshoot (alimiter has no oversampling). Linear amplitude. */
export const limiterLevel = (t: LoudnessTarget) => Math.pow(10, (t.truePeakDb - 1) / 20);
