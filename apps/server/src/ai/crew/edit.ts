import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { toSrt } from '@cutroom/shared';
import { captionBand, textHolds, transitionGrammar } from '../../../studio/checks.mjs';
import { rethrowIfLimit } from '../../claude/controller';
import { classify, ffmpeg, probe, SAFE_INPUT } from '../../media/ffmpeg';
import { assetKey } from '../../storage';
import { copyToTmp, ingestGenerated, projectFrame } from '../production/compose';
import { stageFeedback, type ExecCtx, type StageOutcome } from '../production/engine';
import { filmDir, filmTakeMs, ownedFiles, storeFiles } from './film';
import { runRole, type RoleCheck, type RoleManifest, type RoleRequest } from './runner';
import { parseTimeline, type FilmTimeline } from './timeline';
import { crewVisuals, hyperframesErrors, STILL_MAX_SEC, worstStill, type VisualsDeps } from './visuals';
import { filmIntent } from './director';

/**
 * The edit stage (film-crew spec §5.5): the editor role mounts the scenes in `index.html`, writes the captions and titles,
 * and renders `out/film.mp4` itself, once (a whole film takes about two minutes on this laptop, so there is no second server-side render).
 * The check measures that file. Requests to a scene are made once, then the editor runs once more; anything else is logged.
 */

const LENGTH_TOLERANCE = 0.1; // s, between the film and the timeline
const norm = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim();
const posix = (f: string) => path.posix.normalize(f.replace(/\\/g, '/'));

/** `critique`: the first take's critique (the final check's findings for the editor). */
export type EditDeps = Omit<VisualsDeps, 'onlyScenes' | 'notes'> & { critique?: string };

function readFilm<T>(film: string, rel: string): T {
  try {
    return JSON.parse(fs.readFileSync(path.join(film, rel), 'utf8')) as T;
  } catch (e) {
    throw new Error(`The film's ${rel} is missing or unreadable (${(e as Error).message}), so the film cannot be edited.`);
  }
}

