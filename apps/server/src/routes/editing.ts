import crypto from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  addClip, clipEnd, EditError, ExportSettingsSchema, makeClip, ManualSyncSchema, parseSubtitles, ProjectSettingsSchema, RoughCutRequestSchema, secondsToFrames, SENTENCE_END,
  SyncRequestSchema, toSrt, toVtt, type Timeline, type Word,
} from '@cutroom/shared';
import { audit, HttpError, parse, requireAsset, requireProject, requireUser, uuidParam, type AssetRow, type Ctx } from '../http';
import { enqueue } from '../jobs';
import { buildRoughCut, captionClips, keepRanges, longShotMoments, proposeBroll, proposeCuts, timelineWords, wordsCut, type EnergyAt, type Moment, type TranscriptSeg } from '../editing';
import { loudnessEnvelope } from '../media/ffmpeg';
import { loadTimeline, saveTimeline } from './projects';
import { projectQc } from '../qc';
import { serveStored } from './assets';
import { providersFor, type Providers } from '../providers';
import { cloudRoute } from '../render/cloud';
import { applyRevision, describeTimeline, proposeRevision, protectedClipIds } from '../ai/timelineRevise';

type P = { id: string };

async function transcriptsFor(ctx: Ctx, projectId: string): Promise<Map<string, TranscriptSeg[]>> {
  const rows = await ctx.db.query<{ asset_id: string; segments: TranscriptSeg[] }>(
    'SELECT t.asset_id, t.segments FROM transcripts t JOIN assets a ON a.id=t.asset_id WHERE a.project_id=$1 AND a.deleted_at IS NULL', [projectId]);
  return new Map(rows.map((r) => [r.asset_id, r.segments]));
}

