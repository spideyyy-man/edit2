import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Config } from '../../config';
import { captionBand, sceneHits, sceneWords, wordHooks } from '../../../studio/checks.mjs';
import { confined } from '../../../studio/helper.mjs';
import { hyperframesCli } from '../../claude/studio';
import { classify, ffmpeg, probe, run, SAFE_INPUT } from '../../media/ffmpeg';
import { localImageProvider, resolveImageChoice, selectImageProvider, type ImageProvider } from '../../providers/media';
import { stockProviders, type StockProvider } from '../../providers/stock';
import { SHOT_KIT_NAMES, type ShotKit } from '../skills';
import { stillToMotion } from '../shotDirector';
import { findMedia, queryFrom } from '../production/broll';
import { ingestGenerated, projectFrame, type VisualItem } from '../production/compose';
import { END_CARD_SEC, longestStaticSpan } from '../production/engagement';
import { sceneRequest, stageFeedback, type ExecCtx, type StageOutcome } from '../production/engine';
import { shotHash } from '../production/ideaVisuals';
import { filmDir, ownedFiles, restoreFiles, storeFiles } from './film';
import { runRole, type RoleCheck, type RoleManifest, type RunnerDeps } from './runner';
import { parseTimeline, type FilmTimeline, type WordsFile } from './timeline';
import { filmIntent } from './director';
import { FRAMES } from './design';
import { projectPictures, putPicture } from './pictures';

/**
 * The visuals stage (film-crew spec §6): per scene, in order, a picture researcher (deterministic: stock footage or a
 * generated still into `assets/scene-N/found/`), then a scene designer that writes `compositions/scene-N.html` and a
 * preview. A passing preview is ingested and cached like an idea-film shot; a scene that fails twice becomes a labelled card.
 */

const PICK_MODEL = 'claude-sonnet-5-6';
/** Not 'broll': the b-roll stage treats every 'broll' asset as the person's own upload and skips its stock search. */
const ASSET_ROLE = 'scene-preview';
export const STILL_MAX_SEC = 1.5;
const LENGTH_TOLERANCE = 0.5; // s, as the scene role's own rules say
const WORD_SHOWS_WITHIN = 0.2; // s after a word starts by which the picture must have moved
const LAST_FRAME_AT = 0.1; // s before the preview's end

export interface VisualsDeps extends RunnerDeps {
  onlyScenes?: number[];
  /** Per-scene critique (QC notes), given to that scene's designer. */
  notes?: Record<number, string>;
  /** Replace the configured stock sources / still provider (tests; null = no still provider). */
  stock?: StockProvider[];
  stillProvider?: ImageProvider | null;
  /** Replace the HyperFrames check: the error problems for a job folder. */
  lint?: (dir: string, signal: AbortSignal) => Promise<string[]>;
}
interface Made { item: VisualItem & { review: null; attempts: number }; produced: NonNullable<StageOutcome['producedAssets']>[number]; files: string[] }

