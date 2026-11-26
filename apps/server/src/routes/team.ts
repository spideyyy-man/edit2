import crypto from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { audit, HttpError, parse, requireUser, uuidParam, type Ctx } from '../http';

// Workspace members and invitations. Invites are single-use links bound to the invited email address,
// valid for 7 days; tokens are stored hashed. No email is sent: the owner copies the link.

const INVITE_DAYS = 7;
const hash = (t: string) => crypto.createHash('sha256').update(t).digest('hex');

async function membership(ctx: Ctx, req: FastifyRequest, need: 'member' | 'owner') {
  const user = requireUser(req);
  const wid = uuidParam((req.params as { wid: string }).wid, 'workspace');
  const [m] = await ctx.db.query<{ role: string }>('SELECT role FROM workspace_members WHERE workspace_id=$1 AND user_id=$2', [wid, user.id]);
  if (!m) throw new HttpError(404, 'Workspace not found', 'not_found');
  if (need === 'owner' && m.role !== 'owner') throw new HttpError(403, 'Only the workspace owner can do this', 'forbidden');
  return { user, wid, role: m.role };
}

export function registerTeamRoutes(app: FastifyInstance, ctx: Ctx) {
  app.get('/api/workspaces', async (req) => {
    const user = requireUser(req);
    return ctx.db.query(
      `SELECT w.id, w.name, m.role, u.email AS owner_email, (w.owner_id = $1) AS own,
              (SELECT count(*)::int FROM workspace_members x WHERE x.workspace_id = w.id) AS member_count
         FROM workspace_members m JOIN workspaces w ON w.id = m.workspace_id JOIN users u ON u.id = w.owner_id
        WHERE m.user_id = $1 ORDER BY (w.owner_id = $1) DESC, w.created_at`, [user.id]);
  });

  app.get('/api/workspaces/:wid/members', async (req) => {
    const { wid, role } = await membership(ctx, req, 'member');
    const members = await ctx.db.query(
      `SELECT u.id, u.email, m.role FROM workspace_members m JOIN users u ON u.id = m.user_id WHERE m.workspace_id=$1
        ORDER BY (m.role='owner') DESC, u.email`, [wid]);
    const invites = role === 'owner'
      ? await ctx.db.query(
        `SELECT id, email, role, created_at, expires_at FROM workspace_invites
          WHERE workspace_id=$1 AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > now() ORDER BY created_at DESC`, [wid])
      : [];
    return { members, invites, role };
  });

  app.post('/api/workspaces/:wid/invites', { config: { rateLimit: { max: 30, timeWindow: '1 hour' } } }, async (req) => {
    const { wid, user } = await membership(ctx, req, 'owner');
    const b = parse(z.object({ email: z.string().trim().toLowerCase().email().max(254), role: z.enum(['editor', 'viewer']) }), req.body);
    const [already] = await ctx.db.query('SELECT 1 FROM workspace_members m JOIN users u ON u.id=m.user_id WHERE m.workspace_id=$1 AND u.email=$2', [wid, b.email]);
    if (already) throw new HttpError(409, 'That person is already a member', 'conflict');
    // A new invite to the same address replaces any pending one.
    await ctx.db.query(`UPDATE workspace_invites SET revoked_at=now() WHERE workspace_id=$1 AND email=$2 AND accepted_at IS NULL AND revoked_at IS NULL`, [wid, b.email]);
    const token = crypto.randomBytes(32).toString('base64url');
    const [inv] = await ctx.db.query<{ id: string; expires_at: Date }>(
      `INSERT INTO workspace_invites(workspace_id, email, role, token_hash, created_by, expires_at)
       VALUES ($1,$2,$3,$4,$5, now() + ($6 || ' days')::interval) RETURNING id, expires_at`,
      [wid, b.email, b.role, hash(token), user.id, String(INVITE_DAYS)]);
    await audit(ctx, user.id, null, 'workspace.invite', { workspaceId: wid, role: b.role });
    // The token is returned once; only its hash is stored.
    return { id: inv!.id, email: b.email, role: b.role, expiresAt: inv!.expires_at, path: `/invite/${token}` };
  });

  app.delete('/api/workspaces/:wid/invites/:iid', async (req) => {
    const { wid, user } = await membership(ctx, req, 'owner');
    const iid = uuidParam((req.params as { iid: string }).iid, 'invite');
    const rows = await ctx.db.query(`UPDATE workspace_invites SET revoked_at=now() WHERE id=$1 AND workspace_id=$2 AND accepted_at IS NULL RETURNING id`, [iid, wid]);
    if (!rows.length) throw new HttpError(404, 'Invite not found', 'not_found');
    await audit(ctx, user.id, null, 'workspace.invite_revoke', { workspaceId: wid });
    return { ok: true };
  });

  app.patch('/api/workspaces/:wid/members/:uid', async (req) => {
    const { wid, user } = await membership(ctx, req, 'owner');
    const uid = uuidParam((req.params as { uid: string }).uid, 'member');
    const { role } = parse(z.object({ role: z.enum(['editor', 'viewer']) }), req.body);
    const rows = await ctx.db.query(`UPDATE workspace_members SET role=$3 WHERE workspace_id=$1 AND user_id=$2 AND role <> 'owner' RETURNING user_id`, [wid, uid, role]);
    if (!rows.length) throw new HttpError(404, 'Member not found (the owner role cannot be changed)', 'not_found');
    await audit(ctx, user.id, null, 'workspace.role_change', { workspaceId: wid, memberId: uid, role });
    return { ok: true };
  });

  // Owner removes a member, or a member leaves. The owner can never be removed.
  app.delete('/api/workspaces/:wid/members/:uid', async (req) => {
    const { wid, user, role } = await membership(ctx, req, 'member');
    const uid = uuidParam((req.params as { uid: string }).uid, 'member');
    if (uid !== user.id && role !== 'owner') throw new HttpError(403, 'Only the owner can remove other members', 'forbidden');
    const rows = await ctx.db.query(`DELETE FROM workspace_members WHERE workspace_id=$1 AND user_id=$2 AND role <> 'owner' RETURNING user_id`, [wid, uid]);
    if (!rows.length) throw new HttpError(409, 'The workspace owner cannot be removed', 'conflict');
    await audit(ctx, user.id, null, uid === user.id ? 'workspace.leave' : 'workspace.remove_member', { workspaceId: wid, memberId: uid });
    return { ok: true };
  });

  // ----- invite acceptance (signed-in user) -----

  async function findInvite(token: unknown) {
    if (typeof token !== 'string' || token.length < 20 || token.length > 100) throw new HttpError(404, 'Invite not found', 'not_found');
    const [inv] = await ctx.db.query<{ id: string; workspace_id: string; email: string; role: string; workspace: string; inviter: string; accepted_at: Date | null; revoked_at: Date | null; expired: boolean }>(
      `SELECT i.id, i.workspace_id, i.email, i.role, w.name AS workspace, u.email AS inviter, i.accepted_at, i.revoked_at, i.expires_at < now() AS expired
         FROM workspace_invites i JOIN workspaces w ON w.id=i.workspace_id LEFT JOIN users u ON u.id=i.created_by WHERE i.token_hash=$1`, [hash(token)]);
    if (!inv) throw new HttpError(404, 'Invite not found', 'not_found');
    return inv;
  }

  app.get('/api/invites/:token', async (req) => {
    const user = requireUser(req);
    const inv = await findInvite((req.params as { token: string }).token);
    const state = inv.revoked_at ? 'revoked' : inv.accepted_at ? 'accepted' : inv.expired ? 'expired' : inv.email !== user.email ? 'wrong_account' : 'valid';
    return { workspace: inv.workspace, inviter: inv.inviter, role: inv.role, email: inv.email, state };
  });

  app.post('/api/invites/:token/accept', { config: { rateLimit: { max: 20, timeWindow: '1 hour' } } }, async (req) => {
    const user = requireUser(req);
    const inv = await findInvite((req.params as { token: string }).token);
    if (inv.revoked_at || inv.accepted_at || inv.expired) throw new HttpError(410, 'This invite is no longer valid', 'gone');
    if (inv.email !== user.email) throw new HttpError(403, `This invite is for ${inv.email}. Sign in with that account.`, 'wrong_account');
    await ctx.db.tx(async (t) => {
      // Re-check inside the transaction so a link can't be used twice concurrently.
      const claimed = await t.query(`UPDATE workspace_invites SET accepted_at=now(), accepted_by=$2 WHERE id=$1 AND accepted_at IS NULL AND revoked_at IS NULL RETURNING id`, [inv.id, user.id]);
      if (!claimed.length) throw new HttpError(410, 'This invite is no longer valid', 'gone');
      await t.query(`INSERT INTO workspace_members(workspace_id, user_id, role) VALUES ($1,$2,$3) ON CONFLICT (workspace_id, user_id) DO NOTHING`, [inv.workspace_id, user.id, inv.role]);
    });
    await audit(ctx, user.id, null, 'workspace.invite_accept', { workspaceId: inv.workspace_id });
    return { workspaceId: inv.workspace_id, workspace: inv.workspace, role: inv.role };
  });
}