export function registerEditingRoutes(app: FastifyInstance, ctx: Ctx, providers: Providers) {
  app.get('/api/providers', async (req) => (await providersFor(providers, requireUser(req).id)).status);

  // ----- Revise by description: Claude proposes operations, the server validates and applies them -----
  app.post('/api/projects/:id/revise', { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (req) => {
    const p = await requireProject(ctx, req, (req.params as P).id, 'write');
    const { instruction } = parse(z.object({ instruction: z.string().trim().min(3).max(1000) }), req.body);
    const { claude, connect } = await providersFor(providers, req.user!.id);
    if (connect) throw new HttpError(409, connect, 'connect_claude');
    const tl = await loadTimeline(ctx, p.id);
    const assets = await ctx.db.query<{ id: string; name: string; kind: string; metadata: { hasAudio?: boolean } | null }>(
      'SELECT id, name, kind, metadata FROM assets WHERE project_id=$1', [p.id]);
    const names = new Map(assets.map((a) => [a.id, a.name]));
    const prot = protectedClipIds(tl.data, new Set(assets.filter((a) => a.kind === 'audio' || a.metadata?.hasAudio).map((a) => a.id)));
    const proposal = await proposeRevision(claude, {
      instruction, timeline: describeTimeline(tl.data, prot, names), settings: ProjectSettingsSchema.parse(p.settings ?? {}),
    });
    if (!proposal.ok) throw new HttpError(503, proposal.reason, 'claude_unavailable');
    // Nothing to do is an honest answer, not a change: no new revision is written.
    if (!proposal.ops.length) return { changed: false, explanation: proposal.explanation || 'No change was needed.', applied: [] };
    let result;
    try { result = applyRevision(tl.data, proposal.ops, prot, names); }
    catch (e) {
      if (e instanceof EditError) throw new HttpError(422, `Could not apply this change: ${e.message}`, 'revision_rejected');
      throw e;
    }
    const saved = await saveTimeline(ctx, p.id, result.timeline, {
      baseRevision: tl.revision, snapshotLabel: `Before: ${instruction.slice(0, 100)}`, userId: req.user!.id,
    });
    const [undo] = await ctx.db.query<{ id: string }>(
      'SELECT id FROM project_versions WHERE project_id=$1 AND revision=$2 ORDER BY created_at DESC LIMIT 1', [p.id, tl.revision]);
    await audit(ctx, req.user!.id, p.id, 'timeline.revise', { instruction: instruction.slice(0, 200), ops: proposal.ops.length, revision: saved.revision });
    return { changed: true, explanation: proposal.explanation, applied: result.applied, revision: saved.revision, undoVersionId: undo?.id ?? null };
  });

  // ----- Audio sync -----
  app.get('/api/projects/:id/sync', async (req) => {
    const p = await requireProject(ctx, req, (req.params as P).id, 'read');
    return ctx.db.query('SELECT * FROM sync_records WHERE project_id=$1 ORDER BY created_at', [p.id]);
  });

  app.post('/api/projects/:id/sync', async (req) => {
    const p = await requireProject(ctx, req, (req.params as P).id, 'write');
    const b = parse(SyncRequestSchema, req.body);
    const { asset: v } = await requireAsset(ctx, req, b.videoAssetId, 'read');
    const { asset: a } = await requireAsset(ctx, req, b.audioAssetId, 'read');
    if (v.project_id !== p.id || a.project_id !== p.id) throw new HttpError(400, 'Assets must belong to this project', 'validation');
    if (v.kind !== 'video') throw new HttpError(400, 'First asset must be a video', 'validation');
    if (!a.metadata.hasAudio) throw new HttpError(400, 'Second asset has no audio', 'validation');
    return enqueue(ctx, 'sync', { projectId: p.id, payload: b, dedupeKey: `sync:${v.id}:${a.id}`, maxAttempts: 1 });
  });

  app.put('/api/projects/:id/sync/:sid', async (req) => {
    const params = req.params as { id: string; sid: string };
    const p = await requireProject(ctx, req, params.id, 'write');
    const b = parse(ManualSyncSchema, req.body);
    const rows = await ctx.db.query(
      `UPDATE sync_records SET offset_ms=$3, approved=$4,
         method = CASE WHEN offset_ms <> $3 THEN 'manual' ELSE method END,
         confidence = CASE WHEN offset_ms <> $3 THEN NULL ELSE confidence END, updated_at=now()
        WHERE id=$1 AND project_id=$2 RETURNING *`, [uuidParam(params.sid), p.id, b.offsetMs, b.approved]);
    if (!rows.length) throw new HttpError(404, 'Sync record not found', 'not_found');
    await audit(ctx, req.user!.id, p.id, 'sync.update', { offsetMs: b.offsetMs, approved: b.approved });
    return rows[0];
  });

  /** Manual pairing without automatic analysis (no usable reference signal). */
  app.post('/api/projects/:id/sync/manual', async (req) => {
    const p = await requireProject(ctx, req, (req.params as P).id, 'write');
    const b = parse(SyncRequestSchema.pick({ videoAssetId: true, audioAssetId: true }).extend({ offsetMs: z.number().int().min(-600000).max(600000).default(0) }), req.body);
    for (const id of [b.videoAssetId, b.audioAssetId]) {
      const { asset } = await requireAsset(ctx, req, id, 'read');
      if (asset.project_id !== p.id) throw new HttpError(400, 'Assets must belong to this project', 'validation');
    }
    const [row] = await ctx.db.query(
      `INSERT INTO sync_records(project_id, video_asset_id, audio_asset_id, offset_ms, method, approved, detail) VALUES ($1,$2,$3,$4,'manual',false,'{"usable":false,"reason":"Manual alignment"}')
       ON CONFLICT (project_id, video_asset_id) DO UPDATE SET audio_asset_id=excluded.audio_asset_id, offset_ms=excluded.offset_ms, method='manual', confidence=NULL, approved=false, updated_at=now()
       RETURNING *`, [p.id, b.videoAssetId, b.audioAssetId, b.offsetMs]);
    return row;
  });

  // ----- Rough cut -----
  app.get('/api/projects/:id/suggestions', async (req) => {
    const p = await requireProject(ctx, req, (req.params as P).id, 'read');
    const kind = z.enum(['cut', 'broll']).parse((req.query as { kind?: string }).kind ?? 'cut');
    return ctx.db.query(
      `SELECT * FROM suggestions WHERE project_id=$1 AND kind=$2 AND batch = (SELECT batch FROM suggestions WHERE project_id=$1 AND kind=$2 ORDER BY created_at DESC LIMIT 1)
        ORDER BY (payload->>'start')::float`, [p.id, kind]);
  });

  app.patch('/api/suggestions/:sid', async (req) => {
    const sid = uuidParam((req.params as { sid: string }).sid);
    const [s] = await ctx.db.query<{ project_id: string }>('SELECT project_id FROM suggestions WHERE id=$1', [sid]);
    if (!s) throw new HttpError(404, 'Suggestion not found', 'not_found');
    await requireProject(ctx, req, s.project_id, 'write');
    const b = parse(z.object({ status: z.enum(['pending', 'accepted', 'rejected']).optional(), assetId: z.string().uuid().optional() }), req.body);
    const [row] = await ctx.db.query(
      `UPDATE suggestions SET status=coalesce($2,status), payload = CASE WHEN $3::text IS NULL THEN payload ELSE jsonb_set(payload,'{assetId}',to_jsonb($3::text)) END
        WHERE id=$1 RETURNING *`, [sid, b.status ?? null, b.assetId ?? null]);
    return row;
  });

  /** A video of the project and the words said in it, in its own time: read from the clean audio when that is synced (better signal). */
  async function speechOf(req: FastifyRequest, projectId: string, videoAssetId: string) {
    const { asset: video } = await requireAsset(ctx, req, videoAssetId, 'read');
    if (video.project_id !== projectId || video.kind !== 'video') throw new HttpError(400, 'Choose a video from this project', 'validation');
    const [sync] = await ctx.db.query<{ audio_asset_id: string; offset_ms: number; approved: boolean }>(
      'SELECT audio_asset_id, offset_ms, approved FROM sync_records WHERE project_id=$1 AND video_asset_id=$2', [projectId, video.id]);
    const speechAsset = sync?.approved ? sync.audio_asset_id : video.id;
    const offset = sync?.approved ? sync.offset_ms / 1000 : 0;
    const transcripts = await transcriptsFor(ctx, projectId);
    const segments = transcripts.get(speechAsset) ?? [];
    const here = <T extends Word>(w: T): T => ({ ...w, start: w.start - offset, end: w.end - offset });
    return {
      video, speechAsset, offset, words: segments.flatMap((s) => s.words ?? []).map(here),
      // What can be picked in the transcript: words, or a whole line where only the line is timed (a subtitle file).
      parts: segments.flatMap((s): Word[] => (s.words?.length ? s.words : [{ text: s.text, start: s.start, end: s.end }])).map(here),
    };
  }

  app.get('/api/projects/:id/roughcut/words', async (req) => {
    const p = await requireProject(ctx, req, (req.params as P).id, 'read');
    const { videoAssetId } = parse(z.object({ videoAssetId: z.string().uuid() }), req.query);
    const { video, parts } = await speechOf(req, p.id, videoAssetId);
    const duration = Number(video.metadata.duration);
    return { words: parts.filter((w) => w.start >= 0 && w.end <= duration + 0.05).map(({ text, start, end }) => ({ text, start, end })) };
  });

  // Words picked in the transcript join the cuts under review; "Build rough cut" applies them with the rest.
  app.post('/api/projects/:id/roughcut/cut', async (req) => {
    const p = await requireProject(ctx, req, (req.params as P).id, 'write');
    const b = parse(z.object({ videoAssetId: z.string().uuid(), start: z.number().min(0), end: z.number().min(0) }), req.body);
    const { video, parts } = await speechOf(req, p.id, b.videoAssetId);
    const cut = wordsCut(parts, b.start, b.end);
    if (!cut) throw new HttpError(400, 'Those words are not in the transcript any more. Reload the page and pick them again.', 'validation');
    const [row] = await ctx.db.query(
      `INSERT INTO suggestions(project_id, kind, batch, status, payload, reason, method)
       VALUES ($1,'cut',coalesce((SELECT batch FROM suggestions WHERE project_id=$1 AND kind='cut' ORDER BY created_at DESC LIMIT 1), $2),'accepted',$3,$4,'picked in the transcript') RETURNING *`,
      [p.id, crypto.randomUUID(), JSON.stringify({ ...cut, end: Math.min(cut.end, Number(video.metadata.duration)), videoAssetId: video.id }), cut.reason]);
    return row;
  });

  app.post('/api/projects/:id/roughcut/propose', async (req) => {
    const p = await requireProject(ctx, req, (req.params as P).id, 'write');
    const b = parse(RoughCutRequestSchema, req.body);
    const { video, speechAsset, offset, words } = await speechOf(req, p.id, b.videoAssetId);
    const duration = Number(video.metadata.duration);
    const [sil] = await ctx.db.query<{ data: { silences: { start: number; end: number }[]; noiseDb: number | null; effectiveNoiseDb?: number; auto?: boolean } }>(
      `SELECT data FROM analysis_results WHERE asset_id=$1 AND kind='silence'`, [speechAsset]);
    if (!sil) throw new HttpError(409, 'Run media analysis on the speech audio first (silence detection is missing).', 'analysis_missing');
    // b.noiseDb null = auto. Re-analyse only when the stored analysis doesn't match the requested mode:
    // for auto, the stored one must itself be auto; for an explicit dB, it must match that dB.
    const want = b.noiseDb ?? null;
    const mismatch = want === null ? sil.data.auto !== true : sil.data.noiseDb === null || Math.abs(sil.data.noiseDb - want) > 0.01;
    if (mismatch) {
      await enqueue(ctx, 'analyze', { projectId: p.id, userId: req.user!.id, assetId: speechAsset, payload: want === null ? {} : { noiseDb: want }, dedupeKey: `analyze:${speechAsset}` });
      throw new HttpError(409, `Re-analysing silence at ${want === null ? 'auto' : `${want} dB`}; try again when the analysis job finishes.`, 'analysis_pending');
    }
    const usedDb = sil.data.effectiveNoiseDb ?? sil.data.noiseDb;
    const silences = sil.data.silences.map((s) => ({ start: s.start - offset, end: s.end - offset }));
    // Emphasis-aware pacing (previously only the AI-Production path had this): hold a longer beat after
    // an emphasised line and tighten flat stretches — varying only how much of each pause is KEPT, never
    // the speech, so it is safe with synced clean audio. Vocal energy from the speech asset's loudness
    // envelope lets an emphatically delivered line earn a beat without sentence-final punctuation; it is
    // best-effort (one keyless low-rate decode) and falls back to transcript-only emphasis on any error.
    let energyAt: EnergyAt | undefined;
    if (words.length && b.maxHold > 0) {
      try {
        const [speech] = await ctx.db.query<AssetRow>('SELECT * FROM assets WHERE id=$1 AND deleted_at IS NULL', [speechAsset]);
        if (speech) {
          const env = await loudnessEnvelope(ctx.cfg, await ctx.storage.ensureLocal(speech.storage_key), Number(speech.metadata.duration) || duration);
          const audible = env.rms.filter((v) => v > 0.004).sort((a, b2) => a - b2);
          const ref = audible.length ? audible[Math.floor(audible.length * 0.5)]! : 0; // median speech level
          if (ref > 0) {
            // words/silences are in VIDEO time; the envelope is in speech-asset time (= video + offset).
            const at = (t: number) => env.rms[Math.max(0, Math.min(env.rms.length - 1, Math.floor((t + offset) / env.hopSec)))] ?? 0;
            energyAt = (s0, e0) => {
              let sum = 0, cnt = 0;
              for (let t = s0; t < e0; t += env.hopSec) { sum += at(t); cnt++; }
              return cnt ? Math.max(0, Math.min(1, ((sum / cnt) / ref - 0.85) / 0.75)) : null;
            };
          }
        }
      } catch { /* energy is optional; pacing uses transcript-only emphasis */ }
    }
    const pacing = b.maxHold > 0 ? { maxHold: b.maxHold } : undefined;
    const cuts = proposeCuts(duration, silences, { minSilence: b.minSilence, padding: b.padding, removeFillers: b.removeFillers, pacing }, words, energyAt);
    const batch = crypto.randomUUID();
    const method = `${usedDb} dB silence detection${sil.data.auto ? ' (auto)' : ''}${words.length ? ' + transcript fillers' : ''}`;
    await ctx.db.tx(async (t) => {
      // The words the person cut by hand stay cut when the suggestions are made again.
      await t.query(
        `INSERT INTO suggestions(project_id, kind, batch, status, payload, reason, method)
         SELECT project_id, kind, $2, status, payload, reason, method FROM suggestions
          WHERE project_id=$1 AND kind='cut' AND payload->>'kind'='words' AND payload->>'videoAssetId'=$3
            AND batch=(SELECT batch FROM suggestions WHERE project_id=$1 AND kind='cut' ORDER BY created_at DESC LIMIT 1)`, [p.id, batch, video.id]);
      for (const c of cuts)
        await t.query(`INSERT INTO suggestions(project_id, kind, batch, status, payload, reason, method) VALUES ($1,'cut',$2,'accepted',$3,$4,$5)`, [
          p.id, batch, JSON.stringify({ ...c, videoAssetId: video.id }), c.reason, c.kind === 'filler' ? 'transcript filler word' : c.kind === 'retake' ? 'transcript retake' : method]);
    });
    // True removed time = source minus what's actually kept, so overlapping silence/filler cuts (and
    // sub-threshold fragments dropped by keepRanges) are counted once — not the naive sum of cut spans.
    const kept = keepRanges(duration, cuts.map((c) => ({ start: c.start, end: c.end }))).reduce((s, r) => s + (r.end - r.start), 0);
    const removed = Math.max(0, duration - kept);
    return { batch, count: cuts.length, sourceDuration: duration, removedSeconds: removed, usedCleanAudio: speechAsset !== video.id };
  });

  app.post('/api/projects/:id/roughcut/apply', async (req) => {
    const p = await requireProject(ctx, req, (req.params as P).id, 'write');
    const { videoAssetId } = parse(z.object({ videoAssetId: z.string().uuid() }), req.body);
    const { asset: video } = await requireAsset(ctx, req, videoAssetId, 'read');
    if (video.project_id !== p.id) throw new HttpError(400, 'Asset not in project', 'validation');
    const accepted = await ctx.db.query<{ payload: { start: number; end: number; videoAssetId: string } }>(
      `SELECT payload FROM suggestions WHERE project_id=$1 AND kind='cut' AND status='accepted'
         AND batch=(SELECT batch FROM suggestions WHERE project_id=$1 AND kind='cut' ORDER BY created_at DESC LIMIT 1)`, [p.id]);
    const cuts = accepted.map((s) => s.payload).filter((c) => c.videoAssetId === video.id);
    const keep = keepRanges(Number(video.metadata.duration), cuts);
    const [sync] = await ctx.db.query<{ audio_asset_id: string; offset_ms: number }>(
      'SELECT audio_asset_id, offset_ms FROM sync_records WHERE project_id=$1 AND video_asset_id=$2 AND approved', [p.id, video.id]);
    let syncInfo = null;
    if (sync) {
      const [a] = await ctx.db.query<AssetRow>('SELECT * FROM assets WHERE id=$1 AND deleted_at IS NULL', [sync.audio_asset_id]);
      if (a) syncInfo = { audioAssetId: a.id, offsetSec: sync.offset_ms / 1000, audioDuration: Number(a.metadata.duration) };
    }
    const tl = await loadTimeline(ctx, p.id);
    const next = buildRoughCut(tl.data, video.id, keep, syncInfo);
    const saved = await saveTimeline(ctx, p.id, next, { snapshotLabel: 'Before rough cut', userId: req.user!.id });
    await ctx.db.query(`UPDATE projects SET stage='roughcut' WHERE id=$1`, [p.id]);
    return { ...saved, segments: keep.length, cleanAudio: !!syncInfo };
  });

  // ----- B-roll -----
  app.post('/api/projects/:id/broll/propose', async (req) => {
    const p = await requireProject(ctx, req, (req.params as P).id, 'write');
    const tl = await loadTimeline(ctx, p.id);
    const assets = await ctx.db.query<AssetRow & { vision: { summary?: string; tags?: string[] } | null }>(
      `SELECT a.*, v.data AS vision FROM assets a LEFT JOIN analysis_results v ON v.asset_id=a.id AND v.kind='vision' AND v.source='real'
        WHERE a.project_id=$1 AND a.deleted_at IS NULL AND a.status='ready' AND a.kind IN ('video','image') AND a.role IN ('broll','graphic','logo','other')`, [p.id]);
    if (!assets.length) throw new HttpError(409, 'Upload footage and mark it as B-roll first.', 'no_broll');
    const used = new Set(tl.data.tracks.filter((t) => t.kind === 'video').flatMap((t) => t.clips.map((c) => c.assetId)));
    const candidates = assets.filter((a) => !used.has(a.id)).map((a) => ({
      id: a.id, name: a.name, duration: Number(a.metadata.duration ?? 0),
      text: [a.description, a.tags.join(' '), a.vision?.summary ?? '', (a.vision?.tags ?? []).join(' ')].join(' '),
    }));
    const words = timelineWords(tl.data, await transcriptsFor(ctx, p.id));
    // Sentences on the timeline become candidate moments.
    const moments: Moment[] = [];
    let cur: Word[] = [];
    for (const w of words) {
      cur.push(w);
      if (SENTENCE_END.test(w.text.trim()) || cur.length >= 25) {
        moments.push({ start: cur[0]!.start, end: cur[cur.length - 1]!.end, text: cur.map((x) => x.text).join(' ') });
        cur = [];
      }
    }
    if (cur.length) moments.push({ start: cur[0]!.start, end: cur[cur.length - 1]!.end, text: cur.map((x) => x.text).join(' ') });
    let proposals = proposeBroll(moments, candidates);
    let method = 'keyword overlap between transcript and asset name, description, tags' + (assets.some((a) => a.vision) ? ' and AI shot descriptions' : '');
    if (!proposals.length) {
      // No transcript or no matches: suggest cutaways in long shots, candidates in upload order.
      proposals = longShotMoments(tl.data).map((m) => ({ moment: m, ranked: candidates.slice(0, 5).map((c) => ({ assetId: c.id, score: 0, matched: [] })), reason: 'Long unbroken shot; a cutaway adds pace' }));
      method = 'rule: shots longer than 8 s';
    }
    const batch = crypto.randomUUID();
    for (const pr of proposals.filter((x) => x.ranked.length)) {
      const top = pr.ranked[0]!;
      await ctx.db.query(`INSERT INTO suggestions(project_id, kind, batch, payload, reason, confidence, method) VALUES ($1,'broll',$2,$3,$4,$5,$6)`, [
        p.id, batch, JSON.stringify({ start: pr.moment.start, end: pr.moment.end, text: pr.moment.text, assetId: top.assetId, candidates: pr.ranked }), pr.reason, top.score || null, method]);
    }
    return { batch, count: proposals.length, method };
  });

  app.post('/api/projects/:id/broll/apply', async (req) => {
    const p = await requireProject(ctx, req, (req.params as P).id, 'write');
    const rows = await ctx.db.query<{ id: string; payload: { start: number; end: number; assetId: string } }>(
      `SELECT id, payload FROM suggestions WHERE project_id=$1 AND kind='broll' AND status='accepted'
         AND batch=(SELECT batch FROM suggestions WHERE project_id=$1 AND kind='broll' ORDER BY created_at DESC LIMIT 1)`, [p.id]);
    const tl = await loadTimeline(ctx, p.id);
    let data = tl.data;
    const track = data.tracks.find((t) => t.kind === 'broll');
    if (!track) throw new HttpError(409, 'No B-roll track', 'conflict');
    const assets = new Map((await ctx.db.query<AssetRow>('SELECT * FROM assets WHERE project_id=$1 AND deleted_at IS NULL', [p.id])).map((a) => [a.id, a]));
    const skipped: string[] = [];
    const placed: string[] = [];
    for (const s of rows) {
      const a = assets.get(s.payload.assetId);
      if (!a) { skipped.push(s.id); continue; }
      const fps = data.fps;
      const want = Math.max(2, Math.min(5, s.payload.end - s.payload.start));
      const srcDur = a.kind === 'image' ? want : Number(a.metadata.duration);
      const dur = secondsToFrames(Math.min(want, srcDur), fps);
      const start = secondsToFrames(s.payload.start, fps);
      try {
        data = addClip(data, track.id, makeClip({ type: 'media', assetId: a.id, start, duration: dur, sourceIn: a.kind === 'image' ? 0 : secondsToFrames(Math.max(0, (srcDur - Math.min(want, srcDur)) / 2), fps),
          volume: 0, fadeIn: Math.round(fps * 0.2), fadeOut: Math.round(fps * 0.2), label: a.name, origin: 'rule', suggestionId: s.id }));
        placed.push(s.id);
      } catch {
        skipped.push(s.id); // overlaps an existing B-roll clip
      }
    }
    const saved = await saveTimeline(ctx, p.id, data, { snapshotLabel: 'Before B-roll', userId: req.user!.id });
    await ctx.db.query(`UPDATE suggestions SET status='applied' WHERE id = ANY($1::uuid[])`, [placed]); // only once they are on the saved timeline
    return { ...saved, placed: placed.length, skipped: skipped.length };
  });

  // ----- Captions -----
  app.post('/api/projects/:id/captions/generate', async (req) => {
    const p = await requireProject(ctx, req, (req.params as P).id, 'write');
    const { maxChars } = parse(z.object({ maxChars: z.number().int().min(10).max(80).default(42) }), req.body ?? {});
    const tl = await loadTimeline(ctx, p.id);
    const words = timelineWords(tl.data, await transcriptsFor(ctx, p.id));
    if (!words.length) throw new HttpError(409, 'No transcript covers the clips on the timeline. Transcribe or import subtitles for the dialogue first.', 'no_transcript');
    const clips = captionClips(tl.data, words, maxChars);
    const data: Timeline = { ...tl.data, tracks: tl.data.tracks.map((t) => (t.kind === 'caption' ? { ...t, clips } : t)) };
    const saved = await saveTimeline(ctx, p.id, data, { snapshotLabel: 'Before caption generation', userId: req.user!.id });
    return { ...saved, captions: clips.length };
  });

  app.post('/api/projects/:id/captions/import', { bodyLimit: 2 * 1024 * 1024 }, async (req) => {
    const p = await requireProject(ctx, req, (req.params as P).id, 'write');
    const { subtitles, offsetSec } = parse(z.object({ subtitles: z.string().min(1).max(2_000_000), offsetSec: z.number().default(0) }), req.body);
    let cues;
    try { cues = parseSubtitles(subtitles); } catch (e) { throw new HttpError(400, (e as Error).message, 'validation'); }
    const tl = await loadTimeline(ctx, p.id);
    const fps = tl.data.fps;
    let last = 0;
    const clips = cues.map((c) => {
      const start = Math.max(last, secondsToFrames(c.start + offsetSec, fps));
      const end = Math.max(start + 1, secondsToFrames(c.end + offsetSec, fps));
      last = end;
      return makeClip({ type: 'text', template: 'caption', start, duration: end - start, text: c.text, origin: 'manual' });
    });
    const data: Timeline = { ...tl.data, tracks: tl.data.tracks.map((t) => (t.kind === 'caption' ? { ...t, clips } : t)) };
    return saveTimeline(ctx, p.id, data, { snapshotLabel: 'Before subtitle import', userId: req.user!.id });
  });

  app.get('/api/projects/:id/captions.:fmt', async (req, reply) => {
    const params = req.params as { id: string; fmt: string };
    const p = await requireProject(ctx, req, params.id, 'read');
    const fmt = z.enum(['srt', 'vtt']).parse(params.fmt);
    const tl = await loadTimeline(ctx, p.id);
    const cues = tl.data.tracks.filter((t) => t.kind === 'caption').flatMap((t) => t.clips).filter((c) => c.text)
      .sort((a, b) => a.start - b.start).map((c) => ({ start: c.start / tl.data.fps, end: clipEnd(c) / tl.data.fps, text: c.text! }));
    reply.header('Content-Type', fmt === 'srt' ? 'application/x-subrip; charset=utf-8' : 'text/vtt; charset=utf-8');
    reply.header('Content-Disposition', `attachment; filename="captions.${fmt}"`);
    return fmt === 'srt' ? toSrt(cues) : toVtt(cues);
  });

  // ----- QC & export -----
  app.get('/api/projects/:id/qc', async (req) => {
    const p = await requireProject(ctx, req, (req.params as P).id, 'read');
    const tl = await loadTimeline(ctx, p.id);
    return { revision: tl.revision, issues: await projectQc(ctx, p.id, tl.data) };
  });

  app.get('/api/cloud-render', { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (req) => cloudRoute(ctx, requireUser(req).id));

  app.get('/api/projects/:id/exports', async (req) => {
    const p = await requireProject(ctx, req, (req.params as P).id, 'read');
    return ctx.db.query(
      `SELECT e.id, e.settings, e.timeline_revision, e.status, e.size, e.probe, e.qc, e.error, e.created_at, e.finished_at, e.job_id, j.progress
         FROM exports e LEFT JOIN jobs j ON j.id=e.job_id WHERE e.project_id=$1 ORDER BY e.created_at DESC LIMIT 50`, [p.id]);
  });

  app.post('/api/projects/:id/exports', async (req) => {
    const p = await requireProject(ctx, req, (req.params as P).id, 'write');
    const settings = parse(ExportSettingsSchema, req.body ?? {});
    const tl = await loadTimeline(ctx, p.id);
    const blocking = (await projectQc(ctx, p.id, tl.data)).filter((i) => i.severity === 'error');
    if (blocking.length) throw new HttpError(422, `Fix ${blocking.length} error(s) before exporting: ${blocking[0]!.message}`, 'qc_failed');
    const exportId = crypto.randomUUID();
    await ctx.db.query('INSERT INTO exports(id, project_id, settings, timeline_revision) VALUES ($1,$2,$3,$4)', [exportId, p.id, JSON.stringify(settings), tl.revision]);
    // The job carries the exact timeline snapshot, so the file always matches the revision it was requested from.
    const job = await enqueue(ctx, 'render', { projectId: p.id, userId: req.user!.id, payload: { exportId, settings, timeline: tl.data }, maxAttempts: 2 });
    await ctx.db.query('UPDATE exports SET job_id=$2 WHERE id=$1', [exportId, job.id]);
    await audit(ctx, req.user!.id, p.id, 'export.create', { exportId, revision: tl.revision, preview: settings.preview });
    return { exportId, jobId: job.id, revision: tl.revision };
  });

  // Frees the disk space of one export or preview. One that a client can still open, or that was delivered, stays.
  app.delete('/api/exports/:eid', async (req, reply) => {
    const eid = uuidParam((req.params as { eid: string }).eid);
    const [found] = await ctx.db.query<{ project_id: string }>('SELECT project_id FROM exports WHERE id=$1', [eid]);
    if (!found) throw new HttpError(404, 'Export not found', 'not_found');
    const p = await requireProject(ctx, req, found.project_id, 'write');
    await ctx.db.tx(async (t) => {
      const [e] = await t.query<{ status: string; storage_key: string | null; job_id: string | null }>('SELECT status, storage_key, job_id FROM exports WHERE id=$1 FOR UPDATE', [eid]);
      if (!e) return; // deleted meanwhile
      if (e.status === 'queued' || e.status === 'rendering') throw new HttpError(409, 'This export is still being made. Cancel it first, or wait for it to finish.', 'conflict');
      const [link] = await t.query('SELECT 1 FROM review_links WHERE export_id=$1 AND revoked_at IS NULL AND expires_at > now() LIMIT 1', [eid]);
      if (link) throw new HttpError(409, 'A review link still shows this export. Withdraw the link first.', 'conflict');
      const [sent] = await t.query(`SELECT 1 FROM productions WHERE project_id=$1 AND delivered->>'exportId'=$2 LIMIT 1`, [p.id, eid]);
      if (sent) throw new HttpError(409, 'This export was marked as delivered, so it is kept.', 'conflict');
      await t.query('DELETE FROM exports WHERE id=$1', [eid]);
      if (e.job_id) await t.query('DELETE FROM jobs WHERE id=$1', [e.job_id]); // a retry would have nothing to fill
      if (e.storage_key) await ctx.storage.remove(e.storage_key).catch((err: NodeJS.ErrnoException) => { // last: a file that stays keeps its row
        throw ['EBUSY', 'EPERM', 'EACCES'].includes(err.code ?? '') ? new HttpError(409, 'The file is open right now. Stop playing or downloading it, then try again.', 'conflict') : err;
      });
    });
    await audit(ctx, req.user!.id, p.id, 'export.delete', { exportId: eid });
    return reply.status(204).send();
  });

  app.get('/api/exports/:eid/file', async (req, reply) => {
    const eid = uuidParam((req.params as { eid: string }).eid);
    const [e] = await ctx.db.query<{ project_id: string; storage_key: string | null; status: string; created_at: Date }>('SELECT project_id, storage_key, status, created_at FROM exports WHERE id=$1', [eid]);
    if (!e) throw new HttpError(404, 'Export not found', 'not_found');
    const p = await requireProject(ctx, req, e.project_id, 'read');
    if (e.status !== 'succeeded' || !e.storage_key) throw new HttpError(409, 'Export is not ready', 'not_ready');
    const download = (req.query as { download?: string }).download;
    if (download) await audit(ctx, req.user!.id, p.id, 'export.download', { exportId: eid });
    const name = `${p.name.replace(/[^\w\- ]/g, '_').slice(0, 80) || 'export'}.mp4`;
    return serveStored(ctx, reply, e.storage_key, 'video/mp4', { downloadName: download ? name : undefined });
  });
}
