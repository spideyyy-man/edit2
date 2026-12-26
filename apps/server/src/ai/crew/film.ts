import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Config } from '../../config';
import { withinDir } from '../../claude/studio';
import { ownsPath, type OwnerId } from './roles';

/** Whose files each crew stage records in its outputs. */
const STAGE_OWNERS: Record<string, OwnerId[]> = {
  concept: ['director'], voiceover: ['voice'], rhythm: ['rhythm'], design: ['design-system', 'designer'], visuals: ['researcher', 'scene'],
  edit: ['editor'], sound: ['sound', 'mixer'], qc: ['final-check'],
};

/** The film folder: one shared project folder per production that the crew's workers write to through copyBack only. */
export interface FileRef { path: string; sha256: string }

const STORE = '.store';

export const filmDir = (cfg: Config, productionId: string) => path.join(cfg.storageDir, 'productions', productionId, 'film');

/**
 * How long one take of a role that works on the whole film may run. Up to 3 min of film it is the usual limit; past that it
 * grows with the film, because the editor renders it all inside its take (about 3 s of work per second of film, measured blank).
 */
export const filmTakeMs = (cfg: Config, durationSec: number) => cfg.studioTimeoutMs + (durationSec > 180 ? Math.round(durationSec * 4000) : 0);

/** The real path of `abs`, or, when it does not exist yet, of its nearest existing ancestor plus the rest. */
function realOrAncestor(abs: string): string {
  try {
    return fs.realpathSync(abs);
  } catch (e) {
    const parent = path.dirname(abs);
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT' || parent === abs) throw e;
    return path.join(realOrAncestor(parent), path.basename(abs));
  }
}

/** `rel` as a normalised forward-slash path under `root`; throws on `..`, an absolute path or a real path outside root. */
export function safeRel(root: string, rel: string): string {
  const p = path.posix.normalize(rel.replace(/\\/g, '/'));
  if (p === '.' || p === '..' || p.startsWith('../') || p.startsWith('/') || /^[a-zA-Z]:/.test(p)) throw new Error(`"${rel}" is not a path inside the folder`);
  // Windows drops a trailing dot or space from a name, and ':' opens an alternate data stream: either could land on another file.
  if (p.split('/').some((s) => /[. ]$/.test(s) || s.includes(':'))) throw new Error(`"${rel}" has a name Windows would change`);
  if (!withinDir(fs.realpathSync(root), realOrAncestor(path.join(root, p)))) throw new Error(`"${rel}" resolves outside the folder`);
  return p;
}

async function sha256(file: string): Promise<string> {
  const h = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) h.update(chunk as Buffer);
  return h.digest('hex');
}

/** The film's real files that `owner` owns (for `scene` and `researcher`, `scene`'s only); the store is nobody's. */
export async function ownedFiles(film: string, owner: OwnerId, scene?: number): Promise<FileRef[]> {
  const out: FileRef[] = [];
  const walk = async (dir: string, prefix: string): Promise<void> => {
    let entries: fs.Dirent[];
    try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw e;
    }
    for (const e of entries) {
      const rel = prefix + e.name;
      if (e.isDirectory()) { if (rel !== STORE) await walk(path.join(dir, e.name), `${rel}/`); } // a link is neither: skipped
      else if (e.isFile() && ownsPath(owner, rel, scene)) out.push({ path: rel, sha256: await sha256(path.join(dir, e.name)) });
    }
  };
  await walk(film, '');
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

/**
 * Copies a worker's output from its job folder into the film: only files the owner may write, that are real files
 * inside the job. Then the owner's older files that are not in the new set go, so a failure while copying keeps the old film.
 */
export async function copyBack(jobDir: string, film: string, owner: OwnerId, files: string[], scene?: number): Promise<{ copied: FileRef[]; rejected: { path: string; why: string }[] }> {
  const copied: FileRef[] = [];
  const rejected: { path: string; why: string }[] = [];
  const no = (p: string, why: string) => rejected.push({ path: p, why });
  await fs.promises.mkdir(film, { recursive: true });
  for (const f of new Set(files)) {
    let rel: string;
    try { rel = safeRel(jobDir, f); safeRel(film, f); } catch (e) { no(f, e instanceof Error ? e.message : String(e)); continue; }
    if (!ownsPath(owner, rel, scene)) { no(f, `${owner} does not own ${rel}`); continue; }
    const from = path.join(jobDir, rel);
    const st = await fs.promises.stat(from).catch(() => null);
    if (!st?.isFile()) { no(f, 'not a file in the job folder'); continue; }
    const to = path.join(film, rel);
    await fs.promises.mkdir(path.dirname(to), { recursive: true });
    await fs.promises.copyFile(from, to);
    copied.push({ path: rel, sha256: await sha256(to) });
  }
  const keep = new Set(copied.map((c) => c.path));
  for (const old of await ownedFiles(film, owner, scene)) if (!keep.has(old.path)) await fs.promises.rm(path.join(film, old.path), { force: true });
  return { copied, rejected };
}

/** Keeps a copy of each file under `film/.store/<sha256>`, so an older version can be put back. */
export async function storeFiles(film: string, files: FileRef[]): Promise<void> {
  const store = path.join(film, STORE);
  await fs.promises.mkdir(store, { recursive: true });
  for (const f of files) {
    if (!/^[0-9a-f]{64}$/.test(f.sha256)) throw new Error(`"${f.sha256}" is not a sha256, so ${f.path} cannot be stored`);
    const dest = path.join(store, f.sha256);
    if (fs.existsSync(dest)) continue;
    const tmp = `${dest}.tmp`; // renamed in whole, so a half-written copy is never taken for the file
    await fs.promises.copyFile(path.join(film, safeRel(film, f.path)), tmp);
    await fs.promises.rename(tmp, dest);
  }
}

/** Puts the stored copies back at their paths in the film; nothing is written when one of them is missing. */
export async function restoreFiles(film: string, files: FileRef[]): Promise<void> {
  const lost = files.find((f) => !fs.existsSync(path.join(film, STORE, f.sha256)));
  if (lost) throw new Error(`the saved copy of ${lost.path} is gone`);
  for (const f of files) {
    const to = path.join(film, safeRel(film, f.path));
    await fs.promises.mkdir(path.dirname(to), { recursive: true });
    await fs.promises.copyFile(path.join(film, STORE, f.sha256), to);
  }
}

/** Puts a stage's recorded files back and drops its newer ones: a leftover fallback card would mark a restored scene as a fallback. */
export async function restoreStageFiles(film: string, stageKey: string, files: FileRef[]): Promise<void> {
  await restoreFiles(film, files);
  const keep = new Set(files.map((f) => f.path));
  const scenes = new Set(files.map((f) => /(?:^|\/)scene-(\d+)/.exec(f.path)?.[1]).filter((n) => n !== undefined).map(Number));
  for (const owner of STAGE_OWNERS[stageKey] ?? [])
    for (const n of owner === 'scene' || owner === 'researcher' ? scenes : [undefined])
      for (const f of await ownedFiles(film, owner, n)) if (!keep.has(f.path)) await fs.promises.rm(path.join(film, f.path), { force: true });
}
