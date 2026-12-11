import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { z } from 'zod';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { CreateClientSchema, UpdateClientSchema } from '@cutroom/shared';
import { audit, HttpError, parse, requireUser, uuidParam, type Ctx } from '../http';
import { bundledFonts } from '../ai/production/brand';

// Clients: a workspace's brand profiles (spec 2026-12-10 §3c). Members read; editors and the owner write; only the
// owner deletes. A client of another workspace is a 404 everywhere, like a foreign project.

const LOGO_MAX_BYTES = 2 * 1024 * 1024;
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff]);

interface ClientRow {
  id: string; workspace_id: string; name: string; tone: string; colors: string[]; fonts: string[]; references: string; notes: string;
  liked: string[]; disliked: string[]; logo_path: string | null; archived_at: Date | null; created_at: Date; updated_at: Date; role: string;
}

/** What a client looks like on the wire: the stored logo path stays on the server. */
const view = ({ logo_path, ...c }: ClientRow) => ({ ...c, has_logo: !!logo_path });

/** The workspace new clients and productions go into: the user's own where they can write, else the oldest they can. */
export async function writableWorkspace(ctx: Ctx, userId: string, workspaceId?: string): Promise<string> {
  const [ws] = await ctx.db.query<{ workspace_id: string }>(
    `SELECT m.workspace_id FROM workspace_members m JOIN workspaces w ON w.id=m.workspace_id
      WHERE m.user_id=$1 AND m.role IN ('owner','editor') AND ($2::uuid IS NULL OR m.workspace_id=$2)
      ORDER BY (w.owner_id=$1) DESC, w.created_at LIMIT 1`, [userId, workspaceId ?? null]);
  if (!ws) throw new HttpError(403, 'No writable workspace', 'forbidden');
  return ws.workspace_id;
}

/** The workspace a client lives in, if the user can write there; else 404 like an unknown client. */
export async function clientWorkspace(ctx: Ctx, clientId: string, userId: string): Promise<string> {
  const [c] = await ctx.db.query<{ workspace_id: string }>(
    `SELECT c.workspace_id FROM clients c JOIN workspace_members m ON m.workspace_id=c.workspace_id AND m.user_id=$2 AND m.role IN ('owner','editor') WHERE c.id=$1`, [clientId, userId]);
  if (!c) throw new HttpError(404, 'Client not found', 'not_found');
  return c.workspace_id;
}

/** A client the person may use for a production in `workspaceId`: 404 if it is another workspace's, 409 if archived. */
export async function requireUsableClient(ctx: Ctx, clientId: string, workspaceId: string): Promise<void> {
  const [c] = await ctx.db.query<{ archived_at: Date | null }>('SELECT archived_at FROM clients WHERE id=$1 AND workspace_id=$2', [clientId, workspaceId]);
  if (!c) throw new HttpError(404, 'Client not found', 'not_found');
  if (c.archived_at) throw new HttpError(409, 'That client is archived. Unarchive it first.', 'conflict');
}

/** Loads a client of a workspace the user belongs to (else 404). write: not a viewer; owner: workspace owner only. */
async function requireClient(ctx: Ctx, req: FastifyRequest, id: unknown, need: 'read' | 'write' | 'owner'): Promise<ClientRow> {
  const user = requireUser(req);
  const [c] = await ctx.db.query<ClientRow>(
    `SELECT c.*, m.role FROM clients c JOIN workspace_members m ON m.workspace_id=c.workspace_id AND m.user_id=$2 WHERE c.id=$1`, [uuidParam(id, 'client'), user.id]);
  if (!c) throw new HttpError(404, 'Client not found', 'not_found');
  if (need !== 'read' && c.role === 'viewer') throw new HttpError(403, 'Read-only access', 'forbidden');
  if (need === 'owner' && c.role !== 'owner') throw new HttpError(403, 'Only the workspace owner can delete a client', 'forbidden');
  return c;
}

/** Only bundled families, stored under their canonical spelling. */
function checkFonts(fonts: string[]): string[] {
  const known = new Map(bundledFonts().map((f) => [f.toLowerCase(), f]));
  const bad = fonts.filter((f) => !known.has(f.toLowerCase()));
  if (bad.length) throw new HttpError(400, `fonts: not a bundled family: ${bad.join(', ')}`, 'validation');
  return [...new Set(fonts.map((f) => known.get(f.toLowerCase())!))];
}

// Input name -> column. "references" is a reserved word in SQL, so it is quoted.
const COLUMNS = { name: 'name', tone: 'tone', colors: 'colors', fonts: 'fonts', references: '"references"', notes: 'notes', liked: 'liked', disliked: 'disliked' } as const;

