import fs from 'node:fs';
import path from 'node:path';
import { ffmpeg, SAFE_INPUT } from '../../media/ffmpeg';
import type { ExecCtx } from '../production/engine';
import { assets, madeByStages } from '../production/stages';

/**
 * The pictures and logos the person uploaded, for the crew. The director and the designer look at them in `pictures/`; a
 * scene that names one in its `pictures` gets it in its `found/` folder, which the edit already carries.
 */

/** `file` is EDIT2's own name for it, never the upload's; `name` is the person's label, only ever shown as text. */
export interface FilmPicture { file: string; name: string; role: string; width: number; height: number }

export const PICTURES_DIR = 'pictures';
/** The roles an upload can have (the crew's own style frames and previews have others). */
const ROLES = ['logo', 'graphic', 'broll', 'other'];
/** What both the workers and the browser read, still; anything else is given as a PNG. */
const AS_IS = ['.png', '.jpg', '.webp'];
// shortcut: the first 20 uploads; raise it when a film needs more than its director can look through.
const MAX_PICTURES = 20;

/** The project's uploaded pictures, oldest first, each with its storage key. */
export async function projectPictures(ec: ExecCtx): Promise<(FilmPicture & { key: string })[]> {
  const made = await madeByStages(ec.ctx, ec.production.project_id);
  return (await assets(ec.ctx, ec.production.project_id))
    .filter((a) => a.kind === 'image' && a.status !== 'failed' && ROLES.includes(a.role) && !made.has(a.id))
    .map((a) => {
      const ext = path.extname(a.storage_key);
      const [w, h] = [Number(a.metadata?.width) || 0, Number(a.metadata?.height) || 0];
      const sideways = Math.abs(Number(a.metadata?.rotation) || 0) % 180 === 90;
      return {
        file: `${a.role === 'logo' ? 'logo' : 'picture'}-${a.id.slice(0, 8)}${AS_IS.includes(ext) ? ext : '.png'}`,
        name: a.name.replace(/[\u0000-\u001f\u007f]+/g, ' ').slice(0, 100), role: a.role,
        width: sideways ? h : w, height: sideways ? w : h, key: a.storage_key,
      };
    });
}

/** Puts a picture in `dir` under its own name; false, with a warning, when its file cannot be read. */
export async function putPicture(ec: ExecCtx, p: FilmPicture & { key: string }, dir: string): Promise<boolean> {
  const to = path.join(dir, p.file);
  try {
    const from = await ec.ctx.storage.ensureLocal(p.key);
    await fs.promises.mkdir(dir, { recursive: true });
    if (path.extname(p.key) === path.extname(to)) await fs.promises.copyFile(from, to);
    else await ffmpeg(ec.ctx.cfg, [...SAFE_INPUT, '-i', from, '-frames:v', '1', '-update', '1', to], { signal: ec.signal, timeoutMs: 60_000 });
    return true;
  } catch (e) {
    if (ec.signal.aborted) throw e;
    await ec.log(`The picture "${p.name}" could not be read, so the film goes on without it (${(e as Error).message.slice(0, 200)}).`, 'warn');
    return false;
  }
}

/** Fills the film's `pictures/` for the director and returns what is in it. */
export async function gatherPictures(ec: ExecCtx, film: string): Promise<FilmPicture[]> {
  const dir = path.join(film, PICTURES_DIR);
  await fs.promises.rm(dir, { recursive: true, force: true });
  const all = await projectPictures(ec);
  if (all.length > MAX_PICTURES) await ec.log(`The film uses the first ${MAX_PICTURES} of your ${all.length} pictures.`, 'warn');
  const out: FilmPicture[] = [];
  for (const p of all.slice(0, MAX_PICTURES)) {
    const { key: _key, ...picture } = p;
    if (await putPicture(ec, p, dir)) out.push(picture);
  }
  return out;
}

/** The files a scene names that really are pictures of the film, once each. */
export const knownPictures = (named: unknown, pictures: FilmPicture[]): string[] =>
  pictures.map((p) => p.file).filter((f) => Array.isArray(named) && named.includes(f));

/** What is wrong with the scenes' `pictures` (as the director wrote them), as sentences for its retake. */
export function pictureProblems(scenes: any[], pictures: FilmPicture[]): string[] {
  return scenes.flatMap((s, i) => {
    const named = s?.pictures ?? [];
    if (!Array.isArray(named)) return [`Shot ${i + 1}: "pictures" must be a list of file names.`];
    const known = knownPictures(named, pictures);
    return named.filter((f) => !known.includes(f)).map((f) => `Shot ${i + 1} uses the picture ${JSON.stringify(f)}, which does not exist; the pictures are ${pictures.map((p) => p.file).join(', ')}.`);
  });
}
