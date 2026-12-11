import { describe, expect, it } from 'vitest';
import { blueprintProblems, isPlaceholderCopy, sanitizeBlueprint, textOverlap, type Capabilities } from '../src/ai/blueprint';
import { ideaShotTimings, LEAD_SEC, TAIL_SEC, timingTotal } from '../src/ai/production/ideaTiming';
import { phrases } from '../src/ai/production/compose';
import { shotPrompt } from '../src/ai/shotDirector';
import { sanitizeScenes } from '../src/ai/creative';

const CAPS: Capabilities = { motionScenes: true, stills: null, stock: null, tts: 'piper:test' };

const raw = (over: Record<string, unknown> = {}) => ({
  analysis: { subject: 'perfume', message: 'quiet luxury', audience: 'adults', objective: 'desire', emotion: 'calm -> desire', format: 'ad', platform: 'instagram', assumptions: ['no brand name given'], avoidClaims: ['longevity hours'] },
  concept: 'A bottle born from mist.', narrative: 'Mist, then glass, then the name.', toneAndStyle: 'dark, warm, slow',
  direction: { palette: ['#120c0a', '#3b2418', '#d9b26f'], typeface: 'Georgia', lighting: 'low key, warm rim', motionLanguage: 'slow eased drifts', editingLanguage: 'long dissolves', rationale: 'luxury reads as restraint' },
  needsVoiceover: true, musicDirection: 'slow strings',
  scenes: [
    { index: 7, durationSec: 5, purpose: 'hook', narration: 'It begins as a whisper.', textRole: 'caption', render: 'scene3d', visual: 'warm mist', shot: { size: 'wide', camera: 'push-in' }, transition: 'fade' },
    { index: 7, durationSec: 5, purpose: 'reveal', narration: 'Then it takes shape.', textRole: 'headline', onScreenText: 'Shaped by light', render: 'scene3d', visual: 'glass bottle', shot: { size: 'close-up', camera: 'orbit' }, transition: 'dissolve' },
    { index: 7, durationSec: 5, purpose: 'cta', narration: '', textRole: 'cta', onScreenText: 'Wear the evening', render: 'bogus', visual: 'bottle hero', shot: { size: 'macro', camera: 'zoom-wild' }, transition: 'whip' },
    ...((over.extra as any[]) ?? []),
  ],
  ...over,
});

