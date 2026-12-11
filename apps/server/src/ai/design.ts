import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { run } from '../media/ffmpeg';
import type { ArtDirection } from './blueprint';
import { SKILLS_DIR } from './skills';

/**
 * The film design step (spec 2026-12-07 §5.4). One design.md per production: the vendored faceless-explainer
 * build-frame script remixes a HyperFrames frame preset onto the blueprint palette, and the preset's fonts
 * ship as local files with @font-face rules, so every shot worker gets the same palette, type and motion.
 */

export type FilmMode = 'explainer' | 'promo';
export const FONTS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../skills-assets/fonts');
const PRESET_DIR = path.join(SKILLS_DIR, 'hyperframes-creative/frame-presets');
const BUILD_FRAME = path.join(SKILLS_DIR, 'faceless-explainer/scripts/build-frame.mjs');

export const FRAME_PRESETS: string[] = fs.readdirSync(PRESET_DIR, { withFileTypes: true })
  .filter((d) => d.isDirectory() && fs.existsSync(path.join(PRESET_DIR, d.name, 'FRAME.md'))).map((d) => d.name).sort();
export const DEFAULT_PRESET = 'blue-professional';

/** One line per preset for the blueprint prompt: its look, from the FRAME.md description ("atoms are … sacred — <look>"). */
export function presetMenu(): string {
  return FRAME_PRESETS.map((p) => {
    const raw = fs.readFileSync(path.join(PRESET_DIR, p, 'FRAME.md'), 'utf8').replace(/\r/g, '');
    const desc = (/^description: >\n((?: {2}.*\n)+)/m.exec(raw)?.[1] ?? '').replace(/\s+/g, ' ').trim();
    const look = /sacred\s*[—-]\s*(.*)$/.exec(desc)?.[1] ?? desc;
    return `- ${p}: ${look.length > 160 ? `${look.slice(0, look.lastIndexOf(' ', 160))}…` : look}`;
  }).join('\n');
}

interface FontManifest { [family: string]: { files: { weight: string; file: string }[]; licence: string } }

async function buildFrame(preset: string, outDir: string, presetDir: string, colors: string[], signal?: AbortSignal) {
  const tokens = path.join(outDir, 'tokens.json');
  fs.writeFileSync(tokens, JSON.stringify({ title: '', description: '', colors, fonts: [] }));
  return run(process.execPath, [BUILD_FRAME, '--preset', preset, '--hyperframes', outDir, '--preset-dir', presetDir, '--tokens', tokens],
    { timeoutMs: 60_000, signal });
}

/**
 * Writes design.md, fonts.css and assets/fonts/ into outDir. A palette build-frame rejects for low contrast
 * falls back to the preset's own palette, and design.md says so. A font the preset names but EDIT2 does
 * not bundle is an error, never a silent fallback face.
 */
export async function buildDesign(direction: ArtDirection, mode: FilmMode, outDir: string,
  opts: { signal?: AbortSignal; presetDir?: string } = {}): Promise<{ designMd: string; fontsCss: string; fontFiles: string[]; paletteRejected: boolean }> {
  const presetDir = opts.presetDir ?? PRESET_DIR;
  fs.mkdirSync(outDir, { recursive: true });
  let r = await buildFrame(direction.preset, outDir, presetDir, direction.palette, opts.signal);
  const paletteRejected = r.code !== 0 && /lack contrast/.test(r.stderr);
  if (paletteRejected) r = await buildFrame(direction.preset, outDir, presetDir, [], opts.signal);
  if (r.code !== 0) throw new Error(`build-frame failed for preset "${direction.preset}": ${(r.stderr || r.stdout).trim().slice(0, 500)}`);
  const frame = fs.readFileSync(path.join(outDir, 'frame.md'), 'utf8');

  const manifest: FontManifest = JSON.parse(fs.readFileSync(path.join(FONTS_DIR, 'fonts.json'), 'utf8'));
  const families = [...new Set([...frame.matchAll(/fontFamily:\s*"([^"]+)"/g)].map((m) => m[1]!))];
  const missing = families.filter((f) => !manifest[f]);
  if (missing.length) throw new Error(`Preset "${direction.preset}" names fonts EDIT2 does not bundle: ${missing.join(', ')}. Run node apps/server/scripts/fetch-fonts.mjs.`);
  const fontDir = path.join(outDir, 'assets/fonts');
  fs.mkdirSync(fontDir, { recursive: true });
  const fontFiles: string[] = [];
  const faces = families.flatMap((fam) => manifest[fam]!.files.map(({ weight, file }) => {
    const dest = path.join(fontDir, path.basename(file));
    fs.copyFileSync(path.join(FONTS_DIR, file), dest);
    fontFiles.push(dest);
    return `@font-face{font-family:"${fam}";font-weight:${weight};font-style:normal;font-display:block;src:url("assets/fonts/${path.basename(file)}") format("woff2");}`;
  }));
  const fontsCss = `${faces.join('\n')}\n`;

  const designMd = [
    '# Film design',
    '',
    `Mode: ${mode}. Preset: ${direction.preset}.`,
    `Motion personality: ${direction.motionPersonality || 'not set; follow the preset'}.`,
    `Texture: ${direction.texture || 'none'}.`,
    paletteRejected
      ? `Palette: the blueprint palette (${direction.palette.join(', ')}) lacked contrast, so the frame below keeps the preset's own palette.`
      : `Palette (dominant first, accent last): ${direction.palette.join(', ')}; the frame below maps it onto the preset's colour roles.`,
    'Fonts load from fonts.css (local files in assets/fonts/); link no web fonts.',
    'Every shot uses only this palette, these fonts and this motion personality.',
    '',
    frame,
  ].join('\n');
  fs.writeFileSync(path.join(outDir, 'design.md'), designMd);
  fs.writeFileSync(path.join(outDir, 'fonts.css'), fontsCss);
  return { designMd, fontsCss, fontFiles, paletteRejected };
}
