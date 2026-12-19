import { describe, expect, it } from 'vitest';
import { decidedItems, liveItems, mergeItems, openSlots, readItems, swapSource, writeItems } from '@cutroom/shared';

// Item approvals (spec 2026-12-19 §1): the pure part. Persisting and the routes are in item-actions.test.ts.

const broll = { items: [
  { assetId: 'a', atSec: 2, durationSec: 2.5, provider: 'pexels', licence: 'Pexels', sourceUrl: 'https://x/1' },
  { assetId: 'b', atSec: 9, durationSec: 2.5, provider: 'pexels', licence: 'Pexels', sourceUrl: 'https://x/2' },
], misses: ['16.0 s: nothing'] };

describe('reading and writing', () => {
  it('gives items stored without ids a stable one, and keeps the other outputs', () => {
    const items = readItems('broll', broll);
    expect(items.map((i) => i.id)).toEqual(['t2000', 't9000']);
    const out = writeItems('broll', broll, items);
    expect(out.misses).toEqual(broll.misses);
    expect(readItems('broll', out)).toEqual(items);
  });
  it('never gives two items one id', () => {
    expect(readItems('sound', { cues: [{ assetId: 'a', atSec: 1 }, { assetId: 'b', atSec: 1 }] }).map((i) => i.id)).toEqual(['t1000', 't1000x']);
  });
  it('treats the music stage as one track, and a stage with nothing as no items', () => {
    const out = { assetId: 'm', source: 'local:score-synth', spec: { tempo: 84 } };
    expect(readItems('music', out)).toEqual([{ ...out, id: 'track' }]);
    expect(writeItems('music', out, readItems('music', out))).toEqual(out);
    for (const [k, o] of [['music', { source: 'unavailable' }], ['broll', null], ['sound', {}], ['concept', { items: [1] }]] as const) expect(readItems(k, o)).toEqual([]);
  });
});

describe('a re-run', () => {
  const items = readItems('broll', broll);
  const decided = writeItems('broll', broll, [{ ...items[0]!, decision: 'approved' }, { ...items[1]!, decision: 'removed' }]);
  it('keeps approved items, keeps removed ones gone, and fills only the open slots', () => {
    const kept = decidedItems('broll', decided);
    const slots = [{ atSec: 3, durationSec: 2 }, { atSec: 9, durationSec: 2.5 }, { atSec: 16, durationSec: 2 }, { atSec: 4.5, durationSec: 1 }];
    expect(openSlots(kept, slots).map((s) => s.atSec)).toEqual([16, 4.5]); // 4.5 starts exactly where the approved one ends
    const merged = { items: mergeItems(kept, [{ assetId: 'c', atSec: 16, durationSec: 2 }, { assetId: 'd', atSec: 0, durationSec: 1 }]) };
    expect(liveItems('broll', merged).map((i) => i.assetId)).toEqual(['d', 'a', 'c']);
  });
  it('keeps nothing that is still pending', () => expect(decidedItems('broll', broll)).toEqual([]));
});

describe('swapping', () => {
  it('moves the source with the asset, so no credit of the old clip is left on the new one', () => {
    const [item] = readItems('broll', broll);
    const own = swapSource({ ...item!, decision: 'approved' }, { assetId: 'mine', provider: 'uploaded', title: 'My shot' });
    expect(own).toMatchObject({ id: 't2000', atSec: 2, durationSec: 2.5, assetId: 'mine', provider: 'uploaded', decision: 'pending' });
    expect(own).not.toHaveProperty('licence');
    expect(own).not.toHaveProperty('sourceUrl');
    expect(own.alternates).toEqual([{ assetId: 'a', provider: 'pexels', licence: 'Pexels', sourceUrl: 'https://x/1' }]);
    // Back again: the first clip returns with its licence, and only the other one is an alternate.
    const back = swapSource(own, own.alternates![0]!);
    expect(back).toMatchObject({ assetId: 'a', licence: 'Pexels', sourceUrl: 'https://x/1' });
    expect(back.alternates!.map((a) => a.assetId)).toEqual(['mine']);
  });
  it('keeps the five newest alternates and ignores a swap to itself', () => {
    let item = readItems('broll', broll)[0]!;
    for (let n = 0; n < 8; n++) item = swapSource(item, { assetId: `n${n}` });
    expect(item.alternates!.map((a) => a.assetId)).toEqual(['n2', 'n3', 'n4', 'n5', 'n6']);
    expect(swapSource(item, { assetId: 'n7' })).toBe(item);
  });
});