describe('idea-only blueprint', () => {
  it('normalises a model-written plan: re-indexes shots, enforces enums, keeps art direction', () => {
    const c = sanitizeBlueprint(raw());
    expect(c.scenes.map((s) => s.index)).toEqual([0, 1, 2]);
    expect(c.scenes[2]!.render).toBe('scene3d');      // unknown render kind -> safe default
    expect(c.scenes[2]!.shot!.camera).toBe('push-in'); // unknown camera move -> safe default
    expect(c.scenes[2]!.transition).toBe('dissolve');  // unknown transition -> dissolve
    expect(c.scenes[0]!.onScreenText).toBeUndefined();  // captions-only shots carry no headline
    expect(c.direction!.typeface).toBe('Georgia');
    expect(c.direction!.palette).toEqual(['#120c0a', '#3b2418', '#d9b26f']);
    expect(c.analysis!.avoidClaims).toContain('longevity hours');
  });

  it("keeps a motion shot's skill kit, defaults an unknown one to base, and gives stock shots none", () => {
    const shot = { durationSec: 4, purpose: 'mechanism', textRole: 'caption', shot: {} };
    const c = sanitizeBlueprint(raw({ extra: [
      { ...shot, narration: 'The tide table.', render: 'motion2d', kit: 'data', visual: 'a tide chart' },
      { ...shot, narration: 'It sparkles.', render: 'motion2d', kit: 'sparkles', visual: 'a glowing sea' },
      { ...shot, narration: 'A real beach.', render: 'stock', kit: 'data', visual: 'a beach at low tide' },
    ] }));
    expect(c.scenes.map((s) => s.kit)).toEqual(['base', 'base', 'base', 'data', 'base', undefined]);
  });

  it("a storyboard revision keeps each shot's kit and drops one it does not know", () => {
    const revised = sanitizeScenes([
      { index: 0, durationSec: 4, visual: 'a tide chart', render: 'motion2d', kit: 'data' },
      { index: 1, durationSec: 4, visual: 'a glowing sea', render: 'motion2d', kit: 'sparkles' },
    ]);
    expect(revised.map((s) => s.kit)).toEqual(['data', undefined]);
  });

  it('flags plans that cannot be produced well, as instructions for the rewrite', () => {
    const ok = sanitizeBlueprint(raw());
    expect(blueprintProblems(ok, 15, CAPS)).toEqual([]);
    const bad = sanitizeBlueprint(raw({
      concept: 'Here is the big idea.',
      scenes: [
        { durationSec: 3, narration: 'This line has far too many words to ever be spoken aloud inside three short seconds of screen time.', textRole: 'headline', onScreenText: 'far too many words spoken aloud', render: 'still', shot: { size: 'wide', camera: 'static' } },
        { durationSec: 3, narration: 'Fine.', shot: { size: 'wide', camera: 'static' } },
      ],
    }));
    const p = blueprintProblems(bad, 30, CAPS).join(' | ');
    expect(p).toMatch(/Only 2 shot/);
    expect(p).toMatch(/sum to 6s but the target is 30s/);
    expect(p).toMatch(/Placeholder copy/);
    expect(p).toMatch(/cannot be spoken/);
    expect(p).toMatch(/repeats the narration/);
    expect(p).toMatch(/"still" is not available/);
    expect(p).toMatch(/same framing/);
  });

  it('detects placeholder copy and narration repeated as on-screen text', () => {
    expect(isPlaceholderCopy('And here is why it matters.')).toBe(true);
    expect(isPlaceholderCopy('Cocoa from a single valley.')).toBe(false);
    expect(textOverlap('Every drop of rain finds the sea.', 'the rain finds the sea')).toBeGreaterThan(0.6);
    expect(textOverlap('Every drop of rain finds the sea.', 'Plastic lasts forever')).toBe(0);
  });

  it('times shots on the measured narration: a long line lengthens its shot, a short one keeps the plan', () => {
    const scenes = [{ index: 0, durationSec: 4, transition: 'fade' }, { index: 1, durationSec: 4, transition: 'cut' }, { index: 2, durationSec: 4, transition: 'dissolve' }];
    const t = ideaShotTimings(scenes, [{ scene: 0, offset: 0, duration: 6 }, { scene: 1, offset: 6, duration: 1.5 }]);
    expect(t[0]!.length).toBeCloseTo(LEAD_SEC + 6 + TAIL_SEC); // the line needs more than the planned 4 s
    expect(t[1]!.overlap).toBe(0);                              // hard cut
    expect(t[1]!.start).toBeCloseTo(t[0]!.length);
    expect(t[1]!.length).toBe(4);                               // short line: planned duration holds
    expect(t[1]!.speech).toMatchObject({ offset: 6, duration: 1.5 });
    expect(t[1]!.speech!.start).toBeCloseTo(t[1]!.start + LEAD_SEC);
    expect(t[2]!.overlap).toBe(0.5);                            // dissolve overlaps the previous shot
    expect(t[2]!.speech).toBeUndefined();
    expect(timingTotal(t)).toBeCloseTo(t[2]!.start + 4);
  });

  it('splits a caption line into short phrases that exactly cover the spoken span', () => {
    const ph = phrases('Plastic does not disappear, it breaks into smaller pieces that the ocean keeps forever.', 150, 7);
    expect(ph.length).toBe(2);
    expect(ph.every((p) => p.text.split(' ').length <= 8)).toBe(true);
    expect(ph[0]!.start).toBe(0);
    expect(ph[1]!.start).toBe(ph[0]!.dur);
    expect(ph[1]!.start + ph[1]!.dur).toBe(150);
    expect(ph[0]!.words[0]!.start).toBe(0);
  });

  it('briefs a shot with its cinematography, palette and the room its typography needs', () => {
    const c = sanitizeBlueprint(raw());
    const p = shotPrompt({ index: 1, total: 3, durationSec: 5.4, render: 'scene3d', purpose: 'reveal', visual: 'glass bottle', shot: c.scenes[1]!.shot, textRole: 'headline', concept: c.concept, direction: c.direction }, 1280, 720);
    expect(p).toMatch(/orbits around the subject/);
    expect(p).toMatch(/#d9b26f/);
    expect(p).toMatch(/CENTRE of the frame/);
    expect(p).toMatch(/exactly 5\.4 seconds/);
    expect(p).toMatch(/NO text, letters/);
  });
});
