import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EditError, addClip, emptyTimeline, findClip, makeClip, type Timeline } from '@cutroom/shared';
import { applyRevision, describeTimeline, protectedClipIds, type RevisionOp } from '../src/ai/timelineRevise';
import type { ClaudeController } from '../src/claude/controller';
import { loadTimeline, saveTimeline } from '../src/routes/projects';
import type { App } from '../src/app';
import { testApp, session } from './helpers';

// Phase 6 (editorial intelligence): a request in plain words becomes validated timeline operations.
// Claude only proposes; the server applies all-or-nothing and protects the original audio.

/** 30 fps: footage + synced narration, a music bed, a B-roll insert and a title. */
function sample(): Timeline {
  let tl = emptyTimeline(30, 1280, 720);
  tl = addClip(tl, 'v1', makeClip({ id: 'foot', type: 'media', assetId: 'vid', start: 0, duration: 300, volume: 0, label: 'footage.mp4' }));
  tl = addClip(tl, 'a1', makeClip({ id: 'narr', type: 'media', assetId: 'vo', start: 0, duration: 300, label: 'narration.wav' }));
  tl = addClip(tl, 'a2', makeClip({ id: 'mus', type: 'media', assetId: 'm', start: 0, duration: 300, label: 'bed.mp3' }));
  tl = addClip(tl, 'v2', makeClip({ id: 'br', type: 'media', assetId: 'b', start: 60, duration: 90, label: 'beans.mp4' }));
  tl = addClip(tl, 'g1', makeClip({ id: 'title', type: 'text', start: 0, duration: 60, text: 'Roasted today', template: 'title' }));
  return tl;
}
const prot = (tl: Timeline) => protectedClipIds(tl, new Set(['vid', 'vo', 'm']));

