import { describe, expect, it } from 'vitest';
import { emptyTimeline, timelineDuration, validateTimeline } from '@cutroom/shared';
import { buildRoughCut, captionClips, greetingCut, keepRanges, proposeBroll, proposeCuts, timelineWords } from '../src/editing';

describe('rough cut', () => {
  const silences = [{ start: 0, end: 1.2 }, { start: 5, end: 6.5 }, { start: 8, end: 8.3 }, { start: 12, end: 15 }];

  it('proposes silence, head and tail cuts with padding', () => {
    const cuts = proposeCuts(15, silences, { minSilence: 0.7, padding: 0.15, removeFillers: true }, [{ text: 'um', start: 3, end: 3.3 }]);
    expect(cuts.map((c) => c.kind)).toEqual(['head', 'filler', 'silence', 'tail']);
    expect(cuts[0]).toMatchObject({ start: 0, end: 1.05 });
    expect(cuts[2]!.start).toBeCloseTo(5.15);
    expect(cuts[3]).toMatchObject({ end: 15 });
  });

  it('computes kept ranges', () => {
    expect(keepRanges(10, [{ start: 0, end: 1 }, { start: 4, end: 5 }, { start: 9.9, end: 10 }])).toEqual([{ start: 1, end: 4 }, { start: 5, end: 9.9 }]);
  });

  it('removes hesitation sounds (incl. romanised Tamil "aa"/"mm") but keeps meaningful words', () => {
    const words = [
      { text: 'naan', start: 0.2, end: 0.5 }, { text: 'aa', start: 0.6, end: 0.9 }, { text: 'romba', start: 1.0, end: 1.4 },
      { text: 'mm', start: 1.5, end: 1.8 }, { text: 'nalla', start: 1.9, end: 2.3 }, { text: 'da', start: 2.4, end: 2.6 },
    ];
    const cuts = proposeCuts(5, [], { minSilence: 0.7, padding: 0.15, removeFillers: true }, words);
    const reasons = cuts.map((c) => c.reason).join(' | ');
    expect(reasons).toMatch(/"aa"/); expect(reasons).toMatch(/"mm"/);
    // "naan", "romba", "nalla", "da" are content/particles — never cut.
    expect(reasons).not.toMatch(/"naan"|"romba"|"nalla"|"da"/);
    expect(cuts).toHaveLength(2);
  });

  it('removes stutters (an immediately repeated word) regardless of language', () => {
    const words = [
      { text: 'naan', start: 0.2, end: 0.5 }, { text: 'naan', start: 0.55, end: 0.85 }, { text: 'solren', start: 0.9, end: 1.3 },
      { text: 'the', start: 2.0, end: 2.2 }, { text: 'the', start: 2.25, end: 2.45 }, { text: 'end', start: 2.5, end: 2.8 },
    ];
    const cuts = proposeCuts(5, [], { minSilence: 0.7, padding: 0.15, removeFillers: true }, words);
    expect(cuts.filter((c) => /Repeated word/.test(c.reason))).toHaveLength(2);
    // The FIRST take is dropped (keeps the cleaner second one).
    expect(cuts.find((c) => c.reason.includes('"naan"'))!.start).toBeCloseTo(0.18);
  });

  // Words 0.25 s long, 0.05 s apart, from t0.
  const say = (text: string, t0 = 0) => text.split(' ').map((w, i) => ({ text: w, start: t0 + i * 0.3, end: t0 + i * 0.3 + 0.25 }));
  const retaken = (words: { text: string; start: number; end: number }[]) => proposeCuts(30, [], { minSilence: 0.7, padding: 0.15, removeFillers: true }, words).filter((c) => c.kind === 'retake');

  it('drops a retaken line and keeps its last take, also when the first try was fumbled', () => {
    const w = say('So today I want to so today I want to show you how.');
    expect(retaken(w).map((c) => [c.start, +c.end.toFixed(2)])).toEqual([[0, +(w[5]!.start - 0.02).toFixed(2)]]);
    expect(retaken(w)[0]!.reason).toContain('"So today I want to"');
    expect(retaken(say('so today I wanna show so today I want to show you'))).toHaveLength(1);
    const three = say('I think that I think that I think that we should go.');
    expect(retaken(three).map((c) => +c.end.toFixed(2))).toEqual([+(three[3]!.start - 0.02).toFixed(2), +(three[6]!.start - 0.02).toFixed(2)]);
  });

  it('keeps repetition that is not a retake', () => {
    expect(retaken(say('we will fight on the beaches we will fight in the fields'))).toEqual([]); // anaphora: 3 of 6 words
    expect(retaken(say('Thank you. Thank you.'))).toEqual([]); // a whole sentence said twice on purpose
    expect(retaken([...say('so today I'), ...say('so today I want to show you', 4)])).toEqual([]); // restarted after 2 s: a new thought
    expect(retaken(say('the cat and the cat food'))).toEqual([]);
  });

  it('cuts a greeting the film opens on, and nothing else', () => {
    const w = say('Hey guys, welcome back to the channel. Today we test the fastest laptop.');
    expect(greetingCut(w)).toMatchObject({ start: 0, end: w[7]!.start - 0.05, kind: 'head' });
    expect(greetingCut(say('Hello world. This is a demo.'))).toBeNull();
    expect(greetingCut(say("Hi, I'm Sarah and today we bake bread with only three things."))).toBeNull();
    expect(greetingCut(say('Hey guys, welcome back.'))).toBeNull(); // nothing after it
    expect(greetingCut(say('Today we test the fastest laptop.'))).toBeNull();
  });

  it('does not cut fillers when the transcript is absent', () => {
    const cuts = proposeCuts(5, [{ start: 1, end: 2 }], { minSilence: 0.7, padding: 0.15, removeFillers: true }, []);
    expect(cuts.every((c) => c.kind !== 'filler')).toBe(true);
  });

  it('emphasis-aware pacing: holds a longer beat after a strong line, tightens flat stretches', () => {
    // Phrase A ("innovation.") ends a sentence, is content-heavy, and the speaker dwelt (1.2 s pause).
    // Phrase B ("and the") is function words with a short pause. Same silences fed both with and without pacing.
    const words = [
      { text: 'innovation.', start: 0.0, end: 1.0 },
      { text: 'and', start: 2.2, end: 2.4 }, { text: 'the', start: 2.4, end: 2.6 },
      { text: 'end', start: 3.4, end: 3.8 },
    ];
    const silences = [{ start: 1.0, end: 2.2 }, { start: 2.6, end: 3.4 }];
    const opts = { minSilence: 0.5, padding: 0.15, removeFillers: false } as const;

    const paced = proposeCuts(5, silences, { ...opts, pacing: { maxHold: 0.8 } }, words);
    const flat = proposeCuts(5, silences, opts, words);
    expect(paced).toHaveLength(2); expect(flat).toHaveLength(2);

    const beatAfterA = paced[0]!.start - 1.0; // pause retained after the emphasised line
    const beatAfterB = paced[1]!.start - 2.6; // pause retained after the flat line
    expect(beatAfterA).toBeGreaterThan(beatAfterB + 0.25);   // the strong line breathes longer
    expect(beatAfterA).toBeGreaterThan(0.5);                 // a real held beat, not just padding
    expect(paced[0]!.reason).toMatch(/beat after an emphasised line/);

    // Without pacing both pauses collapse to the same fixed padding (opt-in, backward compatible).
    expect(flat[0]!.start - 1.0).toBeCloseTo(0.15);
    expect(flat[1]!.start - 2.6).toBeCloseTo(0.15);
  });

  it('vocal energy earns a beat: an energetically delivered line is held longer than a flat one', () => {
    // A function-word line ("and the") with no sentence-final punctuation — the transcript alone sees
    // little emphasis. Same words, same 1 s pause, three deliveries: no energy signal, loud, and flat.
    const words = [{ text: 'and', start: 0.0, end: 0.3 }, { text: 'the', start: 0.3, end: 0.6 }, { text: 'next', start: 1.6, end: 2.0 }];
    const silences = [{ start: 0.6, end: 1.6 }];
    const opts = { minSilence: 0.5, padding: 0.15, removeFillers: false, pacing: { maxHold: 0.8 } } as const;

    const noEnergy = proposeCuts(5, silences, opts, words);          // transcript-only emphasis
    const loud = proposeCuts(5, silences, opts, words, () => 1);     // same line, energetic delivery
    const flatDelivery = proposeCuts(5, silences, opts, words, () => 0); // same line, flat delivery
    const beat = (cs: ReturnType<typeof proposeCuts>) => cs[0]!.start - 0.6;

    expect(beat(loud)).toBeGreaterThan(beat(flatDelivery) + 0.12); // louder delivery is held longer
    expect(beat(loud)).toBeGreaterThan(beat(noEnergy) + 0.1);      // energy adds a beat the words alone miss
    expect(loud[0]!.reason).toMatch(/beat after an emphasised line/);
  });

  it('builds a contiguous video + synced dialogue sequence', () => {
    const tl = emptyTimeline(30, 1920, 1080);
    const keep = [{ start: 1, end: 4 }, { start: 5, end: 9 }];
    const out = buildRoughCut(tl, 'vid', keep, { audioAssetId: 'aud', offsetSec: 0.5, audioDuration: 20 });
    const v = out.tracks.find((t) => t.kind === 'video')!.clips;
    const a = out.tracks.find((t) => t.kind === 'dialogue')!.clips;
    expect(v.map((c) => [c.start, c.duration, c.sourceIn, c.volume])).toEqual([[0, 90, 30, 0], [90, 120, 150, 0]]);
    expect(a.map((c) => [c.start, c.duration, c.sourceIn])).toEqual([[0, 90, 45], [90, 120, 165]]);
    expect(timelineDuration(out)).toBe(210);
    expect(validateTimeline(out)).toEqual([]);
  });

  it('clips to the overlap when clean audio starts later', () => {
    const tl = emptyTimeline(30, 1920, 1080);
    const out = buildRoughCut(tl, 'vid', [{ start: 0, end: 4 }], { audioAssetId: 'aud', offsetSec: -2, audioDuration: 100 });
    const a = out.tracks.find((t) => t.kind === 'dialogue')!.clips[0]!;
    expect([a.sourceIn, a.duration]).toEqual([0, 60]);
  });
});

