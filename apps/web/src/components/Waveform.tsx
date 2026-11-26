import { useEffect, useRef, useState } from 'react';
import { fileUrl } from '../api';

export interface Peaks { pps: number; peaks: number[] }
const cache = new Map<string, Promise<Peaks | null>>();

export function loadPeaks(assetId: string): Promise<Peaks | null> {
  let p = cache.get(assetId);
  if (!p) {
    p = fetch(fileUrl(assetId, 'waveform'), { credentials: 'same-origin' }).then((r) => (r.ok ? (r.json() as Promise<Peaks>) : null)).catch(() => null);
    cache.set(assetId, p);
  }
  return p;
}

export function usePeaks(assetId: string | null | undefined) {
  const [peaks, setPeaks] = useState<Peaks | null>(null);
  useEffect(() => {
    let live = true;
    if (assetId) void loadPeaks(assetId).then((p) => live && setPeaks(p));
    return () => { live = false; };
  }, [assetId]);
  return peaks;
}

/** Draws peaks for source range [from, to) seconds into the canvas width. */
export function Waveform({ assetId, from, to, color = '#9fd6d8', className, height = 40 }: { assetId: string; from: number; to: number; color?: string; className?: string; height?: number }) {
  const peaks = usePeaks(assetId);
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const c = ref.current;
    if (!c || !peaks) return;
    const w = Math.max(1, Math.floor(c.clientWidth * devicePixelRatio));
    const h = Math.max(1, Math.floor(c.clientHeight * devicePixelRatio));
    c.width = w;
    c.height = h;
    const g = c.getContext('2d')!;
    g.clearRect(0, 0, w, h);
    g.fillStyle = color;
    const span = Math.max(0.001, to - from);
    for (let x = 0; x < w; x++) {
      const t0 = from + (x / w) * span;
      const t1 = from + ((x + 1) / w) * span;
      let m = 0;
      for (let i = Math.floor(t0 * peaks.pps); i <= Math.floor(t1 * peaks.pps); i++) m = Math.max(m, peaks.peaks[i] ?? 0);
      const bar = Math.max(1, m * h);
      g.fillRect(x, (h - bar) / 2, 1, bar);
    }
  }, [peaks, from, to, color, height]);
  return <canvas ref={ref} className={className} style={{ width: '100%', height }} aria-hidden />;
}
