import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { testApp, session, legacyIdeaOnlyStages } from './helpers';
import type { App } from '../src/app';
import type { ClaudeController } from '../src/claude/controller';
import type { CreativeConcept } from '../src/ai/creative';
import { ffmpeg } from '../src/media/ffmpeg';
import { ingestGenerated } from '../src/ai/production/compose';
import { createProductionRecord, getProduction, getStages, decideStage, maybeAdvance } from '../src/ai/production/engine';
import { intakeForProject } from '../src/ai/production/stages';
import { loadTimeline } from '../src/routes/projects';
import { timelineDuration } from '@cutroom/shared';

/**
 * End-to-end proof that the REAL production pipeline (the default stage registry, the real timeline
 * composer, the real ffmpeg render path and the real Postgres persistence) turns each of the four
 * creation scenarios into a genuine, validated MP4.
 *
 * Only the external AI boundary is substituted: the LOCAL Claude Code CLI is disabled under
 * NODE_ENV=test (no subscription credits, deterministic), so a fake ClaudeController is injected at
 * the provider boundary to return a small, realistic storyboard. Nothing else is mocked — not the
 * composer, not ffmpeg, not the database. Scene visuals use the offline local image engine
 * (VISUAL_ENGINE=image) so the test is hermetic and needs no Chromium.
 *
 * Inputs are synthesized with ffmpeg (lavfi) so "video", "audio" and "video+audio" are real media
 * with real streams and durations that the analyzer and composer actually read.
 */

let A: App;
let cleanup: () => Promise<void>;
let call: Awaited<ReturnType<typeof session>>['call'];
let userId: string;

// A small, realistic storyboard the fake Claude returns for any concept prompt.
const CONCEPT: CreativeConcept = {
  concept: 'A crisp two-beat explainer.',
  narrative: 'Open on the big idea, close on why it matters.',
  toneAndStyle: 'clean, modern, high-contrast',
  needsVoiceover: true,
  musicDirection: 'soft ambient bed, low energy',
  scenes: [
    { index: 0, durationSec: 2, visual: 'bold title over a gradient', narration: 'Here is the big idea.', onScreenText: 'The Big Idea', sourceHint: 'generated-image', purpose: 'hook', imagePrompt: 'abstract blue gradient, bold geometry', mood: 'energetic', transition: 'fade' },
    { index: 1, durationSec: 2, visual: 'supporting shapes', narration: 'And here is why it matters.', onScreenText: 'Why it matters', sourceHint: 'generated-image', purpose: 'payoff', imagePrompt: 'clean concentric circles, teal', mood: 'calm', transition: 'cut' },
  ],
};

const SCENE_CODE = [
  'window.__createScene = function (THREE, stage, W, H) {',
  '  var renderer = new THREE.WebGLRenderer({ antialias: true });',
  '  renderer.setSize(W, H); stage.appendChild(renderer.domElement);',
  '  var scene = new THREE.Scene();',
  '  var camera = new THREE.PerspectiveCamera(60, W / H, 0.1, 100); camera.position.z = 5;',
  '  scene.add(new THREE.AmbientLight(0xffffff, 1));',
  '  var cube = new THREE.Mesh(new THREE.BoxGeometry(1.5,1.5,1.5), new THREE.MeshStandardMaterial({ color: 0x66ccff }));',
  '  scene.add(cube);',
  '  return { seek: function (t) { cube.rotation.x = t; cube.rotation.y = t * 0.7; renderer.render(scene, camera); } };',
  '};',
].join('\n');

/** A fake local-Claude controller: satisfies the two methods the executors call. */
function fakeClaude(): ClaudeController {
  const result = { ok: true, text: '', isError: false, model: 'fake-claude', costUsd: 0, durationMs: 1, notes: [] as string[] };
  return {
    runJson: async () => ({ data: CONCEPT as unknown, result: { ...result, text: JSON.stringify(CONCEPT) } }),
    run: async () => ({ ...result, text: SCENE_CODE }),
    checkStatus: async () => ({ available: true, authenticated: true, path: 'fake', version: '0', model: 'fake-claude', credentialExpiresAt: null, reason: 'fake', checkedAt: new Date().toISOString() }),
    get cachedStatus() { return null; },
  } as unknown as ClaudeController;
}

async function gen(file: string, args: string[]) {
  await ffmpeg(A.ctx.cfg, [...args, file], { timeoutMs: 60_000 });
  expect(fs.statSync(file).size).toBeGreaterThan(1000);
}

