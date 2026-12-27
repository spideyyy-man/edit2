import crypto from 'node:crypto';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { testApp, session } from './helpers';
import type { App } from '../src/app';
import type { ExecCtx } from '../src/ai/production/engine';
import { getStages } from '../src/ai/production/engine';
import { classifyIntake } from '../src/ai/intake';
import { ingestGenerated } from '../src/ai/production/compose';
import { localImageProvider } from '../src/providers/media';

// Task 14: the crew recipe in productions. Only new idea_only productions get it (config.engine === 'crew'); every other
// production keeps its stages and executors. The crew stage modules and the idea engines are spies: no Claude, no render, no network.

const done = { outputs: {}, reasoning: '' };
vi.mock('../src/ai/crew/director', () => ({ crewConcept: vi.fn(async () => done) }));
vi.mock('../src/ai/crew/rhythm', () => ({ crewRhythm: vi.fn(async () => done) }));
vi.mock('../src/ai/crew/design', () => ({ crewDesign: vi.fn(async () => done) }));
vi.mock('../src/ai/crew/visuals', () => ({ crewVisuals: vi.fn(async () => done) }));
vi.mock('../src/ai/crew/edit', () => ({ crewEdit: vi.fn(async () => done) }));
vi.mock('../src/ai/crew/sound', () => ({ crewSound: vi.fn(async () => done) }));
vi.mock('../src/ai/crew/qc', () => ({ crewQc: vi.fn(async () => done) }));
vi.mock('../src/ai/production/ideaVisuals', () => ({ ideaVisuals: vi.fn(async () => done) }));
vi.mock('../src/ai/production/ideaQc', () => ({ ideaQc: vi.fn(async () => done) }));

import { crewConcept } from '../src/ai/crew/director';
import { crewRhythm } from '../src/ai/crew/rhythm';
import { crewDesign } from '../src/ai/crew/design';
import { crewVisuals } from '../src/ai/crew/visuals';
import { crewEdit } from '../src/ai/crew/edit';
import { crewSound } from '../src/ai/crew/sound';
import { crewQc } from '../src/ai/crew/qc';
import { ideaVisuals } from '../src/ai/production/ideaVisuals';
import { ideaQc } from '../src/ai/production/ideaQc';
import { RECIPES } from '../src/ai/production/recipes';
import { defaultRegistry, planProductionStages } from '../src/ai/production/stages';

let A: App;
let cleanup: () => Promise<void>;
let call: Awaited<ReturnType<typeof session>>['call'];
let projectId: string;
beforeAll(async () => {
  const t = await testApp();
  A = t.A; cleanup = t.cleanup;
  ({ call } = await session(A, 'wiring@example.com'));
  const r = await call('POST', '/api/projects', { name: 'Wiring', settings: {} });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  projectId = r.body.id;
}, 120_000);
afterAll(() => cleanup());
beforeEach(() => vi.clearAllMocks());

const IDEA_ONLY = ['concept', 'script', 'storyboard', 'voiceover', 'rhythm', 'design', 'visuals', 'edit', 'sound', 'qc', 'export'];

