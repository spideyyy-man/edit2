/**
 * Idea-only editorial timing: where every shot starts, how long it holds, and where its narration
 * line sits — computed once from the blueprint and the MEASURED narration, and shared by the visuals
 * stage (so each shot is rendered to its real length) and compose (so the timeline matches it).
 *
 * A shot lasts its planned duration, or longer when its spoken line needs more room (lead-in +
 * line + breath); it is never stretched past that. The cut into a shot follows the blueprint:
 * a hard cut, a dissolve, or a slow dissolve ("fade"). Speech starts once the transition has landed.
 */

export interface NarrationLine {
  /** Storyboard scene index the line belongs to. */
  scene: number;
  /** Where the line starts inside the joined narration file, seconds. */
  offset: number;
  /** Spoken length, seconds. */
  duration: number;
}

/** What the voice really says for a storyboard line: a change request on the voiceover may have reworded it. */
export function voicedText(voiceover: { rewrites?: { from: string; to: string }[] } | null | undefined): (line: string) => string {
  const to = new Map((Array.isArray(voiceover?.rewrites) ? voiceover.rewrites : []).map((r) => [r.from, r.to]));
  return (line) => to.get(line.trim()) ?? line;
}

export interface TimingScene { index: number; durationSec: number; transition?: string }

export interface ShotTiming {
  index: number;
  /** Shot start / length on the timeline, seconds (start overlaps the previous shot by `overlap`). */
  start: number;
  length: number;
  /** Length of the transition INTO this shot (0 = hard cut), seconds. */
  overlap: number;
  /** Narration placed in this shot, if any (timeline seconds + offset into the narration file). */
  speech?: { start: number; duration: number; offset: number };
}

export const LEAD_SEC = 0.3; // breath before a line once the shot has landed
export const TAIL_SEC = 0.5; // hold after a line before the next cut
const OVERLAP: Record<string, number> = { cut: 0, dissolve: 0.5, fade: 0.9, slide: 0.5 };

export function transitionSec(t: string | undefined, first: boolean): number {
  if (first) return 0; // the first shot opens from black on its own fade-in
  return OVERLAP[t ?? 'dissolve'] ?? OVERLAP.dissolve!;
}

export function ideaShotTimings(scenes: TimingScene[], lines: NarrationLine[] = []): ShotTiming[] {
  const byScene = new Map(lines.map((l) => [l.scene, l]));
  const out: ShotTiming[] = [];
  let end = 0;
  scenes.forEach((s, i) => {
    const overlap = transitionSec(s.transition, i === 0);
    const start = Math.max(0, end - overlap);
    const line = byScene.get(s.index);
    const planned = Math.max(1, s.durationSec || 3);
    const needed = line ? overlap + LEAD_SEC + line.duration + TAIL_SEC : 0;
    const length = Math.max(planned, needed);
    out.push({
      index: s.index, start, length, overlap,
      ...(line ? { speech: { start: start + overlap + LEAD_SEC, duration: line.duration, offset: line.offset } } : {}),
    });
    end = start + length;
  });
  return out;
}

export const timingTotal = (t: ShotTiming[]) => (t.length ? t[t.length - 1]!.start + t[t.length - 1]!.length : 0);
