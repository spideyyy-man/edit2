import { describe, expect, it } from 'vitest';
import {
  addClip, clipEnd, emptyTimeline, EditError, findClip, formatTimecode, makeClip, moveClip, parseSubtitles,
  parseTimecode, removeClip, rescaleTimeline, secondsToFrames, segmentWords, snap, splitClip, splitLongCue,
  timelineDuration, toSrt, toVtt, trimClip, validateTimeline, frameSize, updateClip,
} from './index';

const base = () => {
  const tl = emptyTimeline(30, 1920, 1080);
  return addClip(tl, 'v1', makeClip({ id: 'a', type: 'media', assetId: 'x', start: 30, duration: 90, sourceIn: 60 }));
};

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
