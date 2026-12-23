import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AssetRow } from './http';
import { enqueue, PermanentError, type Handler, type JobContext } from './jobs';
import {
  adaptiveNoiseFloorDb, classify, detectQuality, detectScenes, detectSilence, decodePcm, ffmpeg, loudnessEnvelope,
  measureLoudness, measureLoudnessR128, probe, run, SAFE_INPUT, waveformPeaks,
} from './media/ffmpeg';
import { align, onsetEnvelope } from './media/correlate';
import { classifyEnvelope } from './media/audioclass';
import { providersFor, type Providers } from './providers';

const FACES_SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../scripts/faces.py');

/** Where the speaker's face sits: the median centre of the largest face, when one shows in at least a third of the frames. */
export function faceCenter(dets: ([number, number, number, number] | null)[]): { x: number; y: number } | null {
  const found = dets.filter((d): d is [number, number, number, number] => !!d);
  if (!found.length || found.length < dets.length / 3) return null;
  const median = (v: number[]) => { const s = [...v].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]!; };
  return { x: median(found.map((d) => d[0])), y: median(found.map((d) => d[1])) };
}

async function loadAsset(jc: JobContext, id = jc.job.asset_id): Promise<AssetRow> {
  const [a] = await jc.db.query<AssetRow>('SELECT * FROM assets WHERE id=$1 AND deleted_at IS NULL', [id]);
  if (!a) throw new PermanentError('Asset no longer exists');
  return a;
}