export function registerClientRoutes(app: FastifyInstance, ctx: Ctx) {
  const one = async (id: string, userId: string) =>
    (await ctx.db.query<ClientRow>(`SELECT c.*, m.role FROM clients c JOIN workspace_members m ON m.workspace_id=c.workspace_id AND m.user_id=$2 WHERE c.id=$1`, [id, userId]))[0]!;

  // The bundled font families a client may pick.
  app.get('/api/clients/fonts', async (req) => {
    requireUser(req);
    return { fonts: bundledFonts() };
  });

  app.get('/api/clients', async (req) => {
    const user = requireUser(req);
    const all = (req.query as { archived?: string }).archived === '1';
    const rows = await ctx.db.query<ClientRow>(
      `SELECT c.*, m.role FROM clients c JOIN workspace_members m ON m.workspace_id=c.workspace_id AND m.user_id=$1
        WHERE ($2::boolean OR c.archived_at IS NULL) ORDER BY lower(c.name), c.created_at`, [user.id, all]);
    return rows.map(view);
  });

  app.get('/api/clients/:id', async (req) => view(await requireClient(ctx, req, (req.params as { id: string }).id, 'read')));

  app.post('/api/clients', async (req) => {
    const user = requireUser(req);
    const b = parse(CreateClientSchema, req.body);
    if (b.fonts) b.fonts = checkFonts(b.fonts);
    const { workspaceId: want } = parse(z.object({ workspaceId: z.string().uuid().optional() }).passthrough(), req.body);
    const workspaceId = await writableWorkspace(ctx, user.id, want);
    const [c] = await ctx.db.query<{ id: string }>(
      `INSERT INTO clients(workspace_id, name, tone, colors, fonts, "references", notes, liked, disliked) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
      [workspaceId, b.name, b.tone ?? '', b.colors ?? [], b.fonts ?? [], b.references ?? '', b.notes ?? '', b.liked ?? [], b.disliked ?? []]);
    await audit(ctx, user.id, null, 'client.create', { clientId: c!.id, workspaceId });
    return view(await one(c!.id, user.id));
  });

  app.patch('/api/clients/:id', async (req) => {
    const c = await requireClient(ctx, req, (req.params as { id: string }).id, 'write');
    const b = parse(UpdateClientSchema, req.body);
    if (b.fonts) b.fonts = checkFonts(b.fonts);
    const keys = (Object.keys(COLUMNS) as (keyof typeof COLUMNS)[]).filter((k) => b[k] !== undefined);
    if (keys.length)
      await ctx.db.query(`UPDATE clients SET ${keys.map((k, i) => `${COLUMNS[k]}=$${i + 2}`).join(', ')}, updated_at=now() WHERE id=$1`, [c.id, ...keys.map((k) => b[k])]);
    await audit(ctx, req.user!.id, null, 'client.update', { clientId: c.id, fields: keys });
    return view(await one(c.id, req.user!.id));
  });

  for (const [action, archived] of [['archive', true], ['unarchive', false]] as const)
    app.post(`/api/clients/:id/${action}`, async (req) => {
      const c = await requireClient(ctx, req, (req.params as { id: string }).id, 'write');
      await ctx.db.query(`UPDATE clients SET archived_at=${archived ? 'coalesce(archived_at, now())' : 'NULL'}, updated_at=now() WHERE id=$1`, [c.id]);
      await audit(ctx, req.user!.id, null, `client.${action}`, { clientId: c.id });
      return view(await one(c.id, req.user!.id));
    });

  // Productions keep running without their client (client_id goes NULL).
  app.delete('/api/clients/:id', async (req) => {
    const c = await requireClient(ctx, req, (req.params as { id: string }).id, 'owner');
    await ctx.db.query('DELETE FROM clients WHERE id=$1', [c.id]);
    await ctx.storage.remove(`clients/${c.id}`);
    await audit(ctx, req.user!.id, null, 'client.delete', { clientId: c.id });
    return { ok: true };
  });

  // The logo: one PNG or JPEG, judged by its first bytes (never the filename or the declared type), stored under a server-made key.
  app.post('/api/clients/:id/logo', { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (req) => {
    const c = await requireClient(ctx, req, (req.params as { id: string }).id, 'write');
    if (!req.isMultipart()) throw new HttpError(415, 'Expected multipart/form-data', 'unsupported');
    const file = await req.file({ limits: { fileSize: LOGO_MAX_BYTES, files: 1 } });
    if (!file) throw new HttpError(400, 'Attach the logo as a file', 'validation');
    const bytes = await file.toBuffer();
    if (file.file.truncated) throw new HttpError(413, 'The logo must be 2 MB or smaller', 'too_large');
    const ext = bytes.subarray(0, 8).equals(PNG) ? 'png' : bytes.subarray(0, 3).equals(JPEG) ? 'jpg' : null;
    if (!ext) throw new HttpError(415, 'The logo must be a PNG or JPEG image', 'unsupported');
    const key = `clients/${c.id}/logo.${ext}`;
    await fsp.mkdir(ctx.cfg.tmpDir, { recursive: true });
    const tmp = path.join(ctx.cfg.tmpDir, `${crypto.randomUUID()}.logo`);
    try {
      await fsp.writeFile(tmp, bytes, { flag: 'wx' });
      await ctx.storage.putFile(key, tmp);
    } finally {
      await fsp.rm(tmp, { force: true });
    }
    // A logo of the other type is replaced, not kept beside the new one.
    if (c.logo_path && c.logo_path !== key) await ctx.storage.remove(c.logo_path).catch(() => {});
    await ctx.db.query('UPDATE clients SET logo_path=$2, updated_at=now() WHERE id=$1', [c.id, key]);
    await audit(ctx, req.user!.id, null, 'client.logo', { clientId: c.id });
    return view(await one(c.id, req.user!.id));
  });

  app.delete('/api/clients/:id/logo', async (req) => {
    const c = await requireClient(ctx, req, (req.params as { id: string }).id, 'write');
    if (c.logo_path) {
      await ctx.storage.remove(c.logo_path);
      await ctx.db.query('UPDATE clients SET logo_path=NULL, updated_at=now() WHERE id=$1', [c.id]);
    }
    await audit(ctx, req.user!.id, null, 'client.logo_remove', { clientId: c.id });
    return view(await one(c.id, req.user!.id));
  });

  app.get('/api/clients/:id/logo', async (req, reply) => {
    const c = await requireClient(ctx, req, (req.params as { id: string }).id, 'read');
    if (!c.logo_path) throw new HttpError(404, 'This client has no logo', 'not_found');
    const local = await ctx.storage.ensureLocal(c.logo_path);
    reply.header('Content-Type', c.logo_path.endsWith('.png') ? 'image/png' : 'image/jpeg').header('Cache-Control', 'private, max-age=60');
    return reply.send(fs.createReadStream(local));
  });
}
