import { describe, expect, it } from 'vitest';
import { beatTimes, captionBand, cueCheck, sceneHits, soundTable, textHolds, transitionGrammar, type SoundRow, wordHooks } from '../studio/checks.mjs';
import { parseTimeline, type FilmTimeline, type WordsFile } from '../src/ai/crew/timeline';

const BEAT = 60 / 96; // 0.625 s
const base = (): FilmTimeline => ({
  fps: 30, durationSec: 8, bpm: 96,
  lines: [{ scene: 0, start: 0.625, end: 3.125, text: 'Two things matter' }],
  words: [{ id: 'w0', text: 'Two', start: 0.625, end: 0.9, line: 0 }, { id: 'w1', text: 'things', start: 1.25, end: 1.6, line: 0 }],
  sections: [{ id: 'hook', scene: 0, t: 0, beats: 8 }],
  hits: [
    { id: 'h1', t: BEAT * 2, kind: 'cut', scene: 0 },
    { id: 'h2', t: BEAT * 4, kind: 'accent', scene: 0 },
    { id: 'h3', t: 1.25, kind: 'word', scene: 0, word: 'w1' },
  ],
  silences: [],
});
const words = (): WordsFile => ({ lines: [{ line: 0, scene: 0, durationSec: 2.5, text: 'Two things matter', words: [{ id: 'w0', text: 'Two', start: 0, end: 0.275 }, { id: 'w1', text: 'things', start: 0.625, end: 0.975 }] }] });

describe('parseTimeline', () => {
  it('accepts a good timeline and an optional section bpm', () => {
    const tl = base();
    tl.sections[0]!.bpm = 100;
    expect(parseTimeline(tl)).toEqual({ timeline: tl, problems: [] });
  });
  it('rejects a bad one with sentences', () => {
    const r = parseTimeline({ ...base(), fps: 0, hits: [{ id: 'h', t: 1, kind: 'wink', scene: 0 }] });
    expect(r.timeline).toBeNull();
    expect(r.problems.join('\n')).toMatch(/fps/);
    expect(r.problems.join('\n')).toMatch(/hits\.0\.kind/);
  });
});

describe('beatTimes', () => {
  it('uses the section bpm when present, else the film bpm', () => {
    const tl = base();
    tl.sections = [{ id: 'a', scene: 0, t: 0, beats: 2 }, { id: 'b', scene: 1, t: 10, beats: 2, bpm: 120 }];
    expect(beatTimes(tl)).toEqual([0, BEAT, 10, 10.5]);
  });
});

describe('cueCheck', () => {
  it('passes a 96 BPM 30 fps fixture', () => {
    expect(cueCheck(base(), words())).toEqual({ ok: true, problems: [] });
  });
  it('fails a hit 2 frames off its beat', () => {
    const tl = base();
    tl.hits[1]!.t = BEAT * 4 + 0.06;
    const r = cueCheck(tl, words());
    expect(r.ok).toBe(false);
    expect(r.problems).toContain('Hit h2 is 0.06 s off the nearest beat');
  });
  it('passes the same film at 24 fps with hits on 24-fps-rounded beats', () => {
    const tl = base();
    tl.fps = 24;
    for (const h of tl.hits) if (h.kind !== 'word') h.t = Math.round(h.t * 24) / 24;
    expect(cueCheck(tl, words())).toEqual({ ok: true, problems: [] });
  });
  it('passes a silent scene with no words and two cut hits', () => {
    const tl = base();
    tl.lines = []; tl.words = [];
    tl.hits = [{ id: 'c1', t: BEAT, kind: 'cut', scene: 0 }, { id: 'c2', t: BEAT * 3, kind: 'cut', scene: 0 }];
    tl.durationSec = 4;
    expect(cueCheck(tl, { lines: [] })).toEqual({ ok: true, problems: [] });
  });
  it('fails a word hit away from its word', () => {
    const tl = base();
    tl.hits[2]!.t = 1.5;
    expect(cueCheck(tl, words()).problems[0]).toMatch(/^Hit h3 is 0\.25 s off word w1/);
  });
  it('fails a line whose length differs from its voice, overlapping lines, and a short film', () => {
    const tl = base();
    tl.lines = [{ scene: 0, start: 0.625, end: 3.625, text: 'a' }, { scene: 1, start: 3.0, end: 9, text: 'b' }];
    tl.durationSec = 8;
    const p = cueCheck(tl, words()).problems.join('\n');
    expect(p).toMatch(/Line 0 lasts 3\.00 s but its voice is 2\.50 s/);
    expect(p).toMatch(/overlap/);
    expect(p).toMatch(/last line ends at 9\.00 s/);
  });
});