beforeAll(async () => {
  const t = await testApp({ visualEngine: 'image' }); // offline local image cards; no Chromium needed
  A = t.A; cleanup = t.cleanup;
  // Inject the fake Claude at the provider boundary (the same object the worker's handler reads).
  A.providers.claude = fakeClaude();
  A.providers.status.claude = { available: true, authenticated: true, path: 'fake', version: '0', model: 'fake-claude', credentialExpiresAt: null, reason: 'fake', checkedAt: new Date().toISOString() };
  const s = await session(A, 'e2e@example.com');
  call = s.call; userId = s.id;
}, 120_000);

afterAll(() => cleanup());

interface ExportRow { status: string; size: number | null; storage_key: string | null; error: string | null; probe: { kind: string; duration: number; hasVideo: boolean; hasAudio: boolean; width: number; height: number } | null }

/** Drives a production to completion, approving every stage that pauses for human approval. */
async function runToCompletion(productionId: string): Promise<void> {
  for (let i = 0; i < 60; i++) {
    await A.worker!.drain(300_000);
    const stages = await getStages(A.ctx, productionId);
    const failed = stages.filter((s) => s.status === 'FAILED');
    if (failed.length) throw new Error(`stage(s) failed: ${failed.map((f) => `${f.stage_key}: ${f.error}`).join(' | ')}`);
    const awaiting = stages.filter((s) => s.status === 'AWAITING_APPROVAL');
    if (awaiting.length) {
      for (const s of awaiting) {
        const r = await decideStage(A.ctx, A.providers, productionId, s.stage_key, 'approved', undefined, userId);
        expect(r.ok, `approve ${s.stage_key}: ${r.reason}`).toBe(true);
      }
      continue;
    }
    const prod = await getProduction(A.ctx, productionId);
    if (prod?.status === 'completed') return;
    const pending = stages.filter((s) => !['APPROVED', 'SKIPPED'].includes(s.status));
    if (!pending.length) return; // nothing left to do
  }
  throw new Error('production did not complete within the drive loop');
}

/** Runs the production's queued render job(s) and returns the validated export row. */
async function finishedExport(productionId: string): Promise<ExportRow> {
  await A.worker!.drain(300_000); // run the render job the export stage queued
  const [stage] = await getStages(A.ctx, productionId).then((ss) => ss.filter((s) => s.stage_key === 'export'));
  expect(stage?.status).toBe('APPROVED');
  const exportId = stage!.outputs!.exportId as string;
  const [row] = await A.ctx.db.query<ExportRow>('SELECT status, size, storage_key, error, probe FROM exports WHERE id=$1', [exportId]);
  return row!;
}

/** Copies a finished export to a durable folder (NOT the throwaway data dir) so a human can play it. */
async function saveArtifact(row: ExportRow, name: string) {
  const outDir = process.env.E2E_ARTIFACT_DIR || path.join(process.cwd(), 'e2e-artifacts');
  fs.mkdirSync(outDir, { recursive: true });
  const dest = path.join(outDir, name);
  fs.copyFileSync(A.ctx.storage.pathFor(row.storage_key!), dest);
  // eslint-disable-next-line no-console
  console.log(`  ↳ ${name}: ${row.probe!.width}x${row.probe!.height} ${row.probe!.duration.toFixed(2)}s video=${row.probe!.hasVideo} audio=${row.probe!.hasAudio} -> ${dest}`);
}

async function newProject(name: string): Promise<string> {
  const r = await call('POST', '/api/projects', { name, settings: { aspect: '16:9', resolution: '720p', fps: 30, brief: 'A short two-beat explainer about focus.' } });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body.id as string;
}

async function startProduction(projectId: string, scenario?: string) {
  const r = await call('POST', `/api/projects/${projectId}/productions`, scenario ? { scenario } : {});
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body as { id: string; scenario: string };
}

