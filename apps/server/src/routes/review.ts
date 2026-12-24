import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { audit, HttpError, parse, requireUser, uuidParam, type Ctx } from '../http';
import { serveStored } from './assets';
import { requireProduction } from './production';

// Client review and delivery (spec 2026-12-10 §3c, M3c). The team makes a link to the finished film; the client opens it
// with no account, watches, and approves or asks for changes under their own name. That decision goes into the
// production's history for the team, who can send the comment to a stage as a change request: it never re-runs anything by itself.

const REVIEW_DAYS = 14;
const hash = (t: string) => crypto.createHash('sha256').update(t).digest('hex');
const notFound = () => new HttpError(404, 'This review link is not valid. It may have expired or been withdrawn.', 'not_found');
type Params = { pid: string; lid: string; token: string };

/** The film a review or delivery is about: the project's latest finished, full-quality export. */
async function finalExport(ctx: Ctx, projectId: string): Promise<string | null> {
  const [e] = await ctx.db.query<{ id: string }>(
    `SELECT id FROM exports WHERE project_id=$1 AND status='succeeded' AND storage_key IS NOT NULL
        AND coalesce((settings->>'preview')::boolean, false) = false ORDER BY created_at DESC LIMIT 1`, [projectId]);
  return e?.id ?? null;
}

const event = (ctx: Ctx, pid: string, message: string, level = 'info') =>
  ctx.db.query('INSERT INTO production_events(production_id, level, message) VALUES ($1,$2,$3)', [pid, level, message]);

interface LiveLink {
  id: string; production_id: string; project_id: string; expires_at: Date; decision: string | null; decided_by: string | null;
  decision_note: string | null; decided_at: Date | null; title: string; client: string | null; storage_key: string;
  probe: { duration?: number; width?: number; height?: number } | null;
}

/** A link by its token. Unknown, revoked and expired links, and those of a deleted project, all answer the same 404. */
async function liveLink(ctx: Ctx, token: string): Promise<LiveLink> {
  if (!/^[\w-]{20,100}$/.test(token)) throw notFound();
  const [l] = await ctx.db.query<LiveLink>(
    `SELECT l.id, l.production_id, p.project_id, l.expires_at, l.decision, l.decided_by, l.decision_note, l.decided_at,
            p.title, c.name AS client, e.storage_key, e.probe
       FROM review_links l JOIN productions p ON p.id=l.production_id JOIN exports e ON e.id=l.export_id
       JOIN projects pr ON pr.id=p.project_id AND pr.deleted_at IS NULL
       LEFT JOIN clients c ON c.id=p.client_id
      WHERE l.token_hash=$1 AND l.revoked_at IS NULL AND l.expires_at > now() AND e.storage_key IS NOT NULL`, [hash(token)]);
  if (!l) throw notFound();
  return l;
}