describe('recipes', () => {
  it('a new idea_only production has the 11 crew stages and engine crew', async () => {
    const r = await call('POST', '/api/productions', { name: 'Crew', idea: 'a short film about tides', scenario: 'idea_only' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.config.engine).toBe('crew');
    expect((await getStages(A.ctx, r.body.id)).map((s) => s.stage_key)).toEqual(IDEA_ONLY);
    expect(RECIPES.idea_only.stages).toEqual(IDEA_ONLY);
    expect(RECIPES.idea_only.engines).toEqual(['studio', 'card']);
  });

  it('gives spoken recordings to the crew, with or without their own music, and leaves long ones to the editable timeline', async () => {
    const { cfg } = A.ctx, { transcription } = A.providers;
    Object.assign(cfg, { whisperPython: 'python' });
    A.providers.transcription = { name: 'fake' } as never;
    try {
      const start = async (...audio: [role: string, seconds: number][]) => {
        const p = (await call('POST', '/api/projects', { name: 'Recording' })).body.id as string;
        for (const [role, seconds] of audio)
          await A.ctx.db.query(`INSERT INTO assets(project_id, kind, role, status, name, original_name, storage_key, mime, size, sha256, metadata) VALUES ($1,'audio',$2,'ready','a','a.wav','k','audio/wav',1,$3,$4)`,
            [p, role, crypto.randomUUID(), JSON.stringify({ duration: seconds, audioClass: { kind: role === 'music' ? 'music' : role === 'other' ? 'uncertain' : 'speech' } })]);
        const r = await call('POST', `/api/projects/${p}/productions`, {});
        expect(r.status, JSON.stringify(r.body)).toBe(200);
        expect(r.body.scenario).toBe('audio_only');
        const [event] = await A.ctx.db.query<{ message: string }>(`SELECT message FROM production_events WHERE production_id=$1 AND message LIKE 'The film crew does not%'`, [r.body.id]);
        return { engine: r.body.config.engine, stages: (await getStages(A.ctx, r.body.id)).map((s) => s.stage_key), why: event?.message };
      };
      expect(await start(['voiceover', 60])).toEqual({ engine: 'crew', stages: ['transcribe', ...IDEA_ONLY.filter((k) => k !== 'script')] });
      expect((await start(['voiceover', 60], ['voiceover', 90])).engine).toBe('crew');
      expect((await start(['voiceover', 290])).engine).toBe('crew');
      expect((await start(['voiceover', 300.4])).engine).toBe('crew'); // encoder padding
      expect((await start(['voiceover', 301])).why).toContain('the recording is 5:01 minutes long, and it films up to 5:00');
      const long = await start(['voiceover', 600]);
      expect(long.engine).toBeUndefined();
      expect(long.why).toContain('the recording is 10:00 minutes long');
      const together = await start(['voiceover', 170], ['voiceover', 170]);
      expect(together.engine).toBeUndefined();
      expect(together.why).toContain('the recordings are together 5:40 minutes long');
      expect((await start(['voiceover', 60], ['other', 60])).why).toContain('speech or music');
      expect((await start(['voiceover', 60], ['music', 600])).engine).toBe('crew'); // the track's length is not the film's
      expect((await start(['voiceover', 60], ['sfx', 2])).why).toContain('sound effects');
    } finally {
      Object.assign(cfg, { whisperPython: '' });
      A.providers.transcription = transcription;
    }
  });

  it('frames an upright phone clip as 9:16: its picture is stored sideways with a rotation', async () => {
    const p = (await call('POST', '/api/projects', { name: 'Phone', settings: { aspect: '16:9' } })).body.id as string;
    await A.ctx.db.query(`INSERT INTO assets(project_id, kind, role, status, name, original_name, storage_key, mime, size, sha256, metadata) VALUES ($1,'video','aroll','ready','v','v.mov','k','video/quicktime',1,'x',$2)`,
      [p, JSON.stringify({ duration: 5, width: 1920, height: 1080, rotation: -90, hasAudio: true })]);
    expect((await call('POST', `/api/projects/${p}/productions`, {})).status).toBe(200);
    expect((await call('GET', `/api/projects/${p}`)).body.settings.aspect).toBe('9:16');
  });

  it('adds no engine to the other scenarios, and leaves their stage lists as they were', async () => {
    expect(RECIPES.audio_only.stages).toEqual(['analyze', 'transcribe', 'concept', 'storyboard', 'visuals', 'graphics', 'captions', 'sound', 'compose', 'qc', 'export']);
    expect(RECIPES.video_only.stages).toEqual(['analyze', 'transcribe', 'concept', 'roughcut', 'voiceover', 'music', 'broll', 'graphics', 'captions', 'sound', 'compose', 'qc', 'export']);
    expect(RECIPES.video_plus_audio.stages).toEqual(['analyze', 'transcribe', 'sync', 'roughcut', 'music', 'broll', 'graphics', 'captions', 'sound', 'compose', 'qc', 'export']);
  });

  it('plans rhythm, design and edit as creative stages that wait for approval', () => {
    const defs = planProductionStages(classifyIntake({ assets: [], idea: 'a short film about tides', forceScenario: 'idea_only' }));
    expect(defs.map((d) => d.key)).toEqual(IDEA_ONLY);
    for (const [key, title] of [['rhythm', 'Rhythm and score'], ['design', 'Look and style frames'], ['edit', 'Edit']] as const)
      expect(defs.find((d) => d.key === key)).toMatchObject({ title, kind: 'creative', requiresApproval: true, applies: true });
  });
});

/** A stage context on the test app's real project; `crew` puts it on the crew recipe. */
function execCtx(crew: boolean, upstream: ExecCtx['upstream'] = {}): ExecCtx {
  return {
    ctx: A.ctx,
    providers: { ...A.providers, claude: null, crewDeps: { where: 'fake' } },
    production: { id: 'p1', project_id: projectId, scenario: 'idea_only', config: crew ? { engine: 'crew' } : {} },
    stage: { outputs: {} },
    signal: new AbortController().signal,
    upstream,
    log: async () => {},
    progress: async () => {},
  } as unknown as ExecCtx;
}
const shots = { storyboard: { scenes: [{ index: 0, shot: { kind: 'card' } }] } };

describe('registry', () => {
  it('runs the crew executors for rhythm, design and edit with the crew deps', async () => {
    const ec = execCtx(true);
    await defaultRegistry.rhythm!(ec);
    await defaultRegistry.design!(ec);
    await defaultRegistry.edit!(ec);
    expect(crewRhythm).toHaveBeenCalledWith(ec, { where: 'fake' });
    expect(crewDesign).toHaveBeenCalledWith(ec, { where: 'fake' });
    expect(crewEdit).toHaveBeenCalledWith(ec, { where: 'fake' });
  });

  it('sends concept, visuals, sound and qc of a crew production to the crew executors', async () => {
    const ec = execCtx(true, shots);
    await defaultRegistry.concept!(ec);
    await defaultRegistry.visuals!(ec);
    await defaultRegistry.sound!(ec);
    await defaultRegistry.qc!(ec);
    expect(crewConcept).toHaveBeenCalledWith(ec, { where: 'fake' });
    expect(crewVisuals).toHaveBeenCalledWith(ec, { where: 'fake' });
    expect(crewSound).toHaveBeenCalledWith(ec, { where: 'fake' });
    // qc gets the render queue's wait and today's checks, without the placeholder note the crew's own check replaces.
    expect(crewQc).toHaveBeenCalledWith(ec, { where: 'fake', waitForJobs: expect.any(Function), baseIssues: expect.any(Array) });
    expect((vi.mocked(crewQc).mock.calls[0]![1] as any).baseIssues.map((i: any) => i.code)).not.toContain('placeholder_visuals');
    expect(ideaVisuals).not.toHaveBeenCalled();
    expect(ideaQc).not.toHaveBeenCalled();
  });

  it('keeps today\'s executors for a production with no engine, as an old idea_only one', async () => {
    const ec = execCtx(false, shots);
    await defaultRegistry.visuals!(ec);
    expect(ideaVisuals).toHaveBeenCalledTimes(1);
    await defaultRegistry.qc!(ec);
    expect(ideaQc).toHaveBeenCalledTimes(1);
    const sound = await defaultRegistry.sound!(execCtx(false));
    expect(sound.outputs).toMatchObject({ ducking: true, cues: [] });
    await expect(defaultRegistry.concept!(ec)).rejects.toThrow();
    for (const crew of [crewConcept, crewVisuals, crewSound, crewQc]) expect(crew).not.toHaveBeenCalled();
  });
});

// Task 15: a crew production's scene regenerate takes an optional note and re-makes only that scene through crewVisuals.
describe('scene regenerate route', () => {
  let pid: string;
  let oldAsset: string;
  let newAsset: string;
  const regen = (index: number, body?: unknown) => call('POST', `/api/productions/${pid}/scenes/${index}/regenerate`, body);
  const visualsRow = async () => (await getStages(A.ctx, pid)).find((s) => s.stage_key === 'visuals')!;
  const item = (assetId: string, sceneIndex: number) => ({ sceneIndex, assetId, kind: 'video', provider: 'crew-scene', fallback: false, review: null, attempts: 1 });

  beforeAll(async () => {
    const r = await call('POST', '/api/productions', { name: 'Regen crew', idea: 'a short film about tides', scenario: 'idea_only' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    pid = r.body.id;
    const made: string[] = [];
    for (const n of [0, 1]) {
      const file = path.join(A.ctx.cfg.tmpDir, `regen-seed-${n}.png`);
      await localImageProvider().generate({ prompt: `seed ${n}`, width: 640, height: 360, index: n }, file, A.ctx.cfg, AbortSignal.timeout(30_000));
      made.push((await ingestGenerated(A.ctx, projectId, file, `seed ${n}`, 'broll')).assetId);
    }
    [oldAsset, newAsset] = made as [string, string];
    await A.ctx.db.query(`UPDATE production_stages SET status='APPROVED', outputs=$2 WHERE production_id=$1 AND stage_key='visuals'`, [pid, JSON.stringify({ items: [item('a0', 0), item(oldAsset, 1)] })]);
    await A.ctx.db.query(`UPDATE production_stages SET status='APPROVED' WHERE production_id=$1 AND stage_key IN ('edit','sound','qc','export')`, [pid]);
    A.providers.crewDeps = { where: 'fake' } as never;
  }, 60_000);

  it('passes the note for that scene alone to crewVisuals, swaps the scene\'s item and invalidates the crew dependents', async () => {
    vi.mocked(crewVisuals).mockResolvedValueOnce({ outputs: { items: [item('a0', 0), item(newAsset, 1)] }, reasoning: '' });
    const r = await regen(1, { note: '  slower reveal  ' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(crewVisuals).toHaveBeenCalledTimes(1);
    expect(vi.mocked(crewVisuals).mock.calls[0]![1]).toEqual({ where: 'fake', onlyScenes: [1], notes: { 1: 'slower reveal' } });
    const items = (await visualsRow()).outputs!.items as any[];
    expect(items.find((i) => i.sceneIndex === 1)).toMatchObject({ assetId: newAsset, alternates: [oldAsset] });
    expect(items.find((i) => i.sceneIndex === 0).assetId).toBe('a0'); // the other scene is untouched
    const stages = await getStages(A.ctx, pid);
    expect(stages.filter((s) => s.stale).map((s) => s.stage_key).sort()).toEqual(['edit', 'export', 'qc', 'sound']); // not compose, which the crew has no stage for
  });

  it('is today\'s request without a body or a note: no notes reach crewVisuals', async () => {
    vi.mocked(crewVisuals).mockResolvedValueOnce({ outputs: { items: [item(newAsset, 1)] }, reasoning: '' });
    expect((await regen(1)).status).toBe(200);
    expect(vi.mocked(crewVisuals).mock.calls[0]![1]).toEqual({ where: 'fake', onlyScenes: [1] });
  });

  const setStatus = (key: string, status: string, extra = '') =>
    A.ctx.db.query(`UPDATE production_stages SET status=$3${extra} WHERE production_id=$1 AND stage_key=$2`, [pid, key, status]);

  it('makes a fresh take even when the visuals row is a paused run', async () => {
    await setStatus('visuals', 'APPROVED', ', paused_run=true');
    let seen: unknown;
    vi.mocked(crewVisuals).mockImplementationOnce(async (ec) => { seen = ec.stage.paused_run; return { outputs: { items: [item(newAsset, 1)] }, reasoning: '' }; });
    expect((await regen(1)).status).toBe(200);
    expect(seen).toBe(false);
    await setStatus('visuals', 'APPROVED', ', paused_run=false');
  });

  it('answers 409 and does not run the stage unless the visuals await review or are approved, or while a later stage runs', async () => {
    await setStatus('visuals', 'NOT_STARTED');
    expect((await regen(1)).status).toBe(409);
    await setStatus('visuals', 'APPROVED');
    await setStatus('edit', 'PROCESSING');
    const busy = await regen(1);
    expect(busy.status).toBe(409);
    expect(busy.body.error).toContain('edit');
    await setStatus('edit', 'APPROVED');
    expect(crewVisuals).not.toHaveBeenCalled();
  });

  it('answers 409 to a second regenerate while one runs for the same production', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    vi.mocked(crewVisuals).mockImplementationOnce(async () => { await gate; return { outputs: { items: [item(newAsset, 1)] }, reasoning: '' }; });
    const first = regen(1);
    await vi.waitFor(() => expect(crewVisuals).toHaveBeenCalledTimes(1));
    const second = await regen(1);
    expect(second.status).toBe(409);
    expect(second.body.error).toBe('A scene is already being re-made for this production.');
    release();
    expect((await first).status).toBe(200);
    expect(crewVisuals).toHaveBeenCalledTimes(1);
  });

  it('shows the real reason when the stage throws, and lets the next regenerate run', async () => {
    vi.mocked(crewVisuals).mockRejectedValueOnce(new Error('the scene designer wrote no composition'));
    const r = await regen(1);
    expect(r.status).toBe(409);
    expect(r.body.error).toBe('the scene designer wrote no composition');
    vi.mocked(crewVisuals).mockResolvedValueOnce({ outputs: { items: [item(newAsset, 1)] }, reasoning: '' });
    expect((await regen(1)).status).toBe(200);
  });

  it('answers 400 for a note over 500 characters or a blank one, and does not run the stage', async () => {
    for (const note of ['x'.repeat(501), '   ']) expect((await regen(1, { note })).status).toBe(400);
    expect(crewVisuals).not.toHaveBeenCalled();
  });
});