const sceneFiles = (n: number) => [`compositions/scene-${n}.html`, `previews/scene-${n}.mp4`];
const sha = (file: string) => (fs.existsSync(file) ? crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') : null);
const hasFiles = (dir: string) => fs.existsSync(dir) && fs.readdirSync(dir).length > 0;

function readFilm<T>(film: string, rel: string): T {
  try {
    return JSON.parse(fs.readFileSync(path.join(film, rel), 'utf8')) as T;
  } catch (e) {
    throw new Error(`The film's ${rel} is missing or unreadable (${(e as Error).message}), so the scenes cannot be made.`);
  }
}

/** A scene's start: its first section or `cut` hit in the timeline, else the blueprint's running total. Its end is the next scene's start. */
function sceneSpan(tl: FilmTimeline, scenes: any[], n: number): { start: number; length: number } {
  const startOf = (k: number): number => {
    const t = [...tl.sections.filter((s) => s.scene === k).map((s) => s.t), ...tl.hits.filter((h) => h.scene === k && h.kind === 'cut').map((h) => h.t)];
    return t.length ? Math.min(...t) : scenes.slice(0, k).reduce((a, s) => a + (Number(s?.durationSec) || 0), 0);
  };
  const start = startOf(n);
  const length = (n + 1 < scenes.length ? startOf(n + 1) : tl.durationSec) - start;
  if (!(length > 0)) throw new Error(`Scene ${n} has no length in the timeline (it starts at ${start} s).`);
  return { start, length };
}

/** The error findings of `hyperframes check` on a project folder, as sentences (a report that cannot be read is one). Never throws on the report. */
export async function hyperframesErrors(cfg: Config, dir: string, signal: AbortSignal): Promise<string[]> {
  const job = fs.realpathSync(dir);
  const c = confined(hyperframesCli(), job);
  const env = { HYPERFRAMES_NO_TELEMETRY: '1', HYPERFRAMES_NO_UPDATE_CHECK: '1', HYPERFRAMES_NO_AUTO_INSTALL: '1', ...c.env };
  const r = await run(process.execPath, [hyperframesCli(), 'check', job, '--json'], { cwd: job, env, signal, timeoutMs: cfg.studioTimeoutMs, maxStdoutBytes: 5_000_000 }).finally(c.done);
  let report: any;
  try { report = JSON.parse(r.stdout); } catch { return [`hyperframes check printed no readable report: ${(r.stderr || r.stdout).slice(-300)}`]; }
  const found: string[] = [];
  for (const part of Object.values<any>(report ?? {})) {
    if (Array.isArray(part?.findings)) for (const f of part.findings) if (f?.severity === 'error') found.push(`hyperframes check: ${f.code ?? 'error'}: ${f.message ?? ''}${f.fixHint ? ` Fix: ${f.fixHint}` : ''}`.trim());
  }
  // Fail closed: only a report that says ok passes.
  return found.length ? found : report?.ok === true ? [] : [`hyperframes check did not pass: ${String(report?.error?.message ?? 'no detail').slice(0, 300)}`];
}

/** The longest frozen stretch of a clip; with `endCard`, a closing card held up to END_CARD_SEC at the very end does not count (as engagement QC allows). */
export async function worstStill(cfg: Config, file: string, signal: AbortSignal, duration: number, endCard: boolean): Promise<{ start: number; end: number; spans: { start: number; end: number }[] }> {
  const spans = (await longestStaticSpan(cfg, file, signal)).spans.filter((x) => !(endCard && x.end >= duration - 0.2 && x.end - x.start <= END_CARD_SEC));
  return { ...spans.reduce((a, x) => (x.end - x.start > a.end - a.start ? x : a), { start: 0, end: 0 }), spans };
}

const words = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}\s]+/gu, '').split(/\s+/).filter(Boolean);
/** The words a viewer can read in a composition: its markup without tags, scripts, styles and comments. */
const visibleWords = (html: string) => words(html.replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, ' ').replace(/<!--[\s\S]*?-->/g, ' ').replace(/<[^>]*>/g, ' ').replace(/&(?:#x?[0-9a-f]+|[a-z]+);/gi, ' '));

/** The scene designer's check (spec §6). Problems are plain sentences, since they become the retake's critique; bad worker data is a problem, never a throw. */
function sceneCheck(ec: ExecCtx, o: { n: number; start: number; length: number; last: boolean; width: number; height: number; tl: FilmTimeline; words: WordsFile; pictures: string[]; lint: NonNullable<VisualsDeps['lint']> }): RoleCheck {
  const cfg = ec.ctx.cfg;
  const [comp, preview] = sceneFiles(o.n) as [string, string];
  return async (dir, manifest: RoleManifest, take) => {
    const problems: string[] = [], unseen: string[] = [], unshown: string[] = [];
    const listed = new Set(manifest.files.map((f) => path.posix.normalize(f.replace(/\\/g, '/'))));
    for (const rel of [comp, preview]) {
      if (!listed.has(rel)) problems.push(`The manifest does not list ${rel}.`);
      else if (!fs.existsSync(path.join(dir, rel))) problems.push(`${rel} is missing.`);
    }
    const measures: Record<string, unknown> = {};
    const previewFile = path.join(dir, preview);
    if (listed.has(preview) && fs.existsSync(previewFile)) {
      try {
        const meta = classify(await probe(cfg, previewFile, ec.signal));
        if (meta.width !== o.width || meta.height !== o.height) problems.push(`${preview} is ${meta.width}×${meta.height}, not ${o.width}×${o.height}.`);
        if (Math.abs(meta.duration - o.length) > LENGTH_TOLERANCE) problems.push(`${preview} is ${meta.duration.toFixed(2)} s long but the scene runs ${o.length.toFixed(2)} s.`);
        const worst = await worstStill(cfg, previewFile, ec.signal, meta.duration, o.last);
        measures.longestStillSec = worst.end - worst.start;
        if (worst.end - worst.start > STILL_MAX_SEC) problems.push(`The preview is frozen from ${worst.start.toFixed(1)} s to ${worst.end.toFixed(1)} s (${(worst.end - worst.start).toFixed(1)} s); nothing may hold still for more than ${STILL_MAX_SEC} s. Keep something moving.`);
        // The manifest can claim an event the picture does not show: no word may be said over a frozen frame.
        const dead = sceneWords(o.tl, o.words, o.start, o.start + o.length).filter((w) => w.strong && worst.spans.some((x) => w.t - o.start > x.start && w.t - o.start + WORD_SHOWS_WITHIN < x.end));
        if (dead.length) unseen.push(`The picture is frozen while these words are said: ${dead.map((w) => `"${w.text}" (${w.t.toFixed(2)} s)`).join(', ')}. Show each word as it is spoken.`);
      } catch (e) {
        if (ec.signal.aborted) throw e;
        problems.push(`${preview} could not be read as a video (${(e as Error).message.slice(0, 200)}).`);
      }
    }
    problems.push(...sceneHits(manifest.events as any, o.tl, o.n).problems);
    unseen.push(...wordHooks(manifest.events as any, o.tl, o.words, o.start, o.start + o.length).problems);
    problems.push(...captionBand((manifest.text ?? []) as any, o.width, o.height).problems);
    const compFile = path.join(dir, comp);
    if (fs.existsSync(compFile)) {
      const said = new Set((Array.isArray(manifest.text) ? manifest.text : []).flatMap((t) => (typeof t?.text === 'string' ? words(t.text) : [])));
      const html = fs.readFileSync(compFile, 'utf8');
      unshown.push(...o.pictures.filter((f) => !html.includes(path.posix.basename(f))).map((f) => `The scene does not show the client's own picture ${f}. Show that file.`));
      const missing = [...new Set(visibleWords(html))].filter((w) => !said.has(w));
      if (missing.length) problems.push(`These on-screen words are not listed in the manifest's text: ${missing.map((w) => `"${w}"`).join(', ')}. List every word that appears on screen.`);
      problems.push(...await o.lint(dir, ec.signal));
    }
    // Unseen words or pictures earn a retake, but a scene whose only fault they are beats the plain card a second failure would leave.
    if (!problems.length && take > 1) {
      if (unseen.length) await ec.log(`Scene ${o.n + 1} is kept, but not every word is shown: ${unseen.join(' ').slice(0, 600)}`, 'warn');
      if (unshown.length) await ec.log(`Scene ${o.n + 1} is kept, but not every picture is shown: ${unshown.join(' ').slice(0, 600)}`, 'warn');
    } else problems.push(...unseen, ...unshown);
    return { ok: !problems.length, problems, measures };
  };
}

/** A minimal sub-composition that plays the fallback card full-frame for the scene's length. */
const cardComposition = (n: number, width: number, height: number, length: number) => `<template>
  <style>
    #root { position: absolute; inset: 0; background: #000; overflow: hidden; }
    #scene-${n}-card { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; }
  </style>
  <div id="root" data-composition-id="scene-${n}" data-width="${width}" data-height="${height}">
    <video id="scene-${n}-card" class="clip" src="assets/scene-${n}/card.mp4" data-start="0" data-duration="${length}" muted playsinline></video>
    <script>
      window.__timelines = window.__timelines || {};
      window.__timelines["scene-${n}"] = gsap.timeline({ paused: true });
    </script>
  </div>
</template>
`;

/**
 * Runs the visuals stage. `onlyScenes` re-makes just those scenes (with `notes[n]` as the critique) and leaves every other
 * scene's film files alone. A usage limit propagates at once; the scenes before it are already cached.
 */
export async function crewVisuals(ec: ExecCtx, deps: VisualsDeps = {}): Promise<StageOutcome> {
  const { onlyScenes, notes: given = {}, stock, stillProvider, lint, ...runner } = deps;
  const cfg = ec.ctx.cfg;
  const { width, height } = await projectFrame(ec.ctx, ec.production.project_id);
  const film = filmDir(cfg, ec.production.id);
  const blueprint = readFilm<{ scenes?: any[]; direction?: { palette?: string[] } }>(film, 'brief/blueprint.json');
  const scenes = Array.isArray(blueprint.scenes) ? blueprint.scenes : [];
  // A re-make of some scenes carries its own notes; a full run answers the person's change requests on the stage.
  const feedback = onlyScenes ? [] : await stageFeedback(ec);
  const notes: Record<number, string | undefined> = feedback.length ? Object.fromEntries(scenes.map((_, n) => [n, sceneRequest(feedback, n, scenes.length)])) : given;
  const parsed = parseTimeline(readFilm(film, 'timeline.json'));
  if (!parsed.timeline) throw new Error(`The film's timeline.json is not valid: ${parsed.problems.join(' ')}`);
  const tl = parsed.timeline;
  const voiced = readFilm<WordsFile>(film, 'timing/words.json');
  const runLint = lint ?? ((dir, signal) => hyperframesErrors(cfg, dir, signal));
  const stockOn = (stock ?? stockProviders(cfg)).filter((p) => p.kinds.includes('video') || p.kinds.includes('image'));
  const still = stillProvider !== undefined ? stillProvider : resolveImageChoice(cfg) === 'local' ? null : selectImageProvider(cfg);
  /** The files a scene names; the storyboard is worker-written, so only names of the project's own pictures count. */
  const named = (n: number): unknown[] => (Array.isArray(scenes[n]?.pictures) ? scenes[n].pictures : []);
  const uploaded = scenes.some((_, n) => named(n).length) ? await projectPictures(ec) : [];
  await fs.promises.mkdir(cfg.tmpDir, { recursive: true });
  const tmp = await fs.promises.mkdtemp(path.join(cfg.tmpDir, 'visuals-'));
  const cacheKey = (hash: string) => [ec.production.id, ec.stage.stage_key, hash];

  const kitOf = (s: any): ShotKit => (SHOT_KIT_NAMES.includes(s?.kit) ? s.kit : 'base');
  const hashOf = (n: number) => {
    const { start, length } = sceneSpan(tl, scenes, n);
    return shotHash({
      n, entry: scenes[n], previous: scenes[n - 1] ?? null, next: scenes[n + 1] ?? null, start, length, size: [width, height],
      section: tl.sections.filter((s) => s.scene === n), hits: tl.hits.filter((h) => h.scene === n), words: voiced.lines.filter((l) => l.scene === n),
      design: sha(path.join(film, 'design.md')), previousComposition: n ? sha(path.join(film, sceneFiles(n - 1)[0]!)) : null,
      intent: filmIntent(ec.upstream.concept), frames: FRAMES.filter((f) => fs.existsSync(path.join(film, f))).map((f) => sha(path.join(film, f))), notes: notes[n] ?? null, kit: kitOf(scenes[n]),
    });
  };
  /** A cached scene whose film files are still there. A fallback card is never kept: a resume tries the scene again. */
  const cached = async (hash: string): Promise<Made | null> => {
    const [hit] = await ec.ctx.db.query<{ made: Made }>(
      `SELECT c.made FROM production_shot_cache c JOIN assets a ON a.id=c.asset_id AND a.deleted_at IS NULL
       WHERE c.production_id=$1 AND c.stage_key=$2 AND c.shot_hash=$3`, cacheKey(hash));
    return hit && !hit.made.item.fallback && hit.made.files.every((f) => fs.existsSync(path.join(film, f))) ? hit.made : null;
  };

  /** The scene's own pictures, and stock footage or a generated still for it, with their credits (spec §6: the researcher owns `found/`). */
  async function research(n: number, s: any): Promise<void> {
    const dir = path.join(film, `assets/scene-${n}/found`);
    // A QC re-make keeps what was found: a second search would find the same clip.
    if (onlyScenes && notes[n] && hasFiles(dir)) return;
    await fs.promises.rm(dir, { recursive: true, force: true });
    const credits: string[] = [];
    if (s.render === 'stock' && stockOn.length) {
      const work = path.join(tmp, `stock-${n}`);
      const misses: string[] = [];
      let ext = 'bin';
      const m = await findMedia({ cfg, ctl: ec.providers.claude, providers: stockOn, frame: { width, height, fps: tl.fps }, dir: work, signal: ec.signal, model: PICK_MODEL },
        String(s.stockQuery || queryFrom(String(s.visual ?? ''))), [s.narration || s.visual || '', feedback.length && ec.providers.claude ? notes[n] : ''].filter(Boolean).join('\n'), work,
        { misses, use: async (file) => { ext = classify(await probe(cfg, file, ec.signal)).ext; } }); // the download has no extension; an unreadable one is not a find
      if (m) {
        const name = `stock.${ext}`;
        await fs.promises.mkdir(dir, { recursive: true });
        await fs.promises.copyFile(m.file, path.join(dir, name));
        credits.push(`${name}: ${m.candidate.provider}, ${m.candidate.sourceUrl}, ${m.candidate.license}`);
      } else await ec.log(`Scene ${n + 1}: no stock media found (${misses.join('; ').slice(0, 200)}).`, 'warn');
    } else if (s.render === 'still' && still) {
      try {
        const palette = blueprint.direction?.palette?.join(' ');
        const prompt = [s.imagePrompt || s.visual, palette ? `Palette ${palette}` : '', feedback.length ? notes[n] : '', 'no text'].filter(Boolean).join('. ');
        await fs.promises.mkdir(dir, { recursive: true });
        await still.generate({ prompt, width, height, index: n }, path.join(dir, 'still.png'), cfg, ec.signal);
        credits.push(`still.png: ${still.name}, generated, generated image (no third-party licence)`);
      } catch (e) {
        if (ec.signal.aborted) throw e; // a cancel is not a failed still
        await fs.promises.rm(dir, { recursive: true, force: true });
        await ec.log(`Scene ${n + 1}: still from ${still.name} failed (${(e as Error).message}).`, 'warn');
      }
    }
    for (const f of named(n)) if (!uploaded.some((p) => p.file === f)) await ec.log(`Scene ${n + 1}: its picture ${JSON.stringify(f)} is not in the project any more.`, 'warn');
    for (const p of uploaded.filter((x) => named(n).includes(x.file))) if (await putPicture(ec, p, dir)) credits.push(`${p.file}: "${p.name}", the client's own ${p.role === 'logo' ? 'logo' : 'picture'}`);
    if (credits.length) await fs.promises.writeFile(path.join(dir, 'credits.txt'), `${credits.join('\n')}\n`);
    await storeFiles(film, await ownedFiles(film, 'researcher', n));
  }

  /** The preview's last frame, which the next scene's designer continues from. */
  const lastFrame = (n: number) => ffmpeg(cfg, [...SAFE_INPUT, '-sseof', `-${LAST_FRAME_AT}`, '-i', path.join(film, sceneFiles(n)[1]!), '-frames:v', '1', '-update', '1', path.join(film, `previews/scene-${n}-last.png`)], { signal: ec.signal, timeoutMs: 60_000 });

  /** The labelled card: the local procedural image given the camera move, played by a minimal composition. */
  async function cardFallback(n: number, s: any, length: number): Promise<void> {
    const png = path.join(tmp, `card-${n}.png`);
    await localImageProvider().generate({ prompt: String(s.imagePrompt || s.visual || ''), width, height, index: n }, png, cfg, ec.signal);
    const card = path.join(film, `assets/scene-${n}/card.mp4`);
    await fs.promises.mkdir(path.dirname(card), { recursive: true });
    await stillToMotion(cfg, png, card, { width, height, fps: tl.fps, durationSec: length, camera: s.shot?.camera }, ec.signal);
    const [comp, preview] = sceneFiles(n) as [string, string];
    await fs.promises.mkdir(path.join(film, 'previews'), { recursive: true });
    await fs.promises.copyFile(card, path.join(film, preview));
    await fs.promises.mkdir(path.join(film, 'compositions'), { recursive: true });
    await fs.promises.writeFile(path.join(film, comp), cardComposition(n, width, height, length));
  }

  async function makeScene(n: number, hash: string): Promise<{ made: Made; costUsd: number }> {
    const s = scenes[n];
    const { start, length } = sceneSpan(tl, scenes, n);
    // A real scene being made again is only ever replaced by a better one, never by the card.
    const keepsOld = !!onlyScenes && sceneFiles(n).every((f) => fs.existsSync(path.join(film, f))) && !fs.existsSync(path.join(film, `assets/scene-${n}/card.mp4`));
    const oldFound = keepsOld ? await ownedFiles(film, 'researcher', n) : [];
    await storeFiles(film, oldFound);
    await research(n, s);
    const found = `assets/scene-${n}/found`;
    const prev = n ? [sceneFiles(n - 1)[0]!, `previews/scene-${n - 1}-last.png`] : [];
    const inputs = ['design.md', 'fonts.css', 'assets/fonts', 'timeline.json', 'timing/words.json', 'brief/blueprint.json', ...FRAMES.filter((f) => fs.existsSync(path.join(film, f))), ...[found, ...prev].filter((f) => fs.existsSync(path.join(film, f)) && (f !== found || hasFiles(path.join(film, f))))];
    const pictures = uploaded.filter((p) => named(n).includes(p.file) && fs.existsSync(path.join(film, found, p.file))).map(({ key: _key, ...p }) => ({ ...p, file: `${found}/${p.file}` }));
    const brief = {
      ...filmIntent(ec.upstream.concept), entry: s, previous: scenes[n - 1] ?? null, next: scenes[n + 1] ?? null, sceneCount: scenes.length, last: n === scenes.length - 1,
      start, durationSec: length, fps: tl.fps, section: tl.sections.filter((x) => x.scene === n), hits: tl.hits.filter((h) => h.scene === n),
      words: voiced.lines.filter((l) => l.scene === n), wordTimes: sceneWords(tl, voiced, start, start + length), found: hasFiles(path.join(film, found)) ? fs.readdirSync(path.join(film, found)) : [],
      ...(pictures.length ? { pictures } : {}),
    };
    const res = await runRole(ec, { role: 'scene', scene: n, kit: kitOf(s), brief, inputs, ...(notes[n] ? { critique: notes[n] } : {}), width, height },
      sceneCheck(ec, { n, start, length, last: n === scenes.length - 1, width, height, tl, words: voiced, pictures: pictures.map((p) => p.file), lint: runLint }), runner);
    // No take ran (no local Claude, a refused preflight, a cancelled run): that is the environment, not the scene, so the stage fails and can be retried.
    if (!res.ok && res.takes === 0) throw new Error(`Scene ${n + 1} could not be designed: ${res.reason ?? 'the designer did not run'}`);
    const fallback = !res.ok;
    if (fallback && keepsOld) {
      await restoreFiles(film, oldFound); // the old scene plays the files found for it
      throw new Error(`Scene ${n + 1} could not be made again, so the film keeps the one it has: ${(res.reason ?? 'no reason given').slice(0, 300)}`);
    }
    if (fallback) {
      await ec.log(`Scene ${n + 1}: the designer failed (${(res.reason ?? 'no reason given').slice(0, 300)}); using a labelled local card.`, 'warn');
      await cardFallback(n, s, length);
    }
    await lastFrame(n);
    // The sound role reads what happens on screen from here; a fallback card has no events.
    await fs.promises.mkdir(path.join(film, `assets/scene-${n}`), { recursive: true });
    await fs.promises.writeFile(path.join(film, `assets/scene-${n}/events.json`), JSON.stringify(fallback ? [] : res.manifest?.events ?? []));
    await storeFiles(film, await ownedFiles(film, 'scene', n));
    const ing = await ingestGenerated(ec.ctx, ec.production.project_id, path.join(film, sceneFiles(n)[1]!), `Scene ${n + 1} — ${String(s.purpose ?? 'scene')}`, ASSET_ROLE, true);
    const made: Made = {
      item: { sceneIndex: n, assetId: ing.assetId, kind: 'video', durationSec: length, provider: 'crew-scene', fallback, review: null, attempts: res.takes },
      produced: { assetId: ing.assetId, provider: fallback ? 'local:cosmic-card' : 'crew-scene', source: fallback ? 'rule' : 'real', meta: { sceneIndex: n, fallback, attempts: res.takes, ...(res.manifest ? { summary: res.manifest.summary } : {}), ...(notes[n] ? { revisedFor: notes[n]!.slice(0, 300) } : {}) } },
      files: sceneFiles(n),
    };
    // Stored the moment it is made, so a pause later in the stage keeps it. A fallback card is never kept.
    if (!fallback)
      await ec.ctx.db.query(
        `INSERT INTO production_shot_cache(production_id, stage_key, shot_hash, asset_id, made) VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (production_id, stage_key, shot_hash) DO UPDATE SET asset_id=EXCLUDED.asset_id, made=EXCLUDED.made, created_at=now()`,
        [...cacheKey(hash), ing.assetId, JSON.stringify(made)]);
    return { made, costUsd: res.costUsd ?? 0 };
  }

  const items: Made['item'][] = [];
  const produced: NonNullable<StageOutcome['producedAssets']> = [];
  const only = onlyScenes ? new Set(onlyScenes) : null;
  const kept: number[] = [];
  const carried: number[] = [];
  let costUsd = 0;
  /** A scene that is not re-made, rebuilt from the film folder: the stage's outputs and the cache do not survive the resets an `onlyScenes` re-run follows. */
  async function carry(n: number): Promise<Made> {
    const [comp, preview] = sceneFiles(n) as [string, string];
    const before = (Array.isArray(ec.stage.outputs?.items) ? ec.stage.outputs!.items : []).find((i: any) => i?.sceneIndex === n);
    const ing = await ingestGenerated(ec.ctx, ec.production.project_id, path.join(film, preview), `Scene ${n + 1} — ${String(scenes[n]?.purpose ?? 'scene')}`, ASSET_ROLE, true); // dedupes by sha: the existing asset
    const fallback = fs.existsSync(path.join(film, `assets/scene-${n}/card.mp4`));
    const attempts = Number.isInteger(before?.attempts) ? before.attempts : 1;
    return {
      item: { sceneIndex: n, assetId: ing.assetId, kind: 'video', durationSec: sceneSpan(tl, scenes, n).length, provider: 'crew-scene', fallback, review: null, attempts },
      produced: { assetId: ing.assetId, provider: fallback ? 'local:cosmic-card' : 'crew-scene', source: fallback ? 'rule' : 'real', meta: { sceneIndex: n, fallback, attempts, carried: true } },
      files: [comp, preview],
    };
  }
  if (!scenes.length) throw new Error('The film brief (brief/blueprint.json) has no scenes to make.');
  const outside = (onlyScenes ?? []).filter((n) => !(Number.isInteger(n) && n >= 0 && n < scenes.length));
  if (outside.length) throw new Error(`Scene(s) ${outside.map((n) => n + 1).join(', ')} are not in the film, which has ${scenes.length}.`);
  if (only) for (let n = 0; n < scenes.length; n++) // before any scene is made, so a missing one costs nothing
    if (!only.has(n) && !sceneFiles(n).every((f) => fs.existsSync(path.join(film, f)))) throw new Error(`Scene ${n} has no earlier result; run the stage without onlyScenes.`);
  try {
    for (let n = 0; n < scenes.length; n++) {
      await ec.progress(n / scenes.length);
      if (only && !only.has(n)) { // another scene's re-make: this scene's film files stay as they are
        const c = await carry(n);
        items.push(c.item); produced.push(c.produced); carried.push(n);
        continue;
      }
      const hash = hashOf(n);
      // A resume of a paused run keeps a scene already made from the same inputs; any other run makes every scene.
      const hit = ec.stage.paused_run ? await cached(hash) : null;
      if (hit) { await ec.log(`Scene ${n + 1}: kept from the paused run.`); items.push(hit.item); produced.push(hit.produced); kept.push(n); continue; }
      const { made, costUsd: c } = await makeScene(n, hash);
      costUsd += c;
      items.push(made.item); produced.push(made.produced);
    }
  } finally {
    await fs.promises.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
  const fallbacks = items.filter((i) => i.fallback).length;
  // Every scene's and researcher's files, as each stage records them (already stored as they were made or carried).
  const files = (await Promise.all(scenes.flatMap((_, n) => [ownedFiles(film, 'researcher', n), ownedFiles(film, 'scene', n)]))).flat();
  return {
    outputs: { items, provider: 'crew-scene', fallbacks, kept, carried, files, costUsd },
    reasoning: `${items.length - fallbacks} scene(s) designed${fallbacks ? `, ${fallbacks} local card fallback(s)` : ''}.${kept.length ? ` ${kept.length} of ${scenes.length} scene(s) kept from the paused run.` : ''}${only ? ` Re-made scene(s) ${[...only].join(', ')}; scene(s) ${carried.join(', ') || 'none'} were carried over from the film folder.` : ''}`,
    producedAssets: produced,
  };
}
