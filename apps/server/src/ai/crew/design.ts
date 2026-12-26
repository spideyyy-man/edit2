import fs from 'node:fs';
import path from 'node:path';
import { buildDesign } from '../design';
import type { BrandContext } from '../creative';
import { brandDirection, brandFor } from '../production/brand';
import { ingestGenerated, projectFrame } from '../production/compose';
import type { ExecCtx, StageOutcome } from '../production/engine';
import { stageFeedback } from '../production/stages';
import { filmDir, ownedFiles, storeFiles, type FileRef } from './film';
import { runRole, type RoleCheck, type RunnerDeps } from './runner';
import { filmIntent } from './director';
import { PICTURES_DIR } from './pictures';

/**
 * The design stage (film-crew spec §6): `buildDesign` writes the film's `design.md`, `fonts.css` and `assets/fonts/`
 * (owned by 'design-system', so no worker can overwrite them); then the designer role shows that design in three style
 * frames, which the check requires to be PNGs of exactly the film's size.
 */

export const FRAMES = [1, 2, 3].map((n) => `frames/style-${n}.png`);
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** Not 'broll': the b-roll stage treats every 'broll' asset as the person's own upload and skips its stock search. */
const ASSET_ROLE = 'style-frame';

/** A PNG's size from its header (8-byte signature, then the IHDR chunk's width and height); null when the file is not a PNG. Never throws. */
function pngSize(file: string): { width: number; height: number } | null {
  let fd: number | undefined;
  try {
    if (!fs.lstatSync(file).isFile()) return null; // a link in a job folder is not followed
    fd = fs.openSync(file, 'r');
    const head = Buffer.alloc(24);
    if (fs.readSync(fd, head, 0, 24, 0) < 24 || !head.subarray(0, 8).equals(PNG_SIGNATURE) || head.toString('latin1', 12, 16) !== 'IHDR') return null;
    return { width: head.readUInt32BE(16), height: head.readUInt32BE(20) };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** The designer's check: each style frame is listed, exists, is a PNG and is the film's size. */
const designCheck = (width: number, height: number): RoleCheck => async (dir, manifest) => {
  const listed = new Set(manifest.files.map((f) => path.posix.normalize(f.replace(/\\/g, '/'))));
  const problems: string[] = [];
  for (const rel of FRAMES) {
    const file = path.join(dir, rel);
    if (!listed.has(rel)) problems.push(`The manifest does not list ${rel}; it must list ${FRAMES.join(', ')}.`);
    else if (!fs.existsSync(file)) problems.push(`${rel} is missing.`);
    else {
      const size = pngSize(file);
      if (!size) problems.push(`${rel} is not a PNG file.`);
      else if (size.width !== width || size.height !== height) problems.push(`${rel} is ${size.width}×${size.height}, not ${width}×${height}.`);
    }
  }
  return { ok: !problems.length, problems };
};

/** Runs buildDesign in a scratch folder and puts its files in the film (the old fonts go first, so a changed preset leaves none behind). */
async function buildFilmDesign(ec: ExecCtx, film: string, brand: BrandContext | null): Promise<{ files: FileRef[]; paletteRejected: boolean }> {
  const concept = ec.upstream.concept ?? {};
  const direction = brandDirection(concept.direction, brand);
  if (!direction) throw new Error('The concept has no art direction, so the film design cannot be built.');
  const cfg = ec.ctx.cfg;
  await fs.promises.mkdir(cfg.tmpDir, { recursive: true });
  const tmp = await fs.promises.mkdtemp(path.join(cfg.tmpDir, 'design-'));
  try {
    const built = await buildDesign(direction, concept.mode ?? 'explainer', tmp, { signal: ec.signal });
    await fs.promises.rm(path.join(film, 'assets/fonts'), { recursive: true, force: true });
    await fs.promises.mkdir(film, { recursive: true });
    for (const rel of ['design.md', 'fonts.css', 'assets/fonts']) await fs.promises.cp(path.join(tmp, rel), path.join(film, rel), { recursive: true });
    const files = await ownedFiles(film, 'design-system');
    await storeFiles(film, files);
    return { files, paletteRejected: built.paletteRejected };
  } finally {
    await fs.promises.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
}

/** Builds the film design, then runs the designer and ingests its three style frames. A failed designer (after its one retake) fails the stage; a usage limit propagates. */
export async function crewDesign(ec: ExecCtx, deps: RunnerDeps = {}): Promise<StageOutcome> {
  const { width, height } = await projectFrame(ec.ctx, ec.production.project_id);
  const film = filmDir(ec.ctx.cfg, ec.production.id);
  const brand = await brandFor(ec.ctx, ec.production);
  const design = await buildFilmDesign(ec, film, brand);
  const pictures = fs.existsSync(path.join(film, PICTURES_DIR)) ? ec.upstream.concept?.pictures : undefined;
  const brief = { ...filmIntent(ec.upstream.concept), ...(pictures ? { pictures } : {}), mode: ec.upstream.concept?.mode ?? 'explainer', brand, feedback: await stageFeedback(ec) };
  const res = await runRole(ec, { role: 'designer', brief, inputs: ['design.md', 'fonts.css', 'assets/fonts', 'brief/blueprint.json', 'timeline.json', ...(pictures ? [PICTURES_DIR] : [])], width, height }, designCheck(width, height), deps);
  if (!res.ok) throw new Error(res.reason ?? 'The designer failed.');
  // The check passed on the job folder's copy; the frames are ingested from the film folder they were copied into.
  const styleFrames: { assetId: string; path: string }[] = [];
  for (const [i, rel] of FRAMES.entries()) {
    const { assetId } = await ingestGenerated(ec.ctx, ec.production.project_id, path.join(film, rel), `Style frame ${i + 1}`, ASSET_ROLE, true);
    styleFrames.push({ assetId, path: rel });
  }
  return {
    outputs: { styleFrames, paletteRejected: design.paletteRejected, files: [...design.files, ...res.files] },
    reasoning: `Design: ${res.manifest?.summary ?? 'three style frames written'} (${res.takes} take${res.takes === 1 ? '' : 's'}).`,
  };
}
