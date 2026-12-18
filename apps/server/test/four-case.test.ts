import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { testApp, session, multipart } from './helpers';
import type { App } from '../src/app';
import type { ClaudeController } from '../src/claude/controller';
import type { CreativeConcept } from '../src/ai/creative';
import { ffmpeg, measureLoudness } from '../src/media/ffmpeg';
import { loadConfig } from '../src/config';
import { getProduction, getStages, decideStage } from '../src/ai/production/engine';

/**
 * Four-case regression through the REAL upload → probe → intake → production → render path, for the
 * cases the scenario e2e does not cover: music only (case 3), narration with a music bed uploaded
 * first (case 2), and footage carrying its own speech (case 4). Files are uploaded with neutral names,
 * exactly as a non-editor would, so roles come from the upload guess + probe-time measurement.
 * Only Claude is faked (it is off under test); everything else is real, including ffmpeg.
 */
let A: App;
let cleanup: () => Promise<void>;
let call: Awaited<ReturnType<typeof session>>['call'];
let cookie: string;
let userId: string;
let fx: Record<'music' | 'speech' | 'talk', string>;
const HAS_PIPER = (() => { const c = loadConfig(); return !!(c.piperPath && c.piperVoice); })(); // local TTS makes the real speech fixture

const CONCEPT: CreativeConcept = {
  concept: 'Two calm beats.', narrative: 'Open, then close.', toneAndStyle: 'clean', needsVoiceover: false, musicDirection: '',
  scenes: [
    { index: 0, durationSec: 3, visual: 'gradient', narration: '', onScreenText: 'One', sourceHint: 'generated-image', purpose: 'hook', imagePrompt: 'blue gradient', mood: 'calm', transition: 'fade' },
    { index: 1, durationSec: 3, visual: 'circles', narration: '', onScreenText: 'Two', sourceHint: 'generated-image', purpose: 'payoff', imagePrompt: 'teal circles', mood: 'calm', transition: 'cut' },
  ],
};

function fakeClaude(): ClaudeController {
  const r = { ok: true, text: JSON.stringify(CONCEPT), isError: false, model: 'fake', costUsd: 0, durationMs: 1, notes: [] as string[] };
  return { runJson: async () => ({ data: CONCEPT as unknown, result: r }), run: async () => r, get cachedStatus() { return null; } } as unknown as ClaudeController;
}

beforeAll(async () => {
  const t = await testApp({ visualEngine: 'image' });
  A = t.A; cleanup = t.cleanup;
  A.providers.claude = fakeClaude();
  A.providers.status.claude = { available: true, authenticated: true, path: 'fake', version: '0', model: 'fake', credentialExpiresAt: null, reason: 'fake', checkedAt: new Date().toISOString() };
  const s = await session(A, 'fourcase@example.com');
  call = s.call; cookie = s.cookie; userId = s.id;

  const dir = path.join(A.ctx.cfg.tmpDir, 'fx');
  fs.mkdirSync(dir, { recursive: true });
  fx = { music: path.join(dir, 'sunrise.wav'), speech: path.join(dir, 'take-1.wav'), talk: path.join(dir, 'interview.mp4') };
  // Percussive "music" (kick, offbeat hats, bass line) — a neutral filename, so upload guesses "voiceover".
  await ffmpeg(A.ctx.cfg, ['-f', 'lavfi', '-i', "aevalsrc='0.6*sin(2*PI*55*t)*exp(-12*mod(t,0.5))+0.15*(random(0)-0.5)*exp(-60*mod(t+0.25,0.5))+0.2*sin(2*PI*(110+55*gt(mod(t,2),1))*t)':s=44100:d=8", fx.music], { timeoutMs: 60_000 });
  const cfg = A.ctx.cfg;
  if (cfg.piperPath && cfg.piperVoice) {
    execFileSync(cfg.piperPath, ['--model', cfg.piperVoice, '--output_file', fx.speech], {
      input: 'Welcome to the studio. Today we talk about making small films feel premium. It starts with a clear idea, and then the right shots.',
      stdio: ['pipe', 'ignore', 'ignore'],
    });
    await ffmpeg(cfg, ['-f', 'lavfi', '-i', 'testsrc=size=640x360:rate=30', '-i', fx.speech, '-shortest', '-pix_fmt', 'yuv420p', '-c:a', 'aac', fx.talk], { timeoutMs: 60_000 });
  }
}, 180_000);

afterAll(() => cleanup());

async function newProject(name: string): Promise<string> {
  const r = await call('POST', '/api/projects', { name, settings: { aspect: '16:9', resolution: '720p', fps: 30 } });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body.id as string;
}

/** Uploads like the browser does (optionally with an explicit role), then runs probe/analysis jobs. */
async function upload(projectId: string, file: string, role?: string) {
  const up = multipart([{ path: file }], role ? { role } : {});
  const r = await A.app.inject({ method: 'POST', url: `/api/projects/${projectId}/assets`, payload: up.payload, headers: { ...up.headers, cookie } });
  expect(r.statusCode, r.body).toBe(201);
  await A.worker!.drain(120_000);
  const id = (r.json().results as { id: string }[])[0]!.id;
  const [row] = await A.ctx.db.query<{ id: string; role: string; role_auto: boolean; metadata: any }>('SELECT id, role, role_auto, metadata FROM assets WHERE id=$1', [id]);
  return row!;
}

