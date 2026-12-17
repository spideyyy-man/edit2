import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Config } from '../../config';
import { soundTable } from '../../../studio/checks.mjs';
import { classify, probe, run, tail } from '../../media/ffmpeg';
import { downloadStock, isAllowedLicence, stockProviders, type StockProvider } from '../../providers/stock';
import { composeCrewTimeline, ingestGenerated, projectFrame } from '../production/compose';
import type { ExecCtx, StageOutcome } from '../production/engine';
import { stageFeedback } from '../production/stages';
import { filmDir, ownedFiles, storeFiles } from './film';
import { mixStems, SFX_DIR, sfxFile, type SoundRow, type SoundTable } from './mixer';
import { runRole, type RoleCheck, type RunnerDeps } from './runner';
import { parseTimeline, type FilmTimeline } from './timeline';

/**
 * The sound stage (film-crew spec §6): the sound role writes `audio/sound.json`; its check makes the effects itself
 * (`render_sfx.py` for `synth` rows, the sfx stock providers for `found` rows) so the files always match the table,
 * and adds them to the manifest so they are copied back with the table. Then the deterministic mixer makes the stems,
 * and the editable timeline is saved with the edit stage's picture and the three stems.
 */

const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../scripts/render_sfx.py');
const SOUND = 'audio/sound.json';
const CREDITS = `${SFX_DIR}/credits.txt`;
const ID = /^[A-Za-z0-9_-]+$/;
const FOUND_PER_PROVIDER = 4;

export interface SoundDeps extends RunnerDeps {
  /** Replace the configured stock sources (tests); only those with kind `sfx` are used. */
  stock?: StockProvider[];
  download?: typeof downloadStock;
  /** The first take's critique (the final check's findings for the sound). */
  critique?: string;
}

