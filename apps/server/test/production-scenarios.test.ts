import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { testApp, session, multipart } from './helpers';
import { makeFixtures } from './fixtures';
import type { App } from '../src/app';
import type { AssetRow } from '../src/http';
import { enqueue } from '../src/jobs';
import { loadTimeline } from '../src/routes/projects';
import { computeSync } from '../src/processing';
import { selectImageProvider } from '../src/providers/media';
import type { ExecCtx } from '../src/ai/production/engine';
import { defaultRegistry } from '../src/ai/production/stages';
import { composeProductionTimeline, ingestGenerated, projectFrame, type ComposeScene, type VisualItem } from '../src/ai/production/compose';

let A: App;
let cleanup: () => Promise<void>;
let call: Awaited<ReturnType<typeof session>>['call'];
const media = path.join(os.tmpdir(), 'cutroom-fixtures');
const fixtures = makeFixtures(media);
const ff = (...args: string[]) => execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args]);
const narration = path.join(media, 'narration.wav');
const musicFile = path.join(media, 'music.mp3');

beforeAll(async () => {
  if (!fs.existsSync(narration)) ff('-f', 'lavfi', '-i', 'aevalsrc=exprs=\'0.4*sin(220*2*PI*t)*lt(mod(t\\,1.1)\\,0.7)\':s=48000:d=8', narration);
  if (!fs.existsSync(musicFile)) ff('-f', 'lavfi', '-i', 'sine=frequency=330:duration=8', '-q:a', '5', musicFile);
  const t = await testApp();
  A = t.A; cleanup = t.cleanup;
  ({ call } = await session(A, 'scenarios@example.com'));
}, 300_000); // app start-up (PGlite + migrations) can exceed 60 s on a busy machine
afterAll(() => cleanup());

async function newProject(name: string): Promise<string> {
  const r = await call('POST', '/api/projects', { name, settings: { aspect: '16:9', resolution: '720p', fps: 30 } });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body.id as string;
}

/** Uploads a file, drains the worker so its probe finishes, and returns the ready asset row. */
async function upload(pid: string, file: string, name?: string): Promise<AssetRow> {
  const filename = name ?? path.basename(file);
  const mp = multipart([{ path: file, name: filename }]);
  const r = await call('POST', `/api/projects/${pid}/assets`, mp.payload, mp.headers);
  expect([200, 201], JSON.stringify(r.body)).toContain(r.status);
  await A.worker!.drain(120_000);
  const [a] = await A.ctx.db.query<AssetRow>(
    'SELECT * FROM assets WHERE project_id=$1 AND original_name=$2 AND deleted_at IS NULL ORDER BY created_at DESC LIMIT 1', [pid, filename]);
  expect(a, `asset ${filename} not found`).toBeTruthy();
  expect(a!.status).toBe('ready');
  return a!;
}

async function genCards(pid: string, n: number): Promise<VisualItem[]> {
  const { width, height } = await projectFrame(A.ctx, pid);
  const provider = selectImageProvider(A.ctx.cfg);
  const items: VisualItem[] = [];
  for (let i = 0; i < n; i++) {
    const out = path.join(A.ctx.cfg.tmpDir, `card-${crypto.randomBytes(3).toString('hex')}.png`);
    await provider.generate({ prompt: `scene ${i + 1}`, width, height, index: i }, out, A.ctx.cfg, AbortSignal.timeout(60_000));
    const ing = await ingestGenerated(A.ctx, pid, out, `card ${i + 1}`, 'broll');
    items.push({ sceneIndex: i, assetId: ing.assetId, kind: 'image', durationSec: 4 });
  }
  return items;
}

async function renderAndProbe(pid: string) {
  const tl = await loadTimeline(A.ctx, pid);
  const exportId = crypto.randomUUID();
  const settings = { resolution: '720p', quality: 'draft', audioBitrateKbps: 192, burnCaptions: true, preview: false } as const;
  await A.ctx.db.query('INSERT INTO exports(id, project_id, settings, timeline_revision) VALUES ($1,$2,$3,$4)', [exportId, pid, JSON.stringify(settings), tl.revision]);
  const job = await enqueue(A.ctx, 'render', { projectId: pid, payload: { exportId, settings, timeline: tl.data }, maxAttempts: 1 });
  await A.ctx.db.query('UPDATE exports SET job_id=$2 WHERE id=$1', [exportId, job.id]);
  await A.worker!.drain(180_000);
  const [exp] = await A.ctx.db.query<{ status: string; probe: { kind: string; duration: number; hasVideo: boolean; hasAudio: boolean } | null; error: string | null }>(
    'SELECT status, probe, error FROM exports WHERE id=$1', [exportId]);
  return exp!;
}

const SCENES = (n: number): ComposeScene[] => Array.from({ length: n }, (_, i) => ({
  index: i, durationSec: 4, onScreenText: `Scene ${i + 1}`, narration: `This is line ${i + 1}.`, title: i === 0,
}));

