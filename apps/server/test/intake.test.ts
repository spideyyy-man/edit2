import { describe, it, expect } from 'vitest';
import { classifyIntake, aspectForFootage, type AssetSummary } from '../src/ai/intake';
import { planProductionStages } from '../src/ai/production/stages';

const A = (p: Partial<AssetSummary>): AssetSummary => ({
  id: Math.random().toString(36).slice(2), kind: 'video', role: 'aroll', hasAudio: true, durationSec: 60, ...p,
});

const stage = (r: ReturnType<typeof classifyIntake>, key: string) => r.stagePlan.find((s) => s.key === key)!;

describe('intake classification', () => {
  it('Scenario 1: video + separate clean audio', () => {
    const r = classifyIntake({ assets: [A({ kind: 'video', role: 'aroll' }), A({ kind: 'audio', role: 'voiceover' })] });
    expect(r.scenario).toBe('video_plus_audio');
    expect(stage(r, 'sync').applies).toBe(true);
    expect(stage(r, 'transcript').applies).toBe(true);
  });

  it('Scenario 2: audio-only narration generates visuals, skips sync', () => {
    const r = classifyIntake({ assets: [A({ kind: 'audio', role: 'voiceover', durationSec: 120, speechRatio: 0.6 })] });
    expect(r.scenario).toBe('audio_only');
    expect(r.audioContent).toBe('narration');
    expect(stage(r, 'sync').applies).toBe(false);
    expect(stage(r, 'transcript').applies).toBe(true);
    expect(stage(r, 'captions').applies).toBe(true);
  });

  it('Scenario 2b: music-only does NOT force transcript or captions', () => {
    const r = classifyIntake({ assets: [A({ kind: 'audio', role: 'music', durationSec: 180, speechRatio: 0.0 })] });
    expect(r.scenario).toBe('audio_only');
    expect(r.audioContent).toBe('music');
    expect(stage(r, 'transcript').applies).toBe(false);
    expect(stage(r, 'captions').applies).toBe(false);
  });

  it('Scenario 2c: long speech reads as podcast', () => {
    const r = classifyIntake({ assets: [A({ kind: 'audio', role: 'other', durationSec: 40 * 60, speechRatio: 0.7 })] });
    expect(r.scenario).toBe('audio_only');
    expect(r.audioContent).toBe('podcast');
  });

  it('Scenario 3: video-only, no separate clean audio', () => {
    const r = classifyIntake({ assets: [A({ kind: 'video', role: 'aroll', hasAudio: true, speechRatio: 0.4 })] });
    expect(r.scenario).toBe('video_only');
    expect(stage(r, 'sync').applies).toBe(false);
    expect(r.counts.videoWithUsableAudio).toBe(1);
  });

  it('Scenario 3b: video with music track but no clean speech audio stays video_only', () => {
    const r = classifyIntake({ assets: [A({ kind: 'video', role: 'broll', hasAudio: false, speechRatio: 0 }), A({ kind: 'audio', role: 'music' })] });
    expect(r.scenario).toBe('video_only');
    expect(stage(r, 'sync').applies).toBe(false);
  });

  it('Scenario 4: idea-only develops concept, skips rough cut, keeps captions (narration)', () => {
    const r = classifyIntake({ assets: [], idea: 'A 60-second explainer about how tides work.' });
    expect(r.scenario).toBe('idea_only');
    expect(stage(r, 'roughcut').applies).toBe(false);
    expect(stage(r, 'brief').applies).toBe(true);
    expect(stage(r, 'captions').applies).toBe(true);
  });

  it('empty project asks for input', () => {
    const r = classifyIntake({ assets: [] });
    expect(r.scenario).toBe('empty');
    expect(r.needsInput).toBe(true);
    expect(stage(r, 'upload').applies).toBe(true);
    expect(stage(r, 'export').applies).toBe(false);
  });
});

describe('framing: match the canvas to the footage orientation', () => {
  it('a vertical reel chooses 9:16', () => {
    expect(aspectForFootage([{ width: 1080, height: 1920 }])).toBe('9:16');
  });
  it('landscape chooses 16:9, square chooses 1:1', () => {
    expect(aspectForFootage([{ width: 1920, height: 1080 }])).toBe('16:9');
    expect(aspectForFootage([{ width: 1000, height: 1000 }])).toBe('1:1');
  });
  it('mixed orientations leave the aspect alone (null)', () => {
    expect(aspectForFootage([{ width: 1080, height: 1920 }, { width: 1920, height: 1080 }])).toBeNull();
  });
  it('no usable dimensions returns null', () => {
    expect(aspectForFootage([{ width: 0, height: 0 }])).toBeNull();
    expect(aspectForFootage([])).toBeNull();
  });
});