describe('applyRevision', () => {
  it('protects narration and the footage synced to it, not the music or B-roll', () => {
    expect([...prot(sample())].sort()).toEqual(['foot', 'narr']);
  });

  it('applies ordinary edits in seconds', () => {
    const tl = sample();
    const ops: RevisionOp[] = [
      { op: 'update', clipId: 'mus', volume: 0.3, fadeOutSec: 2 },
      { op: 'trim', clipId: 'br', edge: 'end', atSec: 4 },
      { op: 'update', clipId: 'title', text: 'Roasted this morning', style: { font: 'Georgia', bold: false } },
      { op: 'captionStyle', style: { color: '#F2E8D5' } },
    ];
    const { timeline, applied } = applyRevision(tl, ops, prot(tl));
    expect(findClip(timeline, 'mus')!.clip).toMatchObject({ volume: 0.3, fadeOut: 60 });
    expect(findClip(timeline, 'br')!.clip.duration).toBe(60); // ends at 4 s = frame 120, started at 60
    expect(findClip(timeline, 'title')!.clip).toMatchObject({ text: 'Roasted this morning', style: { font: 'Georgia', bold: false } });
    expect(timeline.captionStyle.color).toBe('#F2E8D5');
    expect(applied).toHaveLength(4);
    expect(findClip(tl, 'mus')!.clip.volume).toBe(1); // input untouched
  });

  it('drops the timed words of a caption whose text it changes, and only then', () => {
    const words = [{ text: 'Old', start: 0, end: 15 }, { text: 'words', start: 15, end: 30 }];
    const tl = addClip(sample(), 'c1', makeClip({ id: 'cap', type: 'caption', start: 0, duration: 30, text: 'Old words', words }));
    const run = (op: RevisionOp) => findClip(applyRevision(tl, [op], prot(tl)).timeline, 'cap')!.clip;
    expect(run({ op: 'update', clipId: 'cap', text: 'New words' })).toMatchObject({ text: 'New words' });
    expect(run({ op: 'update', clipId: 'cap', text: 'New words' }).words).toBeUndefined();
    expect(run({ op: 'update', clipId: 'cap', style: { bold: true } }).words).toEqual(words);
  });

  it('tells Claude about every clip of a long timeline', () => {
    let tl = sample();
    for (let i = 0; i < 400; i++) tl = addClip(tl, 'c1', makeClip({ id: `cap-${i}`, type: 'caption', start: i * 30, duration: 30, text: `A caption that is long enough to matter, number ${i}` }));
    const text = describeTimeline(tl, prot(tl), new Map());
    expect(text).toContain('cap-399');
    expect(() => JSON.parse(text)).not.toThrow();
  });

  it('refuses to remove, move or silence original audio, or to un-mute replaced scratch audio', () => {
    const tl = sample();
    const reject = (op: RevisionOp, msg: RegExp) => expect(() => applyRevision(tl, [op], prot(tl))).toThrow(msg);
    reject({ op: 'remove', clipId: 'narr' }, /original audio/);
    reject({ op: 'move', clipId: 'foot', startSec: 2 }, /original audio/);
    reject({ op: 'update', clipId: 'narr', volume: 0.1 }, /between 0.5x and 2x/);
    reject({ op: 'update', clipId: 'foot', volume: 1 }, /stays muted/);
    reject({ op: 'track', trackId: 'a1', muted: true }, /can't be muted/);
    expect(() => applyRevision(tl, [{ op: 'update', clipId: 'narr', volume: 1.3 }], prot(tl))).not.toThrow();
  });

  it('is all-or-nothing: one bad operation rejects the whole revision', () => {
    const tl = sample();
    expect(() => applyRevision(tl, [{ op: 'update', clipId: 'mus', volume: 0.2 }, { op: 'remove', clipId: 'nope' }], prot(tl))).toThrow(EditError);
    expect(() => applyRevision(tl, [{ op: 'move', clipId: 'br', startSec: 0 }, { op: 'update', clipId: 'br', text: 'Fresh' }], prot(tl))).toThrow(/no text/);
  });
});

describe('POST /api/projects/:id/revise', () => {
  let A: App;
  let cleanup: () => Promise<void>;
  let call: Awaited<ReturnType<typeof session>>['call'];
  let pid: string;
  const fake = (reply: unknown) => ({ runJson: async () => ({ data: reply, result: { ok: true, model: 'fake' } }), run: async () => ({ ok: true }) }) as unknown as ClaudeController;

  beforeAll(async () => {
    const t = await testApp(); A = t.A; cleanup = t.cleanup;
    ({ call } = await session(A, 'revise@example.com'));
    const r = await call('POST', '/api/projects', { name: 'Revise', settings: { fps: 30 } });
    pid = r.body.id;
    const tl = await loadTimeline(A.ctx, pid);
    const s = sample();
    await saveTimeline(A.ctx, pid, { ...s, width: tl.data.width, height: tl.data.height }, { baseRevision: tl.revision });
  }, 120_000);
  afterAll(() => cleanup());

  it('applies the proposal as a new revision that can be undone', async () => {
    A.providers.claude = fake({ explanation: 'Lowered the music so the voice leads.', ops: [{ op: 'update', clipId: 'mus', volume: 0.25 }] });
    const before = await loadTimeline(A.ctx, pid);
    const r = await call('POST', `/api/projects/${pid}/revise`, { instruction: 'The music is distracting' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({ changed: true, revision: before.revision + 1, explanation: expect.stringMatching(/music/) });
    expect(findClip((await loadTimeline(A.ctx, pid)).data, 'mus')!.clip.volume).toBe(0.25);
    const undo = await call('POST', `/api/projects/${pid}/versions/${r.body.undoVersionId}/restore`);
    expect(undo.status, JSON.stringify(undo.body)).toBe(200);
    expect(findClip((await loadTimeline(A.ctx, pid)).data, 'mus')!.clip.volume).toBe(1);
  });

  it('writes nothing when the proposal is unsafe, empty, or Claude is unavailable', async () => {
    const rev = (await loadTimeline(A.ctx, pid)).revision;
    A.providers.claude = fake({ explanation: 'Cut the narration.', ops: [{ op: 'remove', clipId: 'narr' }] });
    const bad = await call('POST', `/api/projects/${pid}/revise`, { instruction: 'Remove the voice' });
    expect(bad.status).toBe(422);
    expect(bad.body.error).toMatch(/original audio/);
    A.providers.claude = fake({ explanation: 'This needs new footage of the café.', ops: [] });
    const none = await call('POST', `/api/projects/${pid}/revise`, { instruction: 'Show the café interior' });
    expect(none.body).toMatchObject({ changed: false, explanation: expect.stringMatching(/new footage/) });
    A.providers.claude = fake({ ops: [{ op: 'explode', clipId: 'mus' }] });
    expect((await call('POST', `/api/projects/${pid}/revise`, { instruction: 'Do something odd' })).status).toBe(503);
    A.providers.claude = null;
    expect((await call('POST', `/api/projects/${pid}/revise`, { instruction: 'Make it punchier' })).status).toBe(503);
    expect((await loadTimeline(A.ctx, pid)).revision).toBe(rev);
  });
});
