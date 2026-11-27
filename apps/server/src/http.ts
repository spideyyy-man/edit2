import type { FastifyReply, FastifyRequest } from 'fastify';
import type { z } from 'zod';
import type { Config } from './config';
import type { Db } from './db';
import type { Storage } from './storage';

export interface Ctx {
  cfg: Config;
  db: Db;
  storage: Storage;
}

export class HttpError extends Error {
  constructor(public status: number, message: string, public code = 'error') {
    super(message);
  }
}

export function parse<S extends z.ZodTypeAny>(schema: S, data: unknown): z.infer<S> {
  const r = schema.safeParse(data);
  if (!r.success) {
    const msg = r.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ');
    throw new HttpError(400, msg, 'validation');
  }
  return r.data;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function uuidParam(v: unknown, name = 'id'): string {
  if (typeof v !== 'string' || !UUID.test(v)) throw new HttpError(404, `Invalid ${name}`, 'not_found');
  return v;
}

export interface SessionUser {
  id: string;
  email: string;
}

declare module 'fastify' {
  interface FastifyRequest {
    user: SessionUser | null;
  }
}

export function requireUser(req: FastifyRequest): SessionUser {
  if (!req.user) throw new HttpError(401, 'Sign in required', 'unauthorized');
  return req.user;
}

export interface ProjectRow {
  id: string;
  workspace_id: string;
  name: string;
  settings: Record<string, unknown>;
  stage: string;
  role: 'owner' | 'editor' | 'viewer';
}

/**
 * Loads a project the user is a member of. Unknown and foreign projects both return 404 (no existence oracle).
 * `write` additionally rejects viewers.
 */
export async function requireProject(ctx: Ctx, req: FastifyRequest, projectId: unknown, mode: 'read' | 'write'): Promise<ProjectRow> {
  const user = requireUser(req);
  const id = uuidParam(projectId, 'project');
  const [row] = await ctx.db.query<ProjectRow>(
    `SELECT p.id, p.workspace_id, p.name, p.settings, p.stage, m.role
       FROM projects p JOIN workspace_members m ON m.workspace_id = p.workspace_id AND m.user_id = $2
      WHERE p.id = $1 AND p.deleted_at IS NULL`,
    [id, user.id],
  );
  if (!row) throw new HttpError(404, 'Project not found', 'not_found');
  if (mode === 'write' && row.role === 'viewer') throw new HttpError(403, 'Read-only access', 'forbidden');
  return row;
}

/** Resolves an asset and checks access through its project. */
export async function requireAsset(ctx: Ctx, req: FastifyRequest, assetId: unknown, mode: 'read' | 'write') {
  const id = uuidParam(assetId, 'asset');
  const [a] = await ctx.db.query<AssetRow>('SELECT * FROM assets WHERE id = $1 AND deleted_at IS NULL', [id]);
  if (!a) throw new HttpError(404, 'Asset not found', 'not_found');
  const project = await requireProject(ctx, req, a.project_id, mode);
  return { asset: a, project };
}

export interface AssetRow {
  id: string;
  project_id: string;
  kind: 'video' | 'audio' | 'image' | 'subtitle';
  role: string;
  /** True while `role` is still the upload-time filename guess (no person has set it). */
  role_auto?: boolean;
  name: string;
  original_name: string;
  storage_key: string;
  size: number;
  sha256: string;
  mime: string;
  status: 'processing' | 'ready' | 'failed';
  metadata: Record<string, any>;
  description: string;
  tags: string[];
  error: string | null;
  created_at: Date;
}

export async function audit(ctx: Ctx, userId: string | null, projectId: string | null, action: string, detail: object = {}) {
  await ctx.db.query('INSERT INTO audit_log(user_id, project_id, action, detail) VALUES ($1,$2,$3,$4)', [userId, projectId, action, JSON.stringify(detail)]);
}

export function sendError(reply: FastifyReply, e: unknown) {
  if (e instanceof HttpError) return reply.status(e.status).send({ error: e.message, code: e.code });
  throw e;
}
