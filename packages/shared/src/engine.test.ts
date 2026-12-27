import { describe, expect, it } from 'vitest';
import {
  addClip, clipEnd, emptyTimeline, EditError, findClip, formatTimecode, makeClip, moveClip, parseSubtitles,
  parseTimecode, removeClip, rescaleTimeline, secondsToFrames, segmentWords, snap, splitClip, splitLongCue,
  pictureOf, timelineDuration, toSrt, toVtt, trimClip, validateTimeline, frameSize, updateClip,
} from './index';

const base = () => {
  const tl = emptyTimeline(30, 1920, 1080);
  return addClip(tl, 'v1', makeClip({ id: 'a', type: 'media', assetId: 'x', start: 30, duration: 90, sourceIn: 60 }));
};

describe('cross-dissolve between touching clips', () => {
  it('holds the first clip under the second and leaves the timeline as it was', () => {
    let tl = addClip(base(), 'v1', makeClip({ id: 'b', type: 'media', assetId: 'y', start: 120, duration: 60, dissolve: 15 }));
    const pic = (id: string) => { const f = findClip(tl, id)!; return pictureOf(f.track, f.clip); };
    expect(pic('a')).toMatchObject({ start: 30, duration: 105, fadeOut: 0 });
    expect(pic('b')).toMatchObject({ start: 120, duration: 60, fadeIn: 15 });
    expect(validateTimeline(tl)).toEqual([]);
    tl = moveClip(tl, 'b', 130); // no longer touching: a plain cut again
    expect([pic('a').duration, pic('b').fadeIn]).toEqual([90, 0]);
  });
});

describe('time', () => {
  it('formats and parses timecode round-trip', () => {
    expect(formatTimecode(3 * 3600 * 30 + 61 * 30 + 7, 30)).toBe('03:01:01:07');
    expect(parseTimecode('03:01:01:07', 30)).toBe(3 * 3600 * 30 + 61 * 30 + 7);
    expect(parseTimecode('1:30.5', 30)).toBe(2715);
    expect(parseTimecode('2.5', 24)).toBe(60);
    expect(parseTimecode('00:00:00:30', 30)).toBeNull();
    expect(parseTimecode('nope', 30)).toBeNull();
    expect(secondsToFrames(1.0167, 30)).toBe(31);
  });
});

describe('timeline ops', () => {
  it('computes duration and rejects overlaps', () => {
    const tl = base();
    expect(timelineDuration(tl)).toBe(120);
    expect(() => addClip(tl, 'v1', makeClip({ type: 'media', assetId: 'y', start: 100, duration: 10 }))).toThrow(EditError);
  });

  it('splits into two contiguous clips with correct source offsets', () => {
    const { timeline, rightId } = splitClip(base(), 'a', 60);
    const left = findClip(timeline, 'a')!.clip;
    const right = findClip(timeline, rightId)!.clip;
    expect([left.start, left.duration, left.sourceIn]).toEqual([30, 30, 60]);
    expect([right.start, right.duration, right.sourceIn]).toEqual([60, 60, 90]);
    expect(clipEnd(left)).toBe(right.start);
    expect(validateTimeline(timeline)).toEqual([]);
    expect(() => splitClip(base(), 'a', 30)).toThrow();
  });

  it('trims start edge moving sourceIn, clamps at source start', () => {
    let tl = trimClip(base(), 'a', 'start', 50);
    expect(findClip(tl, 'a')!.clip).toMatchObject({ start: 50, duration: 70, sourceIn: 80 });
    tl = trimClip(base(), 'a', 'start', 0); // source only has 60 frames before in-point -> start 0 => sourceIn 30
    expect(findClip(tl, 'a')!.clip).toMatchObject({ start: 0, duration: 120, sourceIn: 30 });
    tl = trimClip(base(), 'a', 'end', 10);
    expect(findClip(tl, 'a')!.clip.duration).toBe(1);
  });

  it('keeps fades inside a clip that got shorter, however it got shorter', () => {
    const tl = updateClip(base(), 'a', { fadeIn: 40, fadeOut: 40 });
    const fits = (t: typeof tl, id: string) => { const c = findClip(t, id)!.clip; expect(c.fadeIn + c.fadeOut).toBeLessThanOrEqual(c.duration); return c; };
    expect(fits(trimClip(tl, 'a', 'end', 70), 'a')).toMatchObject({ duration: 40, fadeIn: 20, fadeOut: 20 });
    fits(trimClip(tl, 'a', 'start', 90), 'a');
    fits(updateClip(tl, 'a', { duration: 30 }), 'a');
    const { timeline, rightId } = splitClip(tl, 'a', 45);
    fits(timeline, 'a'); fits(timeline, rightId);
  });

  it('never overlaps touching clips when the frame rate changes', () => {
    let tl = emptyTimeline(30, 1920, 1080);
    for (let i = 0; i < 40; i++) tl = addClip(tl, 'v1', makeClip({ type: 'media', assetId: 'x', start: i * 7, duration: 7 }));
    for (const fps of [24, 25, 60]) {
      const out = rescaleTimeline(tl, fps);
      expect(validateTimeline(out)).toEqual([]);
      const clips = out.tracks.find((t) => t.id === 'v1')!.clips;
      for (let i = 1; i < clips.length; i++) expect(clips[i]!.start, `${fps} fps`).toBe(clipEnd(clips[i - 1]!)); // no gap either
    }
  });

  it('keeps caption words on the speech when a caption is trimmed or split', () => {
    const words = [{ text: 'one', start: 0, end: 20 }, { text: 'two', start: 20, end: 50 }, { text: 'three', start: 50, end: 90 }];
    const tl = addClip(emptyTimeline(30, 1920, 1080), 'c1', makeClip({ id: 'cap', type: 'text', text: 'one two three', start: 100, duration: 90, words }));
    expect(findClip(trimClip(tl, 'cap', 'start', 110), 'cap')!.clip.words!.map((w) => [w.start, w.end])).toEqual([[0, 10], [10, 40], [40, 80]]);
    expect(findClip(trimClip(tl, 'cap', 'start', 90), 'cap')!.clip.words![0]).toMatchObject({ start: 10, end: 30 });
    const { timeline } = splitClip(tl, 'cap', 140);
    expect(findClip(timeline, 'cap')!.clip.words!.at(-1)).toMatchObject({ text: 'two', end: 40 });
  });

  it('moves between compatible tracks only', () => {
    const tl = moveClip(base(), 'a', 200, 'v2');
    expect(findClip(tl, 'a')!.track.id).toBe('v2');
    expect(findClip(tl, 'a')!.clip.start).toBe(200);
    expect(() => moveClip(base(), 'a', 0, 'a1')).toThrow(/audio/);
  });

  it('does not mutate inputs (undo relies on this)', () => {
    const tl = base();
    const snapshot = JSON.stringify(tl);
    splitClip(tl, 'a', 60);
    trimClip(tl, 'a', 'start', 40);
    updateClip(tl, 'a', { volume: 0 });
    removeClip(tl, 'a');
    expect(JSON.stringify(tl)).toBe(snapshot);
  });

  it('snaps within threshold', () => {
    expect(snap(103, [0, 100, 200], 5)).toBe(100);
    expect(snap(110, [0, 100, 200], 5)).toBe(110);
  });

  it('rescales fps', () => {
    const r = rescaleTimeline(base(), 60);
    expect(findClip(r, 'a')!.clip).toMatchObject({ start: 60, duration: 180, sourceIn: 120 });
  });

  it('computes even frame sizes', () => {
    expect(frameSize({ aspect: '9:16', resolution: '720p' })).toEqual({ width: 720, height: 1280 });
    expect(frameSize({ aspect: '16:9', resolution: '2160p' })).toEqual({ width: 3840, height: 2160 });
  });
});

