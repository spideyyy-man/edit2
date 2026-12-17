import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { diffSkill, isAllowedHeygenMention, vendorSkill, type LockEntry, type SourceEntry } from '../scripts/vendor-skills';
import { kitSkills, SHOT_KITS, type ShotKit } from '../src/ai/skills';

// EDIT2 keeps its own pinned, HeyGen-free copy of every skill it uses (spec 5.1-5.2). These tests are the
// guard rails: the lock matches the files, no HeyGen service is named, licences are allowed, sizes are capped,
// and the refresh check sees upstream changes.

const LIB = path.join(path.dirname(fileURLToPath(import.meta.url)), '../skills');
const lock = (): { version: number; skills: LockEntry[] } => JSON.parse(fs.readFileSync(path.join(LIB, 'skills.lock.json'), 'utf8'));
const sha = (f: string) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const ALLOWED_LICENCES = ['MIT', 'Apache-2.0', 'CC-BY-4.0'];

function walk(dir: string, base = dir): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
    if (d.isDirectory() && d.name === '__pycache__') return []; // same skip as vendor-skills.ts
    const p = path.join(dir, d.name);
    return d.isDirectory() ? walk(p, base) : [path.relative(base, p).split(path.sep).join('/')];
  });
}
const skillDirs = () => fs.readdirSync(LIB, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);

