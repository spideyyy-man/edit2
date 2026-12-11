import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { buildDesign, FRAME_PRESETS } from '../src/ai/design';
import { sanitizeBlueprint, type ArtDirection } from '../src/ai/blueprint';
import { SKILLS_DIR } from '../src/ai/skills';

// The film design step (spec 2026-12-07 §5.4): one design.md per production, from a vendored frame preset
// remixed onto the blueprint palette, plus the preset's fonts as local files so every shot looks the same.

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'edit2 design '));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

const direction: ArtDirection = {
  palette: ['#0B1020', '#1E2A4A', '#E8EEF8', '#FF6B35'], typeface: 'Segoe UI', lighting: '', motionLanguage: '',
  editingLanguage: '', rationale: '', grade: 'auto', preset: 'blue-professional',
  motionPersonality: 'confident and precise: ease-out 0.4 s entrances, 0.2 s exits', texture: 'fine film grain',
};
const families = (md: string) => [...new Set([...md.matchAll(/fontFamily:\s*"([^"]+)"/g)].map((m) => m[1]!))];

describe('film design step', () => {
  it('buildDesign writes design.md from the preset with the palette remixed in and ships every font it names', async () => {
    const out = path.join(tmp, 'job one');
    const r = await buildDesign(direction, 'explainer', out);
    const md = fs.readFileSync(path.join(out, 'design.md'), 'utf8');
    expect(md).toBe(r.designMd);
    expect(md).toContain('Mode: explainer');
    expect(md).toContain(direction.motionPersonality);
    const frame = fs.readFileSync(path.join(out, 'frame.md'), 'utf8').toLowerCase();
    expect(direction.palette.some((h) => frame.includes(h.toLowerCase()))).toBe(true);
    const fams = families(md);
    expect(fams.length).toBeGreaterThan(0);
    const css = fs.readFileSync(path.join(out, 'fonts.css'), 'utf8');
    expect(css).toBe(r.fontsCss);
    for (const f of fams) expect(css).toContain(`font-family:"${f}"`);
    expect(r.fontFiles.length).toBeGreaterThan(0);
    for (const f of r.fontFiles) expect(fs.existsSync(f), f).toBe(true);
    for (const m of css.matchAll(/url\("([^"]+)"\)/g)) expect(fs.existsSync(path.join(out, m[1]!)), m[1]).toBe(true);
  });

  it('buildDesign throws naming the family when a font is not bundled', async () => {
    const presetDir = path.join(tmp, 'presets x');
    fs.mkdirSync(path.join(presetDir, 'nope'), { recursive: true });
    const src = fs.readFileSync(path.join(SKILLS_DIR, 'hyperframes-creative/frame-presets/blue-professional/FRAME.md'), 'utf8');
    fs.writeFileSync(path.join(presetDir, 'nope', 'FRAME.md'), src.replaceAll('"Space Grotesk"', '"Nope Sans"'));
    await expect(buildDesign({ ...direction, preset: 'nope' }, 'promo', path.join(tmp, 'job two'), { presetDir })).rejects.toThrow(/Nope Sans/);
  });

  it('buildDesign keeps the preset palette and says so when the palette lacks contrast', async () => {
    const grey = ['#777777', '#787878', '#797979'];
    const out = path.join(tmp, 'job three');
    const r = await buildDesign({ ...direction, palette: grey }, 'explainer', out);
    expect(r.designMd).toMatch(/preset's own palette/);
    expect(fs.readFileSync(path.join(out, 'frame.md'), 'utf8')).not.toContain('#777777');
  });

  it('blueprint sanitize keeps a known preset and mode and defaults unknown ones', () => {
    expect(FRAME_PRESETS).toContain('blue-professional');
    expect(FRAME_PRESETS).toContain('cobalt-grid');
    const ok = sanitizeBlueprint({ mode: 'promo', direction: { preset: 'cobalt-grid', motionPersonality: 'snappy', texture: 'paper grain' }, scenes: [] });
    expect(ok.mode).toBe('promo');
    expect(ok.direction).toMatchObject({ preset: 'cobalt-grid', motionPersonality: 'snappy', texture: 'paper grain' });
    const bad = sanitizeBlueprint({ mode: 'documentary', direction: { preset: 'nope' }, scenes: [] });
    expect(bad.mode).toBe('explainer');
    expect(bad.direction?.preset).toBe('blue-professional');
  });
});
