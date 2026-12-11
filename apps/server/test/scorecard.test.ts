import { afterAll, describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { loadConfig } from '../src/config';
import type { ClaudeController } from '../src/claude/controller';
import { SKILLS_DIR } from '../src/ai/skills';
import { appendScore, BRIEFS, scoreFilm } from '../src/ai/scorecard';

// The scorecard (spec 2026-12-07 §5.8): a finished film is scored on what the file itself shows, and each
// run appends one row keyed by the skills lock, so a skill refresh can be judged against the last rows.

const cfg = loadConfig({ env: 'test', databaseUrl: '', dataDir: 'memory://' });
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'scorecard test '));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));
const film = path.join(tmp, 'fixture film.mp4');
execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=30:duration=4',
  '-f', 'lavfi', '-i', 'sine=frequency=330:duration=4', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', film]);
const lockHash = crypto.createHash('sha256').update(fs.readFileSync(path.join(SKILLS_DIR, 'skills.lock.json'))).digest('hex');

describe('scorecard', () => {
  it('scores a fixture film and appends one row keyed by the lock hash', async () => {
    const row = await scoreFilm(cfg, film, { briefId: 'tides', critics: false });
    expect(row).toMatchObject({ file: film, briefId: 'tides', lockHash, critics: null });
    expect(Date.parse(row.at)).toBeGreaterThan(0);
    expect(row.engagement).toMatchObject({ hookHasMotion: true, longestStaticSec: 0, staticTotalSec: 0 });
    expect(row.engagement.maxSilenceSec).toBeLessThan(0.5);
    expect(row.misses.hard).toEqual([]);
    expect(row.misses.soft.join(' ')).toMatch(/visual changes per 10 s/); // testsrc2 never cuts
    expect(row.misses.soft.join(' ')).not.toMatch(/sound effects/);      // a mixed file cannot show its sfx count
    expect(row.lufs).toBeLessThan(-5);
    expect(row.truePeakDb).toBeLessThan(0);

    const jsonl = path.join(tmp, 'scorecard.jsonl');
    await appendScore(row, jsonl);
    await appendScore({ ...row, briefId: null }, jsonl);
    const rows = fs.readFileSync(jsonl, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual(row);
  }, 120_000);

  it('the critics read a contact sheet of measured frames, and an unknown brief is refused', async () => {
    const prompts: string[] = [];
    const ctl = { runJson: async (p: string) => { prompts.push(p); return { data: { verdict: 'pass', issues: [] }, result: { ok: true, costUsd: 0.01 } }; } } as unknown as ClaudeController;
    const row = await scoreFilm(cfg, film, { briefId: 'tides', ctl });
    expect(row.critics).toMatchObject({ critics: ['motion-designer', 'sound-designer', 'colourist'], verdict: 'pass', skipped: [] });
    expect(prompts).toHaveLength(3);
    expect(prompts[2]).toContain(BRIEFS.find((b) => b.id === 'tides')!.brief);
    expect(prompts[2]).toMatch(/t=\d+\.\ds +luma \d+ +saturation \d+ +hue \d+/);
    expect(prompts[2]).toMatch(/-?\d+\.\d LUFS/);
    await expect(scoreFilm(cfg, film, { briefId: 'nope', critics: false })).rejects.toThrow(/Unknown brief "nope"/);
  }, 120_000);
});
