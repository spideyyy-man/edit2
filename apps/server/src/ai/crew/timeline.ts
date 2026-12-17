import { z } from 'zod';

/** The film timeline (spec §5.4). Only Rhythm writes it; every other role reads it. Times are film seconds. */
export const FilmTimelineSchema = z.object({
  fps: z.number().positive(),
  durationSec: z.number().positive(),
  bpm: z.number().positive(),
  lines: z.array(z.object({ scene: z.number().int().min(0), start: z.number().min(0), end: z.number().min(0), text: z.string() })),
  words: z.array(z.object({ id: z.string(), text: z.string(), start: z.number().min(0), end: z.number().min(0), line: z.number().int().min(0) })),
  sections: z.array(z.object({ id: z.string(), scene: z.number().int().min(0), t: z.number().min(0), beats: z.number().int().positive(), bpm: z.number().positive().optional() })),
  hits: z.array(z.object({ id: z.string(), t: z.number().min(0), kind: z.enum(['cut', 'accent', 'reveal', 'word']), scene: z.number().int().min(0), word: z.string().optional() })),
  silences: z.array(z.object({ t: z.number().min(0), dur: z.number().positive() })),
});
export type FilmTimeline = z.infer<typeof FilmTimelineSchema>;

/** Voiced words per line; word times are relative to the line's start. */
export type WordsFile = { lines: { line: number; scene: number; durationSec: number; text: string; words: { id: string; text: string; start: number; end: number }[] }[] };

export function parseTimeline(raw: unknown): { timeline: FilmTimeline | null; problems: string[] } {
  const r = FilmTimelineSchema.safeParse(raw);
  if (r.success) return { timeline: r.data, problems: [] };
  return { timeline: null, problems: r.error.issues.map((i) => `Timeline ${i.path.join('.') || '(root)'}: ${i.message}`) };
}
