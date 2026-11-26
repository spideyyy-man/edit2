import crypto from 'node:crypto';
import { promisify } from 'node:util';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { CredentialsSchema } from '@cutroom/shared';
import { audit, HttpError, parse, requireUser, type Ctx } from './http';

const scrypt = promisify(crypto.scrypt) as (pw: string, salt: Buffer, len: number, opts: crypto.ScryptOptions) => Promise<Buffer>;
const SCRYPT = { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
export const COOKIE = 'sid';

export async function hashPassword(pw: string): Promise<string> {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(pw, salt, 32, SCRYPT);
  return `scrypt$${SCRYPT.N}$${salt.toString('base64')}$${key.toString('base64')}`;
}

export async function verifyPassword(pw: string, stored: string): Promise<boolean> {
  const [alg, n, salt, key] = stored.split('$');
  if (alg !== 'scrypt' || !n || !salt || !key) return false;
  const expected = Buffer.from(key, 'base64');
  const got = await scrypt(pw, Buffer.from(salt, 'base64'), expected.length, { ...SCRYPT, N: Number(n) });
  return crypto.timingSafeEqual(got, expected);
}

const tokenHash = (t: string) => crypto.createHash('sha256').update(t).digest('hex');
// Equalises login timing for unknown emails.
const DUMMY_HASH = hashPassword('timing-equaliser-password');

export function registerAuth(app: FastifyInstance, ctx: Ctx) {
  const cookieOpts = { httpOnly: true, sameSite: 'lax' as const, secure: ctx.cfg.cookieSecure, path: '/' };

  app.decorateRequest('user', null);
  app.addHook('onRequest', async (req) => {
    const token = req.cookies[COOKIE];
    if (!token) return;
    const [row] = await ctx.db.query<{ id: string; email: string }>(
      `SELECT u.id, u.email FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id = $1 AND s.expires_at > now()`,
      [tokenHash(token)],
    );
    req.user = row ?? null;
  });

  // CSRF: state-changing API requests must carry a custom header (forces a CORS preflight cross-site, and we
  // allow no cross-origin requests) and, when present, a same-origin Origin header.
  app.addHook('onRequest', async (req) => {
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method) || !req.url.startsWith('/api/')) return;
    if (req.headers['x-requested-with'] !== 'cutroom') throw new HttpError(403, 'Missing CSRF header', 'csrf');
    const origin = req.headers.origin;
    if (origin && new URL(origin).host !== req.headers.host) throw new HttpError(403, 'Cross-origin request rejected', 'csrf');
  });

  async function startSession(userId: string, ua: string | undefined) {
    const token = crypto.randomBytes(32).toString('base64url');
    await ctx.db.query(`INSERT INTO sessions(id, user_id, expires_at, user_agent) VALUES ($1,$2, now() + ($3 || ' days')::interval, $4)`, [
      tokenHash(token), userId, String(ctx.cfg.sessionDays), (ua ?? '').slice(0, 300),
    ]);
    return token;
  }

  const authLimit = { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } };

  app.post('/api/auth/register', authLimit, async (req, reply) => {
    const { email, password } = parse(CredentialsSchema, req.body);
    const hash = await hashPassword(password);
    const user = await ctx.db.tx(async (t) => {
      const [exists] = await t.query('SELECT 1 FROM users WHERE email = $1', [email]);
      if (exists) throw new HttpError(409, 'An account with this email already exists', 'conflict');
      // The first account on an instance administers it (settings page).
      const [u] = await t.query<{ id: string }>(
        'INSERT INTO users(email, password_hash, is_admin) VALUES ($1,$2, NOT EXISTS (SELECT 1 FROM users WHERE is_admin)) RETURNING id', [email, hash]);
      const [ws] = await t.query<{ id: string }>(`INSERT INTO workspaces(name, owner_id) VALUES ('Personal', $1) RETURNING id`, [u!.id]);
      await t.query(`INSERT INTO workspace_members(workspace_id, user_id, role) VALUES ($1,$2,'owner')`, [ws!.id, u!.id]);
      return u!;
    });
    await audit(ctx, user.id, null, 'auth.register');
    reply.setCookie(COOKIE, await startSession(user.id, req.headers['user-agent']), { ...cookieOpts, maxAge: ctx.cfg.sessionDays * 86400 });
    return { id: user.id, email };
  });

  app.post('/api/auth/login', authLimit, async (req, reply) => {
    const body = req.body as { email?: unknown; password?: unknown } | undefined;
    const email = typeof body?.email === 'string' ? body.email.trim().toLowerCase() : '';
    const password = typeof body?.password === 'string' ? body.password : '';
    const [u] = await ctx.db.query<{ id: string; password_hash: string }>('SELECT id, password_hash FROM users WHERE email = $1', [email]);
    const ok = await verifyPassword(password, u?.password_hash ?? (await DUMMY_HASH));
    if (!u || !ok) {
      await audit(ctx, u?.id ?? null, null, 'auth.login_failed');
      throw new HttpError(401, 'Incorrect email or password', 'unauthorized');
    }
    await audit(ctx, u.id, null, 'auth.login');
    reply.setCookie(COOKIE, await startSession(u.id, req.headers['user-agent']), { ...cookieOpts, maxAge: ctx.cfg.sessionDays * 86400 });
    return { id: u.id, email };
  });

  app.post('/api/auth/logout', async (req, reply) => {
    const token = req.cookies[COOKIE];
    if (token) await ctx.db.query('DELETE FROM sessions WHERE id = $1', [tokenHash(token)]);
    reply.clearCookie(COOKIE, cookieOpts);
    return { ok: true };
  });

  app.get('/api/auth/me', async (req) => {
    const user = requireUser(req);
    const [u] = await ctx.db.query<{ is_admin: boolean }>('SELECT is_admin FROM users WHERE id=$1', [user.id]);
    return { ...user, isAdmin: !!u?.is_admin, brand: ctx.cfg.brandName };
  });

  // Changing the password signs out every other session.
  app.post('/api/auth/password', authLimit, async (req) => {
    const user = requireUser(req);
    const b = parse(z.object({ current: z.string().min(1).max(200), next: CredentialsSchema.shape.password }), req.body);
    const [u] = await ctx.db.query<{ password_hash: string }>('SELECT password_hash FROM users WHERE id=$1', [user.id]);
    if (!u || !(await verifyPassword(b.current, u.password_hash))) throw new HttpError(400, 'Current password is incorrect', 'validation');
    await ctx.db.query('UPDATE users SET password_hash=$2 WHERE id=$1', [user.id, await hashPassword(b.next)]);
    await ctx.db.query('DELETE FROM sessions WHERE user_id=$1 AND id <> $2', [user.id, tokenHash(req.cookies[COOKIE] ?? '')]);
    await audit(ctx, user.id, null, 'auth.password_change');
    return { ok: true };
  });

  app.post('/api/auth/logout-others', async (req) => {
    const user = requireUser(req);
    const rows = await ctx.db.query('DELETE FROM sessions WHERE user_id=$1 AND id <> $2 RETURNING id', [user.id, tokenHash(req.cookies[COOKIE] ?? '')]);
    await audit(ctx, user.id, null, 'auth.logout_others', { count: rows.length });
    return { signedOut: rows.length };
  });
}

export async function purgeExpiredSessions(ctx: Ctx) {
  await ctx.db.query('DELETE FROM sessions WHERE expires_at < now()');
}