const isRow = (r: unknown): r is Record<string, any> => typeof r === 'object' && r !== null;
const number = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** The role's check. Problems are plain sentences, since they become the retake's critique; bad worker data is a problem, never a throw. */
function soundCheck(ec: ExecCtx, o: { tl: FilmTimeline; stock: StockProvider[]; download: typeof downloadStock }): RoleCheck {
  const cfg = ec.ctx.cfg;
  return async (dir, manifest) => {
    const problems: string[] = [];
    let sound: any;
    try {
      sound = JSON.parse(fs.readFileSync(path.join(dir, SOUND), 'utf8'));
    } catch {
      return { ok: false, problems: [`${SOUND} is missing or is not valid JSON.`] };
    }
    problems.push(...soundTable(sound, o.tl).problems);
    const rows: Record<string, any>[] = Array.isArray(sound?.rows) ? sound.rows.filter(isRow) : [];
    const made = (r: Record<string, any>) => r.layer !== 'silence' && (r.source === 'synth' || r.source === 'found');

    // What the mixer reads from each row; it goes into a filter graph, so a wrong type is a problem here and never reaches it.
    const bad = new Set<string>();
    const seen = new Set<string>();
    const flag = (r: Record<string, any>, msg: string) => { problems.push(`Row ${String(r.id)} ${msg}`); bad.add(String(r.id)); };
    for (const r of rows) {
      if (typeof r.id !== 'string' || !ID.test(r.id)) { flag(r, 'has an id that is not letters, digits, - and _.'); continue; }
      if (seen.has(r.id)) flag(r, 'has an id that another row already has.');
      seen.add(r.id);
      if (!number(r.gainDb) || Math.abs(r.gainDb) > 60) flag(r, 'has a gainDb that is not a number of dB (within 60).');
      if (!number(r.pan) || Math.abs(r.pan) > 1) flag(r, 'has a pan that is not a number from -1 to 1.');
      if (made(r) && (!number(r.t) || r.t < 0 || !number(r.dur) || r.dur <= 0)) flag(r, 'needs a start time of 0 or more and a duration above 0.');
      if (r.source === 'found' && !(typeof r.query === 'string' && r.query.trim())) flag(r, 'has source found but no query.');
    }

    const sfxDir = path.join(dir, SFX_DIR);
    const credits: string[] = [];
    let broken = bad.size > 0; // a row that cannot be made, or an effect that failed to render: the missing files are then not the problem
    if (!broken) {
      if (rows.some((r) => r.source === 'synth')) {
        if (!cfg.whisperPython) throw new Error('Rendering the effects needs Python with numpy, scipy and soundfile (set WHISPER_PYTHON), and none is installed.');
        const r = await run(cfg.whisperPython, ['-I', SCRIPT, path.join(dir, SOUND), sfxDir], { signal: ec.signal, timeoutMs: cfg.jobTimeoutMs, maxStdoutBytes: 100_000 });
        if (r.code === 3) problems.push(`${SOUND}: ${r.stderr.trim()}.`);
        else if (r.code !== 0) problems.push(`Rendering the synth rows failed: ${tail(r.stderr)}`);
        broken = r.code !== 0;
      }
      const tmp = await fs.promises.mkdtemp(path.join(cfg.tmpDir, 'sfx-'));
      try {
        for (const r of rows.filter((x) => x.source === 'found')) {
          const hit = await fetchFound(cfg, o, String(r.query), path.join(tmp, r.id), ec.signal, ec.log);
          if (!hit) { flag(r, `asks for found sound "${r.query}" and none was found; use a synth row instead.`); continue; }
          await fs.promises.mkdir(sfxDir, { recursive: true });
          const name = `${r.id}.${hit.ext}`;
          await fs.promises.copyFile(hit.file, path.join(sfxDir, name));
          credits.push(`${name}: ${hit.candidate.provider}, ${hit.candidate.sourceUrl}, ${hit.candidate.license}`);
        }
      } finally {
        await fs.promises.rm(tmp, { recursive: true, force: true }).catch(() => {});
      }
      if (credits.length) await fs.promises.writeFile(path.join(dir, CREDITS), `${credits.join('\n')}\n`);
    }
    if (!broken) for (const r of rows.filter((x) => made(x) && !bad.has(String(x.id)))) {
      if (!sfxFile(dir, r.id)) problems.push(`Row ${r.id} has no file in ${SFX_DIR}.`);
    }
    // The files made here are the role's output too: copy-back takes only what the manifest lists.
    const listed = new Set(manifest.files.map((f) => path.posix.normalize(f.replace(/\\/g, '/'))));
    const add = [...rows.filter(made).map((r) => sfxFile(dir, String(r.id))), credits.length ? CREDITS : null];
    for (const f of add) if (f && !listed.has(f)) manifest.files.push(f);
    return { ok: !problems.length, problems };
  };
}

/** The first usable audio file the sfx providers find for `query`, downloaded into `dir`; null when there is none. */
async function fetchFound(cfg: Config, o: { stock: StockProvider[]; download: typeof downloadStock }, query: string, dir: string, signal: AbortSignal, log: ExecCtx['log']) {
  const found = [];
  for (const p of o.stock) {
    try {
      found.push(...(await p.search(query, 'sfx', signal, FOUND_PER_PROVIDER)).filter((c) => isAllowedLicence(c.license)));
    } catch (e) {
      if (signal.aborted) throw e;
      await log(`Sound search "${query}" on ${p.name} failed: ${(e as Error).message}`, 'warn'); // an outage is a miss for the worker, but the log tells it from an empty result
    }
  }
  for (const candidate of found) {
    try {
      const file = await o.download(cfg, candidate.downloadUrl, dir, signal);
      const meta = classify(await probe(cfg, file, signal));
      if (meta.kind === 'audio') return { file, ext: meta.ext, candidate };
    } catch (e) {
      if (signal.aborted) throw e;
      await log(`Sound "${query}" from ${candidate.provider} could not be used: ${(e as Error).message}`, 'warn'); // falls through to the next candidate
    }
  }
  return null;
}

