import type { Loudness } from '../media/ffmpeg';

/**
 * Autonomous QC revision — audio loudness pass.
 *
 * After a real render we MEASURE the actual output (volumedetect), and if the mix is too quiet or
 * clips we re-render once with a corrected master gain and keep whichever output is objectively
 * closer to the loudness target (never finalising a worse version). These are pure decision helpers;
 * the render loop in render.ts drives the ffmpeg passes and the "keep the better one" bookkeeping.
 *
 * Deliberately scoped to the audio-loudness defect class — it is measurable before AND after the fix,
 * so "better" is an objective number, which is exactly what an autonomous loop needs to avoid trusting
 * its own plan. Caption/black-frame auto-fixes are a later iteration (see the mission's next step).
 */

/** A mix needs a loudness fix when it clips, or its mean is more than `tol` dB from target. Silent /
 *  effectively-no-audio mixes are left alone (nothing meaningful to normalise). */
export function audioNeedsRevision(loud: Loudness, targetDb: number, tol = 6): boolean {
  if (!Number.isFinite(loud.meanDb) || loud.meanDb < -45) return false;
  return loud.clipping || Math.abs(loud.meanDb - targetDb) > tol;
}

/** Linear master gain to bring the measured mix toward `targetDb` mean while keeping peaks < -1 dBFS. */
export function planMasterGain(loud: Loudness, targetDb: number): number {
  const clamp = (g: number) => Math.max(0.1, Math.min(6, g));
  let g = clamp(Math.pow(10, (targetDb - loud.meanDb) / 20));
  // Never push the peak into clipping: if the boosted peak would exceed -1 dBFS, cap the gain.
  const peakAfter = loud.maxDb + 20 * Math.log10(g);
  if (peakAfter > -1) g = Math.pow(10, (-1 - loud.maxDb) / 20);
  return clamp(g);
}

/** Lower is better: distance from the target mean, with a penalty for clipping. Infinity for silence. */
export function loudnessScore(loud: Loudness, targetDb: number): number {
  if (!Number.isFinite(loud.meanDb) || loud.meanDb < -80) return Infinity;
  return Math.abs(loud.meanDb - targetDb) + (loud.clipping ? 6 : 0);
}