describe('captions follow the edit', () => {
  it('maps source words through cut clips onto timeline time', () => {
    let tl = emptyTimeline(10, 1920, 1080);
    tl = buildRoughCut(tl, 'vid', [{ start: 0, end: 2 }, { start: 5, end: 7 }], null);
    const words = timelineWords(tl, new Map([['vid', [
      { start: 0, end: 2, text: 'Hello there.', words: [{ text: 'Hello', start: 0.2, end: 0.6 }, { text: 'there.', start: 0.7, end: 1.2 }] },
      { start: 3, end: 4, text: 'cut words', words: [{ text: 'cut', start: 3, end: 3.5 }, { text: 'words', start: 3.5, end: 4 }] },
      { start: 5, end: 7, text: 'Second part', words: [{ text: 'Second', start: 5.1, end: 5.5 }, { text: 'part', start: 5.6, end: 6 }] },
    ]]]));
    expect(words.map((w) => w.text)).toEqual(['Hello', 'there.', 'Second', 'part']);
    expect(words[2]!.start).toBeCloseTo(2.1);
    const caps = captionClips(tl, words, 42);
    expect(caps.map((c) => c.text)).toEqual(['Hello there.', 'Second part']);
    expect(caps[1]!.start).toBe(21);
    expect(caps[1]!.words![0]!.start).toBe(0);
  });
});

