// Timeline positions are integer frames at the timeline fps. Seconds only at I/O boundaries.

export const framesToSeconds = (frames: number, fps: number): number => frames / fps;

export const secondsToFrames = (seconds: number, fps: number): number => Math.round(seconds * fps);

/** HH:MM:SS:FF timecode (non-drop-frame). */
export function formatTimecode(frames: number, fps: number): string {
  const f = Math.max(0, Math.round(frames));
  const fpsInt = Math.round(fps);
  const totalSeconds = Math.floor(f / fpsInt);
  const ff = f % fpsInt;
  const hh = Math.floor(totalSeconds / 3600);
  const mm = Math.floor((totalSeconds % 3600) / 60);
  const ss = totalSeconds % 60;
  return [hh, mm, ss, ff].map((n) => String(n).padStart(2, '0')).join(':');
}

/** Parses HH:MM:SS:FF, HH:MM:SS.mmm, MM:SS or plain seconds into frames. Returns null when invalid. */
export function parseTimecode(input: string, fps: number): number | null {
  const s = input.trim();
  if (/^\d+(\.\d+)?$/.test(s)) return secondsToFrames(Number(s), fps);
  const tc = /^(\d+):(\d{1,2}):(\d{1,2}):(\d{1,2})$/.exec(s);
  if (tc) {
    const [, h, m, sec, fr] = tc.map(Number) as [number, number, number, number, number];
    if (m > 59 || sec > 59 || fr >= Math.round(fps)) return null;
    return (h * 3600 + m * 60 + sec) * Math.round(fps) + fr;
  }
  const clock = /^(?:(\d+):)?(\d{1,2}):(\d{1,2}(?:\.\d+)?)$/.exec(s);
  if (clock) {
    const h = Number(clock[1] ?? 0);
    const m = Number(clock[2]);
    const sec = Number(clock[3]);
    if (m > 59 || sec >= 60) return null;
    return secondsToFrames(h * 3600 + m * 60 + sec, fps);
  }
  return null;
}

/** SRT/VTT style clock: 00:00:01,500 (srt) or 00:00:01.500 (vtt). */
export function formatClock(seconds: number, sep: ',' | '.' = '.'): string {
  const ms = Math.max(0, Math.round(seconds * 1000));
  const h = Math.floor(ms / 3_600_000);
  const m = Math.floor((ms % 3_600_000) / 60_000);
  const s = Math.floor((ms % 60_000) / 1000);
  const rest = ms % 1000;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}${sep}${String(rest).padStart(3, '0')}`;
}
