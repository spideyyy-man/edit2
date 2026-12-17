/**
 * Vendors the skills EDIT2 uses into apps/server/skills/, pinned, with a lock of every file's sha256 and a
 * HeyGen-free overlay (spec 2026-12-07 §5.1-5.2). Nothing runs this automatically: the person reviews
 * `--check` and applies a refresh by hand.
 *
 *   npx tsx apps/server/scripts/vendor-skills.ts [--check]           list upstream changes since the lock
 *   npx tsx apps/server/scripts/vendor-skills.ts --apply <name>      re-vendor one skill
 *   npx tsx apps/server/scripts/vendor-skills.ts --apply-all         re-vendor every skill in sources.json
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export interface SourceEntry {
  name: string;
  /** Absolute folder the skill is copied from. */
  source: string;
  repo?: string;
  commit?: string;
  licence: string;
  /** When set, only files matching one of these globs are vendored (then `exclude` applies). */
  include?: string[];
  /** Globs relative to the skill folder; a pattern without '/' matches a file name at any depth. */
  exclude?: string[];
  /** Files replaced by a hand-edited copy in skills-overlay/<name>/<path>. */
  overlays?: string[];
}

export interface LockEntry {
  name: string;
  source: string;
  repo: string | null;
  commit: string | null;
  licence: string;
  date: string;
  files: Record<string, string>;
  overlays: Record<string, { upstreamSha256: string }>;
}

const SERVER = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
export const LIB_DIR = path.join(SERVER, 'skills');
export const OVERLAY_DIR = path.join(SERVER, 'skills-overlay');
const LOCK = path.join(LIB_DIR, 'skills.lock.json');

/** Only text the worker or the pack writer reads, plus preset fonts; everything else stays upstream. */
const KEEP_EXT = new Set(['.md', '.mjs', '.js', '.cjs', '.json', '.css', '.html', '.txt', '.yaml', '.yml', '.csv', '.py', '.woff2']);
const KEEP_BARE = /^(LICENSE|LICENCE|NOTICE|COPYING)(\..+)?$/i;

export const HEYGEN_PATTERNS: RegExp[] = [/heygen/i, /HEYGEN_API_KEY/, /heygen\.com\//i, /hyperframes\s+(cloud|auth|events)\b/];

/**
 * True when the line names no HeyGen service. Two HyperFrames addresses are not services: the open-source
 * repo path `heygen-com/hyperframes` and its JSON schema URLs `hyperframes.heygen.com/schema/…`.
 */
export function isAllowedHeygenMention(line: string): boolean {
  const rest = line.replace(/heygen-com\/hyperframes/gi, '').replace(/hyperframes\.heygen\.com\/schema\//gi, '');
  return !HEYGEN_PATTERNS.some((p) => p.test(rest));
}

/** A glob with '/' (or `anchored`) matches from the skill root; one without matches a file name at any depth. */
function globToRegExp(glob: string, anchored = false): RegExp {
  const body = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*\//g, '\u0000').replace(/\*\*/g, '\u0001').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]')
    .replace(/\u0000/g, '(?:.*/)?').replace(/\u0001/g, '.*');
  return new RegExp(anchored || glob.includes('/') ? `^${body}$` : `(?:^|/)${body}$`);
}

const sha256 = (buf: Buffer | string) => crypto.createHash('sha256').update(buf).digest('hex');

function walk(dir: string, base = dir): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
    // Dot-folders (.git, .venv, caches) and installed dependencies are never part of a skill.
    if (d.isDirectory() && (d.name.startsWith('.') || d.name === 'node_modules' || d.name === '__pycache__')) return [];
    const p = path.join(dir, d.name);
    return d.isDirectory() ? walk(p, base) : [path.relative(base, p).split(path.sep).join('/')];
  });
}

/** The upstream files this entry vendors, after the type filter and its exclude globs, sorted. */
export function upstreamFiles(entry: SourceEntry): string[] {
  const ex = (entry.exclude ?? []).map((g) => globToRegExp(g));
  const inc = entry.include?.map((g) => globToRegExp(g, true));
  return walk(entry.source)
    .filter((rel) => KEEP_EXT.has(path.extname(rel).toLowerCase()) || KEEP_BARE.test(path.basename(rel)))
    .filter((rel) => !inc || inc.some((re) => re.test(rel)))
    .filter((rel) => !ex.some((re) => re.test(rel)))
    .sort();
}

