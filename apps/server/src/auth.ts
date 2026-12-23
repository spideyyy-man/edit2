import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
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
/** Failed sign-ins to one account within LOCKOUT_MIN minutes before it refuses more, whatever address they come from. */
const LOCKOUT_FAILS = 10, LOCKOUT_MIN = 15;

/** Where the one-time code for the first (administrator) account lives while the instance has no accounts. */
export const setupCodeFile = (dataDir: string) => path.join(dataDir, 'setup-code.txt');

/**
 * Before anyone has an account, whoever registers first becomes the administrator, so that first registration needs a
 * one-time code the server writes to its data folder (the launcher opens the browser with it). Returns the code, or
 * null once an account exists or the instance does not ask for one.
 */
export async function ensureSetupCode(ctx: Ctx): Promise<string | null> {
  if (!ctx.cfg.firstAdminCode) return null;
  const file = setupCodeFile(ctx.cfg.dataDir);
  const [any] = await ctx.db.query('SELECT 1 FROM users LIMIT 1');
  if (any) { fs.rmSync(file, { force: true }); return null; }
  if (!fs.existsSync(file)) {
    fs.mkdirSync(ctx.cfg.dataDir, { recursive: true });
    fs.writeFileSync(file, crypto.randomBytes(18).toString('base64url'), { mode: 0o600 });
  }
  return fs.readFileSync(file, 'utf8').trim();
}

/** Written by `node scripts/launch.mjs reset-password <email>`; it holds the hash of the code, never the code. */
export const resetCodeFile = (dataDir: string) => path.join(dataDir, 'reset-code.json');
const RESET_MINUTES = 30, RESET_TRIES = 5;

/**
 * Whether this email and code match the reset the owner asked for on the server itself. A match uses the code up, and so
 * do too many wrong tries. All in one go, without waiting, so two requests at once cannot both use it or skip the count.
 */
export function takeResetCode(dataDir: string, email: string, code: string): boolean {
  const file = resetCodeFile(dataDir);
  let r: { email: string; hash: string; createdAt: number; tries?: number };
  try { r = JSON.parse(fs.readFileSync(file, 'utf8')) ?? {}; } catch { return false; } // nobody asked for a reset
  const age = Date.now() - r.createdAt;
  const usable = typeof r.email === 'string' && /^[0-9a-f]{64}$/.test(r.hash) && age >= 0 && age < RESET_MINUTES * 60_000;
  const right = usable && crypto.timingSafeEqual(Buffer.from(tokenHash(code)), Buffer.from(r.hash)) && email === r.email;
  const tries = (r.tries ?? 0) + 1;
  if (!usable || right || tries >= RESET_TRIES) fs.rmSync(file, { force: true });
  else fs.writeFileSync(file, JSON.stringify({ ...r, tries }), { mode: 0o600 });
  return right;
}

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
    const given = (req.body as { setupCode?: unknown }).setupCode;
    const code = await ensureSetupCode(ctx);
    if (code !== null) {
      const ok = typeof given === 'string' && given.length === code.length && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(code));
      if (!ok) throw new HttpError(403, `The first account administers EDIT2, so it needs the setup code. Start EDIT2 with START_EDIT2.bat, or open this page with ?setup=<code> using the code in ${path.basename(setupCodeFile(ctx.cfg.dataDir))} in the server's data folder.`, 'setup_code');
    } else if (ctx.cfg.registration === 'invite') {
      const [invited] = await ctx.db.query(
        'SELECT 1 FROM workspace_invites WHERE email=$1 AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > now() LIMIT 1', [email]);
      if (!invited) throw new HttpError(403, 'Accounts on this EDIT2 are by invitation. Ask a workspace owner to invite this email address.', 'invite_only');
    }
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
    if (code !== null) fs.rmSync(setupCodeFile(ctx.cfg.dataDir), { force: true }); // used once
    reply.setCookie(COOKIE, await startSession(user.id, req.headers['user-agent']), { ...cookieOpts, maxAge: ctx.cfg.sessionDays * 86400 });
    return { id: user.id, email };
  });

  app.post('/api/auth/login', authLimit, async (req, reply) => {
    const body = req.body as { email?: unknown; password?: unknown } | undefined;
    const email = typeof body?.email === 'string' ? body.email.trim().toLowerCase() : '';
    const password = typeof body?.password === 'string' ? body.password : '';
    const [u] = await ctx.db.query<{ id: string; password_hash: string }>('SELECT id, password_hash FROM users WHERE email = $1', [email]);
    if (u) {
      const [{ n }] = await ctx.db.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM audit_log WHERE user_id=$1 AND action='auth.login_failed' AND at > now() - ($2 || ' minutes')::interval
            AND at > coalesce((SELECT max(at) FROM audit_log WHERE user_id=$1 AND action='auth.password_reset'), '-infinity')`, [u.id, String(LOCKOUT_MIN)]) as [{ n: number }];
      if (n >= LOCKOUT_FAILS) throw new HttpError(429, `Too many failed sign-ins to this account. Try again in ${LOCKOUT_MIN} minutes.`, 'locked');
    }
    const ok = await verifyPassword(password, u?.password_hash ?? (await DUMMY_HASH));
    if (!u || !ok) {
      await audit(ctx, u?.id ?? null, null, 'auth.login_failed');
      throw new HttpError(401, 'Incorrect email or password', 'unauthorized');
    }
    await audit(ctx, u.id, null, 'auth.login');
    reply.setCookie(COOKIE, await startSession(u.id, req.headers['user-agent']), { ...cookieOpts, maxAge: ctx.cfg.sessionDays * 86400 });
    return { id: u.id, email };
  });

  // A forgotten password: the code comes from the computer EDIT2 runs on. Every failure gives the same answer.
  app.post('/api/auth/reset', authLimit, async (req) => {
    const b = parse(CredentialsSchema.extend({ code: z.string().trim().min(1).max(200) }), req.body);
    const [u] = takeResetCode(ctx.cfg.dataDir, b.email, b.code)
      ? await ctx.db.query<{ id: string }>('SELECT id FROM users WHERE email=$1', [b.email]) : [];
    if (!u) throw new HttpError(400, 'That email and code do not work together, or the code has expired. Make a new code on the computer EDIT2 runs on.', 'reset_code');
    const hash = await hashPassword(b.password);
    await ctx.db.tx(async (t) => {
      await t.query('UPDATE users SET password_hash=$2 WHERE id=$1', [u.id, hash]);
      await t.query('DELETE FROM sessions WHERE user_id=$1', [u.id]);
    });
    await audit(ctx, u.id, null, 'auth.password_reset');
    return { ok: true };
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
