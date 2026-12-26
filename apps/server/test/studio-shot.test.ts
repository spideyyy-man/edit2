import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { testApp, session } from './helpers';
import type { App } from '../src/app';
import type { Config } from '../src/config';
import { UsageLimitError, type ClaudeController, type ClaudeRunResult } from '../src/claude/controller';
import type { StudioJob, StudioResult } from '../src/claude/studio';
import { createProductionRecord, enqueueStage, getStages, type ExecCtx } from '../src/ai/production/engine';
import { MAX_REMAKES } from '../src/ai/production/recipes';
import { shotMaker } from '../src/ai/production/ideaVisuals';
import { studioShot } from '../src/ai/production/studioShot';

// The studio as the idea_only shot engine (spec 2026-12-07 §5.6): motion shots go to the HyperFrames worker with
// the blueprint's skill kit; a frozen take is re-made once; anything the studio cannot do falls to Three.js.

let A: App;
let cleanup: () => Promise<void>;
let call: Awaited<ReturnType<typeof session>>['call'];
beforeAll(async () => {
  const t = await testApp({ visualEngine: 'render' }); // the Three.js author runs without a browser check
  A = t.A; cleanup = t.cleanup;
  ({ call } = await session(A, 'studio-shot@example.com'));
  fs.mkdirSync(A.ctx.cfg.tmpDir, { recursive: true });
}, 120_000);
afterAll(() => cleanup());

const reply: ClaudeRunResult = { ok: true, text: 'no shot code here', isError: false, model: 'fake', costUsd: 0, durationMs: 1, notes: [] };
/** A fake Claude that records prompts: its "shot code" never validates and its reviews never parse. */
function claude() {
  const prompts: string[] = [];
  const ctl = {
    run: async (p: string) => { prompts.push(p); return reply; },
    runJson: async (p: string) => { prompts.push(p); return { data: null, result: reply }; },
  } as unknown as ClaudeController;
  return { ctl, prompts, authored: () => prompts.filter((p) => /producing shot 1 of 1/.test(p)).length };
}

const DIRECTION = {
  palette: ['#0B1020', '#1E2A4A', '#E8EEF8', '#FF6B35'], typeface: 'Segoe UI', lighting: '', motionLanguage: '', editingLanguage: '',
  rationale: '', grade: 'auto', preset: 'blue-professional', motionPersonality: 'calm and precise: ease-out 0.4 s entrances', texture: 'none',
};
const SHOT = {
  index: 0, durationSec: 2, render: 'motion2d', kit: 'diagram', purpose: 'mechanism', textRole: 'caption', narration: 'The Moon pulls the sea.',
  visual: 'The Moon tugs the ocean into a bulge.', shot: { size: 'wide', camera: 'push-in', subjectMotion: 'the bulge swells', composition: 'centred', lighting: '' },
};

async function execCtx(ctl: ClaudeController) {
  const r = await call('POST', '/api/projects', { name: 'Studio', settings: { brief: 'why the ocean has two tides' } });
  const prod = await createProductionRecord(A.ctx, {
    projectId: r.body.id, title: 'T', scenario: 'idea_only', config: {}, inputs: {}, userId: null,
    stages: [{ key: 'visuals', title: 'Visuals', kind: 'creative', requiresApproval: false, applies: true, dependsOn: [] }],
  });
  const [stage] = await getStages(A.ctx, prod.id);
  const logs: string[] = [];
  const ec: ExecCtx = {
    ctx: A.ctx, providers: { ...A.providers, claude: ctl }, production: prod, stage: stage!, signal: new AbortController().signal,
    upstream: { concept: { concept: 'The Moon pulls the sea into two bulges.', mode: 'explainer', direction: DIRECTION } },
    log: async (m) => { logs.push(m); }, progress: async () => {},
  };
  return { ec, logs, dir: fs.mkdtempSync(path.join(A.ctx.cfg.tmpDir, 'shots ')) };
}

/** A fake runStudio: each take renders a real test clip into its own job folder and reports `takes[n]`. */
function studio(takes: { shows: string; text?: string[] }[], jobs: StudioJob[]) {
  return async (_ctl: ClaudeController, cfg: Config, job: StudioJob): Promise<StudioResult> => {
    jobs.push(job);
    const take = takes[jobs.length - 1]!;
    const jobDir = fs.mkdtempSync(path.join(cfg.tmpDir, 'fake studio job '));
    const file = path.join(jobDir, 'shot.mp4');
    execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', `testsrc2=size=${job.width}x${job.height}:rate=30:duration=${job.durationSec}`,
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', file]);
    return { ok: true, shot: { file, durationSec: job.durationSec, shows: take.shows, blocks: [], licences: [], text: take.text ?? [] }, jobDir, costUsd: 0.4 };
  };
}