describe('AI Production — four scenarios as real media pipelines', () => {
  it('audio-only narration → generated visuals → original narration preserved in the MP4', async () => {
    const pid = await newProject('Audio narration');
    const audio = await upload(pid, narration, 'narration.wav');
    const visuals = await genCards(pid, 2);
    const res = await composeProductionTimeline(A.ctx, pid, null, {
      scenario: 'audio_only', scenes: SCENES(2), visuals, footage: [], primaryAudio: audio, audioIsSpeech: true,
      wantCaptions: false, addCaptionsFromNarration: true,
    });
    expect(res.hasAudio).toBe(true);
    expect(res.narrated).toBe(true);
    expect(res.audioTracks).toContain('dialogue');

    const tl = await loadTimeline(A.ctx, pid);
    const dialogue = tl.data.tracks.find((t) => t.kind === 'dialogue')!.clips;
    expect(dialogue.map((c) => c.assetId)).toContain(audio.id); // the ORIGINAL narration is on the timeline

    const exp = await renderAndProbe(pid);
    expect(exp.error).toBeNull();
    expect(exp.status).toBe('succeeded');
    expect(exp.probe!.hasVideo).toBe(true);
    expect(exp.probe!.hasAudio).toBe(true);
    expect(exp.probe!.duration).toBeGreaterThan(7); // ≈ 8s narration drives the length
  }, 200_000);

  it('music-only → generated visuals → music preserved → NO captions forced', async () => {
    const pid = await newProject('Music only');
    const music = await upload(pid, musicFile, 'music.mp3');
    expect(music.role).toBe('music'); // classified as music, not speech
    const visuals = await genCards(pid, 2);
    const res = await composeProductionTimeline(A.ctx, pid, null, {
      scenario: 'audio_only', scenes: SCENES(2), visuals, footage: [], primaryAudio: music, audioIsSpeech: false,
      wantCaptions: false, addCaptionsFromNarration: true, // even though requested, music-only must not caption
    });
    expect(res.narrated).toBe(false);
    expect(res.audioTracks).toContain('music');

    const tl = await loadTimeline(A.ctx, pid);
    expect(tl.data.tracks.find((t) => t.kind === 'music')!.clips.map((c) => c.assetId)).toContain(music.id);
    expect(tl.data.tracks.find((t) => t.kind === 'caption')!.clips).toHaveLength(0); // no fake captions

    const exp = await renderAndProbe(pid);
    expect(exp.status).toBe('succeeded');
    expect(exp.probe!.hasAudio).toBe(true);
  }, 200_000);

  it('video + separate clean audio → correct sync → clean audio used, embedded scratch muted', async () => {
    const pid = await newProject('Interview sync');
    const video = await upload(pid, fixtures.video, 'interview.mp4');
    const clean = await upload(pid, fixtures.clean, 'voiceover.wav');
    // Transcript on the clean audio (clean-audio time), so captions can map onto the timeline.
    await call('PUT', `/api/assets/${clean.id}/transcript`, { subtitles: fs.readFileSync(fixtures.srt, 'utf8') });
    const transcripts = new Map((await A.ctx.db.query<{ asset_id: string; segments: any }>(
      'SELECT t.asset_id, t.segments FROM transcripts t JOIN assets a ON a.id=t.asset_id WHERE a.project_id=$1', [pid])).map((r) => [r.asset_id, r.segments]));

    const sync = await computeSync(A.ctx, pid, video.id, clean.id, 60, AbortSignal.timeout(120_000));
    expect(sync.usable).toBe(true);
    expect(Math.abs(sync.offsetMs / 1000 - 0.75)).toBeLessThan(0.25); // detects ≈ +0.75s

    const res = await composeProductionTimeline(A.ctx, pid, null, {
      scenario: 'video_plus_audio', scenes: [], visuals: [], footage: [video],
      sync: [{ videoAssetId: video.id, audioAsset: clean, offsetSec: sync.offsetMs / 1000 }],
      transcripts, wantCaptions: true, addCaptionsFromNarration: false,
    });
    expect(res.narrated).toBe(true);

    const tl = await loadTimeline(A.ctx, pid);
    const videoClips = tl.data.tracks.find((t) => t.kind === 'video')!.clips;
    const dialogue = tl.data.tracks.find((t) => t.kind === 'dialogue')!.clips;
    expect(videoClips.every((c) => c.volume === 0)).toBe(true);           // embedded scratch muted → no double dialogue
    expect(dialogue.every((c) => c.assetId === clean.id)).toBe(true);     // clean audio IS the dialogue
    expect(dialogue.length).toBeGreaterThan(0);
    expect(tl.data.tracks.find((t) => t.kind === 'caption')!.clips.length).toBeGreaterThan(0); // real transcript captions

    const exp = await renderAndProbe(pid);
    expect(exp.status).toBe('succeeded');
    expect(exp.probe!.hasAudio).toBe(true);
    expect(exp.probe!.hasVideo).toBe(true);
  }, 240_000);

  it('several clips over one clean recording → each clip gets its own part of it; an unmatched clip keeps its sound', async () => {
    const pid = await newProject('Two takes');
    const cut = (from: number, name: string) => { const f = path.join(media, name); if (!fs.existsSync(f)) ff('-ss', String(from), '-i', fixtures.video, '-t', '5', '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', f); return f; };
    const one = await upload(pid, cut(0, 'take-1.mp4')), two = await upload(pid, cut(5, 'take-2.mp4'));
    const other = await upload(pid, fixtures.broll, 'silent.mp4');
    await A.ctx.db.query("UPDATE assets SET role='aroll' WHERE id=ANY($1::uuid[])", [[one.id, two.id, other.id]]);
    const clean = await upload(pid, fixtures.clean, 'voiceover.wav');
    const [prod] = await A.ctx.db.query<any>(`INSERT INTO productions(project_id, title, scenario) VALUES ($1,'Two takes','video_plus_audio') RETURNING *`, [pid]);
    const ec = (stage_key: string, upstream = {}) => ({
      ctx: A.ctx, providers: A.providers, production: prod, stage: { id: crypto.randomUUID(), stage_key, outputs: {} }, signal: AbortSignal.timeout(120_000), upstream, log: async () => {}, progress: async () => {},
    }) as unknown as ExecCtx;
    const sync = await defaultRegistry.sync!(ec('sync'));
    const pairs = sync.outputs.pairs as { videoAssetId: string; offsetMs: number; usable: boolean }[];
    expect(pairs.map((p) => [p.videoAssetId, p.usable])).toEqual([[one.id, true], [two.id, true], [other.id, false]]);
    expect(Math.abs(pairs[0]!.offsetMs - 750)).toBeLessThan(60);
    expect(Math.abs(pairs[1]!.offsetMs - 5750)).toBeLessThan(60);
    const done = await defaultRegistry.compose!(ec('compose'));
    expect(done.reasoning).toContain('their own sound: silent');
    const tracks = (await loadTimeline(A.ctx, pid)).data.tracks;
    const v = tracks.find((t) => t.kind === 'video')!.clips, d = tracks.find((t) => t.kind === 'dialogue')!.clips;
    expect(v.map((c) => [c.assetId, c.volume])).toEqual([[one.id, 0], [two.id, 0], [other.id, 1]]);
    expect(d.map((c) => [c.assetId, c.start])).toEqual([[clean.id, 0], [clean.id, v[1]!.start]]);
    expect(Math.abs(d[1]!.sourceIn - 5.75 * 30)).toBeLessThan(3);
  }, 240_000);

  it('video-only → original embedded audio preserved in the export', async () => {
    const pid = await newProject('Footage only');
    const video = await upload(pid, fixtures.video, 'interview.mp4');
    const res = await composeProductionTimeline(A.ctx, pid, null, {
      scenario: 'video_only', scenes: [], visuals: [], footage: [video], graphics: [{ kind: 'hook', text: 'Watch this', atSec: 0, durationSec: 1.4 }, { kind: 'cta', text: 'Late', atSec: 900, durationSec: 2 }],
      wantCaptions: false, addCaptionsFromNarration: false,
    });
    expect(res.hasAudio).toBe(true);

    const tl = await loadTimeline(A.ctx, pid);
    const videoClips = tl.data.tracks.find((t) => t.kind === 'video')!.clips;
    expect(videoClips.length).toBeGreaterThan(0);
    expect(videoClips.every((c) => c.volume === 1)).toBe(true); // original audio kept (not replaced)

    expect(tl.data.tracks.find((t) => t.kind === 'graphics')!.clips.map((c) => c.text)).toEqual(['Watch this']); // one past the end is not placed

    const exp = await renderAndProbe(pid);
    expect(exp.status).toBe('succeeded');
    expect(exp.probe!.hasAudio).toBe(true);
  }, 200_000);

  it('idea-only with NO TTS → valid MP4 that is honestly NOT narrated (not a fake narrated video)', async () => {
    const pid = await newProject('Idea only silent');
    const visuals = await genCards(pid, 3);
    const res = await composeProductionTimeline(A.ctx, pid, null, {
      scenario: 'idea_only', scenes: SCENES(3), visuals, footage: [], voiceover: null,
      wantCaptions: false, addCaptionsFromNarration: true,
    });
    expect(res.narrated).toBe(false);          // no TTS → honestly not narrated
    expect(res.audioTracks).toHaveLength(0);   // no dialogue/music placed
    expect(res.hasAudio).toBe(false);

    const tl = await loadTimeline(A.ctx, pid);
    // The 3 scenes alternate across the video + b-roll tracks for true cross-dissolves (v0.5.9),
    // so assert all 3 scene visuals were placed across those two tracks, not that one track holds all 3.
    const sceneClips = tl.data.tracks
      .filter((t) => t.kind === 'video' || t.kind === 'broll')
      .flatMap((t) => t.clips);
    expect(sceneClips.length).toBe(3);
    expect(tl.data.tracks.find((t) => t.kind === 'caption')!.clips.length).toBeGreaterThan(0); // narration captions

    const exp = await renderAndProbe(pid);
    expect(exp.status).toBe('succeeded');
    expect(exp.probe!.hasVideo).toBe(true); // a real rendered video, just silent
  }, 200_000);
});
