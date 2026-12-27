import { describe, expect, it } from 'vitest';
import { addClip, emptyTimeline, resolveTextStyle } from '@cutroom/shared';
import { graphicsPrompt, inventedParts, tidyGraphics } from '../src/ai/production/graphics';
import { brandedLook, footageGraphic, LOOKS } from '../src/ai/production/compose';
import type { Ctx } from '../src/http';
import { projectQc } from '../src/qc';

const FACTS = 'Asha Rao, founder of Terra Cups. Opening offer: 20% off until 5 March. Order at terracups.in or @terracups.\nWe fire every cup twice.';
const g = (kind: string, text: string, atSec: number, durationSec = 2.5) => ({ kind, text, atSec, durationSec });

describe('graphics over footage', () => {
  it('states only what the brief or the voice says', () => {
    expect(inventedParts('20% off until 5 March', FACTS)).toEqual([]);
    expect(inventedParts('30% off', FACTS)).toEqual(['30']);
    expect(inventedParts('Order at terracups.in', FACTS)).toEqual([]);
    expect(inventedParts('Order at terracups.com', FACTS)).toEqual(['terracups.com']);
    expect(inventedParts('@terracups_shop', FACTS)).toEqual(['@terracups_shop']);
    expect(inventedParts('Asha Rao, CEO', FACTS, true)).toEqual(['ceo']);
    expect(inventedParts('Fired twice', FACTS)).toEqual([]); // wording is free; figures and names are not
  });

  it('reads names and figures in any script and any formatting', () => {
    expect(inventedParts('रवि, संस्थापक', 'रवि संस्थापक', true)).toEqual([]);
    expect(inventedParts('₹५०० की छूट', FACTS)).toEqual(['500']);
    expect(inventedParts('₹५०० की छूट', 'Flat 500 off')).toEqual([]);
    expect(inventedParts('1,500 cups', '1500 cups')).toEqual([]);
    expect(inventedParts('Call 98765 43210', 'Phone: 9876543210')).toEqual([]);
    expect(inventedParts('Call 98765 43211', 'Phone: 9876543210')).not.toEqual([]);
    expect(inventedParts('example.com', 'Book at https://www.example.com/book')).toEqual([]);
    expect(inventedParts('care.com', 'See bestcare.com')).toEqual(['care.com']); // part of a longer address is another address
    expect(inventedParts('info@clinic.co', 'info@clinic.com')).toEqual(['info@clinic.co']);
  });

  it('keeps the closing line when the graphic before it runs long, and the good items beside a bad one', () => {
    const r = tidyGraphics({ graphics: [g('point', 'We fire every cup', 25, 6), g('cta', 'Order at terracups.in today', 29.5), g('title', 'Terra', 2)] }, 30, FACTS)!;
    expect(r.items.map((i) => i.kind)).toEqual(['point', 'cta']);
    expect(r.items[1]!.atSec + r.items[1]!.durationSec).toBeLessThanOrEqual(30 + 1e-9);
    expect(r.dropped.join(' ')).toContain('"Terra" (not a usable graphic)');
  });

  it('drops the graphic that would push the closing line out, not the closing line', () => {
    const r = tidyGraphics({ graphics: [g('point', 'We fire every cup twice', 16.5), g('cta', 'Order at terracups.in, 20% off until 5 March', 17.2)] }, 20, FACTS)!;
    expect(r.items.map((i) => i.kind)).toEqual(['cta']);
    expect(r.dropped.join(' ')).toMatch(/We fire every cup twice.*no room/);
  });

  it('keeps a readable, ordered list inside the cut and says what it left out', () => {
    const r = tidyGraphics({ graphics: [g('cta', 'Order at terracups.in', 19.8), g('hook', 'Fired twice. Built to last.', 0.2, 0.3), g('number', '50% off', 8), g('name', 'Asha Rao, founder', 3), g('point', 'Late', 40)] }, 20, FACTS)!;
    expect(r.items.map((i) => i.kind)).toEqual(['hook', 'name', 'cta']);
    expect(r.dropped.join(' ')).toMatch(/50% off.*not in your brief.*Late.*after the end/);
    for (const [i, x] of r.items.entries()) {
      expect(x.durationSec).toBeGreaterThanOrEqual(0.5 + x.text.length / 20);
      expect(x.atSec + x.durationSec).toBeLessThanOrEqual(20 + 1e-9);
      if (i) expect(x.atSec).toBeGreaterThanOrEqual(r.items[i - 1]!.atSec + r.items[i - 1]!.durationSec);
    }
    expect(tidyGraphics({ titles: ['x'] }, 20, FACTS)).toBeNull();
    // Two on the same moment: the first stays, the second has no room.
    expect(tidyGraphics({ graphics: [g('point', 'We fire every cup', 5), g('point', 'Every cup, twice', 5.2)] }, 20, FACTS)!.items).toHaveLength(1);
  });

  it('asks with the brief, the timed lines and the change requests', () => {
    const p = graphicsPrompt({ brief: 'Must include: 20% off', lines: [{ start: 1, end: 2.5, text: 'We fire every cup twice.' }], cutSec: 20, feedback: ['Smaller hook'], previous: [] });
    for (const s of ['Must include: 20% off', '[1.0-2.5] We fire every cup twice.', 'Smaller hook']) expect(p).toContain(s);
  });

  it('lays every kind on one track, on screen, clear of the captions, passing the title check', async () => {
    const look = brandedLook(LOOKS.energetic, null);
    let tl = emptyTimeline(30, 1080, 1920);
    const track = tl.tracks.find((t) => t.kind === 'graphics')!.id;
    const kinds = ['hook', 'name', 'point', 'number', 'cta'] as const;
    kinds.forEach((kind, i) => { tl = addClip(tl, track, footageGraphic({ kind, text: 'Asha Rao, founder', atSec: 0, durationSec: 0 }, look, 1080, i * 90, 80)); });
    const clips = tl.tracks.find((t) => t.kind === 'graphics')!.clips;
    for (const c of clips) { const s = resolveTextStyle(tl, c); expect(s.y).toBeGreaterThan(0.05); expect(s.y).toBeLessThan(0.75); }
    expect(clips[1]!.text).toBe('Asha Rao\nfounder');
    const issues = await projectQc({ db: { query: async () => [] } } as unknown as Ctx, 'p', tl);
    expect(issues.filter((i) => /reading it takes/.test(i.message))).toEqual([]);
  });
});