describe('studio shot engine', () => {
  it('falls back to the Three.js author when the preflight refuses', async () => {
    const c = claude();
    const { ec, logs, dir } = await execCtx(c.ctl);
    const jobs: StudioJob[] = [];
    const maker = await shotMaker(ec, [SHOT], { preflight: () => ({ ok: false, reason: 'Only 800 MB of RAM is free' }), runStudio: studio([{ shows: 'x' }], jobs) });
    const m = await maker.make(0, dir);
    expect(jobs).toEqual([]);
    expect(logs.join('\n')).toMatch(/studio.*Only 800 MB of RAM is free/i);
    expect(c.authored()).toBeGreaterThan(0); // the Three.js author was asked for the shot
    expect(m.item.engine).toBe('card');      // and, its fake code rejected, the labelled card closed the chain
  }, 120_000);

  it('stops the stage at a Claude usage limit instead of filling the shot with a card', async () => {
    // The controller throws on the limit; the stage handler turns that into a paused production (usage-limit.test.ts).
    const limit = new UsageLimitError(new Date('2026-12-10T11:00:00Z'), "You've hit your weekly limit · resets Dec 10, 4:30pm (Asia/Kolkata)");
    let asked = 0;
    const ctl = { run: async () => { asked++; throw limit; }, runJson: async () => { asked++; throw limit; } } as unknown as ClaudeController;
    const { ec, dir } = await execCtx(ctl);
    const maker = await shotMaker(ec, [SHOT], { preflight: () => ({ ok: false, reason: 'off' }) });
    await expect(maker.make(0, dir)).rejects.toBe(limit);
    expect(asked).toBe(1); // no second authoring attempt against the limit
  }, 120_000);

  it("uses the studio file, records its text, and passes the blueprint's kit to the job", async () => {
    const c = claude();
    const { ec, dir } = await execCtx(c.ctl);
    const jobs: StudioJob[] = [];
    const maker = await shotMaker(ec, [SHOT], {
      preflight: () => ({ ok: true }), runStudio: studio([{ shows: 'the bulge follows the Moon', text: ['Two bulges'] }], jobs), staticSpan: async () => ({ sec: 0, spans: [] }),
    });
    const m = await maker.make(0, dir);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.kit).toBe('diagram');
    expect(fs.readFileSync(path.join(jobs[0]!.designDir, 'design.md'), 'utf8')).toMatch(/calm and precise/);
    expect(jobs[0]!.brief).toMatchObject({ shows: SHOT.visual, purpose: 'mechanism' });
    expect(m.item.engine).toBe('studio');
    expect(m.produced.meta).toMatchObject({ engine: 'studio', text: ['Two bulges'] });
    expect(c.authored()).toBe(0);
    expect(fs.readdirSync(A.ctx.cfg.tmpDir).some((d) => d.startsWith('fake studio job '))).toBe(false); // job folders are cleaned up
  }, 120_000);

  it('VISUAL_ENGINE=image keeps the studio and its Chrome off', async () => {
    const { ec, dir } = await execCtx(claude().ctl);
    ec.ctx = { ...ec.ctx, cfg: { ...ec.ctx.cfg, visualEngine: 'image' } };
    const jobs: StudioJob[] = [];
    const maker = await shotMaker(ec, [SHOT], { preflight: () => ({ ok: true }), runStudio: studio([{ shows: 'x' }], jobs), staticSpan: async () => ({ sec: 0, spans: [] }) });
    const m = await maker.make(0, dir);
    expect(jobs).toEqual([]);
    expect(m.item.engine).not.toBe('studio');
  }, 120_000);

  it('an idea_only visuals or QC stage gets time for its studio takes, not the default hour', async () => {
    const r = await call('POST', '/api/projects', { name: 'Budget', settings: {} });
    const st = (key: string, dependsOn: string[]) => ({ key, title: key, kind: 'creative' as const, requiresApproval: true, applies: true, dependsOn });
    const prod = await createProductionRecord(A.ctx, {
      projectId: r.body.id, title: 'T', scenario: 'idea_only', config: {}, inputs: {}, userId: null,
      stages: [st('storyboard', []), st('visuals', ['storyboard']), st('qc', ['visuals'])],
    });
    const scenes = [...Array(8)].map((_, i) => ({ index: i, render: i % 2 ? 'motion2d' : 'scene3d', kit: 'base' })).concat([{ index: 8, render: 'stock', kit: 'base' }]);
    for (const s of (await getStages(A.ctx, prod.id)).filter((x) => x.stage_key !== 'qc'))
      await A.ctx.db.query(`UPDATE production_stages SET status='APPROVED', outputs=$2 WHERE id=$1`, [s.id, JSON.stringify({ scenes })]);
    const timeout = async (key: string) => {
      const q = await enqueueStage(A.ctx, prod, key);
      expect(q.ok, q.reason).toBe(true);
      const [j] = await A.ctx.db.query<{ timeout_ms: number }>('SELECT timeout_ms FROM jobs WHERE id = $1', [q.jobId]);
      return Number(j!.timeout_ms);
    };
    const take = A.ctx.cfg.studioTimeoutMs;
    expect(await timeout('qc')).toBeGreaterThanOrEqual(A.ctx.cfg.jobTimeoutMs + 3 * 2 * take); // up to three re-made shots
    expect(await timeout('visuals')).toBeGreaterThanOrEqual(8 * 2 * take);                    // two takes for each motion shot
    expect(await timeout('storyboard')).toBe(A.ctx.cfg.jobTimeoutMs);                          // other stages keep the default
  }, 120_000);

  it('gives a crew stage of a long film more time, and one of up to 3 minutes what it had', async () => {
    const r = await call('POST', '/api/projects', { name: 'Long', settings: {} });
    const st = (key: string, dependsOn: string[]) => ({ key, title: key, kind: 'creative' as const, requiresApproval: true, applies: true, dependsOn });
    const timeouts = async (scenes: number) => {
      const prod = await createProductionRecord(A.ctx, { projectId: r.body.id, title: 'T', scenario: 'audio_only', config: { engine: 'crew' }, inputs: {}, userId: null,
        stages: [st('storyboard', []), st('rhythm', ['storyboard']), st('edit', ['storyboard']), st('qc', ['storyboard'])] });
      const [board] = await getStages(A.ctx, prod.id);
      await A.ctx.db.query(`UPDATE production_stages SET status='APPROVED', outputs=$2 WHERE id=$1`, [board!.id, JSON.stringify({ scenes: [...Array(scenes)].map((_, index) => ({ index, durationSec: 5 })) })]);
      const out: number[] = [];
      for (const key of ['rhythm', 'edit', 'qc']) {
        const q = await enqueueStage(A.ctx, prod, key);
        const [j] = await A.ctx.db.query<{ timeout_ms: number }>('SELECT timeout_ms FROM jobs WHERE id = $1', [q.jobId]);
        out.push(Number(j!.timeout_ms) - A.ctx.cfg.jobTimeoutMs);
      }
      return out;
    };
    const shot = 2 * A.ctx.cfg.studioTimeoutMs, extra = 2 * 1_200_000;
    expect(await timeouts(36)).toEqual([0, 38 * shot, (MAX_REMAKES + 4) * shot]);
    expect(await timeouts(60)).toEqual([extra, 62 * shot + 2 * extra, (MAX_REMAKES + 4) * shot + 4 * extra]);
  }, 120_000);

  it('a shot frozen past the bar is re-made once with the measurement as critique, and the less frozen take wins', async () => {
    const { ec, dir } = await execCtx(claude().ctl);
    const jobs: StudioJob[] = [];
    const measured = [{ sec: 1.7, spans: [{ start: 0.4, end: 2.1 }] }, { sec: 1.9, spans: [{ start: 0.2, end: 2.1 }] }];
    let n = 0;
    // Shot 1 of 3: the film's last shot may hold a closing card, so its frozen tail would not count.
    const brief = { index: 0, total: 3, durationSec: 2.3, render: 'motion2d' as const, visual: 'the bulge', concept: 'tides', kit: 'diagram' as const };
    const r = await studioShot(ec, brief, dir, dir, {
      preflight: () => ({ ok: true }), runStudio: studio([{ shows: 'take 1' }, { shows: 'take 2' }], jobs), staticSpan: async () => measured[n++]!,
    });
    expect(jobs).toHaveLength(2);
    expect(jobs[0]!.brief).not.toHaveProperty('critique');
    expect(jobs[1]!.brief).toMatchObject({ critique: 'Frozen from 0.4s to 2.1s (1.7 s). Keep something moving: no span over 1.5 s.' });
    expect(r).not.toBeNull();
    expect(r!.attempts).toBe(2);
    expect(r!.shot.shows).toBe('take 1');
    expect(fs.existsSync(r!.file)).toBe(true);
  }, 120_000);
});