/** The editor's check (spec §5.5). Problems are plain sentences, since they become the retake's critique; bad worker data is a problem, never a throw. */
function editCheck(ec: ExecCtx, o: { sceneCount: number; durationSec: number; width: number; height: number; lint: NonNullable<VisualsDeps['lint']> }): RoleCheck {
  const cfg = ec.ctx.cfg;
  return async (dir, manifest: RoleManifest) => {
    const problems: string[] = [];
    const measures: Record<string, unknown> = {};
    const listed = new Set(manifest.files.map(posix));
    const present = (rel: string) => {
      if (!listed.has(rel)) problems.push(`The manifest does not list ${rel}.`);
      else if (!fs.existsSync(path.join(dir, rel))) problems.push(`${rel} is missing.`);
      else return true;
      return false;
    };
    const hasIndex = present('index.html');
    const hasCues = present('cues.json');
    if (present('out/film.mp4')) {
      const file = path.join(dir, 'out/film.mp4');
      try {
        const meta = classify(await probe(cfg, file, ec.signal));
        if (meta.width !== o.width || meta.height !== o.height) problems.push(`out/film.mp4 is ${meta.width}×${meta.height}, not ${o.width}×${o.height}.`);
        if (Math.abs(meta.duration - o.durationSec) > LENGTH_TOLERANCE) problems.push(`out/film.mp4 is ${meta.duration.toFixed(2)} s long but the timeline's film is ${o.durationSec.toFixed(2)} s.`);
        // A short dip to black passes; a black gap of 0.5 s or more fails (a recorded ruling). Only an empty frame counts
        // (99.9 % of pixels at true black), so a night sky or a dark grade with a few lit pixels is not a gap.
        const black = await ffmpeg(cfg, [...SAFE_INPUT, '-i', file, '-an', '-vf', 'blackdetect=d=0.5:pic_th=0.999:pix_th=0.02', '-f', 'null', '-'], { timeoutMs: cfg.jobTimeoutMs, signal: ec.signal });
        for (const m of black.stderr.matchAll(/black_start:([\d.]+) black_end:([\d.]+)/g)) problems.push(`The film has black from ${Number(m[1]).toFixed(1)} s to ${Number(m[2]).toFixed(1)} s; no black frames are allowed (a dip to black under 0.5 s is fine).`);
        const worst = await worstStill(cfg, file, ec.signal, meta.duration, true); // a closing card may hold up to END_CARD_SEC
        measures.longestStillSec = worst.end - worst.start;
        if (worst.end - worst.start > STILL_MAX_SEC) problems.push(`The film is frozen from ${worst.start.toFixed(1)} s to ${worst.end.toFixed(1)} s (${(worst.end - worst.start).toFixed(1)} s); nothing may hold still for more than ${STILL_MAX_SEC} s except a closing card.`);
      } catch (e) {
        if (ec.signal.aborted) throw e;
        problems.push(`out/film.mp4 could not be read as a video (${(e as Error).message.slice(0, 200)}).`);
      }
    }
    if (hasIndex) {
      const html = fs.readFileSync(path.join(dir, 'index.html'), 'utf8');
      for (let n = 0; n < o.sceneCount; n++) if (!html.includes(`compositions/scene-${n}.html`)) problems.push(`index.html does not mount compositions/scene-${n}.html.`);
    }
    let cueList: any[] = [];
    if (hasCues) {
      try {
        const parsed = JSON.parse(fs.readFileSync(path.join(dir, 'cues.json'), 'utf8'));
        if (Array.isArray(parsed?.cues)) cueList = parsed.cues;
        problems.push(...textHolds(parsed).problems);
      } catch (e) {
        problems.push(`cues.json is missing or unreadable (${(e as Error).message.slice(0, 200)}).`);
      }
    }
    problems.push(...transitionGrammar(manifest.seams as any).problems);
    // Captions live in the bottom band; the band is for the titles.
    const titles = new Set(cueList.filter((c) => c?.kind === 'title' && typeof c.text === 'string').map((c) => norm(c.text)));
    const boxes = Array.isArray(manifest.text) ? manifest.text.filter((t) => titles.has(norm(String(t?.text)))) : manifest.text;
    problems.push(...captionBand(boxes as any, o.width, o.height).problems);
    if (hasIndex) problems.push(...await o.lint(dir, ec.signal));
    return { ok: !problems.length, problems, measures };
  };
}

/** The subtitle upload's own insert (`ingestFile`): `classify` knows no .srt, so `ingestGenerated` cannot store one. Dedupes by sha like it. */
async function ingestSubtitle(ec: ExecCtx, file: string, name: string, cues: { start: number; end: number }[]): Promise<string> {
  const { ctx, production } = ec;
  const buf = await fs.promises.readFile(file);
  const sha = crypto.createHash('sha256').update(buf).digest('hex');
  const [dupe] = await ctx.db.query<{ id: string }>('SELECT id FROM assets WHERE project_id=$1 AND sha256=$2 AND deleted_at IS NULL', [production.project_id, sha]);
  if (dupe) return dupe.id;
  const id = crypto.randomUUID();
  const key = assetKey(production.project_id, id, 'original.srt');
  await ctx.storage.putFile(key, await copyToTmp(ctx, file)); // a copy: the film keeps captions/film.srt
  await ctx.db.query(
    `INSERT INTO assets(id, project_id, kind, role, name, original_name, storage_key, size, sha256, mime, status, metadata)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'ready',$11)`,
    [id, production.project_id, 'subtitle', 'crew-captions', name, name, key, buf.length, sha, 'text/plain', JSON.stringify({ cues: cues.length, duration: cues[cues.length - 1]!.end })],
  );
  return id;
}

