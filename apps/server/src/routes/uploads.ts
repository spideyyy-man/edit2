import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { ASSET_ROLES, type AssetRole } from '@cutroom/shared';
import { HttpError, parse, requireProject, requireUser, uuidParam, type Ctx } from '../http';
import { cleanName, ensureDiskRoom, ingestFile, uploadError } from './assets';

// Resumable uploads: create a session, PUT chunks at the server-confirmed offset, then complete.
// After a network failure or page reload the client asks GET /api/uploads/:id for `received` and continues.
// shortcut: the per-upload lock is in-process; with several API instances route uploads with sticky sessions.

export const CHUNK_SIZE = 8 * 1024 * 1024;
const MAX_CHUNK = 32 * 1024 * 1024;
const active = new Set<string>();

interface UploadRow { id: string; project_id: string; user_id: string; name: string; size: number; role: string | null; status: string; asset_id: string | null }

const partPath = (ctx: Ctx, id: string) => path.join(ctx.cfg.tmpDir, `upload-${id}.part`);
const received = async (file: string) => (await fsp.stat(file).catch(() => null))?.size ?? 0;

async function loadUpload(ctx: Ctx, req: FastifyRequest): Promise<UploadRow> {
  const user = requireUser(req);
  const id = uuidParam((req.params as { uid: string }).uid, 'upload');
  const [u] = await ctx.db.query<UploadRow>('SELECT * FROM uploads WHERE id=$1 AND user_id=$2', [id, user.id]);
  if (!u) throw new HttpError(404, 'Upload not found', 'not_found');
  await requireProject(ctx, req, u.project_id, 'write'); // membership may have been revoked since
  return u;
}

export async function sha256File(file: string): Promise<string> {
  const h = crypto.createHash('sha256');
  await pipeline(fs.createReadStream(file), new Transform({ transform(c, _e, cb) { h.update(c); cb(); } }));
  return h.digest('hex');
}

