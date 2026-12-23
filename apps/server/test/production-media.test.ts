import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig, type Config } from '../src/config';
import { testApp, session, legacyIdeaOnlyStages } from './helpers';
import type { App } from '../src/app';
import type { Providers } from '../src/providers';
import {
  localImageProvider, mediaCapabilities, openAiImageProvider, resolveImageChoice, selectImageProvider, selectTtsProvider,
} from '../src/providers/media';
import { classifyIntake } from '../src/ai/intake';
import { buildImagePrompt, regenerateSceneVisual } from '../src/ai/production/stages';
import { createProductionRecord, getStages } from '../src/ai/production/engine';
import { ingestGenerated } from '../src/ai/production/compose';

const cfg = (o: Partial<Config> = {}) => loadConfig({ env: 'test', databaseUrl: '', dataDir: 'memory://', openaiApiKey: '', ...o });
const stubProviders = (): Providers => ({
  transcription: null, vision: null, claude: null,
  status: { transcription: { name: null, available: false, reason: 'none' }, vision: { name: null, available: false, reason: 'none' }, tts: { name: null, available: false, reason: 'none' }, claude: { available: false, authenticated: false, reason: 'off' } },
});

describe('image provider resolution (honest, configurable)', () => {
  it('defaults to the local fallback with no key and no remote opt-in', () => {
    expect(resolveImageChoice(cfg())).toBe('local');
    expect(selectImageProvider(cfg()).source).toBe('rule'); // gradient card is labelled rule, not AI
  });
  it('auto picks OpenAI when a key is present', () => {
    const c = cfg({ openaiApiKey: 'sk-test-1234567890' });
    expect(resolveImageChoice(c)).toBe('openai');
    expect(selectImageProvider(c).source).toBe('real');
    expect(openAiImageProvider(c).name).toContain(c.openaiImageModel);
  });
  it('auto picks Pollinations only when remote is explicitly enabled', () => {
    expect(resolveImageChoice(cfg({ mediaRemoteEnabled: true }))).toBe('pollinations');
  });
  it('an explicit openai choice falls back to local when the key is missing', () => {
    expect(resolveImageChoice(cfg({ imageProvider: 'openai' }))).toBe('local');
  });
  it('capabilities report the image source honestly (fallback vs real) and TTS by key', async () => {
    const local = (await mediaCapabilities(cfg(), stubProviders())).find((c) => c.kind === 'image')!;
    expect(local.source).toBe('rule'); // NOT labelled as AI generation
    expect(local.reason).toMatch(/not AI|fallback/i);
    const withKey = await mediaCapabilities(cfg({ openaiApiKey: 'sk-test-1234567890' }), stubProviders());
    expect(withKey.find((c) => c.kind === 'image')!.source).toBe('real');
    expect(withKey.find((c) => c.kind === 'tts')!.available).toBe(true);
    // With no key and no local Piper voice, TTS is unavailable (narration stays a written script).
    const noTts = cfg({ piperPath: '', piperVoice: '', kokoroPython: '' });
    expect((await mediaCapabilities(noTts, stubProviders())).find((c) => c.kind === 'tts')!.available).toBe(false);
    expect(selectTtsProvider(noTts)).toBeNull();
    // A local Piper voice makes TTS available with NO key, and it is reported as local (not remote).
    const piper = cfg({ piperPath: '/opt/piper/piper', piperVoice: '/opt/piper/voice.onnx', kokoroPython: '' });
    const piperTts = (await mediaCapabilities(piper, stubProviders())).find((c) => c.kind === 'tts')!;
    expect(piperTts.available).toBe(true);
    expect(piperTts.remote).toBe(false);
    expect(selectTtsProvider(piper)!.name).toMatch(/^piper:/);
  });
});

describe('buildImagePrompt uses the storyboard blueprint', () => {
  it('prefers imagePrompt and folds in mood + tone for consistency', () => {
    const p = buildImagePrompt({ visual: 'a tree', imagePrompt: 'a lone oak at golden hour, wide shot', mood: 'serene' }, 'warm, cinematic');
    expect(p).toContain('a lone oak at golden hour');
    expect(p).toContain('Mood: serene');
    expect(p).toContain('Style: warm, cinematic');
    expect(p).not.toContain('a tree'); // imagePrompt wins over the terse visual
  });
  it('falls back to visual when no imagePrompt', () => {
    expect(buildImagePrompt({ visual: 'a city street' }, '')).toContain('a city street');
  });
});

