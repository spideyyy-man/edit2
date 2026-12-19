/**
 * Single items inside a stage's outputs (spec 2026-12-19 §1): a B-roll cutaway, the music track, a sound effect. Each
 * can be approved, removed or swapped on its own. They stay in the outputs, so versions, restore and invalidation work
 * as for any stage. Pure, and shared so the page and the server agree on every item's id; the server's itemActions.ts persists the changes.
 */

/** The sound effects the server can synthesise. */
export const SFX_KINDS = ['whoosh', 'impact', 'riser', 'click', 'shimmer', 'swell'] as const;
export type SfxKind = (typeof SFX_KINDS)[number];

export type ItemDecision = 'pending' | 'approved' | 'removed';

/** Where an item's media came from. It travels with the asset on a swap, so the credits always match what plays. */
export interface ItemSource {
  assetId: string; provider?: string; source?: string; remote?: boolean; title?: string; author?: string; licence?: string; sourceUrl?: string;
  kind?: string; label?: string; spec?: unknown;
  /** On a sound effect's alternates: where it sat, since an effect's kind decides its time and length. */
  atSec?: number; durationSec?: number;
}
export interface StageItem extends ItemSource {
  id: string;
  /** Absent = pending. */
  decision?: ItemDecision;
  /** Earlier choices for this slot, newest last. */
  alternates?: ItemSource[];
  [key: string]: unknown;
}

const SOURCE_KEYS = ['assetId', 'provider', 'source', 'remote', 'title', 'author', 'licence', 'sourceUrl', 'kind', 'label', 'spec'] as const;
const MAX_ALTERNATES = 5;
const LIST: Record<string, string> = { broll: 'items', sound: 'cues' };
export const ITEM_STAGES = ['broll', 'music', 'sound'];

type Outputs = Record<string, any>;

/** A stage's items. An item stored before items had ids gets one from its time, so older productions work too. */
export function readItems(stageKey: string, outputs: Outputs | null | undefined): StageItem[] {
  if (stageKey === 'music') return typeof outputs?.assetId === 'string' ? [{ ...outputs, id: 'track' } as StageItem] : [];
  const raw = outputs?.[LIST[stageKey] ?? ''];
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  return raw.map((i: StageItem) => {
    let id = i.id ?? `t${Math.round(Number(i.atSec) * 1000)}`;
    while (seen.has(id)) id += 'x';
    seen.add(id);
    return { ...i, id };
  });
}

/** The outputs with `items` in place of the stage's own. */
export function writeItems(stageKey: string, outputs: Outputs, items: StageItem[]): Outputs {
  if (stageKey !== 'music') return { ...outputs, [LIST[stageKey]!]: items };
  const { id: _id, ...track } = items[0]!;
  return track;
}

/** The items that reach the film. */
export const liveItems = (stageKey: string, outputs: Outputs | null | undefined) => readItems(stageKey, outputs).filter((i) => i.decision !== 'removed');

/** The items a re-run must leave alone: the ones the person approved, and the ones they removed (so they stay gone). */
export const decidedItems = (stageKey: string, outputs: Outputs | null | undefined) =>
  readItems(stageKey, outputs).filter((i) => i.decision === 'approved' || i.decision === 'removed');

type Slot = { atSec?: number; durationSec?: number };
const clash = (a: Slot, b: Slot) => {
  const [as, bs] = [Number(a.atSec) || 0, Number(b.atSec) || 0];
  return as < bs + (Number(b.durationSec) || 0) && bs < as + (Number(a.durationSec) || 0);
};

/** The slots a re-run should still fill: those no decided item already covers. */
export const openSlots = <T extends Slot>(decided: StageItem[], slots: T[]): T[] => slots.filter((s) => !decided.some((d) => clash(d, s)));

/** Decided and newly made items together, in time order. */
export const mergeItems = <T extends Slot>(decided: StageItem[], made: T[]): (StageItem | T)[] =>
  [...decided, ...made].sort((a, b) => (Number(a.atSec) || 0) - (Number(b.atSec) || 0));

const sourceOf = (item: ItemSource): ItemSource =>
  Object.fromEntries(SOURCE_KEYS.filter((k) => item[k] !== undefined).map((k) => [k, item[k]])) as unknown as ItemSource;

/** The item playing `next` instead; its current media becomes the newest alternate, and it waits for approval again. */
export function swapSource(item: StageItem, next: ItemSource): StageItem {
  if (next.assetId === item.assetId) return item;
  const rest = Object.fromEntries(Object.entries(item).filter(([k]) => !(SOURCE_KEYS as readonly string[]).includes(k)));
  const alternates = [...(item.alternates ?? []).filter((a) => a.assetId !== next.assetId && a.assetId !== item.assetId), sourceOf(item)].slice(-MAX_ALTERNATES);
  return { ...rest, ...sourceOf(next), id: item.id, decision: 'pending', alternates };
}
