import { describe, expect, it } from 'vitest';
import { hardRejects, technicalScore, weightedScore } from '../src/ai/production/ideaQc';

const okChecks = [
  { id: 'decodable', ok: true, detail: 'h264/aac' }, { id: 'duration', ok: true, detail: '30 s' },
  { id: 'resolution', ok: true, detail: '1280x720' }, { id: 'black_frames', ok: true, detail: 'none' },
  { id: 'frozen_frames', ok: true, warn: false, detail: 'none' }, { id: 'loudness', ok: true, warn: false, detail: '-14 LUFS' },
];
const base = {
  texts: ['Every bottle starts as light.'], items: [{ fallback: false }, { fallback: false }], needsVoice: true, ttsAvailable: true,
  narrated: true, duration: 30, target: 30, checks: okChecks, score: 72,
  review: { dimensions: {}, shots: [] as { shot: number; score: number; notes: string }[], communicatesIdea: true as boolean | null, summary: '', critical: [] as string[] },
};

describe('idea-only QC rules', () => {
  it('weights the eight dimensions as the directive specifies and needs enough of them to score', () => {
    expect(weightedScore({ creative: 10, narrative: 10, visual: 10, cinematography: 10, motion: 10, editing: 10, audio: 10, technical: 10 })).toBe(100);
    // visual carries 20%: a 0 there costs twice what a 0 in motion does
    const all = { creative: 8, narrative: 8, visual: 8, cinematography: 8, motion: 8, editing: 8, audio: 8, technical: 8 };
    expect(weightedScore({ ...all, visual: 0 })).toBe(64);
    expect(weightedScore({ ...all, motion: 0 })).toBe(72);
    expect(weightedScore({ technical: 9 })).toBeNull();
  });

  it('scores the technical dimension from the render checks', () => {
    expect(technicalScore(okChecks)).toBe(10);
    expect(technicalScore(okChecks.map((c) => (c.id === 'frozen_frames' ? { ...c, warn: true } : c)))).toBe(9);
    expect(technicalScore(okChecks.map((c) => (c.id === 'duration' ? { ...c, ok: false } : c)))).toBe(6);
  });

  it('passes a clean film', () => {
    expect(hardRejects(base)).toEqual([]);
  });

  it('rejects regardless of score: placeholder copy, fallback visuals, missing narration, short or broken renders', () => {
    const r = (over: Partial<typeof base>) => hardRejects({ ...base, ...over }).join(' | ');
    expect(r({ texts: ['Here is the big idea.'] })).toMatch(/Placeholder copy/);
    expect(r({ items: [{ fallback: true }, { fallback: true }] })).toMatch(/every shot is a procedural fallback/);
    expect(r({ items: [{ fallback: true }, { fallback: true }, { fallback: false }] })).toMatch(/2 of 3 shots/);
    expect(r({ narrated: false })).toMatch(/needs narration/);
    expect(r({ narrated: false, ttsAvailable: false })).toBe(''); // no voice available: honestly unvoiced, not a defect
    expect(r({ duration: 12 })).toMatch(/under half/);
    expect(r({ checks: okChecks.map((c) => (c.id === 'black_frames' ? { ...c, ok: false, detail: '3.0-5.0s' } : c)) })).toMatch(/black_frames/);
    expect(r({ review: { ...base.review, communicatesIdea: false } })).toMatch(/does not communicate/);
    expect(r({ review: { ...base.review, critical: ['Caption overlaps the headline in shot 2'] } })).toMatch(/Caption overlaps/);
    expect(r({ score: 31 })).toMatch(/below the 40\/100/);
    expect(r({ score: 95, texts: ['lorem ipsum'] })).toMatch(/Placeholder/); // a high score never hides a hard failure
  });
});