describe('captions', () => {
  const words = [
    { text: 'Hello', start: 0, end: 0.4 },
    { text: 'world.', start: 0.4, end: 0.9 },
    { text: 'This', start: 1.0, end: 1.2 },
    { text: 'is', start: 1.2, end: 1.3 },
    { text: 'after', start: 3.0, end: 3.3 },
  ];
  it('segments on sentence end and pauses', () => {
    const cues = segmentWords(words);
    expect(cues.map((c) => c.text)).toEqual(['Hello world.', 'This is', 'after']);
  });
  it('respects max chars', () => {
    const cues = segmentWords(words, { maxChars: 8, maxDuration: 99, maxGap: 99 });
    expect(cues.every((c) => c.text.length <= 8)).toBe(true);
  });
  const say = (text: string) => text.split(' ').map((t, i) => ({ text: t, start: i * 0.3, end: i * 0.3 + 0.25 }));
  it('shares words with a sentence\'s last cue instead of leaving one word to flash by', () => {
    const cues = segmentWords(say('It takes nine hours from flour to loaf, worth it. Yes.'), { maxChars: 42, maxDuration: 5, maxGap: 0.6 });
    expect(cues.map((c) => c.text)).toEqual(['It takes nine hours from', 'flour to loaf, worth it.', 'Yes.']);
    expect(cues[1]).toMatchObject({ start: 1.5, end: expect.closeTo(2.95) });
    expect(cues.flatMap((c) => c.words!.map((w) => w.text)).join(' ')).toBe('It takes nine hours from flour to loaf, worth it. Yes.');
  });
  it('ends a cue with the sentence in other scripts and inside quotes', () => {
    expect(segmentWords(say('हम उठते हैं। फिर काम।')).map((c) => c.text)).toEqual(['हम उठते हैं।', 'फिर काम।']);
    expect(segmentWords(say('She said "go." Then left.')).map((c) => c.text)).toEqual(['She said "go."', 'Then left.']);
  });
  it('splits long sentence cues by time', () => {
    const parts = splitLongCue({ start: 0, end: 10, text: 'one two three four five six seven eight nine ten eleven twelve thirteen' }, 20);
    expect(parts.length).toBeGreaterThan(1);
    expect(parts[0]!.start).toBe(0);
    expect(parts[parts.length - 1]!.end).toBeCloseTo(10);
  });
  it('round-trips SRT and VTT', () => {
    const cues = [{ start: 1.5, end: 3.25, text: 'Line one' }, { start: 3600.001, end: 3601, text: 'Later' }];
    const srt = toSrt(cues);
    expect(srt).toContain('00:00:01,500 --> 00:00:03,250');
    expect(parseSubtitles(srt)).toEqual(cues);
    const vtt = toVtt(cues);
    expect(vtt.startsWith('WEBVTT')).toBe(true);
    expect(parseSubtitles(vtt)).toEqual(cues);
  });
  it('strips tags and rejects garbage', () => {
    expect(parseSubtitles('1\n00:00:01.000 --> 00:00:02.000 align:start\n<b>Hi</b>')[0]!.text).toBe('Hi');
    expect(() => parseSubtitles('not subtitles')).toThrow();
  });
});
