import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ProjectSettingsSchema, TimelineSchema, makeClip } from '@cutroom/shared';
import { buildRenderPlan, type RenderAsset } from '../src/render/plan';
import { adoptedGrade, gradeFilter } from '../src/render/grade';
import { sanitizeBlueprint } from '../src/ai/blueprint';

// The finishing grade: a colour treatment, grain and vignette applied to every render, chosen from the
// project's style unless the person picks one. It grades the picture, never the burned-in captions.

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cutroom-grade-'));
const ff = (...args: string[]) => execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args], { cwd: dir });
beforeAll(() => ff('-f', 'lavfi', '-i', 'testsrc2=s=320x180:r=30:d=2', '-pix_fmt', 'yuv420p', 'src.mp4'));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

const assets = new Map<string, RenderAsset>([['v', { id: 'v', path: 'src.mp4', kind: 'video', hasVideo: true, hasAudio: false, duration: 2 }]]);
const tl = TimelineSchema.parse({ fps: 30, width: 320, height: 180, tracks: [{ id: 'v1', kind: 'video', name: 'Video', clips: [makeClip({ type: 'media', assetId: 'v', start: 0, duration: 60 })] }] });

function renderFrameHash(grade: string | null, out: string): string {
  const plan = buildRenderPlan(tl, assets, { width: 320, height: 180, fps: 30, preset: 'ultrafast', crf: 30, audioKbps: 128, burnCaptions: false, assPath: 'subs.ass', output: out, grade });
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...plan.inputs, '-filter_complex', plan.filter, ...plan.outputArgs], { cwd: dir });
  const png = `${out}.png`;
  ff('-ss', '1', '-i', out, '-frames:v', '1', png);
  return crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, png))).digest('hex');
}

describe('finishing grade', () => {
  it('auto follows the project style and none adds nothing', () => {
    expect(gradeFilter('auto', 'cinematic')).toMatch(/eq=.*noise=.*vignette/);
    expect(gradeFilter('auto', 'energetic')).toMatch(/eq=/);
    expect(gradeFilter('auto', 'documentary')).toMatch(/colorbalance=/);
    expect(gradeFilter('auto', 'clean')).toBeNull();
    expect(gradeFilter('none', 'cinematic')).toBeNull();
    expect(gradeFilter('mono', 'clean')).toMatch(/hue=s=0/);
  });

  it('the grade goes into the picture chain before captions and format', () => {
    const plan = buildRenderPlan(tl, assets, { width: 320, height: 180, fps: 30, preset: 'ultrafast', crf: 30, audioKbps: 128, burnCaptions: false, assPath: 'subs.ass', output: 'x.mp4', grade: gradeFilter('filmic', 'clean') });
    expect(plan.filter).toMatch(/vignette[^;]*format=yuv420p\[vout\]/);
    const none = buildRenderPlan(tl, assets, { width: 320, height: 180, fps: 30, preset: 'ultrafast', crf: 30, audioKbps: 128, burnCaptions: false, assPath: 'subs.ass', output: 'y.mp4' });
    expect(none.filter).not.toMatch(/vignette/);
  });

  it('a graded render decodes and differs from the ungraded one', () => {
    const plain = renderFrameHash(null, 'plain.mp4');
    const graded = renderFrameHash(gradeFilter('punchy', 'clean'), 'graded.mp4');
    expect(graded).not.toBe(plain);
  }, 120_000);

  it('an old project without grade loads as auto', () => {
    expect(ProjectSettingsSchema.parse({}).grade).toBe('auto');
  });

  it('a QC preview grade carries no grain', () => {
    expect(gradeFilter('filmic', 'clean', false)).not.toMatch(/noise=/);
  });

  it('the idea blueprint chooses a grade; anything unknown stays auto', () => {
    expect(sanitizeBlueprint({ direction: { grade: 'filmic' } }).direction?.grade).toBe('filmic');
    expect(sanitizeBlueprint({ direction: { grade: 'sepia' } }).direction?.grade).toBe('auto');
  });

  it("the blueprint's grade is adopted only while the project grade is auto", () => {
    expect(adoptedGrade('auto', 'filmic')).toBe('filmic');
    expect(adoptedGrade('cool', 'filmic')).toBeNull();
    expect(adoptedGrade('auto', 'auto')).toBeNull();
    expect(adoptedGrade('auto', undefined)).toBeNull();
  });
});
