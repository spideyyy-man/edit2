import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { loadConfig } from '../src/config';
import { testApp, session } from './helpers';
import type { App } from '../src/app';
import { UsageLimitError } from '../src/claude/controller';
import type { TtsProvider } from '../src/providers/media';
import type { ExecCtx } from '../src/ai/production/engine';
import { getProduction, getStages } from '../src/ai/production/engine';
import type { WordsFile } from '../src/ai/crew/timeline';
import { filmDir, ownedFiles, type FileRef } from '../src/ai/crew/film';

// The whole film crew in one production (film-crew plan, Task 16). A new idea_only production goes through the route and runs every
// stage on the real engine, worker, render queue and Postgres. Only the outside is a stand-in: no Claude (each role plays its
// fixture, `where: 'fake'`), no network, no Whisper or Piper (a tone for the voice, the fixture's word times), no HyperFrames
// (the editor's film is an ffmpeg clip, as in crew-edit's retake tests; the lint is injected). The frame is 320x180 as in the crew's other tests.

const FRAME = { width: 320, height: 180 };
vi.mock('../src/ai/production/compose', async (orig) => {
  const m = await orig<typeof import('../src/ai/production/compose')>();
  return { ...m, projectFrame: async (ctx: Parameters<typeof m.projectFrame>[0], id: string) => ({ ...(await m.projectFrame(ctx, id)), ...FRAME }) };
});
vi.mock('../src/providers/media', async (orig) => { // a tone for the voice: the machine's own Piper or Kokoro is not under test
  const m = await orig<typeof import('../src/providers/media')>();
  const { execFileSync: exec } = await import('node:child_process');
  const tone: TtsProvider = {
    name: 'fake:tone', source: 'real', remote: false,
    synthesize: async (_r, out, cfg) => { exec(cfg.ffmpeg, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=220:duration=2.4', '-af', 'tremolo=f=4:d=0.5,volume=0.5', out]); },
  };
  return { ...m, selectTtsProvider: () => tone };
});
vi.mock('../src/ai/crew/voice', async (orig) => { // the fixture's word times stand in for Whisper
  const m = await orig<typeof import('../src/ai/crew/voice')>();
  const { readFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const words = JSON.parse(readFileSync(join(__dirname, 'fixtures/crew/voice/timing/words.json'), 'utf8')) as WordsFile;
  return { ...m, alignVoiced: async (o: { line: number; duration: number }) => ({ words: words.lines[o.line]!.words, duration: o.duration }) };
});
const runs: { role: string; scene?: number }[] = [];
let limitOnScene: number | null = null; // the scene whose designer hits the usage limit, once
vi.mock('../src/ai/crew/runner', async (orig) => {
  const m = await orig<typeof import('../src/ai/crew/runner')>();
  return { ...m, runRole: (ec: ExecCtx, job: { role: string; scene?: number }, check: never, deps: never) => {
    if (job.role === 'scene' && job.scene === limitOnScene) { limitOnScene = null; throw new UsageLimitError(new Date(Date.now() + 3_600_000), 'test limit'); }
    runs.push({ role: job.role, scene: job.scene });
    return m.runRole(ec, job as never, check, deps);
  } };
});

// The score and the effects are rendered by Python scripts that need the repo's Whisper venv (numpy, scipy, soxr, soundfile), as in crew-rhythm and crew-sound.
const real = loadConfig({ openaiApiKey: '', kokoroPython: '' });
const FIXTURES = path.join(__dirname, 'fixtures/crew');
const STAGES = ['concept', 'script', 'storyboard', 'voiceover', 'rhythm', 'design', 'visuals', 'edit', 'sound', 'qc', 'export'];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let A: App;
let cleanup: () => Promise<void>;
let call: Awaited<ReturnType<typeof session>>['call'];
let userId: string;
let pid: string;
let projectId: string;
let noSamples: string; // an empty sample bank: the rhythm stage synthesises its score

beforeAll(async () => {
  noSamples = fs.mkdtempSync(path.join(os.tmpdir(), 'crew e2e no samples '));
  const t = await testApp({ whisperPython: real.whisperPython, samplesDir: noSamples });
  A = t.A; cleanup = t.cleanup;
  ({ call, id: userId } = await session(A, 'crew-e2e@example.com'));
  const cfg = A.ctx.cfg;
  fs.mkdirSync(cfg.tmpDir, { recursive: true });
  // The stand-ins' root: the checked-in fixtures, the editor's film (ffmpeg makes it: 320x180, 30 fps, 8 s), and a final check with nothing to fix.
  const fx = path.join(cfg.dataDir, 'crew fixtures');
  fs.cpSync(FIXTURES, fx, { recursive: true });
  fs.mkdirSync(path.join(fx, 'editor/out'), { recursive: true });
  execFileSync(cfg.ffmpeg, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=320x180:r=30:d=8', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', path.join(fx, 'editor/out/film.mp4')]);
  const mf = path.join(fx, 'editor/out/manifest.json');
  const editor = JSON.parse(fs.readFileSync(mf, 'utf8'));
  fs.writeFileSync(mf, JSON.stringify({ ...editor, files: [...editor.files, 'out/film.mp4'] }));
  fs.rmSync(path.join(fx, 'final-check'), { recursive: true, force: true });
  fs.mkdirSync(path.join(fx, 'final-check/take-1/review'), { recursive: true });
  fs.mkdirSync(path.join(fx, 'final-check/take-1/out'), { recursive: true });
  fs.writeFileSync(path.join(fx, 'final-check/take-1/review/review.json'), JSON.stringify({ summary: 'Nothing to change.', measures: {}, findings: [] }));
  fs.writeFileSync(path.join(fx, 'final-check/take-1/out/manifest.json'), JSON.stringify({ files: ['review/review.json'], summary: 'reviewed', requests: [] }));
  A.providers.crewDeps = { where: 'fake', fixtures: fx, lint: async () => [] } as never;
}, 120_000);
afterAll(async () => { await cleanup(); fs.rmSync(noSamples, { recursive: true, force: true }); });

/** Runs claimable jobs until none is running or due (a queued resume job with a future run_after is left alone). */
async function settle(ms = 6 * 60_000) {
  const until = Date.now() + ms;
  for (;;) {
    await A.worker!.tick();
    const [{ n }] = await A.ctx.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM jobs WHERE status='running' OR (status='queued' AND run_after <= now())`) as [{ n: number }];
    if (n === 0) return;
    if (Date.now() > until) throw new Error('jobs did not settle');
    await sleep(100);
  }
}

/** Drives the production, approving the two film gates as a person would; stops, unapproved, at `stopAt`. */
async function drive(stopAt?: string) {
  for (let i = 0; i < 12; i++) {
    await settle();
    const stages = await getStages(A.ctx, pid);
    const failed = stages.filter((s) => s.status === 'FAILED');
    if (failed.length) throw new Error(`stage(s) failed: ${failed.map((f) => `${f.stage_key}: ${f.error}`).join(' | ')}`);
    const awaiting = stages.filter((s) => s.status === 'AWAITING_APPROVAL').map((s) => s.stage_key);
    if (!awaiting.length) return stages;
    expect(awaiting.every((k) => ['concept', 'qc'].includes(k)), `only the film gates wait in the autonomous preset, not ${awaiting}`).toBe(true);
    if (awaiting.includes(stopAt ?? '')) return stages;
    for (const key of awaiting) expect((await call('POST', `/api/productions/${pid}/stages/${key}/decision`, { decision: 'approved' })).status).toBe(200);
  }
  throw new Error('the production did not settle');
}

const stageOf = async (key: string) => (await getStages(A.ctx, pid)).find((s) => s.stage_key === key)!;
const versions = async () => Object.fromEntries((await getStages(A.ctx, pid)).map((s) => [s.stage_key, s.version]));
const sha = (file: string) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
/** Every file is stored under film/.store/<sha256>, and the stored copy has that hash. */
function expectStored(files: FileRef[]) {
  const store = path.join(filmDir(A.ctx.cfg, pid), '.store');
  expect(files.length).toBeGreaterThan(0);
  for (const f of files) {
    expect(f.sha256, f.path).toMatch(/^[0-9a-f]{64}$/);
    expect(fs.existsSync(path.join(store, f.sha256)), f.path).toBe(true);
    expect(sha(path.join(store, f.sha256)), f.path).toBe(f.sha256);
  }
}

describe.skipIf(!real.whisperPython)('the film crew, end to end', () => {
  it('makes a 320x180, 30 fps, 8 s film through every stage and exports an 8 s mp4 with audio', async () => {
    const r = await call('POST', '/api/productions', {
      name: 'Tides', idea: 'a short film about why the sea has two tides', scenario: 'idea_only', approvalPreset: 'autonomous',
      settings: { aspect: '16:9', resolution: '720p', fps: 30, targetDurationSec: 8 },
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    pid = r.body.id; projectId = r.body.project_id;
    expect(r.body.config.engine).toBe('crew');
    expect(r.body.approval_preset).toBe('autonomous');
    // Design is set to "Show me" so that Request changes has something to act on later (autonomous trusts it, and a trusted stage has no such button).
    expect((await call('POST', `/api/productions/${pid}/stages/design/mode`, { mode: 'review' })).status).toBe(200);

    const stages = await drive();
    expect(stages.map((s) => s.stage_key)).toEqual(STAGES);
    expect(stages.map((s) => s.status)).toEqual(STAGES.map(() => 'APPROVED'));
    expect((await getProduction(A.ctx, pid))!.status).toBe('completed');
    expect(await versions()).toEqual(Object.fromEntries(STAGES.map((k) => [k, 1])));
    expect(runs.map((x) => x.role)).toEqual(['director', 'rhythm', 'designer', 'scene', 'scene', 'editor', 'sound', 'final-check']);

    // Every crew stage keeps its files in film/.store (the scenes' files are the visuals stage's, which outputs the items they make).
    const film = filmDir(A.ctx.cfg, pid);
    const out = (key: string) => stages.find((s) => s.stage_key === key)!.outputs as Record<string, any>;
    for (const key of ['concept', 'voiceover', 'rhythm', 'design', 'sound', 'qc']) expectStored(out(key).files);
    expectStored(await ownedFiles(film, 'editor'));
    expectStored(out('visuals').files);
    // Ingesting a film file as an asset leaves the file in the film (storage moves what it is given).
    for (const f of ['out/film.mp4', 'captions/film.srt', 'previews/scene-0.mp4', 'previews/scene-1.mp4', 'frames/style-1.png', 'audio/stems/voice.wav']) expect(fs.existsSync(path.join(film, f)), f).toBe(true);
    expect(out('concept').files.map((f: FileRef) => f.path).sort()).toEqual(['brief/blueprint.json', 'brief/treatment.md'].sort());
    expect(out('voiceover').files.map((f: FileRef) => f.path).sort()).toEqual(['audio/voice/line-0.wav', 'timing/words.json']);
    expect(out('rhythm').files.map((f: FileRef) => f.path).sort()).toEqual(['audio/score.json', 'audio/score.wav', 'timeline.json']);
    expect(out('rhythm')).toMatchObject({ scoreSource: 'synth', reason: 'score synthesised: instrument samples not installed' });
    expect(out('edit').files.map((f: FileRef) => f.path)).toEqual(expect.arrayContaining(['index.html', 'cues.json', 'out/film.mp4']));
    expectStored(out('edit').files);
    expect(out('sound').files.map((f: FileRef) => f.path)).toEqual(expect.arrayContaining(['audio/sound.json', 'audio/mix.wav', 'audio/stems/voice.wav']));
    expectStored([...(await ownedFiles(film, 'scene', 0)), ...(await ownedFiles(film, 'scene', 1))]);
    expect(out('visuals').items.map((i: any) => [i.sceneIndex, i.kind, i.provider, i.fallback])).toEqual([[0, 'video', 'crew-scene', false], [1, 'video', 'crew-scene', false]]);

    // The film: the editor's mp4, 8 s at the crew's size, and the final check found nothing to fix.
    // One error is the stand-in's: vitest swaps projectFrame for other modules, not for compose's own call in
    // composeCrewTimeline, so the timeline is the project's 1280x720 while the stages see 320x180 ('aspect').
    const errors = (out('qc').issues as { severity: string; code: string }[]).filter((i) => i.severity === 'error' && i.code !== 'aspect');
    expect(errors, JSON.stringify(out('qc').issues)).toEqual([]);
    expect(out('qc')).toMatchObject({ hardRejects: [], findings: [], fixed: [] });

    // The export: a real mp4 of 8 s with audio, probed independently of the render's own record.
    const [exp] = await A.ctx.db.query<{ status: string; error: string | null; storage_key: string; probe: { duration: number; hasAudio: boolean; hasVideo: boolean } }>(
      'SELECT status, error, storage_key, probe FROM exports WHERE id=$1', [out('export').exportId]);
    expect(exp, 'the export row').toBeTruthy();
    expect(exp!.error).toBeNull();
    expect(exp!.status).toBe('succeeded');
    const file = A.ctx.storage.pathFor(exp!.storage_key);
    const probed = JSON.parse(execFileSync(A.ctx.cfg.ffprobe, ['-v', 'error', '-print_format', 'json', '-show_streams', '-show_format', file]).toString());
    expect(Math.abs(Number(probed.format.duration) - 8)).toBeLessThanOrEqual(0.2);
    expect(probed.streams.some((s: { codec_type: string }) => s.codec_type === 'video')).toBe(true);
    expect(probed.streams.some((s: { codec_type: string }) => s.codec_type === 'audio')).toBe(true);
    expect(exp!.probe).toMatchObject({ hasVideo: true, hasAudio: true });
  }, 900_000);

  it('a usage limit at scene 1 pauses the production; Resume now keeps scene 0, and Request changes on design re-runs only design and what follows', async () => {
    runs.length = 0;
    limitOnScene = 1;
    const feedback = 'make the type bolder';
    expect((await call('POST', `/api/productions/${pid}/stages/design/review`, { decision: 'changes', feedback })).status).toBe(200);
    await settle();

    // Paused: design is done, scene 0 was made, scene 1 hit the limit, and nothing after visuals ran.
    expect((await getProduction(A.ctx, pid))!.status).toBe('paused');
    expect(await versions()).toMatchObject({ voiceover: 1, rhythm: 1, design: 2, visuals: 2 });
    expect(await stageOf('visuals')).toMatchObject({ status: 'NOT_STARTED', paused_run: true });
    expect(runs).toEqual([{ role: 'designer', scene: undefined }, { role: 'scene', scene: 0 }]);
    const [{ n }] = await A.ctx.db.query<{ n: number }>('SELECT count(*)::int AS n FROM production_shot_cache WHERE production_id=$1', [pid]) as [{ n: number }];
    expect(n).toBeGreaterThanOrEqual(1);

    // Resume now: scene 0 is reused, only scene 1 is made, and the chain runs to the qc gate.
    runs.length = 0;
    expect((await call('POST', `/api/productions/${pid}/resume`)).status).toBe(200);
    const stages = await drive('qc');
    expect(stages.find((s) => s.stage_key === 'qc')!.status).toBe('AWAITING_APPROVAL');
    expect(runs).toEqual([{ role: 'scene', scene: 1 }, { role: 'editor', scene: undefined }, { role: 'sound', scene: undefined }, { role: 'final-check', scene: undefined }]);
    const visuals = stages.find((s) => s.stage_key === 'visuals')!;
    expect(visuals).toMatchObject({ status: 'APPROVED', paused_run: false });
    expect(visuals.reasoning).toMatch(/1 of 2 scene\(s\) kept from the paused run/);
    const events = await A.ctx.db.query<{ message: string }>(`SELECT e.message FROM job_events e JOIN jobs j ON j.id=e.job_id WHERE j.type='production_stage' AND j.payload->>'productionId'=$1`, [pid]);
    expect(events.map((e) => e.message), JSON.stringify(events)).toContain('Scene 1: kept from the paused run.');

    // Request changes re-ran design, visuals, edit, sound and qc (one more run each), and not voiceover or rhythm.
    expect(await versions()).toMatchObject({ concept: 1, script: 1, storyboard: 1, voiceover: 1, rhythm: 1, design: 2, visuals: 3, edit: 2, sound: 2, qc: 2 });
    const asked = await A.ctx.db.query<{ decision: string; feedback: string }>(
      `SELECT a.decision, a.feedback FROM production_approvals a JOIN production_stages s ON s.id=a.stage_id WHERE s.production_id=$1 AND s.stage_key='design' ORDER BY a.id`, [pid]);
    expect(asked).toEqual([{ decision: 'changes', feedback }]);

    // The person approves the final check; the film exports again.
    expect((await call('POST', `/api/productions/${pid}/stages/qc/decision`, { decision: 'approved' })).status).toBe(200);
    await drive();
    expect((await getProduction(A.ctx, pid))!.status).toBe('completed');
    expect((await stageOf('export')).version).toBe(2);
    expect(userId).toBeTruthy();
    expect(projectId).toBeTruthy();
  }, 900_000);
});
