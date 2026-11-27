import { describe, it, expect } from 'vitest';
import { testApp, session } from './helpers';

// Opt-in: exercises the LOCAL Claude Code CLI end-to-end (detection, auth, reasoning).
// It spends a little subscription credit and needs the `claude` CLI installed and signed in,
// so it is excluded from the default `npm test`. Run with:  npm run test:claude
const enabled = process.env.CLAUDE_IT === '1' || process.env.npm_lifecycle_event === 'test:claude';
const d = enabled ? describe : describe.skip;

d('local Claude Code integration', () => {
  it('detects + authenticates the CLI and produces a creative concept for an idea-only project', async () => {
    const { A, cleanup } = await testApp({ claudeEnabled: true });
    try {
      const s = await session(A, 'claude-it@example.com');

      // 1) status + verify
      const status = (await s.call('GET', '/api/claude/status')).body as { available: boolean };
      expect(status.available).toBe(true);
      const verify = (await s.call('POST', '/api/claude/verify')).body as { authenticated: boolean; reason: string };
      expect(verify.authenticated, verify.reason).toBe(true);

      // 2) idea-only project -> intake should classify as idea_only
      const proj = (await s.call('POST', '/api/projects', { name: 'Tides explainer', settings: { brief: 'A 45-second explainer about how ocean tides work, calm documentary tone.', category: 'tutorial', targetDurationSec: 45 } })).body as { id: string };
      const intake = (await s.call('POST', `/api/projects/${proj.id}/intake`)).body as { scenario: string; stagePlan: { key: string; applies: boolean }[] };
      expect(intake.scenario).toBe('idea_only');
      expect(intake.stagePlan.find((x) => x.key === 'roughcut')!.applies).toBe(false);

      // 3) creative concept via local Claude
      const res = (await s.call('POST', `/api/projects/${proj.id}/creative/concept`)).body as {
        creative: { ok: boolean; reason: string; concept: { scenes: unknown[] } | null };
      };
      expect(res.creative.ok, res.creative.reason).toBe(true);
      expect(res.creative.concept!.scenes.length).toBeGreaterThan(0);
    } finally {
      await cleanup();
    }
  }, 240_000);

  it('turns a plain-words request into a validated timeline change without touching the narration', async () => {
    const { A, cleanup } = await testApp({ claudeEnabled: true });
    try {
      const s = await session(A, 'claude-revise@example.com');
      const proj = (await s.call('POST', '/api/projects', { name: 'Roastery teaser', settings: { fps: 30, brief: 'A calm, premium teaser for a coffee roastery.' } })).body as { id: string };
      const { loadTimeline, saveTimeline } = await import('../src/routes/projects');
      const { addClip, findClip, makeClip } = await import('@cutroom/shared');
      const cur = await loadTimeline(A.ctx, proj.id);
      let tl = cur.data;
      tl = addClip(tl, 'a1', makeClip({ id: 'narr', type: 'media', assetId: 'narr-asset', start: 0, duration: 300, label: 'narration.wav' }));
      tl = addClip(tl, 'a2', makeClip({ id: 'mus', type: 'media', assetId: 'mus-asset', start: 0, duration: 300, label: 'upbeat-bed.mp3' }));
      tl = addClip(tl, 'g1', makeClip({ id: 'title', type: 'text', start: 0, duration: 60, text: 'FRESH COFFEE!!!', template: 'title', style: { font: 'Arial', bold: true } }));
      await saveTimeline(A.ctx, proj.id, tl, { baseRevision: cur.revision });

      const r = await s.call('POST', `/api/projects/${proj.id}/revise`, { instruction: 'The music is too loud and distracting, and the title looks cheap. Make it feel premium.' });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      expect(r.body.changed).toBe(true);
      const after = (await loadTimeline(A.ctx, proj.id)).data;
      const mus = findClip(after, 'mus')!.clip.volume * after.tracks.find((t) => t.id === 'a2')!.volume;
      expect(mus).toBeLessThan(1 * tl.tracks.find((t) => t.id === 'a2')!.volume); // music quieter, by clip or track
      expect(findClip(after, 'narr')!.clip).toMatchObject({ start: 0, duration: 300 }); // narration untouched
      const title = findClip(after, 'title')!.clip;
      expect(title.text !== 'FRESH COFFEE!!!' || JSON.stringify(title.style) !== JSON.stringify({ font: 'Arial', bold: true })).toBe(true);
      console.log('revision:', r.body.explanation, r.body.applied);
    } finally {
      await cleanup();
    }
  }, 300_000);
});
