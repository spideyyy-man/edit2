import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import type { Config } from '../src/config';
import { UsageLimitError, type ClaudeController } from '../src/claude/controller';
import type { ExecCtx } from '../src/ai/production/engine';
import { ROLES } from '../src/ai/crew/roles';
import { filmDir } from '../src/ai/crew/film';
import { assembleRoleJob, runRole, type CheckResult, type RoleCheck, type RoleJob, type RoleManifest } from '../src/ai/crew/runner';

// The crew runner (film-crew spec §5.5): a role's job folder, its fixture-driven 'fake' run, the one retake, copy-back and the helper's verb limit.

let root: string;
let cfg: Config;
beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'crew runner '));
  cfg = { tmpDir: path.join(root, 'tmp'), storageDir: path.join(root, 'storage'), ffprobe: 'ffprobe', ffmpeg: 'ffmpeg', whisperPython: '', samplesDir: path.join(root, 'samples'), studioTimeoutMs: 5000, studioMinFreeMb: 1 } as Config;
});
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

const PASS: RoleCheck = async () => ({ ok: true, problems: [] });
const film = () => filmDir(cfg, 'p1');
const jobDirs = () => (fs.existsSync(cfg.tmpDir) ? fs.readdirSync(cfg.tmpDir) : []);

function execCtx(claude?: ClaudeController) {
  const logs: string[] = [];
  const ec = {
    ctx: { cfg }, providers: { claude }, production: { id: 'p1' }, signal: new AbortController().signal,
    log: async (m: string, level?: string) => { logs.push(`${level ?? 'info'}: ${m}`); }, progress: async () => {}, upstream: {},
  } as unknown as ExecCtx;
  return { ec, logs };
}

/** A fixture root: `{ 'editor/take-1/index.html': '…' }`, each manifest a plain object. */
function fixtures(files: Record<string, string | RoleManifest>): string {
  const dir = fs.mkdtempSync(path.join(root, 'fx '));
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), typeof body === 'string' ? body : JSON.stringify(body));
  }
  return dir;
}

const EDITOR: RoleJob = { role: 'editor', brief: { film: 'tides' }, inputs: [], width: 1080, height: 1920 };
const SCENE: RoleJob = { role: 'scene', scene: 2, kit: 'diagram', brief: { film: 'tides' }, inputs: [], width: 1080, height: 1920 };

