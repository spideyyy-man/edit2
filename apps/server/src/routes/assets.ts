import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { ASSET_ROLES, parseSubtitles, UpdateAssetSchema, type AssetRole } from '@cutroom/shared';
import { audit, HttpError, parse, requireAsset, requireProject, type AssetRow, type Ctx } from '../http';
import { classify, MediaError, probe } from '../media/ffmpeg';
import { enqueue, settleExport } from '../jobs';
import { assetKey } from '../storage';

const VARIANTS = { original: null, thumb: 'thumb.jpg', proxy: 'proxy.mp4', waveform: 'waveform.json' } as const;

function defaultRole(kind: string, name: string, hasAudio: boolean): AssetRole {
  const n = name.toLowerCase();
  if (kind === 'subtitle') return 'subtitle';
  if (kind === 'image') return /logo/.test(n) ? 'logo' : 'graphic';
  if (kind === 'audio') return /music|song|track|bgm/.test(n) ? 'music' : /sfx|whoosh|hit|swoosh/.test(n) ? 'sfx' : 'voiceover';
  // Speech-less footage is usually B-roll; the editor can change the role.
  return !hasAudio || /b-?roll|cutaway|stock/.test(n) ? 'broll' : 'aroll';
}

/** Hashes and counts bytes while streaming the upload to disk. */
function hasher() {
  const hash = crypto.createHash('sha256');
  let size = 0;
  const t = new Transform({
    transform(chunk: Buffer, _e, cb) {
      hash.update(chunk);
      size += chunk.length;
      cb(null, chunk);
    },
  });
  return { t, digest: () => hash.digest('hex'), size: () => size };
}

async function looksLikeSubtitles(file: string, size: number): Promise<boolean> {
  if (size > 5 * 1024 * 1024) return false;
  const buf = await fsp.readFile(file);
  const text = buf.toString('utf8');
  if (text.includes('�') || !text.includes('-->')) return false;
  try {
    parseSubtitles(text);
    return true;
  } catch {
    return false;
  }
}

/**
 * Sends a stored object after the caller has authorised access. Local: streamed with Range support.
 * S3: small objects are proxied; media is a 302 to a short-lived signed URL (Range handled by S3).
 */
export async function serveStored(ctx: Ctx, reply: FastifyReply, key: string, type: string, o: { small?: boolean; downloadName?: string } = {}) {
  const downloadName = o.downloadName?.replace(/[^\w.\- ]/g, '_');
  reply.header('Cache-Control', 'private, max-age=600');
  if (ctx.storage.signedUrl && !o.small) {
    if (!(await ctx.storage.exists(key))) throw new HttpError(404, 'File not found', 'not_found');
    return reply.redirect(await ctx.storage.signedUrl(key, { contentType: type, downloadName }), 302);
  }
  reply.header('Content-Type', type);
  if (downloadName) reply.header('Content-Disposition', `attachment; filename="${downloadName}"`);
  if (ctx.storage.kind === 's3') return reply.send(await ctx.storage.read(key));
  return reply.sendFile(key, ctx.storage.root, { contentType: false });
}

export const cleanName =(name: string) => (name || 'upload').replace(/[\u0000-\u001f\\/]/g, '_').slice(0, 200);

/**
 * Validates a fully received temp file by content, dedupes, stores it and creates the asset row.
 * Shared by multipart and resumable uploads. The caller owns deleting `tmp` if it still exists.
 */