describe('textHolds', () => {
  it('passes captions covering their words and a long enough title', () => {
    const r = textHolds({ cues: [
      { id: 'c1', kind: 'caption', text: 'Two things', t0: 0.5, t1: 1.7, wordStart: 0.625, wordEnd: 1.6 },
      { id: 't1', kind: 'title', text: 'Hello Planets', t0: 0, t1: 2.3 },
    ] });
    expect(r).toEqual({ ok: true, problems: [] });
  });
  it('fails a 12-letter title held 1.6 s', () => {
    const r = textHolds({ cues: [{ id: 't1', kind: 'title', text: 'Hello Planets', t0: 0, t1: 1.6 }] });
    expect(r.problems).toEqual(['Title "Hello Planets" is held 1.60 s but needs 2.30 s.']);
  });
  it('fails a caption that opens late or closes early', () => {
    const r = textHolds({ cues: [{ id: 'c1', kind: 'caption', text: 'Two things', t0: 0.7, t1: 1.5, wordStart: 0.625, wordEnd: 1.6 }] });
    expect(r.problems).toHaveLength(2);
  });
});

describe('transitionGrammar', () => {
  const seam = (after: number, kind: string) => ({ after, kind, at: after * 4 });
  it('passes a varied set', () => {
    const kinds = ['cut', 'wipe', 'push', 'zoom', 'wipe', 'cut'];
    expect(transitionGrammar(kinds.map((k, i) => seam(i, k)))).toEqual({ ok: true, problems: [] });
  });
  it('fails 6 seams that are all cut', () => {
    const r = transitionGrammar([0, 1, 2, 3, 4, 5].map((i) => seam(i, 'cut')));
    expect(r.ok).toBe(false);
    expect(r.problems).toHaveLength(2);
  });
  it('always rejects a crossfade, even with few seams', () => {
    expect(transitionGrammar([seam(0, 'crossfade')]).ok).toBe(false);
  });
  it('does not apply the variety rules below 4 seams', () => {
    expect(transitionGrammar([seam(0, 'cut'), seam(1, 'cut')]).ok).toBe(true);
  });
});

describe('captionBand', () => {
  it('fails a box with bottom 1700 on 1080x1920', () => {
    const r = captionBand([{ text: 'Big claim', box: [100, 1600, 800, 100] }], 1080, 1920);
    expect(r.ok).toBe(false);
    expect(r.problems[0]).toMatch(/1574\.40/);
  });
  it('passes bottom 880 on 1920x1080', () => {
    expect(captionBand([{ text: 'Big claim', box: [100, 780, 800, 100] }], 1920, 1080).ok).toBe(true);
  });
});

describe('sceneHits', () => {
  it('passes when every accent/reveal has an event within a frame', () => {
    expect(sceneHits([{ t: BEAT * 4 + 0.01, what: 'pop' }], base(), 0)).toEqual({ ok: true, problems: [] });
  });
  it('fails a hit with no event, ignoring other scenes and kinds', () => {
    const tl = base();
    tl.hits.push({ id: 'h9', t: 6, kind: 'reveal', scene: 1 });
    const r = sceneHits([{ t: 2, what: 'pop' }], tl, 0);
    expect(r.problems).toEqual(['Scene 0 has no event within one frame of accent hit h2 at 2.50 s.']);
  });
});

describe('soundTable', () => {
  const row = (id: string, o: Partial<SoundRow>): SoundRow => ({ id, layer: 'foley', t: 0, dur: 1, source: 'found', gainDb: 0, pan: 0, file: `${id}.wav`, ...o });
  const tl = (): FilmTimeline => ({ ...base(), hits: [{ id: 'c1', t: 3, kind: 'cut', scene: 0 }, { id: 'c2', t: 6, kind: 'cut', scene: 1 }] });
  const good = (): { rows: SoundRow[] } => ({ rows: [
    row('s1', { layer: 'silence', source: 'none', file: undefined, t: 1, dur: 0.5 }),
    row('s2', { layer: 'silence', source: 'none', file: undefined, t: 4, dur: 0.5 }),
    row('j1', { t: 2.7, dur: 1, link: 'J' }),
    row('l1', { t: 5.5, dur: 0.8, link: 'L' }),
  ] });
  it('passes a complete table', () => {
    expect(soundTable(good(), tl())).toEqual({ ok: true, problems: [] });
  });
  it('fails with one silence', () => {
    const s = good();
    s.rows.splice(1, 1);
    const r = soundTable(s, tl());
    expect(r.ok).toBe(false);
    expect(r.problems[0]).toMatch(/at least two/);
  });
  it('accepts two timeline silences instead of rows', () => {
    const s = good();
    s.rows.splice(0, 2);
    const t = tl();
    t.silences = [{ t: 1, dur: 0.5 }, { t: 4, dur: 0.5 }];
    expect(soundTable(s, t).ok).toBe(true);
  });
  it('fails misplaced links, too few links and a missing file', () => {
    const s = good();
    s.rows[2] = row('j1', { t: 1.0, link: 'J' });
    s.rows[3] = row('l1', { t: 5.5, dur: 0.8, link: 'L', file: undefined });
    const p = soundTable(s, tl()).problems.join('\n');
    expect(p).toMatch(/Row j1 is linked J but is not within 0\.5 s before a cut/);
    expect(p).toMatch(/Only 1 sound row/);
    expect(p).toMatch(/Row l1 has source found but no file/);
  });
});

