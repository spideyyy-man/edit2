import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TimelineSchema, makeClip } from '@cutroom/shared';
import { LOOKS, composeProductionTimeline, ingestGenerated, projectFrame, type VisualItem } from '../src/ai/production/compose';
import { FONTS_DIR } from '../src/ai/design';
import { buildRenderPlan, subtitlesFilter } from '../src/render/plan';
import { selectImageProvider } from '../src/providers/media';
import { loadTimeline } from '../src/routes/projects';
import type { App } from '../src/app';
import { testApp, session } from './helpers';

// Phase 7 (motion graphics): the style a person picks drives the type and motion of every title and
// caption, and every font used really renders (libass falls back to Arial silently when one is missing).

let A: App;
let cleanup: () => Promise<void>;
let call: Awaited<ReturnType<typeof session>>['call'];
beforeAll(async () => { const t = await testApp(); A = t.A; cleanup = t.cleanup; ({ call } = await session(A, 'looks@example.com')); }, 300_000);
afterAll(() => cleanup());

const TTF_DIR = path.join(FONTS_DIR, 'ttf');

/** Renders one line of text in `font` through the render's own subtitles filter (with the bundled TTFs) and hashes the frame. */
function renderHash(font: string): string {
  const dir = path.join(A.ctx.cfg.tmpDir, `font-${crypto.randomBytes(3).toString('hex')}`);
  fs.mkdirSync(dir, { recursive: true });
  const ass = path.join(dir, 't.ass'), png = path.join(dir, 'f.png');
  fs.writeFileSync(ass, ['[Script Info]', 'ScriptType: v4.00+', 'PlayResX: 640', 'PlayResY: 360', '', '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    `Style: Default,${font},48,&H00FFFFFF,&H00FFFFFF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,0,0,5,10,10,10,1`, '', '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text', 'Dialogue: 0,0:00:00.00,0:00:05.00,Default,,0,0,0,,Roasted today', ''].join('\n'));
  // Relative ass filename; the fonts dir goes through subtitlesFilter's escaping, as in the real render.
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=black:s=640x360:d=1', '-vf', subtitlesFilter('t.ass', TTF_DIR), '-frames:v', '1', 'f.png'], { cwd: dir });
  return crypto.createHash('md5').update(fs.readFileSync(png)).digest('hex');
}

describe('looks', () => {
  it('every font a look uses renders as itself, not as the Arial fallback', () => {
    // What libass draws for a font it cannot find: Arial on Windows, fontconfig's default on Linux (where "Arial" itself
    // maps to a look-alike, so it is a second hash to avoid, not the fallback).
    const fallback = renderHash('No Such Font Anywhere');
    expect(renderHash('Another Missing Font')).toBe(fallback); // proves the check can detect a fallback
    const arial = renderHash('Arial');
    const fonts = [...new Set(Object.values(LOOKS).flatMap((l) => [l.title.font!, l.caption.font!]))];
    for (const f of fonts) {
      const h = renderHash(f);
      expect(h, `${f} fell back to the default font`).not.toBe(fallback);
      expect(h, `${f} fell back to Arial`).not.toBe(arial);
    }
  });

  it('every bundled brand family renders as itself through libass, not as Arial', () => {
    const fallback = renderHash('Arial');
    const manifest = JSON.parse(fs.readFileSync(path.join(FONTS_DIR, 'fonts.json'), 'utf8')) as Record<string, { ttf: { file: string }[] }>;
    for (const [family, m] of Object.entries(manifest)) {
      expect(m.ttf.length, `${family} has no ttf`).toBeGreaterThan(0);
      for (const t of m.ttf) expect(fs.existsSync(path.join(FONTS_DIR, t.file)), t.file).toBe(true);
      expect(renderHash(family), `${family} fell back to Arial`).not.toBe(fallback);
    }
  });

  it('the render plan subtitles filter carries the escaped fonts dir', () => {
    expect(subtitlesFilter('w/overlay.ass', 'D:\\My Fonts\\ttf')).toBe("subtitles=filename=w/overlay.ass:fontsdir='D\\:/My Fonts/ttf'");
    expect(subtitlesFilter('o.ass', "/a/it's")).toBe("subtitles=filename=o.ass:fontsdir='/a/it'\\''s'");
    expect(subtitlesFilter('o.ass')).toBe('subtitles=filename=o.ass');
    const tl = TimelineSchema.parse({ fps: 30, width: 320, height: 180, tracks: [{ id: 'g1', kind: 'graphics', name: 'Titles', clips: [makeClip({ type: 'text', text: 'Hi', start: 0, duration: 60 })] }] });
    const plan = buildRenderPlan(tl, new Map(), { width: 320, height: 180, fps: 30, preset: 'ultrafast', crf: 30, audioKbps: 128, burnCaptions: false, assPath: 'w/o.ass', output: 'o.mp4', fontsDir: 'D:\\My Fonts\\ttf' });
    expect(plan.filter).toContain("subtitles=filename=w/o.ass:fontsdir='D\\:/My Fonts/ttf',");
  });

  it('a cinematic production gets the cinematic type and motion on titles and captions', async () => {
    const r = await call('POST', '/api/projects', { name: 'Looks', settings: { aspect: '16:9', resolution: '720p', fps: 30, style: 'cinematic' } });
    const pid = r.body.id as string;
    const { width, height } = await projectFrame(A.ctx, pid);
    const visuals: VisualItem[] = [];
    for (let i = 0; i < 2; i++) {
      const out = path.join(A.ctx.cfg.tmpDir, `card-${i}-${crypto.randomBytes(3).toString('hex')}.png`);
      await selectImageProvider(A.ctx.cfg).generate({ prompt: `scene ${i + 1}`, width, height, index: i }, out, A.ctx.cfg, AbortSignal.timeout(60_000));
      visuals.push({ sceneIndex: i, assetId: (await ingestGenerated(A.ctx, pid, out, `card ${i + 1}`, 'broll')).assetId, kind: 'image', durationSec: 4 });
    }
    const scenes = [0, 1].map((index) => ({ index, durationSec: 4, visual: 'beans', narration: 'Roasted slowly, every morning.', onScreenText: index ? 'Small batch' : 'Roasted today' }));
    await composeProductionTimeline(A.ctx, pid, null, { scenario: 'idea_only', scenes, visuals, footage: [], voiceover: null, wantCaptions: false, addCaptionsFromNarration: true });
    const tl = (await loadTimeline(A.ctx, pid)).data;
    const look = LOOKS.cinematic;
    expect(tl.captionStyle).toMatchObject(look.caption);
    const titles = tl.tracks.find((t) => t.kind === 'graphics')!.clips;
    expect(titles).toHaveLength(2);
    for (const c of titles) { expect(c.style).toMatchObject({ font: look.title.font, color: look.title.color }); expect(c.animation).toBe(look.titleAnimation); }
    const captions = tl.tracks.find((t) => t.kind === 'caption')!.clips;
    expect(captions.length).toBeGreaterThan(0);
    expect(captions.every((c) => c.animation === look.captionAnimation)).toBe(true);
  }, 300_000);
});
