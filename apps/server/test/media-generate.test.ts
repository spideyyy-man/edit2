import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config';
import { localImageProvider, renderAmbientBed } from '../src/providers/media';
import { measureLoudness } from '../src/media/ffmpeg';

const cfg = loadConfig({ env: 'test' });
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cutroom-gen-'));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('keyless media generation', () => {
  it('local provider renders a RICH cosmic card (not a flat gradient)', async () => {
    const out = path.join(dir, 'card.png');
    await localImageProvider().generate({ prompt: 'void', width: 1280, height: 720, index: 3 }, out, cfg, AbortSignal.timeout(60_000));
    // A flat 2-colour gradient PNG is tiny (<60 KB); the starfield + grain + nebula is detail-heavy.
    expect(fs.statSync(out).size).toBeGreaterThan(200_000);
  }, 90_000);

  it('ambient music bed is real, audible, non-clipping audio', async () => {
    const out = path.join(dir, 'bed.m4a');
    await renderAmbientBed(cfg, out, 6, AbortSignal.timeout(60_000), 2);
    expect(fs.statSync(out).size).toBeGreaterThan(2000);
    const loud = await measureLoudness(cfg, out);
    expect(loud.meanDb).toBeGreaterThan(-45); // genuinely sounding, not silence
    expect(loud.clipping).toBe(false);
  }, 90_000);
});