// Fix round 1: frame tolerance must come from tl.fps, and bad data must fail instead of passing.
describe('fps tolerance (a 0.04 s offset is between 1/30 and 1/24)', () => {
  const BEAT100 = 0.6; // 100 bpm; 0.6 x 24 = 14.4 frames, so 24 fps beats are not whole frames
  const film = (fps: number, offset: number): FilmTimeline => ({
    fps, durationSec: 8, bpm: 100, lines: [], words: [],
    sections: [{ id: 'a', scene: 0, t: 0, beats: 8 }],
    hits: [{ id: 'h1', t: BEAT100 * 2 + offset, kind: 'accent', scene: 0 }],
    silences: [],
  });
  it('cueCheck: fails at 30 fps, passes at 24 fps', () => {
    expect(cueCheck(film(30, 0.04), { lines: [] }).problems).toEqual(['Hit h1 is 0.04 s off the nearest beat']);
    expect(cueCheck(film(24, 0.04), { lines: [] })).toEqual({ ok: true, problems: [] });
  });
  it('cueCheck: passes at 24 fps with a hit on the 24-fps frame nearest a 100 bpm beat', () => {
    const tl = film(24, 0);
    tl.hits[0]!.t = Math.round(BEAT100 * 3 * 24) / 24; // 1.8 s -> 43/24
    expect(cueCheck(tl, { lines: [] }).ok).toBe(true);
  });
  it('sceneHits: an event 0.04 s off fails at 30 fps, passes at 24 fps', () => {
    const events = [{ t: BEAT100 * 2 + 0.04, what: 'pop' }];
    expect(sceneHits(events, film(30, 0), 0).ok).toBe(false);
    expect(sceneHits(events, film(24, 0), 0).ok).toBe(true);
  });
});