export function registerUploadRoutes(app: FastifyInstance, ctx: Ctx) {
  app.post('/api/projects/:id/uploads', async (req, reply) => {
    const p = await requireProject(ctx, req, (req.params as { id: string }).id, 'write');
    const b = parse(z.object({ name: z.string().min(1).max(500), size: z.number().int().positive(), role: z.enum(ASSET_ROLES).optional() }), req.body);
    if (b.size > ctx.cfg.maxUploadBytes) throw new HttpError(413, `File exceeds ${Math.round(ctx.cfg.maxUploadBytes / 1048576)} MB limit`, 'too_large');
    const [{ open } = { open: 0 }] = await ctx.db.query<{ open: number }>(`SELECT count(*)::int AS open FROM uploads WHERE user_id=$1 AND status='open'`, [req.user!.id]);
    if (open >= ctx.cfg.maxOpenUploads) throw new HttpError(429, `You have ${open} uploads in progress. Let one finish, or cancel it, first.`, 'limit');
    // Uploads still in progress count towards the project's limit, or many open ones could pass it together.
    const [{ n } = { n: 0 }] = await ctx.db.query<{ n: number }>(
      `SELECT (SELECT count(*) FROM assets WHERE project_id=$1 AND deleted_at IS NULL) + (SELECT count(*) FROM uploads WHERE project_id=$1 AND status='open') AS n`, [p.id])
      .then((r) => r.map((x) => ({ n: Number(x.n) })));
    if (n >= ctx.cfg.maxAssetsPerProject) throw new HttpError(409, 'Project asset limit reached', 'limit');
    await ensureDiskRoom(ctx, b.size);
    const [u] = await ctx.db.query<UploadRow>('INSERT INTO uploads(project_id, user_id, name, size, role) VALUES ($1,$2,$3,$4,$5) RETURNING *', [
      p.id, req.user!.id, cleanName(b.name), b.size, b.role ?? null]);
    await fsp.writeFile(partPath(ctx, u!.id), '', { flag: 'wx' });
    return reply.status(201).send({ id: u!.id, size: b.size, received: 0, chunkSize: CHUNK_SIZE });
  });

  app.get('/api/uploads/:uid', async (req) => {
    const u = await loadUpload(ctx, req);
    return { id: u.id, size: u.size, status: u.status, assetId: u.asset_id, received: u.status === 'open' ? await received(partPath(ctx, u.id)) : u.size, chunkSize: CHUNK_SIZE };
  });

  app.register(async (scope) => {
    // Raw body for chunk uploads; streamed straight to disk.
    scope.addContentTypeParser('application/octet-stream', (_req, payload, done) => done(null, payload));

    scope.put('/api/uploads/:uid', async (req) => {
      const u = await loadUpload(ctx, req);
      if (u.status !== 'open') throw new HttpError(409, `Upload is ${u.status}`, 'conflict');
      const offset = Number((req.query as { offset?: string }).offset);
      if (!Number.isInteger(offset) || offset < 0) throw new HttpError(400, 'offset query parameter required', 'validation');
      if (active.has(u.id)) throw new HttpError(409, 'Another chunk for this upload is in progress', 'conflict');
      active.add(u.id);
      const file = partPath(ctx, u.id);
      try {
        const have = await received(file);
        // The file on disk is the source of truth; a mismatched offset tells the client where to resume.
        if (offset !== have) throw new HttpError(409, `Expected offset ${have}`, 'offset_mismatch');
        let bytes = 0;
        let over = false;
        const body = req.body as Readable;
        // Over-limit bytes are dropped but the body is still drained, so the client gets a clean 413
        // (erroring the stream would hang or reset the connection). Grossly oversized bodies are cut off.
        const limit = new Transform({
          transform(chunk: Buffer, _e, cb) {
            bytes += chunk.length;
            if (bytes > MAX_CHUNK * 4) body.destroy();
            if (over || bytes > MAX_CHUNK || offset + bytes > u.size) {
              over = true;
              return cb();
            }
            cb(null, chunk);
          },
        });
        try {
          await pipeline(body, limit, fs.createWriteStream(file, { flags: 'a' }));
        } catch {
          await fsp.truncate(file, offset); // drop a partial chunk so the offset stays consistent
          throw new HttpError(400, 'Chunk transfer interrupted', 'interrupted');
        }
        if (over) {
          await fsp.truncate(file, offset);
          throw new HttpError(413, 'Chunk too large or past declared size', 'too_large');
        }
        await ctx.db.query('UPDATE uploads SET updated_at=now() WHERE id=$1', [u.id]);
        return { received: offset + bytes };
      } finally {
        active.delete(u.id);
      }
    });
  });

  app.post('/api/uploads/:uid/complete', async (req, reply) => {
    const u = await loadUpload(ctx, req);
    if (u.status !== 'open') throw new HttpError(409, `Upload is ${u.status}`, 'conflict');
    if (active.has(u.id)) throw new HttpError(409, 'A chunk is still in progress', 'conflict');
    const file = partPath(ctx, u.id);
    const have = await received(file);
    if (have !== u.size) throw new HttpError(409, `Received ${have} of ${u.size} bytes`, 'incomplete');
    active.add(u.id);
    try {
      const result = await ingestFile(ctx, u.project_id, u.user_id, file, u.name, u.size, await sha256File(file), u.role as AssetRole | null);
      const assetId = (result as { id?: string }).id ?? null;
      await ctx.db.query(`UPDATE uploads SET status=$2, asset_id=$3, updated_at=now() WHERE id=$1`, [u.id, assetId ? 'completed' : 'aborted', assetId]);
      return reply.status(assetId ? 201 : 400).send({ result });
    } catch (e) {
      await ctx.db.query(`UPDATE uploads SET status='aborted', updated_at=now() WHERE id=$1`, [u.id]);
      return reply.status(e instanceof HttpError ? e.status : 400).send({ result: { name: u.name, error: uploadError(req, e) } });
    } finally {
      active.delete(u.id);
      await fsp.rm(file, { force: true });
    }
  });

  app.delete('/api/uploads/:uid', async (req) => {
    const u = await loadUpload(ctx, req);
    if (u.status === 'open') await ctx.db.query(`UPDATE uploads SET status='aborted', updated_at=now() WHERE id=$1`, [u.id]);
    if (!active.has(u.id)) await fsp.rm(partPath(ctx, u.id), { force: true });
    return { ok: true };
  });
}