export async function ingestFile(
  ctx: Ctx, projectId: string, userId: string, tmp: string, displayName: string, size: number, sha: string, role: AssetRole | null,
): Promise<object> {
  if (size === 0) throw new HttpError(400, 'Empty file', 'validation');
  const [dupe] = await ctx.db.query<{ id: string; name: string }>('SELECT id, name FROM assets WHERE project_id=$1 AND sha256=$2 AND deleted_at IS NULL', [projectId, sha]);
  if (dupe) return { name: displayName, duplicateOf: dupe.id, error: `Duplicate of "${dupe.name}"` };
  let kind: AssetRow['kind'];
  let mime: string;
  let ext: string;
  let metadata: object;
  if (await looksLikeSubtitles(tmp, size)) {
    let cues: ReturnType<typeof parseSubtitles>;
    try { cues = parseSubtitles(await fsp.readFile(tmp, 'utf8')); } catch (e) { throw new HttpError(400, (e as Error).message, 'validation'); }
    kind = 'subtitle'; mime = 'text/plain'; ext = 'srt';
    metadata = { cues: cues.length, duration: cues[cues.length - 1]!.end };
  } else {
    const meta = classify(await probe(ctx.cfg, tmp)); // throws for unsupported/corrupt content
    kind = meta.kind; mime = meta.mime; ext = meta.ext; metadata = meta;
  }
  const id = crypto.randomUUID();
  const key = assetKey(projectId, id, `original.${ext}`);
  await ctx.storage.putFile(key, tmp);
  const assetRole = role ?? defaultRole(kind, displayName, !!(metadata as { hasAudio?: boolean }).hasAudio);
  const [row] = await ctx.db.query<AssetRow>(
    `INSERT INTO assets(id, project_id, kind, role, name, original_name, storage_key, size, sha256, mime, status, metadata, role_auto)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *`,
    [id, projectId, kind, assetRole, displayName.replace(/\.[^.]+$/, ''), displayName, key, size, sha, mime,
      kind === 'subtitle' ? 'ready' : 'processing', JSON.stringify(metadata), !role],
  );
  if (kind !== 'subtitle') await enqueue(ctx, 'probe', { projectId, userId, assetId: id, dedupeKey: `probe:${id}` });
  await audit(ctx, userId, projectId, 'asset.upload', { assetId: id, kind, size });
  await ctx.db.query('UPDATE projects SET updated_at=now() WHERE id=$1', [projectId]);
  const { storage_key: _k, sha256: _s, ...safe } = row!;
  return safe;
}

/** What a failed upload tells the client: EDIT2's own messages, never a raw system error (it can name server paths). */
export function uploadError(req: FastifyRequest, e: unknown): string {
  if (e instanceof HttpError || e instanceof MediaError) return e.message;
  req.log.error({ err: e }, 'upload failed');
  return 'Upload failed. The server log has the details.';
}

/** Refuses work that would leave the storage drive, after writing `bytes`, with less than `keep` (the configured free space). */
export async function ensureDiskRoom(ctx: Ctx, bytes: number, keep = ctx.cfg.minFreeDiskBytes): Promise<void> {
  if (!keep) return;
  await fsp.mkdir(ctx.cfg.tmpDir, { recursive: true });
  const st = await fsp.statfs(ctx.cfg.tmpDir);
  const free = st.bavail * st.bsize;
  if (free - bytes < keep) {
    throw new HttpError(507, `Not enough free disk space (${Math.round(free / 1048576)} MB free, ${Math.round(keep / 1048576)} MB is kept free). Delete exports or files you no longer need, then try again.`, 'disk_full');
  }
}

/** Before a render or a film stage: 1 GB free is enough to start; the configured floor, when higher, is for uploads. */
export const ensureRenderRoom = (ctx: Ctx) => ensureDiskRoom(ctx, 0, Math.min(ctx.cfg.minFreeDiskBytes, 1024 ** 3));