describe('bad data fails instead of passing', () => {
  it('captionBand: a box with no h, a string h, or a NaN y', () => {
    for (const box of [[0, 1700, 800], [0, 1700, 800, '100'], [0, NaN, 800, 100]]) {
      const r = captionBand([{ text: 'Big claim', box }] as never, 1080, 1920);
      expect(r.ok).toBe(false);
      expect(r.problems[0]).toMatch(/Text "Big claim"/);
    }
  });
  it('captionBand: bad size or missing boxes', () => {
    expect(captionBand([], 1080, NaN).ok).toBe(false);
    expect(captionBand(undefined as never, 1080, 1920).ok).toBe(false);
  });
  it('textHolds: NaN times and a caption with no word anchors', () => {
    expect(textHolds({ cues: [{ id: 't', kind: 'title', text: 'Hi', t0: NaN, t1: 5 }] }).problems[0]).toMatch(/Title "Hi"/);
    expect(textHolds({ cues: [{ id: 'c', kind: 'caption', text: 'Two', t0: 0, t1: NaN, wordStart: 0, wordEnd: 1 }] }).ok).toBe(false);
    const r = textHolds({ cues: [{ id: 'c', kind: 'caption', text: 'Two', t0: 0, t1: 2 }] });
    expect(r.ok).toBe(false);
    expect(r.problems[0]).toMatch(/Caption "Two".*word/);
  });
  it('textHolds: an unknown kind and a missing cues array', () => {
    expect(textHolds({ cues: [{ id: 'x', kind: 'banner', text: 'Hi', t0: 0, t1: 9 }] } as never).ok).toBe(false);
    expect(textHolds({} as never)).toMatchObject({ ok: false });
  });
  it('cueCheck: a NaN hit time and missing arrays are problems, not passes or throws', () => {
    const tl = base();
    tl.hits[1]!.t = NaN;
    expect(cueCheck(tl, words()).problems.join('\n')).toMatch(/Hit h2 has no usable time/);
    expect(cueCheck({ ...base(), lines: undefined } as never, words())).toMatchObject({ ok: false });
    expect(cueCheck(base(), {} as never)).toMatchObject({ ok: false });
    expect(cueCheck({ ...base(), fps: 'x' } as never, words())).toMatchObject({ ok: false });
  });
  it('cueCheck: a NaN line time is a problem', () => {
    const tl = base();
    tl.lines[0]!.end = NaN;
    expect(cueCheck(tl, words()).ok).toBe(false);
  });
  it('transitionGrammar: non-array, bad kind, NaN time', () => {
    expect(transitionGrammar(undefined as never).ok).toBe(false);
    expect(transitionGrammar([{ after: 0, kind: 7, at: 1 }] as never).ok).toBe(false);
    expect(transitionGrammar([{ after: 0, kind: 'cut', at: NaN }] as never).ok).toBe(false);
  });
  it('sceneHits: NaN event time and missing events', () => {
    expect(sceneHits([{ t: NaN, what: 'pop' }], base(), 0).ok).toBe(false);
    expect(sceneHits(undefined as never, base(), 0).ok).toBe(false);
  });
  it('soundTable: missing rows, NaN times, an unknown link', () => {
    expect(soundTable({} as never, base())).toMatchObject({ ok: false });
    const row = (id: string, o: object) => ({ id, layer: 'foley', t: 0, dur: 1, source: 'found', gainDb: 0, pan: 0, file: 'a.wav', ...o });
    const s = { rows: [row('r1', { t: NaN, link: 'J' }), row('r2', { link: 'K' })] };
    const p = soundTable(s as never, { ...base(), hits: [{ id: 'c1', t: 3, kind: 'cut', scene: 0 }] }).problems.join('\n');
    expect(p).toMatch(/Row r1/);
    expect(p).toMatch(/Row r2/);
  });
});

describe('every spoken word is seen', () => {
  const film = { fps: 30, durationSec: 4, bpm: 60, sections: [], hits: [], silences: [], words: [], lines: [{ scene: 0, start: 1, end: 3, text: 'The sea rises 40 metres' }] } as any;
  const said = { lines: [{ line: 0, scene: 0, durationSec: 2, text: '', words: ['The', 'sea', 'rises', '40', 'metres'].map((text, i) => ({ id: `w${i}`, text, start: i * 0.4, end: i * 0.4 + 0.3 })) }] } as any;
  const ev = (t: number, what: string, ...words: string[]) => ({ t, what, words });
  const good = [ev(1.4, 'the sea opens', 'w0', 'w1'), ev(1.8, 'the water lifts', 'w2'), ev(2.2, 'the gauge spins to 40', 'w3'), ev(2.6, 'a ruler grows', 'w4')];
  const check = (e: any[], from = 0, to = 4) => wordHooks(e, film, said, from, to).problems.join(' ');
  it('passes when each word has its event on time', () => expect(check(good)).toBe(''));
  it('names a word nothing shows, and a cheat', () => {
    expect(check(good.slice(0, 3))).toContain('"metres" (w4, 2.60 s)');
    expect(check([...good.slice(0, 2), ev(2.2, 'all at once', 'w3', 'w4')])).toContain('"40" and "metres"');
    expect(check([...good.slice(0, 3), ev(3.4, 'late', 'w4')])).toContain('is spoken at 2.60 s');
    expect(check([...good, ev(3, 'x', 'w9')])).toContain('w9');
    expect(check([ev(1, 'fade', 'w0'), ev(1.4, 'fade', 'w1'), ev(1.8, 'fade', 'w2'), ev(2.2, 'fade', 'w3'), ev(2.6, 'fade', 'w4')])).toContain('same move');
  });
  it('does not let one event stand for small words far from it', () => {
    const far = { lines: [{ line: 0, scene: 0, durationSec: 2, text: '', words: [['Mountains', 0], ['sea', 0.5], ['ice', 1.5]].map(([text, start], i) => ({ id: `w${i}`, text, start, end: (start as number) + 0.3 })) }] } as any;
    const p = wordHooks([ev(1, 'peaks rise', 'w0', 'w1', 'w2')], film, far, 0, 4).problems.join(' ');
    expect(p).toContain('"ice" (w2, 2.50 s)');
    expect(p).not.toContain('"sea"');
  });
  it('asks only for the words said while the scene is on', () => {
    expect(check(good.slice(0, 2), 0, 2)).toBe('');
    expect(wordHooks([], film, said, 3, 4).ok).toBe(true);
  });
});