describe('skill library', () => {
  it('every vendored file is in the lock with a matching sha256, and every lock file exists', () => {
    const l = lock();
    expect(l.version).toBe(1);
    expect(l.skills.map((s) => s.name).sort()).toEqual(skillDirs().sort());
    const problems: string[] = [];
    for (const s of l.skills) {
      const onDisk = walk(path.join(LIB, s.name)).sort();
      expect(onDisk, s.name).toEqual(Object.keys(s.files).sort());
      for (const [rel, h] of Object.entries(s.files)) if (sha(path.join(LIB, s.name, rel)) !== h) problems.push(`${s.name}/${rel}`);
    }
    expect(problems).toEqual([]);
  });

  it('no vendored file names a HeyGen service', () => {
    const hits: string[] = [];
    for (const name of skillDirs())
      for (const rel of walk(path.join(LIB, name))) {
        if (rel.endsWith('.woff2')) continue;
        fs.readFileSync(path.join(LIB, name, rel), 'utf8').split('\n').forEach((line, i) => {
          if (!isAllowedHeygenMention(line)) hits.push(`${name}/${rel}:${i + 1}: ${line.trim().slice(0, 120)}`);
        });
      }
    expect(hits).toEqual([]);
  });

  it('no skill a studio job receives sends the worker to hosted rendering, publishing or feedback reports', () => {
    // Bare command names slip past the HeyGen patterns: `cloud render`, `publish` and `feedback` all reach HeyGen's
    // hosted service or its report inbox. The worker cannot run them, but its skills must not tell it to.
    const ROUTES = [/hyperframes\s+(publish|feedback|cloud|auth|events|lambda|cloudrun)\b/, /`(publish|feedback|cloud render|lambda|cloudrun)\b/, /paid (HyperFrames )?plan/i];
    const names = [...new Set((Object.keys(SHOT_KITS) as ShotKit[]).flatMap((k) => kitSkills(k)))];
    const hits: string[] = [];
    for (const name of names)
      for (const rel of walk(path.join(LIB, name))) {
        if (rel.endsWith('.woff2')) continue;
        fs.readFileSync(path.join(LIB, name, rel), 'utf8').split('\n').forEach((line, i) => {
          if (ROUTES.some((r) => r.test(line))) hits.push(`${name}/${rel}:${i + 1}: ${line.trim().slice(0, 120)}`);
        });
      }
    expect(hits).toEqual([]);
  });

  it('vendors lemo-opuscar audio tools and style references, not demos or pluck', () => {
    const lemo = lock().skills.find((s) => s.name === 'lemo-opuscar')!;
    const files = Object.keys(lemo.files);
    for (const f of ['DIRECTOR.md', 'TECHNIQUE.md', 'core/audio/sampler.py', 'core/audio/sfx.py', 'core/audio/INSTRUMENTS.md']) expect(files).toContain(f);
    expect(files.some((f) => /^styles\/[^/]+\/STYLE\.md$/.test(f))).toBe(true);
    expect(files.some((f) => /demo\/|pluck\.py/.test(f))).toBe(false);
  });

  it('every skill has a licence from the allowed list', () => {
    for (const s of lock().skills) expect(ALLOWED_LICENCES, `${s.name}: ${s.licence}`).toContain(s.licence);
  });

  it('the library stays under 1 MB a file and 20 MB in all', () => {
    let total = 0;
    const big: string[] = [];
    for (const name of skillDirs())
      for (const rel of walk(path.join(LIB, name))) {
        const size = fs.statSync(path.join(LIB, name, rel)).size;
        total += size;
        if (size > 1024 * 1024) big.push(`${name}/${rel} ${size}`);
      }
    expect(big).toEqual([]);
    expect(total).toBeLessThan(20 * 1024 * 1024);
  });

  it('diffSkill reports a changed, an added and a removed upstream file, and an overlay whose upstream moved', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vendor test '));
    const src = path.join(root, 'up stream');
    const libDir = path.join(root, 'lib');
    const overlayDir = path.join(root, 'overlay');
    fs.mkdirSync(path.join(src, 'refs'), { recursive: true });
    fs.writeFileSync(path.join(src, 'SKILL.md'), '# skill\n');
    fs.writeFileSync(path.join(src, 'refs', 'a.md'), 'a\n');
    fs.writeFileSync(path.join(src, 'refs', 'gone.md'), 'bye\n');
    fs.writeFileSync(path.join(src, 'refs', 'mixed.md'), 'keep\nsign in to HeyGen\n');
    fs.writeFileSync(path.join(src, 'skip.test.mjs'), 'test\n');
    fs.mkdirSync(path.join(overlayDir, 'demo', 'refs'), { recursive: true });
    fs.writeFileSync(path.join(overlayDir, 'demo', 'refs', 'mixed.md'), 'keep\n');
    const entry: SourceEntry = { name: 'demo', source: src, licence: 'MIT', exclude: ['*.test.mjs'], overlays: ['refs/mixed.md'] };

    const locked = vendorSkill(entry, { libDir, overlayDir });
    expect(Object.keys(locked.files).sort()).toEqual(['SKILL.md', 'refs/a.md', 'refs/gone.md', 'refs/mixed.md']);
    expect(fs.readFileSync(path.join(libDir, 'demo', 'refs', 'mixed.md'), 'utf8')).toBe('keep\n');
    expect(diffSkill(entry, locked)).toEqual({ changed: [], added: [], removed: [], overlayUpstreamMoved: [] });

    fs.writeFileSync(path.join(src, 'refs', 'a.md'), 'a, edited\n');
    fs.writeFileSync(path.join(src, 'refs', 'new.md'), 'new\n');
    fs.rmSync(path.join(src, 'refs', 'gone.md'));
    fs.writeFileSync(path.join(src, 'refs', 'mixed.md'), 'keep\nsign in to HeyGen, now twice\n');
    expect(diffSkill(entry, locked)).toEqual({ changed: ['refs/a.md'], added: ['refs/new.md'], removed: ['refs/gone.md'], overlayUpstreamMoved: ['refs/mixed.md'] });
  });

  it('an include list keeps only the matching files', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vendor include '));
    fs.mkdirSync(path.join(root, 'src', 'core'), { recursive: true });
    fs.mkdirSync(path.join(root, 'src', '.venv', 'lib'), { recursive: true });
    for (const f of ['DIRECTOR.md', 'README.md', 'LICENSE', 'core/x.md', 'core/LICENSE', '.venv/lib/LICENSE']) fs.writeFileSync(path.join(root, 'src', f), f);
    const locked = vendorSkill({ name: 'lemo', source: path.join(root, 'src'), licence: 'MIT', include: ['DIRECTOR.md', 'LICENSE'] }, { libDir: path.join(root, 'lib'), overlayDir: path.join(root, 'ov') });
    expect(Object.keys(locked.files).sort()).toEqual(['DIRECTOR.md', 'LICENSE']);
  });

  it('allows the HyperFrames repo path but not a HeyGen service', () => {
    expect(isAllowedHeygenMention('Source: https://github.com/heygen-com/hyperframes')).toBe(true);
    expect(isAllowedHeygenMention('no mention here')).toBe(true);
    expect(isAllowedHeygenMention('  "$schema": "https://hyperframes.heygen.com/schema/hyperframes.json",')).toBe(true);
    expect(isAllowedHeygenMention('see https://hyperframes.heygen.com/developers/catalog-search')).toBe(false);
    expect(isAllowedHeygenMention('Set HEYGEN_API_KEY first')).toBe(false);
    expect(isAllowedHeygenMention('voices from the HeyGen catalog')).toBe(false);
    expect(isAllowedHeygenMention('run `npx hyperframes cloud render`')).toBe(false);
  });
});