describe('assembleRoleJob', () => {
  it('builds a confined folder with the role\'s skills, checks, brief and a helper limited to its verbs', () => {
    fs.mkdirSync(film(), { recursive: true });
    fs.writeFileSync(path.join(film(), 'timeline.json'), '{"fps":30}');
    const dir = assembleRoleJob(cfg, film(), { ...EDITOR, inputs: ['timeline.json'], critique: 'fix it' });
    try {
      expect(path.basename(dir)).toContain(' '); // the space is on purpose
      const settings = JSON.parse(fs.readFileSync(path.join(dir, '.claude', 'settings.json'), 'utf8'));
      expect(settings.permissions.blockReadsOutsideWorkingDirectories).toBe(true);
      expect(settings.permissions.deny).toContain('Edit(/helper.mjs)');
      expect(settings.permissions.deny).toContain('Edit(/checks.mjs)'); // helper.mjs imports it, so a worker must not rewrite it
      expect(settings.permissions.deny).toContain('Edit(/timeline.json)'); // an input is read-only
      expect(settings.claudeMdExcludes).toContain('**/CLAUDE.md');
      for (const s of ROLES.editor.skills) expect(fs.existsSync(path.join(dir, '.claude', 'skills', s, 'SKILL.md')), s).toBe(true);
      expect(fs.existsSync(path.join(dir, 'checks.mjs'))).toBe(true);
      expect(fs.readFileSync(path.join(dir, 'timeline.json'), 'utf8')).toBe('{"fps":30}');
      expect(fs.readFileSync(path.join(dir, 'CLAUDE.md'), 'utf8')).toMatch(/editor/i);
      const brief = JSON.parse(fs.readFileSync(path.join(dir, 'brief.json'), 'utf8'));
      expect(brief).toMatchObject({ film: 'tides', role: 'editor', width: 1080, height: 1920, critique: 'fix it' });
      const setup = JSON.parse(/\/\* @setup \*\/ (\{[^}\n]*\})/.exec(fs.readFileSync(path.join(dir, 'helper.mjs'), 'utf8'))![1]!);
      expect(setup.verbs).toEqual(ROLES.editor.verbs);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('gives a scene its kit\'s skills and refuses an input that leaves the film', () => {
    const dir = assembleRoleJob(cfg, film(), SCENE);
    try { expect(fs.existsSync(path.join(dir, '.claude', 'skills', 'diagram-design', 'SKILL.md'))).toBe(true); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    expect(() => assembleRoleJob(cfg, film(), { ...SCENE, inputs: ['../outside.txt'] })).toThrow(/not a path inside/);
    expect(jobDirs().filter((d) => d.startsWith('crew '))).toEqual([]); // the half-built folder went too
  });
});

describe('runRole in the fake runner', () => {
  it('copies back only what the role owns and logs what it rejected', async () => {
    fs.mkdirSync(film(), { recursive: true });
    fs.writeFileSync(path.join(film(), 'timeline.json'), 'ORIGINAL');
    const fx = fixtures({
      'editor/index.html': '<html>edit</html>',
      'editor/timeline.json': 'EDITOR WAS HERE',
      'editor/out/manifest.json': { files: ['index.html', 'timeline.json'], summary: 'edit' },
    });
    const { ec, logs } = execCtx();
    const r = await runRole(ec, EDITOR, PASS, { where: 'fake', fixtures: fx });
    expect(r).toMatchObject({ ok: true, takes: 1, costUsd: 0 });
    expect(r.files.map((f) => f.path)).toEqual(['index.html']);
    expect(fs.readFileSync(path.join(film(), 'index.html'), 'utf8')).toBe('<html>edit</html>');
    expect(fs.readFileSync(path.join(film(), 'timeline.json'), 'utf8')).toBe('ORIGINAL');
    expect(logs.some((l) => l.startsWith('warn:') && l.includes('timeline.json'))).toBe(true);
    expect(fs.existsSync(path.join(film(), '.store', r.files[0]!.sha256))).toBe(true);
    expect(jobDirs().filter((d) => d.startsWith('crew '))).toEqual([]); // the job folder is removed
  });

  it('runs the repo fixtures: the default root, and a scene\'s own folder', async () => {
    const e = await runRole(execCtx().ec, EDITOR, PASS, { where: 'fake' });
    expect(e.files.map((f) => f.path).sort()).toEqual(['captions/captions.json', 'cues.json', 'index.html']);
    const s = await runRole(execCtx().ec, SCENE, PASS, { where: 'fake' });
    expect(s.manifest?.events).toEqual([{ t: 1.0, what: 'bulge swells' }]);
    expect(fs.existsSync(path.join(film(), 'compositions', 'scene-2.html'))).toBe(true);
  });

  const take = (n: number, shows: string): Record<string, string | RoleManifest> => ({
    [`editor/take-${n}/index.html`]: `<html>${shows}</html>`,
    [`editor/take-${n}/out/manifest.json`]: { files: ['index.html'], summary: shows },
  });

  it('retakes once with the check\'s problems as the critique', async () => {
    const fx = fixtures({ ...take(1, 'bad'), ...take(2, 'good') });
    const briefs: Record<string, unknown>[] = [];
    const check: RoleCheck = async (jobDir, m): Promise<CheckResult> => {
      briefs.push(JSON.parse(fs.readFileSync(path.join(jobDir, 'brief.json'), 'utf8')));
      return m.summary === 'bad' ? { ok: false, problems: ['Seam 1 is a crossfade.', 'Caption 3 is held 0.4 s.'] } : { ok: true, problems: [] };
    };
    const r = await runRole(execCtx().ec, EDITOR, check, { where: 'fake', fixtures: fx });
    expect(r).toMatchObject({ ok: true, takes: 2 });
    expect(briefs[0]!.critique).toBeUndefined();
    expect(briefs[1]!.critique).toBe('Seam 1 is a crossfade.\nCaption 3 is held 0.4 s.');
    expect(fs.readFileSync(path.join(film(), 'index.html'), 'utf8')).toBe('<html>good</html>');
  });

  it('fails after two failed takes and keeps the film as it was', async () => {
    fs.writeFileSync(path.join(film(), 'index.html'), 'KEPT');
    const fx = fixtures({ ...take(1, 'bad'), ...take(2, 'bad') });
    const { ec, logs } = execCtx();
    const r = await runRole(ec, EDITOR, async () => ({ ok: false, problems: ['Still wrong.'] }), { where: 'fake', fixtures: fx });
    expect(r).toMatchObject({ ok: false, takes: 2, files: [] });
    expect(r.reason).toContain('Still wrong.');
    expect(fs.readFileSync(path.join(film(), 'index.html'), 'utf8')).toBe('KEPT'); // an empty copy-back would delete it
    expect(logs.some((l) => l.includes('take 1'))).toBe(true);
  });

  it('treats a missing manifest as a failed take', async () => {
    const fx = fixtures({ 'editor/index.html': 'x' });
    const r = await runRole(execCtx().ec, EDITOR, PASS, { where: 'fake', fixtures: fx });
    expect(r).toMatchObject({ ok: false, takes: 2 });
    expect(r.reason).toMatch(/manifest/);
  });
});

describe('runRole with a local worker', () => {
  const asks = () => { const prompts: { prompt: string; cwd: string; model?: string | null }[] = []; return prompts; };

  it('rethrows a usage limit and still removes the job folder', async () => {
    const ctl = { runAgent: async () => { throw new UsageLimitError(new Date(Date.now() + 3600_000), 'limit'); } } as unknown as ClaudeController;
    await expect(runRole(execCtx(ctl).ec, EDITOR, PASS, { where: 'local', preflight: () => ({ ok: true }) })).rejects.toBeInstanceOf(UsageLimitError);
    expect(jobDirs().filter((d) => d.startsWith('crew '))).toEqual([]);
  });

  it('runs the agent with the role\'s model in its job folder, and uses its manifest', async () => {
    const seen = asks();
    const ctl = {
      runAgent: async (prompt: string, o: { cwd: string; model?: string | null; tools: string }) => {
        seen.push({ prompt, cwd: o.cwd, model: o.model });
        fs.writeFileSync(path.join(o.cwd, 'index.html'), '<html>live</html>');
        fs.mkdirSync(path.join(o.cwd, 'out'), { recursive: true });
        fs.writeFileSync(path.join(o.cwd, 'out', 'manifest.json'), JSON.stringify({ files: ['index.html'], summary: 's' }));
        return { ok: true, text: 'done', isError: false, model: o.model ?? null, costUsd: 0.5, durationMs: 1, notes: [] };
      },
    } as unknown as ClaudeController;
    const r = await runRole(execCtx(ctl).ec, EDITOR, PASS, { preflight: () => ({ ok: true }) });
    expect(r).toMatchObject({ ok: true, takes: 1, costUsd: 0.5 });
    expect(seen[0]!.model).toBe(ROLES.editor.model);
    expect(seen[0]!.prompt).toContain('brief.json');
    expect(path.basename(seen[0]!.cwd)).toContain(' ');
  });

  it('runs no agent when the preflight refuses or there is no controller', async () => {
    let ran = 0;
    const ctl = { runAgent: async () => { ran++; } } as unknown as ClaudeController;
    const refused = await runRole(execCtx(ctl).ec, EDITOR, PASS, { preflight: () => ({ ok: false, reason: 'Only 800 MB of RAM is free' }) });
    expect(refused).toMatchObject({ ok: false, takes: 0, reason: 'Only 800 MB of RAM is free' });
    const none = await runRole(execCtx().ec, EDITOR, PASS, { preflight: () => ({ ok: true }) });
    expect(none).toMatchObject({ ok: false, takes: 0 });
    expect(ran).toBe(0);
  });
});

describe('the helper in a role job', () => {
  const helper = (dir: string, ...args: string[]) => spawnSync(process.execPath, [path.join(dir, 'helper.mjs'), ...args], { cwd: dir, encoding: 'utf8' });

  it('refuses a verb outside the role\'s list with exit 2', () => {
    const dir = assembleRoleJob(cfg, film(), SCENE);
    try {
      const r = helper(dir, 'render', 'index.html', 'out/x.mp4');
      expect(r.status).toBe(2);
      expect(r.stderr).toContain('verb "render" is not allowed for this role');
      expect(helper(dir, 'render-score', 'a', 'b').status).toBe(2);
      expect(helper(dir, 'probe', 'nope.mp4').status).toBe(1); // allowed: it gets as far as failing on the file
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('lets a rhythm job reach render-score and an editor job run textholds', () => {
    const rhythm = assembleRoleJob(cfg, film(), { ...EDITOR, role: 'rhythm' });
    const editor = assembleRoleJob(cfg, film(), EDITOR);
    try {
      for (const bad of ['0', '-3', 'abc', undefined]) {
        const r = helper(rhythm, 'render-score', 'audio/score.json', 'audio/score.wav', ...(bad ? [bad] : []));
        expect([r.status, r.stderr]).toEqual([1, expect.stringContaining('positive duration')]);
      }
      const ok = helper(rhythm, 'render-score', 'audio/score.json', 'audio/score.wav', '38.4'); // gets past the arguments; no python is set up here
      expect(ok.stderr).not.toContain('not allowed');
      expect(ok.stderr).toContain('Python is not set up');
      fs.writeFileSync(path.join(editor, 'cues.json'), JSON.stringify({ cues: [{ id: 'c0', kind: 'caption', text: 'Hi', t0: 1, t1: 2, wordStart: 0.5, wordEnd: 1.5 }] }));
      const bad = helper(editor, 'textholds');
      expect(bad.status).toBe(1);
      expect(JSON.parse(bad.stdout)).toMatchObject({ ok: false });
      fs.writeFileSync(path.join(editor, 'cues.json'), JSON.stringify({ cues: [{ id: 'c0', kind: 'caption', text: 'Hi', t0: 0.4, t1: 2, wordStart: 0.5, wordEnd: 1.5 }] }));
      const good = helper(editor, 'textholds');
      expect(good.status).toBe(0);
      expect(JSON.parse(good.stdout)).toEqual({ ok: true, problems: [] });
    } finally { for (const d of [rhythm, editor]) fs.rmSync(d, { recursive: true, force: true }); }
  });

  it('writes a snapshot only to a path inside the job, and only for one time (argument handling; no Chrome is started)', () => {
    const dir = assembleRoleJob(cfg, film(), { ...EDITOR, role: 'designer' });
    try {
      fs.mkdirSync(path.join(dir, 'frames'));
      fs.writeFileSync(path.join(dir, 'frames', 'style-1.html'), '<div data-composition-id="style-1"></div>');
      const out = helper(dir, 'snapshot', 'frames/style-1.html', '1', '--out', '../outside.png');
      expect(out.status).toBe(2);
      expect(out.stderr).toContain('is outside the job folder');
      const abs = helper(dir, 'snapshot', 'frames/style-1.html', '1', '--out', path.join(root, 'abs.png'));
      expect(abs.status).toBe(2);
      expect(helper(dir, 'snapshot', 'frames/style-1.html', '1', '2', '--out', 'frames/style-1.png').stderr).toContain('exactly one time');
      expect(helper(dir, 'snapshot', 'frames/style-1.html', '1', '--out', 'frames/style-1.jpg').stderr).toContain('.png');
      expect(helper(dir, 'snapshot', 'frames/style-1.html', '1', '--out').status).toBe(1); // no path: usage
      expect(fs.existsSync(path.join(root, 'outside.png')) || fs.existsSync(path.join(root, 'abs.png'))).toBe(false);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('keeps today\'s verbs when the setup has no verb list (the studio shot\'s helper)', () => {
    const r = spawnSync(process.execPath, [path.join(__dirname, '..', 'studio', 'helper.mjs'), 'render', 'nope.html', 'out/x.mp4'], { encoding: 'utf8' });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('not a composition file');
  });
});