export function registerReviewRoutes(app: FastifyInstance, ctx: Ctx) {
  // ----- the team's side -----
  app.get('/api/productions/:pid/review', async (req) => {
    const p = await requireProduction(ctx, req, (req.params as Params).pid, 'read');
    const links = await ctx.db.query(
      `SELECT id, export_id, created_at, expires_at, revoked_at, decision, decided_by, decision_note, decided_at,
              revoked_at IS NULL AND expires_at > now() AS live
         FROM review_links WHERE production_id=$1 ORDER BY created_at DESC LIMIT 20`, [p.id]);
    const [row] = await ctx.db.query<{ delivered: object | null }>('SELECT delivered FROM productions WHERE id=$1', [p.id]);
    return { links, delivered: row?.delivered ?? null, finalExportId: await finalExport(ctx, p.project_id) };
  });

  app.post('/api/productions/:pid/review-links', { config: { rateLimit: { max: 20, timeWindow: '1 hour' } } }, async (req) => {
    const p = await requireProduction(ctx, req, (req.params as Params).pid, 'write');
    const exportId = await finalExport(ctx, p.project_id);
    if (!exportId) throw new HttpError(409, 'Export the film first: a review link shows the latest finished export.', 'no_export');
    const token = crypto.randomBytes(24).toString('base64url');
    const [l] = await ctx.db.query<{ id: string; expires_at: Date }>(
      `INSERT INTO review_links(production_id, export_id, token_hash, created_by, expires_at)
       VALUES ($1,$2,$3,$4, now() + ($5 || ' days')::interval) RETURNING id, expires_at`,
      [p.id, exportId, hash(token), requireUser(req).id, String(REVIEW_DAYS)]);
    await audit(ctx, requireUser(req).id, p.project_id, 'review.link_create', { productionId: p.id, linkId: l!.id });
    await event(ctx, p.id, `Review link made for the client (valid ${REVIEW_DAYS} days).`);
    return { id: l!.id, path: `/review/${token}`, expiresAt: l!.expires_at };
  });

  app.delete('/api/productions/:pid/review-links/:lid', async (req) => {
    const p = await requireProduction(ctx, req, (req.params as Params).pid, 'write');
    const lid = uuidParam((req.params as Params).lid, 'link');
    const rows = await ctx.db.query('UPDATE review_links SET revoked_at=now() WHERE id=$1 AND production_id=$2 AND revoked_at IS NULL RETURNING id', [lid, p.id]);
    if (!rows.length) throw new HttpError(404, 'Review link not found', 'not_found');
    await audit(ctx, requireUser(req).id, p.project_id, 'review.link_revoke', { productionId: p.id, linkId: lid });
    await event(ctx, p.id, 'Review link withdrawn.');
    return { ok: true };
  });

  app.post('/api/productions/:pid/delivered', async (req) => {
    const p = await requireProduction(ctx, req, (req.params as Params).pid, 'write');
    const b = parse(z.object({ to: z.string().trim().min(1).max(200), note: z.string().trim().max(1000).default('') }), req.body);
    const exportId = await finalExport(ctx, p.project_id);
    if (!exportId) throw new HttpError(409, 'There is no finished export to deliver yet.', 'no_export');
    const user = requireUser(req);
    const delivered = { exportId, to: b.to, note: b.note, at: new Date().toISOString(), by: user.email };
    await ctx.db.query('UPDATE productions SET delivered=$2, updated_at=now() WHERE id=$1', [p.id, JSON.stringify(delivered)]);
    await audit(ctx, user.id, p.project_id, 'production.delivered', { productionId: p.id, exportId });
    await event(ctx, p.id, `Delivered to ${b.to}.`);
    return { delivered };
  });

  // ----- the client's side: public, no account -----
  const publicLimit = { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } };

  app.get('/api/review/:token', publicLimit, async (req) => {
    const l = await liveLink(ctx, (req.params as Params).token);
    return {
      title: l.title, client: l.client, brand: ctx.cfg.brandName, expiresAt: l.expires_at,
      film: { duration: l.probe?.duration ?? null, width: l.probe?.width ?? null, height: l.probe?.height ?? null },
      decision: l.decision ? { decision: l.decision, by: l.decided_by, note: l.decision_note, at: l.decided_at } : null,
    };
  });

  app.get('/api/review/:token/film', publicLimit, async (req, reply) => {
    const l = await liveLink(ctx, (req.params as Params).token);
    reply.header('X-Content-Type-Options', 'nosniff');
    return serveStored(ctx, reply, l.storage_key, 'video/mp4');
  });

  app.post('/api/review/:token/decision', { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (req) => {
    const l = await liveLink(ctx, (req.params as Params).token);
    const b = parse(z.object({
      decision: z.enum(['approved', 'changes']),
      name: z.string().trim().min(1).max(100),
      comment: z.string().trim().max(2000).default(''),
    }).refine((x) => x.decision === 'approved' || x.comment.length > 0, { message: 'Say what should change', path: ['comment'] }), req.body);
    await ctx.db.query('UPDATE review_links SET decision=$2, decided_by=$3, decision_note=$4, decided_at=now() WHERE id=$1', [l.id, b.decision, b.name, b.comment]);
    await audit(ctx, null, l.project_id, 'review.decision', { productionId: l.production_id, linkId: l.id, decision: b.decision });
    await event(ctx, l.production_id, b.decision === 'approved'
      ? `${b.name} approved the film on the review link.${b.comment ? ` Note: "${b.comment}"` : ''}`
      : `${b.name} asked for changes on the review link: "${b.comment}"`, b.decision === 'approved' ? 'info' : 'warn');
    return { ok: true };
  });
}