async function runToCompletion(productionId: string) {
  for (let i = 0; i < 60; i++) {
    await A.worker!.drain(300_000);
    const stages = await getStages(A.ctx, productionId);
    const failed = stages.filter((s) => s.status === 'FAILED');
    if (failed.length) throw new Error(failed.map((f) => `${f.stage_key}: ${f.error}`).join(' | '));
    const awaiting = stages.filter((s) => s.status === 'AWAITING_APPROVAL');
    for (const s of awaiting) expect((await decideStage(A.ctx, A.providers, productionId, s.stage_key, 'approved', undefined, userId)).ok).toBe(true);
    if (awaiting.length) continue;
    if ((await getProduction(A.ctx, productionId))?.status === 'completed') break;
  }
  await A.worker!.drain(300_000); // the export's render job
  const stages = await getStages(A.ctx, productionId);
  const exportId = stages.find((s) => s.stage_key === 'export')!.outputs!.exportId as string;
  const [exp] = await A.ctx.db.query<{ status: string; storage_key: string; probe: any }>('SELECT status, storage_key, probe FROM exports WHERE id=$1', [exportId]);
  expect(exp!.status).toBe('succeeded');
  return { stages, exp: exp!, file: A.ctx.storage.pathFor(exp!.storage_key) };
}

async function trackAssets(projectId: string) {
  const [t] = await A.ctx.db.query<{ data: { tracks: { kind: string; clips: { assetId?: string; type: string }[] }[] } }>('SELECT data FROM timelines WHERE project_id=$1', [projectId]);
  const by = (kind: string) => t!.data.tracks.filter((k) => k.kind === kind).flatMap((k) => k.clips);
  return { dialogue: by('dialogue').map((c) => c.assetId), music: by('music').map((c) => c.assetId), captions: by('caption').length };
}

describe('roles: upload guess, probe measurement, user choice', () => {
  it('a neutrally named music upload is measured as music and its guessed role corrected', async () => {
    const p = await newProject('Roles');
    const a = await upload(p, fx.music);
    expect(a.metadata.audioClass.kind).toBe('music');
    expect(a.role).toBe('music'); // upload guessed "voiceover" from the filename; measurement corrected it
    expect(a.role_auto).toBe(true);
    const intake = (await call('POST', `/api/projects/${p}/intake`, {})).body;
    expect(intake.scenario).toBe('audio_only');
    expect(intake.audioContent).toBe('music');
    expect(intake.stagePlan.find((s: any) => s.key === 'captions').applies).toBe(false);
  });

  it('a role the user chose is never overridden by measurement', async () => {
    const p = await newProject('Roles explicit');
    const a = await upload(p, fx.music, 'voiceover');
    expect(a.role).toBe('voiceover');
    expect(a.role_auto).toBe(false);
    // Editing the role marks it as the user's choice too.
    const other = await newProject('Roles patch');
    const b = await upload(other, fx.music);
    expect((await call('PATCH', `/api/assets/${b.id}`, { role: 'sfx' })).status).toBe(200);
    const [row] = await A.ctx.db.query<{ role: string; role_auto: boolean }>('SELECT role, role_auto FROM assets WHERE id=$1', [b.id]);
    expect(row).toEqual({ role: 'sfx', role_auto: false });
  });
});

describe('four-case productions on real media', () => {
  it('CASE 3 music only: keeps the music as the soundtrack, no captions, no narration', async () => {
    const p = await newProject('Music only');
    const m = await upload(p, fx.music);
    const prod = (await call('POST', `/api/projects/${p}/productions`, {})).body;
    expect(prod.scenario).toBe('audio_only');
    const { stages, file } = await runToCompletion(prod.id);
    expect(stages.find((s) => s.stage_key === 'captions')!.status).toBe('SKIPPED');
    const t = await trackAssets(p);
    expect(t.music).toEqual([m.id]);
    expect(t.dialogue).toEqual([]);
    expect(t.captions).toBe(0);
    expect((await measureLoudness(A.ctx.cfg, file)).meanDb).toBeGreaterThan(-40); // the music is audible in the output
  }, 300_000);

  it.skipIf(!HAS_PIPER)('CASE 2 narration + a music bed uploaded first: the narration stays the primary track', async () => {
    const p = await newProject('Narration with bed');
    const bed = await upload(p, fx.music);      // uploaded FIRST — used to become the primary track
    const vo = await upload(p, fx.speech);
    expect(vo.metadata.audioClass.kind).toBe('speech');
    expect(vo.role).toBe('voiceover');
    const prod = (await call('POST', `/api/projects/${p}/productions`, {})).body;
    expect(prod.scenario).toBe('audio_only');
    await runToCompletion(prod.id);
    const t = await trackAssets(p);
    expect(t.dialogue).toEqual([vo.id]);
    expect(t.music).toEqual([bed.id]);
  }, 300_000);

  it.skipIf(!HAS_PIPER)('CASE 4 footage with its own speech: the speaker\'s audio survives, no invented narration', async () => {
    const p = await newProject('Talking head');
    const v = await upload(p, fx.talk);
    expect(v.metadata.audioClass.kind).toBe('speech');
    const prod = (await call('POST', `/api/projects/${p}/productions`, {})).body;
    expect(prod.scenario).toBe('video_only');
    const { stages, exp, file } = await runToCompletion(prod.id);
    expect(stages.find((s) => s.stage_key === 'voiceover')!.status).toBe('SKIPPED');
    expect(stages.find((s) => s.stage_key === 'music')!.outputs!.source).toBe('local:score-synth'); // no music uploaded: a score under the voice
    expect(exp.probe.hasAudio).toBe(true);
    expect((await measureLoudness(A.ctx.cfg, file)).meanDb).toBeGreaterThan(-40); // not muted
  }, 300_000);
});
