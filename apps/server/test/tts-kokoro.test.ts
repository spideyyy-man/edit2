import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { testApp, session } from './helpers';
import type { App } from '../src/app';
import { loadConfig, type Config } from '../src/config';
import type { RunOpts, RunResult } from '../src/media/ffmpeg';
import { kokoroTtsProvider, selectTtsProvider, type TtsProvider } from '../src/providers/media';
import { createProductionRecord, getStages, type ExecCtx } from '../src/ai/production/engine';
import { voiceoverExecutor } from '../src/ai/production/stages';

// Kokoro (spec 2026-12-07 §5.7): a local voice through `hyperframes tts`, chosen before Piper; when it
// fails the voiceover stage falls back to Piper and says why.

const cfg = (o: Partial<Config> = {}) => loadConfig({ env: 'test', databaseUrl: '', dataDir: 'memory://', openaiApiKey: '', ...o });
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kokoro test '));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));
const sine = (out: string, sec = 1) => execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', `sine=frequency=220:duration=${sec}`, out]);

describe('kokoro voice', () => {
  it('selectTtsProvider picks kokoro when its python is set and no OpenAI key, piper otherwise', () => {
    const both = cfg({ kokoroPython: 'C:/venv/Scripts/python.exe', kokoroVoice: 'am_michael', piperPath: '/opt/piper/piper', piperVoice: '/opt/piper/voice.onnx' });
    expect(selectTtsProvider(both)).toMatchObject({ name: 'kokoro:am_michael', remote: false });
    expect(selectTtsProvider({ ...both, kokoroPython: '' })!.name).toBe('piper:voice');
    expect(selectTtsProvider({ ...both, openaiApiKey: 'sk-test' })!.name).toBe('openai:tts-1');
  });

  it('kokoro synthesize passes HYPERFRAMES_PYTHON and the voice, and throws with the stderr tail on failure', async () => {
    const c = cfg({ kokoroPython: 'C:/venv/Scripts/python.exe', kokoroVoice: 'bf_emma' });
    const calls: { bin: string; args: string[]; opts: RunOpts; text: string }[] = [];
    const ok = async (bin: string, args: string[], opts: RunOpts = {}): Promise<RunResult> => {
      calls.push({ bin, args, opts, text: fs.readFileSync(args[2]!, 'utf8') });
      sine(args[args.indexOf('-o') + 1]!);
      return { code: 0, stdout: '{"ok":true}', stdoutBuf: Buffer.alloc(0), stderr: '' };
    };
    const out = path.join(tmp, 'line one.mp3');
    await kokoroTtsProvider(c, { run: ok }).synthesize({ text: 'The Moon  pulls\nthe sea.' }, out, c, new AbortController().signal);
    const [k] = calls;
    expect(k!.bin).toBe(process.execPath);
    expect(k!.args[0]).toMatch(/hyperframes[\\/]dist[\\/]cli\.js$/);
    expect(k!.args.slice(1, 2)).toEqual(['tts']);
    expect(k!.args).toEqual(expect.arrayContaining(['-v', 'bf_emma', '--json']));
    expect(k!.text).toBe('The Moon pulls the sea.');
    expect(k!.opts.env).toMatchObject({ HYPERFRAMES_PYTHON: 'C:/venv/Scripts/python.exe', HYPERFRAMES_NO_TELEMETRY: '1' });
    expect(k!.opts.timeoutMs).toBe(600_000);
    expect(fs.statSync(out).size).toBeGreaterThan(1000); // the wav became an mp3
    expect(fs.readdirSync(tmp).filter((f) => !f.endsWith('.mp3'))).toEqual([]); // text file and wav are gone

    const fail = async (): Promise<RunResult> => ({ code: 1, stdout: '', stdoutBuf: Buffer.alloc(0), stderr: 'Loading…\nTraceback (most recent call last):\nModuleNotFoundError: No module named kokoro_onnx\n' });
    await expect(kokoroTtsProvider(c, { run: fail }).synthesize({ text: 'Hi.' }, path.join(tmp, 'x.mp3'), c, new AbortController().signal))
      .rejects.toThrow(/Kokoro TTS failed: .*No module named kokoro_onnx/);
    const jsonFail = async (): Promise<RunResult> => ({ code: 1, stdout: '{"ok":false,"error":{"code":"runtime_error","message":"Model download failed: kokoro-v1.0"}}', stdoutBuf: Buffer.alloc(0), stderr: '' });
    await expect(kokoroTtsProvider(c, { run: jsonFail }).synthesize({ text: 'Hi.' }, path.join(tmp, 'y.mp3'), c, new AbortController().signal))
      .rejects.toThrow(/Model download failed/);
  });

  it.skipIf(!process.env.KOKORO_LIVE)('live: kokoro speaks a line', async () => {
    const c = loadConfig({ env: 'test', databaseUrl: '', dataDir: 'memory://' });
    expect(c.kokoroPython).toBeTruthy();
    const out = path.join(tmp, 'live.mp3');
    const t0 = Date.now();
    await kokoroTtsProvider(c).synthesize({ text: 'The Moon pulls the sea into two bulges, and the Earth turns beneath them.' }, out, c, new AbortController().signal);
    const sec = Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', out], { encoding: 'utf8' }));
    console.log(`kokoro live: ${sec.toFixed(2)} s of speech in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
    expect(sec).toBeGreaterThan(0.5);
  }, 660_000);
});

describe('voiceover fallback', () => {
  let A: App;
  let cleanup: () => Promise<void>;
  beforeAll(async () => { const t = await testApp(); A = t.A; cleanup = t.cleanup; fs.mkdirSync(A.ctx.cfg.tmpDir, { recursive: true }); }, 120_000);
  afterAll(() => cleanup());

  it('kokoro failure falls back to piper with the reason', async () => {
    const { call } = await session(A, 'kokoro@example.com');
    const r = await call('POST', '/api/projects', { name: 'Tides', settings: { brief: 'why the ocean has two tides' } });
    const prod = await createProductionRecord(A.ctx, {
      projectId: r.body.id, title: 'T', scenario: 'idea_only', config: {}, inputs: {}, userId: null,
      stages: [{ key: 'voiceover', title: 'Voiceover', kind: 'creative', requiresApproval: false, applies: true, dependsOn: [] }],
    });
    const [stage] = await getStages(A.ctx, prod.id);
    const logs: string[] = [];
    const ec: ExecCtx = {
      ctx: { ...A.ctx, cfg: { ...A.ctx.cfg, piperPath: 'fake-piper', piperVoice: 'fake.onnx' } }, providers: A.providers, production: prod, stage: stage!,
      signal: new AbortController().signal, upstream: { storyboard: { scenes: [{ index: 0, narration: 'The Moon pulls the sea.' }, { index: 1, narration: 'Twice a day.' }] } },
      log: async (m) => { logs.push(m); }, progress: async () => {},
    };
    let kokoroCalls = 0;
    const kokoro: TtsProvider = { name: 'kokoro:am_michael', source: 'real', remote: false, synthesize: async () => { kokoroCalls++; throw new Error('Kokoro TTS failed: no model'); } };
    const piper: TtsProvider = { name: 'piper:fake', source: 'real', remote: false, synthesize: async (_r, out) => { sine(out); } };
    const o = await voiceoverExecutor({ select: () => kokoro, piper: () => piper })(ec);
    expect(kokoroCalls).toBe(1); // the whole narration is redone in one voice, not mixed line by line
    expect(o.outputs).toMatchObject({ source: 'piper:fake' });
    expect(o.outputs.lines).toHaveLength(2);
    expect(logs).toContain('Kokoro failed (Kokoro TTS failed: no model); used Piper.');

    // Run again with a note: its own first take is not mistaken for an upload, and the reworded line is what is spoken.
    await A.ctx.db.query(`INSERT INTO production_assets(production_id, stage_key, asset_id, provider, source, meta) VALUES ($1,'voiceover',$2,'piper:fake','real','{}')`, [prod.id, o.outputs.assetId]);
    await A.ctx.db.query(`INSERT INTO production_approvals(stage_id, decision, feedback, stage_version) VALUES ($1,'changes','Say "two times a day"',1)`, [stage!.id]);
    const spoken: string[] = [];
    const again: TtsProvider = { ...piper, synthesize: async (r, out) => { spoken.push(r.text); sine(out, 2); } };
    const claude = { runJson: async () => ({ data: { lines: [{ index: 1, text: 'Two times a day.' }] }, result: { ok: true } }) };
    const redo = await voiceoverExecutor({ select: () => again })({ ...ec, providers: { ...ec.providers, claude: claude as unknown as typeof ec.providers.claude } });
    expect(spoken).toEqual(['The Moon pulls the sea.', 'Two times a day.']);
    expect(redo.outputs.assetId).not.toBe(o.outputs.assetId);
    expect(redo.outputs.rewrites).toEqual([{ from: 'Twice a day.', to: 'Two times a day.' }]);
  }, 120_000);
});
