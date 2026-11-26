import { describe, expect, it } from 'vitest';
import { clipEnd, emptyTimeline, makeClip, type Clip, type Timeline, type Word } from '@cutroom/shared';
import { captionClips } from '../src/editing';
import { buildAss } from '../src/render/plan';

// Phase 9 (Captions) strengthening: reading-speed (CPS) governance + minimum on-screen time + an
// inter-cue gap. The generator now holds each cue long enough to read, using the pause that follows it,
// instead of leaving fast/flash cues that the QC check would flag as "hard to read".

const fps = 30;
// A 30 s timeline (one video clip establishes the content length that captions must stay within).
const tl: Timeline = {
  ...emptyTimeline(fps, 1920, 1080),
  tracks: emptyTimeline(fps, 1920, 1080).tracks.map((t) =>
    t.kind === 'video' ? { ...t, clips: [makeClip({ type: 'media', assetId: 'v', start: 0, duration: 30 * fps })] } : t),
};
const onScreen = (c: { start: number; duration: number }) => c.duration / fps;
const cps = (text: string, seconds: number) => text.replace(/\s/g, '').length / seconds;

describe('captions: reading-speed governance', () => {
  it('extends a too-fast cue into the following pause so it is readable', () => {
    // 25 characters spoken in 1.0 s = 25 CPS (unreadable), then a long pause before the next cue.
    const words: Word[] = [
      { text: 'the', start: 0.0, end: 0.2 }, { text: 'quick', start: 0.2, end: 0.4 }, { text: 'brown', start: 0.4, end: 0.6 },
      { text: 'fox', start: 0.6, end: 0.8 }, { text: 'jumps', start: 0.8, end: 0.9 }, { text: 'over', start: 0.9, end: 1.0 },
      { text: 'Later.', start: 6.0, end: 6.3 },
    ];
    const clips = captionClips(tl, words, 42);
    expect(clips).toHaveLength(2);
    const [fast] = clips;
    const spokenSpan = 1.0;
    // The problem is real: read at spoken speed the cue is well over the 20 CPS the QC check warns at.
    expect(cps(fast!.text!, spokenSpan)).toBeGreaterThan(20);
    // After the pass it is held longer than it was spoken, and now reads at a sane speed.
    expect(onScreen(fast!)).toBeGreaterThan(spokenSpan);
    expect(cps(fast!.text!, onScreen(fast!))).toBeLessThanOrEqual(20);
  });

  it('holds a flash cue on screen for a readable minimum', () => {
    const words: Word[] = [{ text: 'Hi.', start: 5.0, end: 5.1 }]; // 0.1 s flash
    const [only] = captionClips(tl, words, 42);
    expect(onScreen(only!)).toBeGreaterThanOrEqual(0.99); // ~ the 1.0 s minimum
  });
});

describe('captions: layout invariants', () => {
  it('never overlaps the next cue and leaves a visible gap; stays within the video', () => {
    const words: Word[] = [
      { text: 'first', start: 0.0, end: 0.3 }, { text: 'line.', start: 0.3, end: 0.6 },
      { text: 'second', start: 1.0, end: 1.3 }, { text: 'line.', start: 1.3, end: 1.6 },
      { text: 'third', start: 2.0, end: 2.3 }, { text: 'line.', start: 2.3, end: 2.6 },
    ];
    const clips = captionClips(tl, words, 42);
    expect(clips.length).toBeGreaterThanOrEqual(3);
    for (let i = 0; i + 1 < clips.length; i++) {
      // At least a 2-frame blank between consecutive captions, so the change is visible.
      expect(clips[i + 1]!.start - clipEnd(clips[i]!)).toBeGreaterThanOrEqual(2);
    }
    expect(clipEnd(clips[clips.length - 1]!) / fps).toBeLessThanOrEqual(30 + 1e-9);
  });
});

// Phase 9 follow-up: the AI-Production pipeline animates captions word-by-word (karaoke highlight),
// while the manual /captions/generate route stays plain. Both share one builder (captionClips).
describe('captions: AI-production word-by-word highlight', () => {
  const words: Word[] = [
    { text: 'Raw', start: 0.0, end: 0.4 }, { text: 'footage', start: 0.4, end: 0.9 }, { text: 'in.', start: 0.9, end: 1.3 },
  ];
  const withCaptionTrack = (clips: Clip[]): Timeline => ({
    ...tl,
    tracks: [...tl.tracks.filter((t) => t.kind !== 'caption'),
      { id: 'cap', kind: 'caption', name: 'Captions', muted: false, hidden: false, solo: false, volume: 1, duck: false, clips }],
  });

  it('the AI path animates captions word-by-word and renders karaoke ASS (kf + colour sweep)', () => {
    const clips = captionClips(tl, words, 42, 'wordByWord');
    expect(clips[0]!.animation).toBe('wordByWord');
    expect(clips[0]!.words?.length).toBeGreaterThan(1); // per-word timings carried for the sweep
    const ass = buildAss(withCaptionTrack(clips), true);
    expect(ass).toMatch(/\\kf\d+/);   // per-word karaoke timing tags
    expect(ass).toContain('\\1c');     // primary colour set inline (base of the word sweep)
  });

  it('the default (manual) path stays plain — no karaoke', () => {
    const clips = captionClips(tl, words, 42); // default animation 'none'
    expect(clips[0]!.animation).toBe('none');
    const ass = buildAss(withCaptionTrack(clips), true);
    expect(ass).not.toMatch(/\\kf\d+/);
  });
});