describe('per-scene visual regeneration', () => {
  let A: App; let cleanup: () => Promise<void>; let call: Awaited<ReturnType<typeof session>>['call'];
  beforeAll(async () => { const t = await testApp(); A = t.A; cleanup = t.cleanup; ({ call } = await session(A, 'regen@example.com')); });
  afterAll(() => cleanup());

  it('produces a new candidate, keeps the old as an alternate, and invalidates downstream when approved', async () => {
    const created = await call('POST', '/api/projects', { name: 'Regen', settings: { aspect: '16:9', resolution: '720p', fps: 30 } });
    const pid = created.body.id as string;

    const intake = classifyIntake({ assets: [], idea: 'an explainer' });
    const prod = await createProductionRecord(A.ctx, {
      projectId: pid, title: 'Regen', scenario: 'idea_only', config: { intake }, inputs: {}, userId: null, stages: legacyIdeaOnlyStages(intake),
    });

    // Seed approved concept/storyboard/visuals and an approved compose so we can observe invalidation.
    const scenes = [{ index: 0, durationSec: 3, visual: 'a tree', imagePrompt: 'a lone oak at dawn' }];
    const { width, height } = { width: 1280, height: 720 };
    const firstCard = `${A.ctx.cfg.tmpDir}/seed.png`;
    await localImageProvider().generate({ prompt: 'seed', width, height, index: 0 }, firstCard, A.ctx.cfg, AbortSignal.timeout(30_000));
    const seed = await ingestGenerated(A.ctx, pid, firstCard, 'seed card', 'broll');
    const items = [{ sceneIndex: 0, assetId: seed.assetId, kind: 'image', durationSec: 3, provider: 'local:gradient-card', fallback: true, prompt: 'seed' }];
    await A.ctx.db.query(`UPDATE production_stages SET status='APPROVED', outputs=$2 WHERE production_id=$1 AND stage_key='concept'`, [prod.id, JSON.stringify({ toneAndStyle: 'clean', scenes })]);
    await A.ctx.db.query(`UPDATE production_stages SET status='APPROVED', outputs=$2 WHERE production_id=$1 AND stage_key='storyboard'`, [prod.id, JSON.stringify({ scenes })]);
    await A.ctx.db.query(`UPDATE production_stages SET status='APPROVED', outputs=$2 WHERE production_id=$1 AND stage_key='visuals'`, [prod.id, JSON.stringify({ items, fallbacks: 1 })]);
    await A.ctx.db.query(`UPDATE production_stages SET status='APPROVED', outputs=$2 WHERE production_id=$1 AND stage_key='compose'`, [prod.id, JSON.stringify({ revision: 2 })]);

    const res = await regenerateSceneVisual(A.ctx, prod, 0);
    expect(res.ok, res.reason).toBe(true);
    expect(res.assetId).toBeTruthy();
    expect(res.assetId).not.toBe(seed.assetId);

    const thumb = await call('GET', `/api/assets/${res.assetId}/file?variant=thumb`);
    expect([thumb.status, thumb.raw.headers['content-type']]).toEqual([200, 'image/jpeg']); // a made picture has a small one, as an upload has

    const stages = await getStages(A.ctx, prod.id);
    const vis = stages.find((s) => s.stage_key === 'visuals')!;
    const item = (vis.outputs!.items as any[])[0];
    expect(item.assetId).toBe(res.assetId);                 // replaced with the new candidate
    expect(item.alternates).toContain(seed.assetId);        // old kept as an alternate
    const compose = stages.find((s) => s.stage_key === 'compose')!;
    expect(compose.status).toBe('NOT_STARTED');             // downstream invalidated
    expect(compose.stale).toBe(true);
    expect(vis.status).toBe('APPROVED');                    // the regenerated stage itself stays approved
  }, 60_000);
});
