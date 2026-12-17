import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ownsPath } from '../src/ai/crew/roles';
import { copyBack, filmDir, ownedFiles, restoreFiles, safeRel, storeFiles } from '../src/ai/crew/film';
import type { Config } from '../src/config';

// The film folder's file ownership and the safe copy-back from a crew worker's job folder.

let tmp: string; // the space is on purpose
beforeAll(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'crew film ')); });
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

const put = (root: string, rel: string, text: string) => {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, text);
};
const fresh = (name: string) => {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
};

describe('ownsPath', () => {
  it('matches the owner and the scene index', () => {
    expect(ownsPath('scene', 'compositions/scene-2.html', 2)).toBe(true);
    expect(ownsPath('scene', 'compositions/scene-3.html', 2)).toBe(false);
    expect(ownsPath('scene', 'assets/scene-2/img/a.png', 2)).toBe(true);
    expect(ownsPath('scene', 'assets/scene-2/found/a.jpg', 2)).toBe(false);
    expect(ownsPath('scene', 'previews/scene-2-last.png', 2)).toBe(true);
    expect(ownsPath('scene', 'previews/scene-3-last.png', 2)).toBe(false);
    expect(ownsPath('researcher', 'assets/scene-2/found/a.jpg', 2)).toBe(true);
    expect(ownsPath('editor', 'timeline.json')).toBe(false);
    expect(ownsPath('rhythm', 'timeline.json')).toBe(true);
    expect(ownsPath('voice', 'timing\\words.json')).toBe(true);
    expect(ownsPath('final-check', '.store/abc')).toBe(false);
    expect(ownsPath('designer', 'frames/style-1.png')).toBe(true);
    for (const f of ['design.md', 'fonts.css', 'assets/fonts/a.woff2']) { // the design system is built by buildDesign; no worker may overwrite it
      expect(ownsPath('designer', f)).toBe(false);
      expect(ownsPath('design-system', f)).toBe(true);
    }
    expect(ownsPath('director', 'brief')).toBe(false); // a prefix glob owns what is under it, not the folder
  });
});

describe('filmDir', () => {
  it('is the production\'s film folder', () => {
    expect(filmDir({ storageDir: '/s' } as Config, 'p1')).toBe(path.join('/s', 'productions', 'p1', 'film'));
  });
});

describe('safeRel', () => {
  it('rejects paths that leave the root', () => {
    const root = fresh('safe');
    expect(safeRel(root, 'a\\b/c.txt')).toBe('a/b/c.txt');
    expect(() => safeRel(root, '../x')).toThrow();
    expect(() => safeRel(root, 'a/../../x')).toThrow();
    expect(() => safeRel(root, 'C:/x')).toThrow();
    expect(() => safeRel(root, '/x')).toThrow();
  });
  it('rejects a path reached through a link that points outside', () => {
    const root = fresh('safe-link');
    const outside = fresh('safe-link-outside');
    put(outside, 'secret.txt', 'x');
    fs.symlinkSync(outside, path.join(root, 'link'), 'junction'); // a junction needs no admin rights on Windows
    expect(() => safeRel(root, 'link/secret.txt')).toThrow();
  });
});

describe('copyBack', () => {
  it('copies only what the owner may write and leaves other owners\' files alone', async () => {
    const job = fresh('cb-job'), film = fresh('cb-film');
    put(job, 'index.html', '<new/>'); put(job, 'timeline.json', 'from the editor');
    put(film, 'timeline.json', 'the rhythm\'s');
    put(film, 'index.html', '<old/>');
    put(film, 'cues.json', 'old cues'); // the editor's, absent from the new set: replaced away
    const r = await copyBack(job, film, 'editor', ['index.html', 'timeline.json', '../evil.txt']);
    expect(r.copied.map((f) => f.path)).toEqual(['index.html']);
    expect(r.rejected.map((f) => f.path).sort()).toEqual(['../evil.txt', 'timeline.json']);
    expect(r.rejected.every((f) => f.why.length > 0)).toBe(true);
    expect(fs.readFileSync(path.join(film, 'timeline.json'), 'utf8')).toBe('the rhythm\'s');
    expect(fs.readFileSync(path.join(film, 'index.html'), 'utf8')).toBe('<new/>');
    expect(fs.existsSync(path.join(film, 'cues.json'))).toBe(false);
    expect(fs.existsSync(path.join(tmp, 'evil.txt'))).toBe(false);
  });

  it('replaces only the one scene\'s files for a scene worker', async () => {
    const job = fresh('cb2-job'), film = fresh('cb2-film');
    put(job, 'compositions/scene-1.html', 'new 1');
    put(film, 'compositions/scene-1.html', 'old 1'); put(film, 'assets/scene-1/old.png', 'x');
    put(film, 'assets/scene-1/found/keep.jpg', 'found'); put(film, 'compositions/scene-2.html', 'two');
    const r = await copyBack(job, film, 'scene', ['compositions/scene-1.html'], 1);
    expect(r.copied).toHaveLength(1);
    expect(fs.existsSync(path.join(film, 'assets/scene-1/old.png'))).toBe(false);
    expect(fs.readFileSync(path.join(film, 'assets/scene-1/found/keep.jpg'), 'utf8')).toBe('found');
    expect(fs.readFileSync(path.join(film, 'compositions/scene-2.html'), 'utf8')).toBe('two');
  });

  it('rejects a missing file, a directory and a file behind an outside link', async () => {
    const job = fresh('cb3-job'), film = fresh('cb3-film'), outside = fresh('cb3-outside');
    put(job, 'brief/ok.json', '{}'); fs.mkdirSync(path.join(job, 'brief/dir'));
    put(outside, 'secret.json', 's'); fs.symlinkSync(outside, path.join(job, 'brief/link'), 'junction');
    const r = await copyBack(job, film, 'director', ['brief/ok.json', 'brief/missing.json', 'brief/dir', 'brief/link/secret.json']);
    expect(r.copied.map((f) => f.path)).toEqual(['brief/ok.json']);
    expect(r.rejected).toHaveLength(3);
    expect(fs.existsSync(path.join(film, 'brief/link'))).toBe(false);
  });
});

describe('ownedFiles, storeFiles and restoreFiles', () => {
  it('lists an owner\'s files, skipping the store', async () => {
    const film = fresh('of-film');
    put(film, 'brief/a.json', 'a'); put(film, 'timeline.json', 't'); put(film, '.store/zzz', 'z');
    const files = await ownedFiles(film, 'director');
    expect(files.map((f) => f.path)).toEqual(['brief/a.json']);
    expect(files[0]!.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('restores a stored file byte for byte', async () => {
    const film = fresh('st-film');
    const bytes = Buffer.from([0, 1, 2, 250, 255]);
    fs.mkdirSync(path.join(film, 'audio'), { recursive: true });
    fs.writeFileSync(path.join(film, 'audio/score.wav'), bytes);
    const files = await ownedFiles(film, 'rhythm');
    await storeFiles(film, files);
    expect(fs.existsSync(path.join(film, '.store', files[0]!.sha256))).toBe(true);
    fs.rmSync(path.join(film, 'audio/score.wav'));
    await restoreFiles(film, files);
    expect(fs.readFileSync(path.join(film, 'audio/score.wav')).equals(bytes)).toBe(true);
  });
});