describe('AI Production e2e: real pipeline -> real MP4 for every scenario', () => {
  it('IDEA ONLY (no input): the real pipeline runs end to end, and QC refuses to deliver a placeholder film', async () => {
    // The fake Claude's storyboard is placeholder copy ("Here is the big idea") and, with no image key and
    // VISUAL_ENGINE=image, every shot is a procedural fallback card. The pipeline must still plan, voice,
    // compose and render a preview — and then QC, which inspects that render, must REJECT the film and
    // the export must refuse to run, instead of shipping it as before.
    const projectId = await newProject('E2E idea-only');
    // Today's idea path, as a production made before the film crew has it (no engine); the crew's own run is crew-e2e.
    const idea = 'A short two-beat explainer about focus.';
    const intake = await intakeForProject(A.ctx, projectId, idea, 'idea_only');
    const prod = await createProductionRecord(A.ctx, { projectId, title: 'E2E idea-only', scenario: 'idea_only', config: { intake, options: {} }, inputs: { idea }, userId, stages: legacyIdeaOnlyStages(intake) });
    await maybeAdvance(A.ctx, A.providers, prod);
    expect(prod.scenario).toBe('idea_only');
    await expect(runToCompletion(prod.id)).rejects.toThrow(/QC rejected this film/);
    const stages = await getStages(A.ctx, prod.id);
    const qc = stages.find((s) => s.stage_key === 'qc')!;
    const rejects = (qc.outputs!.hardRejects as string[]).join(' ');
    expect(rejects).toMatch(/Placeholder copy/);
    expect(rejects).toMatch(/procedural fallback card/);
    // The narration was voiced line by line and the timeline cuts on it (one dialogue clip per line).
    const vo = stages.find((s) => s.stage_key === 'voiceover')!.outputs!;
    expect((vo.lines as unknown[]).length).toBe(2);
    const tl = (await loadTimeline(A.ctx, projectId)).data;
    expect(tl.tracks.find((t) => t.kind === 'dialogue')!.clips.length).toBe(2);
    expect(timelineDuration(tl) / tl.fps).toBeGreaterThan(3);
    // QC really rendered and measured a preview of this timeline.
    const rounds = qc.outputs!.rounds as { duration: number }[];
    expect(Math.abs(rounds[0]!.duration - timelineDuration(tl) / tl.fps)).toBeLessThan(0.15);
    expect(stages.find((s) => s.stage_key === 'export')!.status).toBe('FAILED');
  }, 400_000);

  it('VIDEO ONLY (silent footage): edits the footage, adds captions, renders a real MP4', async () => {
    const projectId = await newProject('E2E video-only');
    const vid = path.join(A.ctx.cfg.tmpDir, 'vo.mp4');
    await gen(vid, ['-f', 'lavfi', '-i', 'testsrc=size=640x360:rate=30', '-t', '4', '-pix_fmt', 'yuv420p']);
    await ingestGenerated(A.ctx, projectId, vid, 'clip.mp4', 'aroll');
    const prod = await startProduction(projectId, 'video_only');
    expect(prod.scenario).toBe('video_only');
    await runToCompletion(prod.id);
    const exp = await finishedExport(prod.id);
    expect(exp.error).toBeNull();
    expect(exp.status).toBe('succeeded');
    expect(exp.probe!.hasVideo).toBe(true);
    expect(exp.probe!.duration).toBeGreaterThan(1);
    await saveArtifact(exp, 'video-only.mp4');
  }, 240_000);

  it('AUDIO ONLY: sources visuals to the audio and renders an MP4 that carries the audio', async () => {
    const projectId = await newProject('E2E audio-only');
    const aud = path.join(A.ctx.cfg.tmpDir, 'ao.m4a');
    await gen(aud, ['-f', 'lavfi', '-i', 'sine=frequency=330:sample_rate=44100', '-t', '4']);
    await ingestGenerated(A.ctx, projectId, aud, 'narration.m4a', 'voiceover');
    const prod = await startProduction(projectId, 'audio_only');
    expect(prod.scenario).toBe('audio_only');
    await runToCompletion(prod.id);
    const exp = await finishedExport(prod.id);
    expect(exp.error).toBeNull();
    expect(exp.status).toBe('succeeded');
    expect(exp.probe!.hasVideo).toBe(true);
    expect(exp.probe!.hasAudio).toBe(true); // the uploaded audio must survive to the output
    await saveArtifact(exp, 'audio-only.mp4');
  }, 240_000);

  it('VIDEO + AUDIO: syncs the clean audio to the footage and renders an MP4 with both streams', async () => {
    const projectId = await newProject('E2E video+audio');
    const vid = path.join(A.ctx.cfg.tmpDir, 'va-v.mp4');
    const aud = path.join(A.ctx.cfg.tmpDir, 'va-a.m4a');
    await gen(vid, ['-f', 'lavfi', '-i', 'testsrc=size=640x360:rate=30', '-f', 'lavfi', '-i', 'sine=frequency=440', '-t', '4', '-pix_fmt', 'yuv420p', '-shortest']);
    await gen(aud, ['-f', 'lavfi', '-i', 'sine=frequency=330:sample_rate=44100', '-t', '4']);
    await ingestGenerated(A.ctx, projectId, vid, 'clip.mp4', 'aroll');
    await ingestGenerated(A.ctx, projectId, aud, 'clean.m4a', 'voiceover');
    const prod = await startProduction(projectId, 'video_plus_audio');
    expect(prod.scenario).toBe('video_plus_audio');
    await runToCompletion(prod.id);
    const exp = await finishedExport(prod.id);
    expect(exp.error).toBeNull();
    expect(exp.status).toBe('succeeded');
    expect(exp.probe!.hasVideo).toBe(true);
    expect(exp.probe!.hasAudio).toBe(true);
    await saveArtifact(exp, 'video-plus-audio.mp4');
  }, 240_000);
});