/** Copies one skill into libDir/<name> (fresh), applying overlays, and returns its lock entry. */
export function vendorSkill(entry: SourceEntry, o: { libDir: string; overlayDir: string }): LockEntry {
  const dest = path.join(o.libDir, entry.name);
  fs.rmSync(dest, { recursive: true, force: true });
  const files: Record<string, string> = {};
  const overlays: LockEntry['overlays'] = {};
  for (const rel of upstreamFiles(entry)) {
    const upstream = fs.readFileSync(path.join(entry.source, rel));
    let content = upstream;
    if (entry.overlays?.includes(rel)) {
      const ov = path.join(o.overlayDir, entry.name, rel);
      if (!fs.existsSync(ov)) throw new Error(`${entry.name}: overlay ${rel} is listed but ${ov} does not exist.`);
      content = fs.readFileSync(ov);
      overlays[rel] = { upstreamSha256: sha256(upstream) };
    }
    fs.mkdirSync(path.dirname(path.join(dest, rel)), { recursive: true });
    fs.writeFileSync(path.join(dest, rel), content);
    files[rel] = sha256(content);
  }
  for (const rel of entry.overlays ?? []) if (!(rel in overlays)) throw new Error(`${entry.name}: overlay ${rel} has no upstream file.`);
  return {
    name: entry.name, source: entry.source, repo: entry.repo ?? null, commit: entry.commit ?? null, licence: entry.licence,
    date: new Date().toISOString().slice(0, 10), files, overlays,
  };
}

/** What changed upstream since the lock entry was written. Overlaid files compare against their recorded upstream hash. */
export function diffSkill(entry: SourceEntry, locked: LockEntry) {
  const now = upstreamFiles(entry);
  const changed: string[] = [];
  const overlayUpstreamMoved: string[] = [];
  for (const rel of now) {
    if (!(rel in locked.files)) continue;
    const h = sha256(fs.readFileSync(path.join(entry.source, rel)));
    if (locked.overlays[rel]) { if (locked.overlays[rel].upstreamSha256 !== h) overlayUpstreamMoved.push(rel); }
    else if (locked.files[rel] !== h) changed.push(rel);
  }
  return {
    changed, added: now.filter((rel) => !(rel in locked.files)),
    removed: Object.keys(locked.files).filter((rel) => !now.includes(rel)).sort(), overlayUpstreamMoved,
  };
}

export function loadSources(): SourceEntry[] {
  return JSON.parse(fs.readFileSync(path.join(LIB_DIR, 'sources.json'), 'utf8')).skills;
}

function readLock(): { version: 1; skills: LockEntry[] } {
  return fs.existsSync(LOCK) ? JSON.parse(fs.readFileSync(LOCK, 'utf8')) : { version: 1, skills: [] };
}

function main(argv: string[]) {
  const sources = loadSources();
  const lock = readLock();
  const applyAll = argv.includes('--apply-all');
  const one = argv.includes('--apply') ? argv[argv.indexOf('--apply') + 1] : null;
  if (applyAll || one) {
    const targets = applyAll ? sources : sources.filter((s) => s.name === one);
    if (!targets.length) throw new Error(`No skill named "${one}" in sources.json.`);
    for (const s of targets) {
      const entry = vendorSkill(s, { libDir: LIB_DIR, overlayDir: OVERLAY_DIR });
      lock.skills = [...lock.skills.filter((l) => l.name !== s.name), entry].sort((a, b) => a.name.localeCompare(b.name));
      console.log(`vendored ${s.name}: ${Object.keys(entry.files).length} files, ${Object.keys(entry.overlays).length} overlays`);
    }
    // A skill dropped from sources.json leaves the lock and the library.
    const names = new Set(sources.map((s) => s.name));
    for (const l of lock.skills.filter((x) => !names.has(x.name))) fs.rmSync(path.join(LIB_DIR, l.name), { recursive: true, force: true });
    lock.skills = lock.skills.filter((l) => names.has(l.name));
    fs.writeFileSync(LOCK, `${JSON.stringify(lock, null, 2)}\n`);
    return;
  }
  for (const s of sources) {
    const l = lock.skills.find((x) => x.name === s.name);
    if (!l) { console.log(`${s.name}: not vendored yet`); continue; }
    if (!fs.existsSync(s.source)) { console.log(`${s.name}: source missing (${s.source})`); continue; }
    const d = diffSkill(s, l);
    const n = d.changed.length + d.added.length + d.removed.length + d.overlayUpstreamMoved.length;
    console.log(`${s.name}: ${n ? `${d.changed.length} changed, ${d.added.length} added, ${d.removed.length} removed, ${d.overlayUpstreamMoved.length} overlays to redo` : '0 changed'}`);
    for (const [k, v] of Object.entries(d)) for (const f of v) console.log(`  ${k}: ${f}`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
