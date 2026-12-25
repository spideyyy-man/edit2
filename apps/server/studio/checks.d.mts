import type { FilmTimeline, WordsFile } from '../src/ai/crew/timeline';

export type CheckResult = { ok: boolean; problems: string[] };
export type Cue = { id: string; kind: 'caption' | 'title'; text: string; t0: number; t1: number; wordStart?: number; wordEnd?: number };
export type Seam = { after: number; kind: string; at: number };
export type TextBox = { text: string; box: [number, number, number, number] };
export type SceneEvent = { t: number; what: string; material?: string; words?: string[] };
export type SoundRow = { id: string; layer: 'ambience' | 'foley' | 'music' | 'silence'; t: number; dur: number; source: 'synth' | 'found' | 'score' | 'none'; synth?: string; query?: string; gainDb: number; pan: number; link?: 'J' | 'L'; file?: string };

export function beatTimes(tl: FilmTimeline): number[];
export function cueCheck(tl: FilmTimeline, words: WordsFile): CheckResult;
export function textHolds(cues: { cues: Cue[] }): CheckResult;
export function transitionGrammar(seams: Seam[]): CheckResult;
export function captionBand(boxes: TextBox[], width: number, height: number): CheckResult;
export function sceneHits(events: SceneEvent[], tl: FilmTimeline, scene: number): CheckResult;
export function sceneWords(tl: FilmTimeline, words: WordsFile, start: number, end: number): { id: string; text: string; t: number; strong: boolean }[];
export function wordHooks(events: SceneEvent[], tl: FilmTimeline, words: WordsFile, start: number, end: number): CheckResult;
export function soundTable(sound: { rows: SoundRow[] }, tl: FilmTimeline): CheckResult;