export function registerAssetRoutes(app: FastifyInstance, ctx: Ctx) {
  app.get('/api/projects/:id/assets', async (req) => {
    const p = await requireProject(ctx, req, (req.params as { id: string }).id, 'read');
    const rows = await ctx.db.query<AssetRow>(
      `SELECT a.*, (SELECT count(*)::int FROM analysis_results r WHERE r.asset_id=a.id) AS analysis_count,
              EXISTS(SELECT 1 FROM transcripts t WHERE t.asset_id=a.id) AS has_transcript
         FROM assets a WHERE a.project_id=$1 AND a.deleted_at IS NULL ORDER BY a.created_at`, [p.id]);
    const [{ total } = { total: 0 }] = await ctx.db.query<{ total: number }>(
      'SELECT coalesce(sum(size),0)::float8 AS total FROM assets WHERE project_id=$1 AND deleted_at IS NULL', [p.id]);
    return { assets: rows.map(({ storage_key: _k, sha256: _s, ...a }) => a), totalBytes: total };
  });

  app.post('/api/projects/:id/assets', async (req, reply) => {
    const p = await requireProject(ctx, req, (req.params as { id: string }).id, 'write');
    const [{ n } = { n: 0 }] = await ctx.db.query<{ n: number }>('SELECT count(*)::int AS n FROM assets WHERE project_id=$1 AND deleted_at IS NULL', [p.id]);
    if (!req.isMultipart()) throw new HttpError(415, 'Expected multipart/form-data', 'unsupported');
    await ensureDiskRoom(ctx, Number(req.headers['content-length'] ?? 0) || 0);
    const results: object[] = [];
    let count = 0;
    let role: AssetRole | null = null;
    for await (const part of req.parts({ limits: { fileSize: ctx.cfg.maxUploadBytes, files: ctx.cfg.maxFilesPerUpload, fields: 5 } })) {
      if (part.type === 'field') {
        if (part.fieldname === 'role' && (ASSET_ROLES as readonly string[]).includes(String(part.value))) role = part.value as AssetRole;
        continue;
      }
      if (n + ++count > ctx.cfg.maxAssetsPerProject) {
        part.file.resume();
        results.push({ name: part.filename, error: 'Project asset limit reached' });
        continue;
      }
      // Never use the client filename for paths; it is kept only as display metadata.
      const displayName = cleanName(part.filename);
      const tmp = path.join(ctx.cfg.tmpDir, `${crypto.randomUUID()}.upload`);
      const h = hasher();
      try {
        await pipeline(part.file, h.t, fs.createWriteStream(tmp, { flags: 'wx' }));
        if (part.file.truncated) throw new HttpError(413, `File exceeds ${Math.round(ctx.cfg.maxUploadBytes / 1048576)} MB limit`, 'too_large');
        results.push(await ingestFile(ctx, p.id, req.user!.id, tmp, displayName, h.size(), h.digest(), role));
      } catch (e) {
        part.file.resume();
        results.push({ name: displayName, error: uploadError(req, e) });
      } finally {
        await fsp.rm(tmp, { force: true });
      }
    }
    await ctx.db.query('UPDATE projects SET updated_at=now() WHERE id=$1', [p.id]);
    const ok = results.some((r) => !(r as { error?: unknown }).error);
    return reply.status(ok ? 201 : 400).send({ results });
  });

  app.get('/api/assets/:id', async (req) => {
    const { asset } = await requireAsset(ctx, req, (req.params as { id: string }).id, 'read');
    const analysis = await ctx.db.query('SELECT kind, method, provider, source, data, error, approval, created_at FROM analysis_results WHERE asset_id=$1', [asset.id]);
    const [transcript] = await ctx.db.query('SELECT provider, source, language, text, segments, updated_at FROM transcripts WHERE asset_id=$1', [asset.id]);
    const { storage_key: _k, sha256: _s, ...safe } = asset;
    return { ...safe, analysis, transcript: transcript ?? null };
  });

  app.patch('/api/assets/:id', async (req) => {
    const { asset } = await requireAsset(ctx, req, (req.params as { id: string }).id, 'write');
    const b = parse(UpdateAssetSchema, req.body);
    const [row] = await ctx.db.query<AssetRow>(
      `UPDATE assets SET name=coalesce($2,name), role=coalesce($3,role), role_auto=(role_auto AND $3::text IS NULL), description=coalesce($4,description), tags=coalesce($5,tags), updated_at=now()
        WHERE id=$1 RETURNING *`,
      [asset.id, b.name ?? null, b.role ?? null, b.description ?? null, b.tags ?? null]);
    const { storage_key: _k, sha256: _s, ...safe } = row!;
    return safe;
  });

  app.delete('/api/assets/:id', async (req) => {
    const { asset, project } = await requireAsset(ctx, req, (req.params as { id: string }).id, 'write');
    await ctx.db.query('UPDATE assets SET deleted_at=now() WHERE id=$1', [asset.id]);
    // Files are shared by duplicated projects; remove only when no live row still references them.
    const [shared] = await ctx.db.query('SELECT 1 FROM assets WHERE storage_key=$1 AND deleted_at IS NULL', [asset.storage_key]);
    if (!shared) await ctx.storage.remove(path.posix.dirname(asset.storage_key));
    await audit(ctx, req.user!.id, project.id, 'asset.delete', { assetId: asset.id });
    return { ok: true };
  });

  app.post('/api/assets/:id/retry', async (req) => {
    const { asset, project } = await requireAsset(ctx, req, (req.params as { id: string }).id, 'write');
    await ctx.db.query(`UPDATE assets SET status='processing', error=NULL WHERE id=$1`, [asset.id]);
    return enqueue(ctx, 'probe', { projectId: project.id, userId: req.user!.id, assetId: asset.id, dedupeKey: `probe:${asset.id}` });
  });

  // Streams original or derived files, with HTTP Range support for seeking.
  app.get('/api/assets/:id/file', async (req, reply) => {
    const { asset } = await requireAsset(ctx, req, (req.params as { id: string }).id, 'read');
    const { variant = 'original', download } = parse(
      z.object({ variant: z.enum(['original', 'thumb', 'proxy', 'waveform', 'preview']).default('original'), download: z.string().optional() }),
      req.query);
    let key = asset.storage_key;
    let type = asset.mime;
    if (variant === 'preview') {
      // Best browser-playable file: proxy if one was made, else the original.
      const proxy = path.posix.join(path.posix.dirname(key), VARIANTS.proxy);
      if (await ctx.storage.exists(proxy)) [key, type] = [proxy, 'video/mp4'];
    } else if (variant !== 'original') {
      key = path.posix.join(path.posix.dirname(key), VARIANTS[variant]);
      type = { thumb: 'image/jpeg', proxy: 'video/mp4', waveform: 'application/json' }[variant];
      if (!(await ctx.storage.exists(key))) throw new HttpError(404, `No ${variant} available`, 'not_found');
    }
    return serveStored(ctx, reply, key, type, { small: variant === 'thumb' || variant === 'waveform', downloadName: download ? asset.original_name : undefined });
  });

  // ----- analysis & transcripts -----

  app.post('/api/assets/:id/analyze', async (req) => {
    const { asset, project } = await requireAsset(ctx, req, (req.params as { id: string }).id, 'write');
    if (asset.kind !== 'video' && asset.kind !== 'audio') throw new HttpError(400, 'Only audio and video can be analyzed', 'validation');
    const body = parse(z.object({ sceneThreshold: z.number().min(0.05).max(0.9).default(0.3), noiseDb: z.number().min(-90).max(-10).nullable().default(null) }), req.body ?? {});
    return enqueue(ctx, 'analyze', { projectId: project.id, userId: req.user!.id, assetId: asset.id, payload: body, dedupeKey: `analyze:${asset.id}` });
  });

  app.post('/api/assets/:id/transcribe', async (req) => {
    const { asset, project } = await requireAsset(ctx, req, (req.params as { id: string }).id, 'write');
    if (asset.kind !== 'video' && asset.kind !== 'audio') throw new HttpError(400, 'Only audio and video can be transcribed', 'validation');
    if (!asset.metadata.hasAudio) throw new HttpError(400, 'This file has no audio track', 'validation');
    return enqueue(ctx, 'transcribe', { projectId: project.id, assetId: asset.id, dedupeKey: `transcribe:${asset.id}`, maxAttempts: 1,
      payload: { language: (project.settings as { language?: string }).language ?? 'en' } });
  });

  /** Manual transcript: from an uploaded subtitle asset or pasted SRT/VTT. Stored as source 'manual'. */
  app.put('/api/assets/:id/transcript', { bodyLimit: 2 * 1024 * 1024 }, async (req) => {
    const { asset } = await requireAsset(ctx, req, (req.params as { id: string }).id, 'write');
    const body = parse(z.object({ subtitles: z.string().max(2_000_000).optional(), subtitleAssetId: z.string().uuid().optional() }), req.body);
    let text = body.subtitles;
    if (body.subtitleAssetId) {
      const { asset: sub } = await requireAsset(ctx, req, body.subtitleAssetId, 'read');
      if (sub.kind !== 'subtitle') throw new HttpError(400, 'Not a subtitle asset', 'validation');
      text = await fsp.readFile(await ctx.storage.ensureLocal(sub.storage_key), 'utf8');
    }
    if (!text) throw new HttpError(400, 'Provide subtitles or subtitleAssetId', 'validation');
    let cues;
    try {
      cues = parseSubtitles(text);
    } catch (e) {
      throw new HttpError(400, (e as Error).message, 'validation');
    }
    const segments = cues.map((c) => ({ start: c.start, end: c.end, text: c.text }));
    await ctx.db.query(
      `INSERT INTO transcripts(asset_id, provider, source, language, text, segments) VALUES ($1,'subtitle-import','manual',NULL,$2,$3)
       ON CONFLICT (asset_id) DO UPDATE SET provider=excluded.provider, source='manual', text=excluded.text, segments=excluded.segments, updated_at=now()`,
      [asset.id, segments.map((s) => s.text).join(' '), JSON.stringify(segments)]);
    return { segments: segments.length };
  });

  /** Edit transcript segment text (word timing is dropped for edited segments). */
  app.patch('/api/assets/:id/transcript', async (req) => {
    const { asset } = await requireAsset(ctx, req, (req.params as { id: string }).id, 'write');
    const { index, text } = parse(z.object({ index: z.number().int().min(0), text: z.string().trim().min(1).max(2000) }), req.body);
    const [t] = await ctx.db.query<{ segments: { text: string; words?: unknown }[] }>('SELECT segments FROM transcripts WHERE asset_id=$1', [asset.id]);
    if (!t || !t.segments[index]) throw new HttpError(404, 'Segment not found', 'not_found');
    const seg = t.segments[index]!;
    if (seg.text !== text) {
      seg.text = text;
      delete seg.words;
    }
    await ctx.db.query('UPDATE transcripts SET segments=$2, text=$3, updated_at=now() WHERE asset_id=$1', [
      asset.id, JSON.stringify(t.segments), t.segments.map((s) => s.text).join(' ')]);
    return { ok: true };
  });

  // Footage search across names, descriptions, tags, transcripts and AI descriptions.
  app.get('/api/projects/:id/search', async (req) => {
    const p = await requireProject(ctx, req, (req.params as { id: string }).id, 'read');
    const q = String((req.query as { q?: string }).q ?? '').trim().slice(0, 100);
    if (!q) return [];
    const like = '%' + q.replace(/[%_\\]/g, (c) => '\\' + c) + '%';
    return ctx.db.query(
      `SELECT a.id, a.name, a.kind, a.role,
              CASE WHEN a.name ILIKE $2 THEN 'name' WHEN a.description ILIKE $2 THEN 'description'
                   WHEN array_to_string(a.tags,' ') ILIKE $2 THEN 'tags' WHEN t.text ILIKE $2 THEN 'transcript' ELSE 'visual description' END AS matched
         FROM assets a LEFT JOIN transcripts t ON t.asset_id=a.id
         LEFT JOIN analysis_results v ON v.asset_id=a.id AND v.kind='vision'
        WHERE a.project_id=$1 AND a.deleted_at IS NULL
          AND (a.name ILIKE $2 OR a.description ILIKE $2 OR array_to_string(a.tags,' ') ILIKE $2 OR t.text ILIKE $2 OR v.data::text ILIKE $2)
        LIMIT 50`, [p.id, like]);
  });

  // ----- jobs -----

  app.get('/api/projects/:id/jobs', async (req) => {
    const p = await requireProject(ctx, req, (req.params as { id: string }).id, 'read');
    return ctx.db.query(
      `SELECT id, asset_id, type, status, progress, error, attempts, max_attempts, result, created_at, started_at, finished_at
         FROM jobs WHERE project_id=$1 ORDER BY created_at DESC LIMIT 100`, [p.id]);
  });

  app.get('/api/jobs/:id/events', async (req) => {
    const id = (req.params as { id: string }).id;
    const [job] = await ctx.db.query<{ project_id: string }>('SELECT project_id FROM jobs WHERE id=$1', [z.string().uuid().parse(id)]);
    if (!job) throw new HttpError(404, 'Job not found', 'not_found');
    await requireProject(ctx, req, job.project_id, 'read');
    return ctx.db.query('SELECT at, level, message FROM job_events WHERE job_id=$1 ORDER BY id', [id]);
  });

  app.post('/api/jobs/:id/retry', async (req) => {
    const id = z.string().uuid().parse((req.params as { id: string }).id);
    const [job] = await ctx.db.query<{ project_id: string; status: string; type: string; asset_id: string | null }>('SELECT project_id, status, type, asset_id FROM jobs WHERE id=$1', [id]);
    if (!job) throw new HttpError(404, 'Job not found', 'not_found');
    await requireProject(ctx, req, job.project_id, 'write');
    if (!['failed', 'cancelled'].includes(job.status)) throw new HttpError(409, 'Only failed or cancelled jobs can be retried', 'conflict');
    // The stage no longer points at its old job, so running that would do nothing.
    if (job.type === 'production_stage') throw new HttpError(409, "Run the stage again on the film's page.", 'conflict');
    try {
      await ctx.db.query(`UPDATE jobs SET status='queued', attempts=0, error=NULL, progress=0, run_after=now(), finished_at=NULL WHERE id=$1`, [id]);
    } catch (e) {
      if ((e as { code?: string }).code === '23505') throw new HttpError(409, 'The same work is already waiting or running.', 'conflict'); // jobs_dedupe_idx
      throw e;
    }
    if (job.type === 'probe' && job.asset_id) await ctx.db.query(`UPDATE assets SET status='processing', error=NULL WHERE id=$1 AND status='failed'`, [job.asset_id]);
    return { ok: true };
  });

  app.post('/api/jobs/:id/cancel', async (req) => {
    const id = z.string().uuid().parse((req.params as { id: string }).id);
    const [job] = await ctx.db.query<{ project_id: string }>('SELECT project_id FROM jobs WHERE id=$1', [id]);
    if (!job) throw new HttpError(404, 'Job not found', 'not_found');
    await requireProject(ctx, req, job.project_id, 'write');
    const [stopped] = await ctx.db.query<{ type: string; asset_id: string | null }>(
      `UPDATE jobs SET status='cancelled', finished_at=now() WHERE id=$1 AND status IN ('queued','running') RETURNING type, asset_id`, [id]);
    // Whatever waits for the job stops waiting; without this a file, stage or export would show as busy for ever.
    if (stopped?.type === 'probe' && stopped.asset_id)
      await ctx.db.query(`UPDATE assets SET status='failed', error='Cancelled.', updated_at=now() WHERE id=$1 AND status<>'ready'`, [stopped.asset_id]);
    await ctx.db.query(`UPDATE production_stages SET status='FAILED', error='Cancelled.', job_id=NULL, updated_at=now() WHERE job_id=$1 AND status='PROCESSING'`, [id]);
    const [e] = await ctx.db.query<{ id: string }>(`UPDATE exports SET status='failed', error='Cancelled.', finished_at=now() WHERE job_id=$1 AND status IN ('queued','rendering') RETURNING id`, [id]);
    if (e) await settleExport(ctx.db, e.id, 'Cancelled.');
    (app as unknown as { worker?: { cancel(id: string): void } }).worker?.cancel(id);
    return { ok: true };
  });
}
