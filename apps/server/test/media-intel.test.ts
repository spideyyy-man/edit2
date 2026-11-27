import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config';
import { detectQuality } from '../src/media/ffmpeg';
import { blackEdgeCuts, keepRanges } from '../src/editing';
import { describeAsset } from '../src/ai/production/stages';
import type { AssetRow } from '../src/http';

// Phase 4 (media intelligence): the measurements reach the edit. Black picture at a clip's edges is
// trimmed (never where someone speaks), and the creative plan sees what the analysis found.

describe('blackEdgeCuts', () => {
  it('trims black at the start and end only', () => {
    const cuts = blackEdgeCuts(10, [{ start: 0, end: 1.5 }, { start: 4, end: 5 }, { start: 9.2, end: 10 }], []);
    expect(cuts.map((c) => [c.kind, c.start, c.end])).toEqual([['head', 0, 1.5], ['tail', 9.2, 10]]);
  });

  it('keeps black that someone speaks over, a short flash, and an all-black clip', () => {
    expect(blackEdgeCuts(10, [{ start: 0, end: 2 }], [{ text: 'hello', start: 1.6, end: 2.1 }])).toEqual([]);
    expect(blackEdgeCuts(10, [{ start: 0, end: 0.3 }], [])).toEqual([]);
    expect(blackEdgeCuts(10, [{ start: 0, end: 10 }], [])).toEqual([]);
  });
});

describe('describeAsset', () => {
  const asset = { id: 'a', kind: 'video', role: 'footage', metadata: { duration: 12, hasAudio: true, audioClass: { kind: 'speech' } } } as unknown as AssetRow;

  it('tells the plan what is in the footage, not just its type', () => {
    const line = describeAsset(asset, {
      scenes: { shots: [{}, {}, {}] },
      quality: { black: [{ start: 0, end: 1 }], frozen: [{ start: 8, end: null }] },
      vision: { summary: 'A barista pours latte art.', shots: [{ time: 2, description: 'close-up of milk jug' }] },
    }, true);
    expect(line).toBe('video/footage, 12s, its audio sounds like speech, has a transcript, 3 shots, 1.0s of black picture, '
      + '4.0s with no motion (static shot or frozen), content: A barista pours latte art., seen: 2.0s close-up of milk jug');
  });

  it('stays the plain summary when nothing was measured', () => {
    expect(describeAsset({ ...asset, metadata: { duration: 5 } } as unknown as AssetRow, {}, false)).toBe('video/footage, 5s');
  });
});

describe('real footage with a lens-cap start', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'edit2-black-'));
  const cfg = loadConfig({ dataDir: dir, storageDir: path.join(dir, 's'), tmpDir: path.join(dir, 't') });
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('detects the black opening and the rough cut drops exactly that', async () => {
    const file = path.join(dir, 'capped.mp4');
    // 1.5 s black, then 3 s of moving test pattern; silent like real Case 4 silent footage.
    execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'color=c=black:size=320x180:rate=25:duration=1.5',
      '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=25:duration=3',
      '-filter_complex', '[0:v][1:v]concat=n=2:v=1[v]', '-map', '[v]', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', file]);
    const q = await detectQuality(cfg, file, true);
    const keep = keepRanges(4.5, blackEdgeCuts(4.5, q.black, []));
    expect(keep).toHaveLength(1);
    expect(keep[0]!.start).toBeGreaterThan(1.3);
    expect(keep[0]!.start).toBeLessThan(1.7);
    expect(keep[0]!.end).toBe(4.5);
  });
});