/** Runs the sound stage. A failed role (after its one retake) fails the stage, as does a mix outside the voice-over-music band; a usage limit propagates. */
export async function crewSound(ec: ExecCtx, deps: SoundDeps = {}): Promise<StageOutcome> {
  const { stock, download = downloadStock, critique, ...runner } = deps;
  const cfg = ec.ctx.cfg;
  const film = filmDir(cfg, ec.production.id);
  const { width, height } = await projectFrame(ec.ctx, ec.production.project_id);
  const parsed = parseTimeline(JSON.parse(fs.readFileSync(path.join(film, 'timeline.json'), 'utf8')));
  if (!parsed.timeline) throw new Error(`The film's timeline.json is not valid: ${parsed.problems.join(' ')}`);
  const tl = parsed.timeline;
  const pictureAssetId = ec.upstream.edit?.filmAssetId;
  if (typeof pictureAssetId !== 'string' || !pictureAssetId) throw new Error('The edit stage made no film, so there is no picture to put the sound under.');

  // The scenes' events, as the visuals stage left them (`assets/scene-<n>/events.json`).
  const sceneFiles = (fs.existsSync(path.join(film, 'assets')) ? fs.readdirSync(path.join(film, 'assets')) : [])
    .map((d) => /^scene-(\d+)$/.exec(d)?.[1]).filter((n): n is string => n !== undefined).map(Number).sort((a, b) => a - b)
    .filter((n) => fs.existsSync(path.join(film, `assets/scene-${n}/events.json`)));
  const events = sceneFiles.map((scene) => {
    try { const e = JSON.parse(fs.readFileSync(path.join(film, `assets/scene-${scene}/events.json`), 'utf8')); return { scene, events: Array.isArray(e) ? e : [] }; } catch { return { scene, events: [] }; }
  });
  const inputs = ['timeline.json', 'timing/words.json', 'audio/score.wav', ...sceneFiles.map((n) => `assets/scene-${n}/events.json`), 'cues.json'].filter((f) => fs.existsSync(path.join(film, f)));
  const brief = { durationSec: tl.durationSec, fps: tl.fps, events, feedback: await stageFeedback(ec) };
  const check = soundCheck(ec, { tl, stock: (stock ?? stockProviders(cfg)).filter((p) => p.kinds.includes('sfx')), download });

  const res = await runRole(ec, { role: 'sound', brief, inputs, ...(critique ? { critique } : {}), width, height }, check, runner);
  // No take ran (no local Claude, a refused preflight, a cancelled run): the environment, not the sound, so the stage fails and can be retried.
  if (!res.ok && res.takes === 0) throw new Error(`The sound could not be designed: ${res.reason ?? 'the sound designer did not run'}`);
  if (!res.ok) throw new Error(res.reason ?? 'The sound designer failed its checks.');

  const sound = JSON.parse(fs.readFileSync(path.join(film, SOUND), 'utf8')) as SoundTable;
  const mix = await mixStems(cfg, film, sound, tl, ec.signal);
  const files = [...await ownedFiles(film, 'sound'), ...await ownedFiles(film, 'mixer')];
  await storeFiles(film, files);

  const stemAsset = async (name: 'voice' | 'music' | 'sfx', label: string) => (await ingestGenerated(ec.ctx, ec.production.project_id, path.join(film, mix.stems[name]), label, 'crew-stem', true)).assetId;
  const stems = { voice: await stemAsset('voice', 'Voice stem'), music: await stemAsset('music', 'Music stem'), sfx: await stemAsset('sfx', 'Effects stem') };
  const { timelineVersion } = await composeCrewTimeline(ec.ctx, ec.production.project_id, ec.production.created_by ?? null, { pictureAssetId, stems, gains: mix.gains });

  return {
    outputs: { stems, reference: mix.reference, measures: mix.measures, gains: mix.gains, timelineVersion, files, costUsd: res.costUsd ?? 0 },
    reasoning: `Sound: ${res.manifest?.summary ?? 'sound table written'} (${res.takes} take${res.takes === 1 ? '' : 's'}). Reference mix ${mix.measures.lufs.toFixed(1)} LUFS, ${mix.measures.truePeak.toFixed(1)} dBTP; the voice sits ${mix.measures.voiceOverMusicDb} dB over the music. Saved as timeline revision ${timelineVersion}.`,
    producedAssets: (['voice', 'music', 'sfx'] as const).map((k) => ({ assetId: stems[k], provider: 'crew-mixer', source: 'real' as const, meta: { role: 'crew-stem', stem: k } })),
  };
}