describe('intake: user-selected mode overrides auto-detection', () => {
  it('forcing video_only on footage that would auto-detect video_plus_audio builds the video_only plan', () => {
    const assets = [A({ kind: 'video', role: 'aroll' }), A({ kind: 'audio', role: 'voiceover' })];
    const auto = classifyIntake({ assets });
    expect(auto.scenario).toBe('video_plus_audio');
    expect(auto.selected).toBe(false);

    const forced = classifyIntake({ assets, forceScenario: 'video_only' });
    expect(forced.scenario).toBe('video_only');
    expect(forced.selected).toBe(true);
    expect(forced.detectedScenario).toBe('video_plus_audio');
    expect(stage(forced, 'sync').applies).toBe(false); // video_only never syncs
  });

  it('forcing idea_only ignores uploaded media and plans a generated build', () => {
    const r = classifyIntake({ assets: [A({ kind: 'video', role: 'aroll' })], idea: 'make something', forceScenario: 'idea_only' });
    expect(r.scenario).toBe('idea_only');
    expect(r.selected).toBe(true);
    expect(stage(r, 'roughcut').applies).toBe(false);
    // Honest about the mismatch: it says media will be ignored.
    expect(r.reasons[0]).toMatch(/idea-only/i);
  });

  it('selecting the mode that matches detection is honored and marked selected (no mismatch)', () => {
    const assets = [A({ kind: 'audio', role: 'voiceover', durationSec: 120, speechRatio: 0.6 })];
    const r = classifyIntake({ assets, forceScenario: 'audio_only' });
    expect(r.scenario).toBe('audio_only');
    expect(r.selected).toBe(true);
    expect(r.detectedScenario).toBe('audio_only'); // choice == detection ⇒ UI shows no mismatch hint
  });

  it('forcing a mode whose media is missing says so plainly', () => {
    const r = classifyIntake({ assets: [], idea: 'x', forceScenario: 'video_only' });
    expect(r.scenario).toBe('video_only');
    expect(r.reasons[0]).toMatch(/no video was uploaded/i);
  });
});

describe('production stage plan: a talking-head is captioned, not re-narrated', () => {
  const planFor = (intake: ReturnType<typeof classifyIntake>) => {
    const defs = planProductionStages(intake);
    return (key: string) => defs.find((d) => d.key === key);
  };

  it('video_only WITH its own speech transcribes + captions, and skips concept/voiceover', () => {
    const r = classifyIntake({ assets: [A({ kind: 'video', role: 'aroll', hasAudio: true, speechRatio: 0.8, durationSec: 8 })] });
    expect(r.scenario).toBe('video_only');
    const g = planFor(r);
    // The person is already talking: caption their words, don't invent a concept or a voiceover.
    expect(g('transcribe')?.applies).toBe(true);
    expect(g('captions')?.applies).toBe(true);
    expect(g('concept')?.applies).toBe(false);
    expect(g('voiceover')?.applies).toBe(false);
    // transcribe must precede captions in the order.
    const keys = planProductionStages(r).map((d) => d.key);
    expect(keys.indexOf('transcribe')).toBeGreaterThanOrEqual(0);
    expect(keys.indexOf('transcribe')).toBeLessThan(keys.indexOf('captions'));
  });

  it('silent video_only still gets a concept + generated voiceover (nothing to caption)', () => {
    const r = classifyIntake({ assets: [A({ kind: 'video', role: 'broll', hasAudio: false, durationSec: 8 })] });
    expect(r.scenario).toBe('video_only');
    const g = planFor(r);
    expect(g('transcribe')?.applies).toBe(false);
    expect(g('captions')?.applies).toBe(false);
    expect(g('concept')?.applies).toBe(true);
    expect(g('voiceover')?.applies).toBe(true);
  });
});

// Phase 2 regression: unlabelled audio used to count as speech whatever it contained (no speech
// measurement reached intake), so music was captioned and video + music became "video + clean audio".
describe('intake uses the measured speech/music class of unlabelled audio', () => {
  const plan = (r: ReturnType<typeof classifyIntake>) => new Map(planProductionStages(r).map((d) => [d.key, d]));

  it('case 3: an unlabelled track that measures as music is a music-only build — no transcript, no captions', () => {
    const r = classifyIntake({ assets: [A({ kind: 'audio', role: 'other', durationSec: 150, audioClass: 'music' })] });
    expect(r.scenario).toBe('audio_only');
    expect(r.audioContent).toBe('music');
    expect(plan(r).get('transcribe')!.applies).toBe(false);
    expect(plan(r).get('captions')!.applies).toBe(false);
    expect(r.reasons.join(' ')).toMatch(/sound like music/);
  });

  it('case 4: video + an unlabelled music track keeps the footage audio — no sync, no muting', () => {
    const r = classifyIntake({ assets: [A({ kind: 'video', role: 'aroll', hasAudio: true }), A({ kind: 'audio', role: 'other', audioClass: 'music' })] });
    expect(r.scenario).toBe('video_only');
    expect(stage(r, 'sync').applies).toBe(false);
    expect(r.reasons.join(' ')).toMatch(/Music track supplied/);
  });

  it('the user label wins over measurement', () => {
    const r = classifyIntake({ assets: [A({ kind: 'video', role: 'aroll' }), A({ kind: 'audio', role: 'voiceover', audioClass: 'music' })] });
    expect(r.scenario).toBe('video_plus_audio');
  });

  it('an uncertain track keeps the old speech default, but says so and lowers confidence', () => {
    const r = classifyIntake({ assets: [A({ kind: 'audio', role: 'other', durationSec: 90, audioClass: 'uncertain' })] });
    expect(r.audioContent).toBe('narration');
    expect(r.reasons.join(' ')).toMatch(/Could not tell/);
    expect(r.confidence).toBeLessThanOrEqual(0.6);
  });

  it('footage whose own audio is music is not treated as a talking head', () => {
    const r = classifyIntake({ assets: [A({ kind: 'video', role: 'aroll', hasAudio: true, audioClass: 'music' })] });
    expect(r.counts.videoWithUsableAudio).toBe(0);
    expect(plan(r).get('concept')!.applies).toBe(true); // silent-ish footage gets a concept, not captions of the music
    expect(plan(r).get('captions')!.applies).toBe(false);
  });
});
