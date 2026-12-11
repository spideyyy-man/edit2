#!/usr/bin/env node
/**
 * Bundles the Google Fonts families the vendored frame presets name (their FRAME.md `fontFamily:` values)
 * as latin .woff2 files plus each family's OFL.txt, into apps/server/skills-assets/fonts/, and writes
 * fonts.json (spec 2026-12-07 §5.4). HyperFrames needs local font files; nothing fetches fonts at run time.
 * It also saves static .ttf faces (400, plus 700 when the family has it) in fonts/ttf/ for libass, which
 * cannot read woff2 and so burns brand fonts into titles and captions only from TrueType files.
 * Run by hand after the presets change:
 *
 *   node apps/server/scripts/fetch-fonts.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SERVER = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const PRESETS = path.join(SERVER, 'skills/hyperframes-creative/frame-presets');
const OUT = path.join(SERVER, 'skills-assets/fonts');
// A generic desktop Chrome string, so Google serves woff2; nothing about this machine or its user.
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
// Presets use weights 400-900. A variable range gives every one of them from one file; static families fall
// back to 400 and 700 (the spec's pair), or 400 alone.
const AXES = ['wght@400..900', 'wght@400..800', 'wght@400..700', 'wght@400;700', 'wght@400'];
// Families Google still serves but google/fonts has delisted: their licence at the last commit that had it.
const LICENCE_AT = { 'Fredoka One': '90abd17b4f97671435798b6147b698aa9087612f' };

const families = [...new Set(fs.readdirSync(PRESETS).flatMap((p) => {
  const f = path.join(PRESETS, p, 'FRAME.md');
  return fs.existsSync(f) ? [...fs.readFileSync(f, 'utf8').matchAll(/fontFamily:\s*"([^"]+)"/g)].map((m) => m[1]) : [];
}))].sort();

const get = async (url) => {
  const r = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(30_000) });
  if (!r.ok) throw new Error(`${r.status} ${url}`);
  return r;
};

/** The latin-subset faces of one css2 response: [{ weight: '400' | '400 900', url }]. */
function latinFaces(css) {
  return [...css.matchAll(/\/\*\s*latin\s*\*\/\s*@font-face\s*\{([^}]*)\}/g)].map((m) => ({
    weight: /font-weight:\s*([\d ]+);/.exec(m[1])?.[1].trim(),
    url: /src:\s*url\(([^)]+\.woff2)\)/.exec(m[1])?.[1],
  })).filter((f) => f.weight && f.url);
}

// Google serves TrueType, as static weights, to a client that sends no User-Agent.
async function ttfFaces(family) {
  for (const axis of ['wght@400;700', 'wght@400']) {
    const r = await fetch(`https://fonts.googleapis.com/css2?family=${encodeURIComponent(family).replace(/%20/g, '+')}:${axis}`, { signal: AbortSignal.timeout(30_000) });
    if (!r.ok) continue;
    const faces = [...(await r.text()).matchAll(/font-weight:\s*(\d+);[^}]*?src:\s*url\(([^)]+\.ttf)\)/g)].map((m) => ({ weight: m[1], url: m[2] }));
    if (faces.length) return faces;
  }
  throw new Error('Google Fonts serves no ttf for it');
}

const manifest = {};
const failed = [];
fs.mkdirSync(path.join(OUT, 'ttf'), { recursive: true });
for (const family of families) {
  const slug = family.toLowerCase().replace(/[^a-z0-9]/g, '');
  try {
    let faces = [];
    for (const axis of AXES) {
      const r = await fetch(`https://fonts.googleapis.com/css2?family=${encodeURIComponent(family).replace(/%20/g, '+')}:${axis}`,
        { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(30_000) });
      if (r.ok && (faces = latinFaces(await r.text())).length) break;
    }
    if (!faces.length) throw new Error('Google Fonts serves no latin woff2 for it');
    const licence = await (await get(`https://raw.githubusercontent.com/google/fonts/${LICENCE_AT[family] ?? 'main'}/ofl/${slug}/OFL.txt`)).text();
    const dir = path.join(OUT, slug);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'OFL.txt'), licence);
    const files = [];
    for (const f of faces) {
      const file = `${slug}/${slug}-${f.weight.replace(' ', '-')}.woff2`;
      fs.writeFileSync(path.join(OUT, file), Buffer.from(await (await get(f.url)).arrayBuffer()));
      files.push({ weight: f.weight, file });
    }
    const ttf = [];
    for (const f of await ttfFaces(family)) {
      const file = `ttf/${slug}-${f.weight}.ttf`;
      fs.writeFileSync(path.join(OUT, file), Buffer.from(await (await get(f.url)).arrayBuffer()));
      ttf.push({ weight: f.weight, file });
    }
    manifest[family] = { files, ttf, licence: 'OFL-1.1' };
    console.log(`${family}: ${files.map((f) => f.weight).join(', ')}`);
  } catch (e) {
    failed.push(family);
    console.error(`${family}: FAILED, ${e.message}`);
  }
}
fs.writeFileSync(path.join(OUT, 'fonts.json'), `${JSON.stringify(manifest, null, 2)}\n`);
if (failed.length) {
  console.error(`Not bundled: ${failed.join(', ')}`);
  process.exit(1);
}