/** Runs the edit stage. A usage limit (also from a scene re-make) propagates at once. */
export async function crewEdit(ec: ExecCtx, deps: EditDeps = {}): Promise<StageOutcome> {
  const cfg = ec.ctx.cfg;
  const { width, height } = await projectFrame(ec.ctx, ec.production.project_id);
  const film = filmDir(cfg, ec.production.id);
  const blueprint = readFilm<{ scenes?: unknown[] }>(film, 'brief/blueprint.json');
  const sceneCount = Array.isArray(blueprint.scenes) ? blueprint.scenes.length : 0;
  const parsed = parseTimeline(readFilm(film, 'timeline.json'));
  if (!parsed.timeline) throw new Error(`The film's timeline.json is not valid: ${parsed.problems.join(' ')}`);
  const tl: FilmTimeline = parsed.timeline;
  const lint = deps.lint ?? ((dir, signal) => hyperframesErrors(cfg, dir, signal));
  const check = editCheck(ec, { sceneCount, durationSec: tl.durationSec, width, height, lint });
  let costUsd = 0;

  /** One editor run; the files it owns are in the film when it returns. Every film file the scenes and earlier roles own goes in, whichever exist. */
  async function edit(critique?: string): Promise<RoleManifest> {
    const inputs = ['design.md', 'fonts.css', 'assets/fonts', 'timeline.json', 'timing/words.json', 'brief/blueprint.json', ...Array.from({ length: sceneCount }, (_, n) => [`compositions/scene-${n}.html`, `assets/scene-${n}`]).flat()]
      .filter((f) => fs.existsSync(path.join(film, f)));
    const brief = { ...filmIntent(ec.upstream.concept), sceneCount, durationSec: tl.durationSec, fps: tl.fps, cuts: tl.hits.filter((h) => h.kind === 'cut').map((h) => ({ scene: h.scene, t: h.t })) };
    const res = await runRole(ec, { role: 'editor', brief, inputs, ...(critique ? { critique } : {}), width, height, timeoutMs: filmTakeMs(cfg, tl.durationSec) }, check, deps);
    costUsd += res.costUsd ?? 0;
    // No take ran (no local Claude, a refused preflight, a cancelled run): the environment, not the edit, so the stage fails and can be retried.
    if (!res.ok && res.takes === 0) throw new Error(`The film could not be edited: ${res.reason ?? 'the editor did not run'}`);
    if (!res.ok || !res.manifest) throw new Error(res.reason ?? 'The editor failed its checks.');
    return res.manifest;
  }

  // The final check runs this too, with its own stage's context: its requests are not the edit's.
  const asked = ec.stage.stage_key === 'edit' ? (await stageFeedback(ec)).map((f) => `The person reviewing the edit asked: ${f}`) : [];
  const withAsked = (critique?: string) => [...asked, critique].filter(Boolean).join('\n') || undefined;
  let manifest = await edit(withAsked(deps.critique));
  const requests = (m: RoleManifest): RoleRequest[] => (Array.isArray(m.requests) ? m.requests.filter((r) => typeof r?.owner === 'string' && typeof r.note === 'string' && r.note.trim()) : []);
  const describe = (r: RoleRequest) => `${r.owner}${Number.isInteger(r.scene) ? ` ${r.scene}` : ''}: ${r.note}`;
  const notes = new Map<number, string[]>();
  const ignored: RoleRequest[] = [];
  for (const r of requests(manifest)) {
    if (r.owner === 'scene' && Number.isInteger(r.scene) && r.scene! >= 0 && r.scene! < sceneCount) notes.set(r.scene!, [...(notes.get(r.scene!) ?? []), r.note]);
    else ignored.push(r);
  }
  for (const r of ignored) await ec.log(`The editor asked for a change (${describe(r)}); it is not acted on inside the edit stage${r.owner === 'rhythm' ? ': a timeline change re-times every scene, so Request changes on rhythm' : ''}.`, 'warn');

  // `item` is the new scene's visuals item: the final check judges the film on it (it cannot write the visuals row).
  const remade: { scene: number; note: string; assetId: string | null; item: { sceneIndex: number; assetId: string | null; fallback?: boolean } | null }[] = [];
  for (const [scene, list] of [...notes].sort((a, b) => a[0] - b[0])) {
    const note = list.join('\n');
    let made: StageOutcome;
    try {
      made = await crewVisuals(ec, { ...deps, onlyScenes: [scene], notes: { [scene]: note } });
    } catch (e) { // the film already edited still has the old scene, and stands
      rethrowIfLimit(e);
      if (ec.signal.aborted) throw e;
      await ec.log(`The editor's request for scene ${scene + 1} was not met: ${(e as Error).message.slice(0, 400)}`, 'warn');
      continue;
    }
    const outputs = made.outputs as { costUsd?: unknown; items?: { sceneIndex: number; assetId: string | null; fallback?: boolean }[] };
    if (typeof outputs.costUsd === 'number') costUsd += outputs.costUsd;
    const item = outputs.items?.find((i) => i.sceneIndex === scene);
    remade.push({ scene, note, assetId: item?.assetId ?? null, item: item ?? null });
  }
  if (remade.length) {
    // At most one request round: the second run's own requests are logged, not acted on.
    manifest = await edit(withAsked(`Scenes were made again after your requests: ${remade.map((r) => `scene ${r.scene} (${r.note.replace(/\n/g, '; ')})`).join(', ')}. Check the seams, captions and titles against the new scenes and render again.`));
    for (const r of requests(manifest)) await ec.log(`The second editor run asked for a change (${describe(r)}); it is not acted on.`, 'warn');
  }

  // 'crew-film', never 'broll': the b-roll stage treats every 'broll' asset as the person's own B-roll.
  const { assetId: filmAssetId } = await ingestGenerated(ec.ctx, ec.production.project_id, path.join(film, 'out/film.mp4'), 'Edited film', 'crew-film', true);

  // The SRT is the caption cues, as the editor's final cues.json has them.
  const cueFile = readFilm<{ cues: { kind?: string; text: string; t0: number; t1: number }[] }>(film, 'cues.json');
  const cues = cueFile.cues.filter((c) => c.kind === 'caption').sort((a, b) => a.t0 - b.t0).map((c) => ({ start: c.t0, end: c.t1, text: c.text }));
  let srtAssetId: string | null = null;
  if (cues.length) {
    const srt = path.join(film, 'captions/film.srt');
    await fs.promises.mkdir(path.dirname(srt), { recursive: true });
    await fs.promises.writeFile(srt, toSrt(cues));
    srtAssetId = await ingestSubtitle(ec, srt, 'Film captions (SRT)', cues);
  }
  const files = await ownedFiles(film, 'editor');
  await storeFiles(film, files);

  return {
    outputs: { filmAssetId, srtAssetId, cues: 'cues.json', seams: manifest.seams ?? [], files, remade, costUsd },
    reasoning: `Edited ${sceneCount} scene(s) into one ${tl.durationSec.toFixed(1)} s film with ${cues.length} caption(s).${remade.length ? ` Scene(s) ${remade.map((r) => r.scene).join(', ')} were made again at the editor's request.` : ''}${ignored.length ? ` The editor also asked for: ${ignored.map(describe).join('; ')}. These are not acted on inside the edit stage (a timeline change re-times every scene; use Request changes on that stage).` : ''}`,
    producedAssets: [
      { assetId: filmAssetId, provider: 'crew-editor', source: 'real', meta: { role: 'crew-film', summary: manifest.summary } },
      ...(srtAssetId ? [{ assetId: srtAssetId, provider: 'crew-editor', source: 'real' as const, meta: { role: 'crew-captions', cues: cues.length } }] : []),
    ],
  };
}