describe('captions where only some clips have clean audio', () => {
  it('reads the clean audio where it plays and the footage everywhere else', () => {
    const tl = buildRoughCut(emptyTimeline(10, 1920, 1080), 'one', [{ start: 0, end: 2 }], { audioAssetId: 'clean', offsetSec: 0, audioDuration: 9 });
    const v = tl.tracks.find((t) => t.kind === 'video')!;
    v.clips.push({ ...v.clips[0]!, id: 'second', assetId: 'two', start: 20, volume: 1 });
    const say = (text: string) => [{ start: 0, end: 1, text, words: [{ text, start: 0, end: 1 }] }];
    expect(timelineWords(tl, new Map([['one', say('scratch')], ['clean', say('clean')], ['two', say('own')]])).map((w) => w.text)).toEqual(['clean', 'own']);
  });
});

describe('b-roll', () => {
  it('ranks by keyword overlap and explains why', () => {
    const p = proposeBroll(
      [{ start: 1, end: 4, text: 'We roast the coffee beans every morning' }, { start: 5, end: 8, text: 'Thanks for watching' }],
      [
        { id: 'a', name: 'coffee-roaster', text: 'beans roasting in drum', duration: 10 },
        { id: 'b', name: 'city skyline', text: '', duration: 10 },
      ],
    );
    expect(p).toHaveLength(1);
    expect(p[0]!.ranked[0]!.assetId).toBe('a');
    expect(p[0]!.reason).toMatch(/coffee/);
  });
});