async function withTmp<T>(jc: Pick<JobContext, 'cfg'> & { job?: { id: string } }, fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = path.join(jc.cfg.tmpDir, `job-${jc.job?.id ?? 'none'}-${crypto.randomBytes(3).toString('hex')}`);
  await fsp.mkdir(dir, { recursive: true });
  try {
    return await fn(dir);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
}

const sibling = (key: string, file: string) => path.posix.join(path.posix.dirname(key), file);

async function saveResult(jc: JobContext, assetId: string, kind: string, method: string, provider: string, source: string, data: unknown, error: string | null = null) {
  await jc.db.query(
    `INSERT INTO analysis_results(asset_id, kind, method, provider, source, data, error) VALUES ($1,$2,$3,$4,$5,$6,$7)
     ON CONFLICT (asset_id, kind) DO UPDATE SET method=excluded.method, provider=excluded.provider, source=excluded.source,
       data=excluded.data, error=excluded.error, approval='pending', created_at=now()`,
    [assetId, kind, method, provider, source, JSON.stringify(data), error]);
}

/** Post-upload: authoritative metadata, thumbnail, browser proxy, waveform. Then queues analysis. */
const probeHandler: Handler = async (jc) => {
  const a = await loadAsset(jc);
  const file = await jc.storage.ensureLocal(a.storage_key);
  const meta = classify(await probe(jc.cfg, file, jc.signal));
  await jc.progress(0.1);
  // Derived files are written to a temp dir, then committed to storage (uploads them in S3 mode).
  await withTmp(jc, async (dir) => {
  if (meta.hasVideo) {
    const at = meta.kind === 'image' ? [] : ['-ss', String(Math.min(meta.duration * 0.1, 5))];
    const thumbPath = path.join(dir, 'thumb.jpg');
    await ffmpeg(jc.cfg, [...at, ...SAFE_INPUT, '-i', file, '-frames:v', '1', '-vf', 'scale=480:-2', '-q:v', '4', thumbPath], { signal: jc.signal, timeoutMs: 120_000 });
    await jc.storage.putFile(sibling(a.storage_key, 'thumb.jpg'), thumbPath);
  }
  await jc.progress(0.25);
  // Browser-safe proxy when the original isn't H.264/VP9/AV1 in MP4/WebM, or is larger than 1080p.
  if (meta.kind === 'video') {
    const playable = ['h264', 'vp9', 'av1', 'vp8'].includes(meta.videoCodec ?? '') && /mp4|mov|webm/.test(meta.container) &&
      (meta.height ?? 0) <= 1080 && (!meta.hasAudio || ['aac', 'mp3', 'opus', 'vorbis'].includes(meta.audioCodec ?? ''));
    if (!playable) {
      await jc.log('Creating 540p browser proxy');
      const out = path.join(dir, 'proxy.mp4');
      await ffmpeg(jc.cfg, [...SAFE_INPUT, '-i', file, '-progress', 'pipe:1', '-vf', 'scale=-2:540', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '28',
        '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', out], {
        signal: jc.signal, timeoutMs: jc.job.timeout_ms,
        onLine: (l) => {
          const m = /^out_time_us=(\d+)/.exec(l);
          if (m && meta.duration) void jc.progress(0.25 + 0.55 * Math.min(1, Number(m[1]) / 1e6 / meta.duration));
        },
      });
      await jc.storage.putFile(sibling(a.storage_key, 'proxy.mp4'), out);
    }
  }
  if (meta.hasAudio && meta.duration > 0) {
    const wf = await waveformPeaks(jc.cfg, file, meta.duration, jc.signal);
    const wfPath = path.join(dir, 'waveform.json');
    await fsp.writeFile(wfPath, JSON.stringify(wf));
    await jc.storage.putFile(sibling(a.storage_key, 'waveform.json'), wfPath);
  }
  });
  // Speech vs music, so intake can tell an unlabelled music track from narration (first 2 minutes; cheap).
  if (meta.hasAudio && meta.duration > 0) {
    try {
      const env = await loudnessEnvelope(jc.cfg, file, Math.min(meta.duration, 120), jc.signal);
      meta.audioClass = classifyEnvelope(env.rms, env.hopSec);
      // A role that is still the filename guess (audio defaults to voiceover) follows a clear measurement.
      // Never overrides a person's choice: PATCH clears role_auto, and the UPDATE re-checks it.
      const k = meta.audioClass.kind;
      const fixed = a.kind !== 'audio' || !a.role_auto ? null
        : k === 'music' && a.role === 'voiceover' ? 'music' : k === 'speech' && a.role === 'music' ? 'voiceover' : null;
      if (fixed) {
        const moved = await jc.db.query('UPDATE assets SET role=$2 WHERE id=$1 AND role_auto RETURNING id', [a.id, fixed]);
        if (moved.length) await jc.log(`Role set to "${fixed}": the audio measures as ${k} (was the filename guess "${a.role}").`);
      }
    } catch (e) {
      await jc.log(`Speech/music check skipped: ${(e as Error).message}`, 'warn'); // intake then treats the track as before
    }
  }
  await jc.db.query(`UPDATE assets SET status='ready', metadata=$2, error=NULL, updated_at=now() WHERE id=$1`, [a.id, JSON.stringify(meta)]);
  if (meta.hasVideo)
    await jc.db.query('UPDATE projects SET thumbnail_asset_id=$2 WHERE id=$1 AND thumbnail_asset_id IS NULL', [a.project_id, a.id]);
  if (meta.kind !== 'image') await enqueue(jc, 'analyze', { projectId: a.project_id, assetId: a.id, dedupeKey: `analyze:${a.id}` });
  return meta;
};

/** The largest face in the frame at each of `times` (seconds), or null where there is none. Needs OpenCV in the Python venv. */
export async function detectFaces(jc: Pick<JobContext, 'cfg' | 'signal'>, file: string, times: number[]): Promise<([number, number, number, number] | null)[]> {
  return withTmp(jc, async (dir) => {
    const frames: string[] = [];
    for (const [i, t] of times.entries()) {
      const f = path.join(dir, `face${i}.jpg`);
      await ffmpeg(jc.cfg, ['-ss', t.toFixed(2), ...SAFE_INPUT, '-i', file, '-frames:v', '1', '-vf', 'scale=640:-2', f], { signal: jc.signal, timeoutMs: 60_000 });
      frames.push(f);
    }
    const r = await run(jc.cfg.whisperPython, ['-I', FACES_SCRIPT, ...frames], { signal: jc.signal, timeoutMs: 120_000 });
    if (r.code !== 0) throw new Error(r.stderr.trim().split('\n').pop() || `faces.py exited ${r.code}`);
    return JSON.parse(r.stdout) as ([number, number, number, number] | null)[];
  });
}

/** The same file, already in another project of this workspace: what was measured or heard there holds here too. $1 asset, $2 its hash. */
const SAME_FILE = `FROM assets b JOIN projects p ON p.id=b.project_id
   WHERE b.sha256=$2 AND b.id<>$1::uuid AND b.deleted_at IS NULL
     AND p.workspace_id=(SELECT q.workspace_id FROM assets x JOIN projects q ON q.id=x.project_id WHERE x.id=$1::uuid)`;

/** Copies default-settings results for a file analysed before, and returns their kinds. Only for a first analysis: asking again measures again. */
async function reuseAnalysis(jc: JobContext, a: AssetRow): Promise<Set<string>> {
  if (jc.job.payload.sceneThreshold !== undefined || jc.job.payload.noiseDb != null) return new Set();
  const rows = await jc.db.query<{ kind: string }>(
    `INSERT INTO analysis_results(asset_id, kind, method, provider, source, data)
     SELECT DISTINCT ON (r.kind) $1::uuid, r.kind, r.method, r.provider, r.source, r.data FROM analysis_results r
      WHERE r.asset_id IN (SELECT b.id ${SAME_FILE}) AND r.source='real' AND NOT EXISTS (SELECT 1 FROM analysis_results WHERE asset_id=$1)
        AND (r.kind IN ('quality','loudness','faces','vision') OR (r.kind='scenes' AND r.method LIKE '%> 0.3') OR (r.kind='silence' AND r.method LIKE '%(auto)%'))
      ORDER BY r.kind, r.created_at DESC RETURNING kind`, [a.id, a.sha256]);
  if (rows.length) await jc.log('This file was analysed before in this workspace; used those results.');
  return new Set(rows.map((r) => r.kind));
}

/** Scenes, silence, black/frozen frames, loudness; plus AI shot descriptions when a vision provider exists. */
export const analyzeHandler = (providers: Providers): Handler => async (jc) => {
  const a = await loadAsset(jc);
  if (a.status !== 'ready') throw new Error('Asset is still processing');
  const file = await jc.storage.ensureLocal(a.storage_key);
  const m = a.metadata as { hasVideo: boolean; hasAudio: boolean; duration: number };
  const sceneThreshold = Number(jc.job.payload.sceneThreshold ?? 0.3);
  const reqNoise = jc.job.payload.noiseDb;
  const autoNoise = reqNoise === undefined || reqNoise === null;
  const summary: Record<string, unknown> = {};
  const had = await reuseAnalysis(jc, a);
  if (m.hasVideo && !(had.has('scenes') && had.has('quality'))) {
    const cuts = await detectScenes(jc.cfg, file, sceneThreshold, jc.signal);
    const bounds = [0, ...cuts.map((c) => c.time), m.duration];
    const shots = bounds.slice(0, -1).map((s, i) => ({ start: s, end: bounds[i + 1]!, score: i ? cuts[i - 1]!.score : null }));
    await saveResult(jc, a.id, 'scenes', `ffmpeg scene score > ${sceneThreshold}`, 'ffmpeg', 'real', { threshold: sceneThreshold, shots });
    summary.shots = shots.length;
    await jc.progress(0.35);
    const q = await detectQuality(jc.cfg, file, true, jc.signal);
    const clamp = (r: { start: number; end: number }) => ({ start: r.start, end: Math.min(r.end, m.duration) });
    await saveResult(jc, a.id, 'quality', 'ffmpeg blackdetect + freezedetect', 'ffmpeg', 'real', { black: q.black.map(clamp), frozen: q.frozen.map(clamp) });
    await jc.progress(0.6);
  }
  if (m.hasAudio && !(had.has('silence') && had.has('loudness'))) {
    // Auto (default): place the silence gate relative to THIS clip's own level, so quiet recordings
    // aren't read as all-silence and loud ones aren't read as all-speech. Falls back to -35 if the
    // envelope is too short to decide. An explicit noiseDb from the caller always wins.
    let noiseDb: number;
    if (autoNoise) {
      const env = await loudnessEnvelope(jc.cfg, file, m.duration, jc.signal);
      noiseDb = adaptiveNoiseFloorDb(env.rms) ?? -35;
    } else noiseDb = Number(reqNoise);
    const silences = (await detectSilence(jc.cfg, file, noiseDb, 0.3, jc.signal)).map((s) => ({ start: s.start, end: Math.min(s.end, m.duration) }));
    await saveResult(jc, a.id, 'silence', `ffmpeg silencedetect ${noiseDb} dB${autoNoise ? ' (auto)' : ''}, >= 0.3 s`, 'ffmpeg', 'real',
      { noiseDb: autoNoise ? null : noiseDb, effectiveNoiseDb: noiseDb, auto: autoNoise, minDuration: 0.3, silences });
    const [loud, r128] = await Promise.all([measureLoudness(jc.cfg, file, jc.signal), measureLoudnessR128(jc.cfg, file, jc.signal)]);
    const loudness = { ...loud, ...r128 };
    await saveResult(jc, a.id, 'loudness', 'ffmpeg volumedetect + ebur128 (EBU R128)', 'ffmpeg', 'real', loudness);
    summary.silences = silences.length;
    summary.loudness = loudness;
  }
  await jc.progress(0.8);
  // Faces, so a vertical or square cut can keep the speaker in frame. Optional: needs OpenCV in the Python venv.
  if (m.hasVideo && a.kind === 'video' && !had.has('faces')) {
    if (!jc.cfg.whisperPython) await saveResult(jc, a.id, 'faces', 'none', 'none', 'unavailable', { reason: 'No Python venv (WHISPER_PYTHON) for OpenCV.' });
    else {
      try {
        const n = Math.min(12, Math.max(3, Math.round(m.duration / 3)));
        const dets = await detectFaces(jc, file, Array.from({ length: n }, (_, i) => (m.duration * (i + 0.5)) / n));
        const center = faceCenter(dets);
        await saveResult(jc, a.id, 'faces', 'OpenCV Haar frontal face, largest per frame', 'opencv', 'real', { frames: dets.length, found: dets.filter(Boolean).length, center, dets });
        summary.face = center;
      } catch (e) {
        await jc.log(`Face check skipped: ${(e as Error).message}`, 'warn'); // framing then stays centred
        await saveResult(jc, a.id, 'faces', 'OpenCV Haar frontal face', 'opencv', 'unavailable', {}, (e as Error).message);
      }
    }
  }
  if (m.hasVideo && a.kind === 'video' && !had.has('vision')) {
    const { vision, status } = await providersFor(providers, jc.job.user_id);
    if (!vision) {
      await saveResult(jc, a.id, 'vision', 'none', 'none', 'unavailable', { reason: status.vision.reason });
    } else {
      try {
        const images = await withTmp(jc, async (dir) => {
          const n = Math.min(6, Math.max(1, Math.round(m.duration / 5)));
          const times = Array.from({ length: n }, (_, i) => (m.duration * (i + 0.5)) / n);
          const out: { jpeg: Buffer; time: number }[] = [];
          for (const [i, t] of times.entries()) {
            const f = path.join(dir, `f${i}.jpg`);
            await ffmpeg(jc.cfg, ['-ss', t.toFixed(2), ...SAFE_INPUT, '-i', file, '-frames:v', '1', '-vf', 'scale=512:-2', f], { signal: jc.signal, timeoutMs: 60_000 });
            out.push({ jpeg: await fsp.readFile(f), time: t });
          }
          return out;
        });
        const d = await vision.describe(images, jc.signal);
        await saveResult(jc, a.id, 'vision', 'keyframe description', vision.name, 'real', d);
      } catch (e) {
        if (jc.signal.aborted) throw e;
        await jc.log(`Vision failed: ${(e as Error).message}`, 'warn');
        await saveResult(jc, a.id, 'vision', 'keyframe description', vision.name, 'unavailable', {}, (e as Error).message);
      }
    }
  }
  return summary;
};

export const transcribeHandler = (providers: Providers): Handler => async (jc) => {
  const a = await loadAsset(jc);
  if (!providers.transcription) throw new PermanentError(providers.status.transcription.reason);
  const t = providers.transcription;
  // A first transcription only: asking again, or for one language, listens again.
  // shortcut: CAPTION_SCRIPT is not stored with a transcript, so after changing it transcribe again by hand; store it if people change it often.
  if (!jc.job.payload.language) {
    const [same] = await jc.db.query<{ segments: unknown[] }>(
      `INSERT INTO transcripts(asset_id, provider, source, language, text, segments)
       SELECT $1::uuid, t.provider, t.source, t.language, t.text, t.segments FROM transcripts t
        WHERE t.asset_id IN (SELECT b.id ${SAME_FILE}) AND t.source='real' AND t.provider=$3 AND t.updated_at=t.created_at
          AND NOT EXISTS (SELECT 1 FROM transcripts WHERE asset_id=$1)
          AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.asset_id=t.asset_id AND j.type='transcribe' AND coalesce(j.payload->>'language','')<>'')
        ORDER BY t.created_at DESC LIMIT 1 RETURNING segments`, [a.id, a.sha256, t.name]);
    if (same) {
      await jc.log('This file was transcribed before in this workspace; used that transcript.');
      return { segments: same.segments.length, reused: true };
    }
  }
  await jc.log(`Transcribing with ${t.name}`);
  const src = await jc.storage.ensureLocal(a.storage_key);
  const result = await withTmp(jc, (dir) => t.transcribe(src, String(jc.job.payload.language ?? ''), jc.signal, dir));
  const text = result.segments.map((s) => s.text).join(' ');
  await jc.db.query(
    `INSERT INTO transcripts(asset_id, provider, source, language, text, segments) VALUES ($1,$2,'real',$3,$4,$5)
     ON CONFLICT (asset_id) DO UPDATE SET provider=excluded.provider, source='real', language=excluded.language, text=excluded.text,
       segments=excluded.segments, updated_at=now()`,
    [a.id, result.provider, result.language, text, JSON.stringify(result.segments)]);
  return { segments: result.segments.length, words: result.segments.reduce((n, s) => n + (s.words?.length ?? 0), 0) };
};

export interface SyncComputation { offsetMs: number; usable: boolean; confidence: number | null; reason: string }

/**
 * Aligns a separately recorded clean-audio file to a video's scratch audio and upserts the sync
 * record. Extracted so both the `sync` job handler and the AI-Production sync stage compute the
 * alignment the same way (the stage runs it inline so the record exists before approval/compose).
 */
export async function computeSync(
  ctx: Pick<JobContext, 'db' | 'cfg' | 'storage'>, projectId: string, videoId: string, audioId: string,
  maxOffsetSec: number, signal: AbortSignal, progress?: (f: number) => Promise<void>,
): Promise<SyncComputation> {
  const [video] = await ctx.db.query<AssetRow>('SELECT * FROM assets WHERE id=$1 AND deleted_at IS NULL', [videoId]);
  const [audio] = await ctx.db.query<AssetRow>('SELECT * FROM assets WHERE id=$1 AND deleted_at IS NULL', [audioId]);
  if (!video || !audio) throw new PermanentError('Asset no longer exists');
  const vm = video.metadata as { hasAudio: boolean; duration: number };
  const upsert = (offsetMs: number, confidence: number | null, method: string, detail: object) =>
    ctx.db.query(
      `INSERT INTO sync_records(project_id, video_asset_id, audio_asset_id, offset_ms, confidence, method, detail, approved)
       VALUES ($1,$2,$3,$4,$5,$6,$7,false)
       ON CONFLICT (project_id, video_asset_id) DO UPDATE SET audio_asset_id=excluded.audio_asset_id, offset_ms=excluded.offset_ms,
         confidence=excluded.confidence, method=excluded.method, detail=excluded.detail, approved=false, updated_at=now()`,
      [projectId, video.id, audio.id, offsetMs, confidence, method, JSON.stringify(detail)]);
  if (!vm.hasAudio) {
    const reason = 'The video has no audio track to use as a sync reference. Align manually.';
    await upsert(0, null, 'none', { usable: false, reason });
    return { offsetMs: 0, usable: false, confidence: null, reason };
  }
  // Analyse the first 5 minutes plus the allowed offset of each file.
  const window = 300 + maxOffsetSec;
  const rate = 8000;
  const [pv, pa] = await Promise.all([decodePcm(ctx.cfg, await ctx.storage.ensureLocal(video.storage_key), rate, window, signal),
    decodePcm(ctx.cfg, await ctx.storage.ensureLocal(audio.storage_key), rate, window, signal)]);
  await progress?.(0.5);
  const res = align(onsetEnvelope(pv, rate, 1000), onsetEnvelope(pa, rate, 1000), 1000, maxOffsetSec);
  const reason = res.usable ? 'Distinct correlation peak found between scratch audio and clean audio.'
    : res.agreement === 0 ? 'The best match is not consistent across the recording — likely a coincidental overlap rather than the same sound. Align manually.'
    : 'No distinct match. The recordings may not share the same sound, or the offset is larger than the search window. Align manually.';
  const detail = { usable: res.usable, peak: res.peak, prominence: res.prominence, agreement: res.agreement, analysedSeconds: Math.min(window, pv.length / rate), reason };
  const offsetMs = Math.round(res.offsetSec * 1000);
  await upsert(offsetMs, res.confidence, 'onset cross-correlation', detail);
  return { offsetMs, usable: res.usable, confidence: res.confidence, reason };
}

/** Aligns a separately recorded audio file to a video's scratch audio. */
const syncHandler: Handler = async (jc) => {
  const { videoAssetId, audioAssetId, maxOffsetSec } = jc.job.payload as { videoAssetId: string; audioAssetId: string; maxOffsetSec: number };
  return computeSync(jc, jc.job.project_id, videoAssetId, audioAssetId, maxOffsetSec, jc.signal, jc.progress);
};

export function buildHandlers(providers: Providers, extra: Record<string, Handler>): Record<string, Handler> {
  return { probe: probeHandler, analyze: analyzeHandler(providers), transcribe: transcribeHandler(providers), sync: syncHandler, ...extra };
}
