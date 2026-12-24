// Audio alignment by cross-correlating onset envelopes. Pure functions; unit-tested with synthetic signals.

/** In-place iterative radix-2 FFT. `re`/`im` length must be a power of two. */
export function fft(re: Float64Array, im: Float64Array, inverse = false): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j]!, re[i]!];
      [im[i], im[j]] = [im[j]!, im[i]!];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = ((inverse ? 2 : -2) * Math.PI) / len;
    const wr = Math.cos(ang);
    const wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1;
      let ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const a = i + k;
        const b = a + len / 2;
        const tr = re[b]! * cr - im[b]! * ci;
        const ti = re[b]! * ci + im[b]! * cr;
        re[b] = re[a]! - tr;
        im[b] = im[a]! - ti;
        re[a] = re[a]! + tr;
        im[a] = im[a]! + ti;
        const ncr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = ncr;
      }
    }
  }
  if (inverse) for (let i = 0; i < n; i++) {
    re[i] = re[i]! / n;
    im[i] = im[i]! / n;
  }
}

/** Mean-abs envelope at `outRate` Hz, log-compressed, with the slow trend removed so onsets dominate. */
export function onsetEnvelope(pcm: Float32Array, inRate: number, outRate: number): Float64Array {
  const win = Math.max(1, Math.round(inRate / outRate));
  const n = Math.floor(pcm.length / win);
  const env = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    let s = 0;
    for (let j = i * win; j < (i + 1) * win; j++) s += Math.abs(pcm[j]!);
    env[i] = Math.log1p(100 * (s / win));
  }
  // First difference, half-wave rectified: emphasises attacks, invariant to mic gain/EQ.
  const out = new Float64Array(n);
  for (let i = 1; i < n; i++) out[i] = Math.max(0, env[i]! - env[i - 1]!);
  return out;
}

export interface Alignment {
  /** audioTime = videoTime + offsetSec */
  offsetSec: number;
  /** Normalized correlation at the peak, 0..1. */
  peak: number;
  /** Peak divided by the best peak more than 100 ms away. >1.5 indicates an unambiguous match. */
  prominence: number;
  confidence: number;
  usable: boolean;
  /** 1 when the offset is stable across the recording, 0 when the halves disagree (a coincidental peak). */
  agreement: number;
}

interface Correlation { offsetSec: number; peak: number; prominence: number; confidence: number }

/**
 * Single normalized cross-correlation: finds lag k maximizing sum_n ref[n] * other[n + k], for
 * |k| <= maxLag samples. With ref = video envelope and other = clean-audio envelope, k/rate is the
 * offset (audio = video + k).
 */
function correlateOnce(ref: Float64Array, other: Float64Array, rate: number, maxLagSec: number): Correlation {
  const maxLag = Math.floor(maxLagSec * rate);
  let size = 1;
  while (size < ref.length + other.length) size <<= 1;
  const ar = new Float64Array(size), ai = new Float64Array(size);
  const br = new Float64Array(size), bi = new Float64Array(size);
  const mean = (x: Float64Array) => x.reduce((s, v) => s + v, 0) / (x.length || 1);
  const ma = mean(ref), mb = mean(other);
  for (let i = 0; i < ref.length; i++) ar[i] = ref[i]! - ma;
  for (let i = 0; i < other.length; i++) br[i] = other[i]! - mb;
  const energy = (x: Float64Array) => Math.sqrt(x.reduce((s, v) => s + v * v, 0));
  const norm = energy(ar) * energy(br);
  if (norm === 0) return { offsetSec: 0, peak: 0, prominence: 0, confidence: 0 };
  fft(ar, ai);
  fft(br, bi);
  // conj(A) * B
  for (let i = 0; i < size; i++) {
    const r = ar[i]! * br[i]! + ai[i]! * bi[i]!;
    const im = ar[i]! * bi[i]! - ai[i]! * br[i]!;
    ar[i] = r;
    ai[i] = im;
  }
  fft(ar, ai, true);
  const corrAt = (k: number) => ar[(k + size) % size]! / norm;
  // Only lags with real overlap are valid; beyond them the circular FFT result wraps and aliases the true peak.
  const lo = Math.max(-maxLag, -(ref.length - 1));
  const hi = Math.min(maxLag, other.length - 1);
  let best = -Infinity, bestK = 0;
  for (let k = lo; k <= hi; k++) {
    const c = corrAt(k);
    if (c > best) {
      best = c;
      bestK = k;
    }
  }
  const guard = Math.max(1, Math.round(0.1 * rate));
  let second = 1e-9;
  for (let k = lo; k <= hi; k++) if (Math.abs(k - bestK) > guard) second = Math.max(second, corrAt(k));
  const prominence = best / second;
  const c = ((prominence - 1) / 1.5) * Math.min(1, best / 0.2);
  const confidence = Number.isFinite(c) ? Math.max(0, Math.min(1, c)) : 0;
  return { offsetSec: bestK / rate, peak: best, prominence, confidence };
}

/**
 * Aligns two onset envelopes and validates the match against itself: a true offset is stable across the
 * whole recording, so when both halves carry enough signal to be informative, their independently
 * measured offsets must agree. The halves are those of the span both recordings share at the found offset, so one long
 * recording can be checked against a clip from its middle. A coincidental correlation between two unrelated passages does not pass
 * this check, which cuts false "match found" results without ever rejecting a genuine, consistent offset.
 */
export function align(ref: Float64Array, other: Float64Array, rate: number, maxLagSec: number): Alignment {
  const g = correlateOnce(ref, other, rate, maxLagSec);
  if (g.peak <= 0) return { offsetSec: 0, peak: 0, prominence: 0, confidence: 0, usable: false, agreement: 1 };

  // Split both envelopes by identical index windows so each half's lag→offset mapping matches the global one.
  const k = Math.round(g.offsetSec * rate);
  const a = ref.subarray(Math.max(0, -k)), b = other.subarray(Math.max(0, k));
  const half = Math.floor(Math.min(a.length, b.length) / 2);
  let agreement = 1; // default: a half too short or too quiet to be informative cannot veto the match.
  if (half >= rate * 2) {
    const h1 = correlateOnce(a.subarray(0, half), b.subarray(0, half), rate, maxLagSec);
    const h2 = correlateOnce(a.subarray(half, half * 2), b.subarray(half, half * 2), rate, maxLagSec);
    const informative = (h: Correlation) => h.peak > 0.05 && h.prominence > 1.3;
    if (informative(h1) && informative(h2)) agreement = Math.abs(h1.offsetSec - h2.offsetSec) <= 0.05 ? 1 : 0;
  }
  const usable = g.prominence > 1.5 && g.peak > 0.05 && agreement === 1;
  return { ...g, confidence: agreement ? g.confidence : g.confidence * 0.3, usable, agreement };
}
