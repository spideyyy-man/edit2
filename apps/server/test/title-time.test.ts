import { expect, it } from 'vitest';
import { emptyTimeline, makeClip } from '@cutroom/shared';
import type { Ctx } from '../src/http';
import { projectQc } from '../src/qc';

it('warns about a title that leaves before it can be read, not one that stays', async () => {
  const tl = emptyTimeline(30, 1920, 1080);
  const text = 'Fresh coffee, roasted every single morning'; // 42 characters: about 2.6 s
  const title = (start: number, seconds: number, t: string) => makeClip({ type: 'text', template: 'lowerThird', text: t, start: start * tl.fps, duration: Math.round(seconds * tl.fps) });
  const flash = title(0, 1, text);
  tl.tracks.find((t) => t.kind === 'graphics')!.clips.push(flash, title(2, 3, text), title(6, 0.8, 'NOW'));
  const found = (await projectQc({ db: { query: async () => [] } } as unknown as Ctx, 'p', tl)).filter((i) => /reading it takes/.test(i.message));
  expect(found).toEqual([expect.objectContaining({ severity: 'warning', clipId: flash.id, at: 0 })]);
});
