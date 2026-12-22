import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { audit, HttpError, parse, requireUser, type Ctx } from '../http';
import { CloudTasks, setupFor } from '../claude/cloudTasks';
import { CONNECT_CLAUDE, type ClaudeConnections } from '../claude/connections';
import { providersFor, type Providers } from '../providers';
import { probeProvider } from '../settings';

export const HERE_ONLY = 'Signing in with a Claude account works only on the computer EDIT2 runs on for now. Use an API key here.';

const NEEDS_BUCKET = 'Rendering on your Claude needs a storage bucket. An administrator sets S3_BUCKET and its keys.';
const TaskSchema = z.object({
  url: z.string().trim().max(500).regex(/^https:\/\/api\.anthropic\.com\/v1\/claude_code\/routines\/trig_[A-Za-z0-9_-]+\/fire$/, "Paste the task's API trigger address from claude.ai"),
  // Printable characters only: a header that refuses the token would quote it in its error.
  token: z.string().trim().max(500).regex(/^sk-ant-oat01-[\x21-\x7e]+$/, "Paste the task's token, which starts with sk-ant-oat01-"),
});

/**
 * The request comes from this computer and names it, so the browser window a sign-in opens is in front of whoever asked.
 * Never behind a proxy: there every visitor arrives from this computer, and a forwarded address can be forged.
 */
function here(ctx: Ctx, req: FastifyRequest): boolean {
  const host = (req.headers.host ?? '').toLowerCase().replace(/:\d+$/, '');
  const forwarded = ['x-forwarded-for', 'forwarded', 'x-real-ip', 'x-forwarded-host'].some((h) => req.headers[h] !== undefined);
  return ctx.cfg.trustProxyHops === 0 && !forwarded && /^(127\.|::1$|::ffff:127\.)/.test(req.socket.remoteAddress ?? '')
    && ['localhost', '127.0.0.1', '[::1]'].includes(host);
}

/** "Your Claude" in Settings (design 2026-12-20, part 1): each person connects their own, and only their own. */
export function registerOwnClaudeRoutes(app: FastifyInstance, ctx: Ctx, providers: Providers, connections: ClaudeConnections) {
  const limit = { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } };
  const view = async (req: FastifyRequest) => {
    const user = requireUser(req);
    const row = await connections.row(user.id);
    const [u] = await ctx.db.query<{ is_admin: boolean }>('SELECT is_admin FROM users WHERE id=$1', [user.id]);
    return {
      kind: row?.kind ?? null, hint: row?.hint ?? null, usesComputer: !row && !!u?.is_admin && !!providers.claude,
      canSignInHere: here(ctx, req), signingIn: connections.signingIn(user.id),
      signInProblem: connections.signInProblem(user.id),
    };
  };

  // The card asks again every 2 seconds while a sign-in is open, so this one keeps the general limit.
  app.get('/api/me/claude', view);

  app.put('/api/me/claude/key', limit, async (req) => {
    const user = requireUser(req);
    const { apiKey } = parse(z.object({ apiKey: z.string().trim().min(8).max(500) }), req.body);
    const probe = await probeProvider('anthropic', ctx, apiKey);
    if (!probe.ok) throw new HttpError(400, probe.message, 'key_refused');
    await connections.saveKey(user.id, apiKey);
    await audit(ctx, user.id, null, 'claude.connect', { kind: 'key' });
    return view(req);
  });

  app.post('/api/me/claude/sign-in', limit, async (req, reply) => {
    const user = requireUser(req);
    if (!here(ctx, req)) throw new HttpError(409, HERE_ONLY, 'sign_in_here_only');
    const run = connections.signIn(user.id);
    if (!run) throw new HttpError(409, 'A sign-in is already open: finish it in the browser window, or wait for it to close.', 'signing_in');
    run.catch((e) => req.log.error({ err: (e as Error).message }, 'Claude sign-in failed'));
    await audit(ctx, user.id, null, 'claude.sign_in', {});
    return reply.status(202).send(await view(req));
  });

  app.post('/api/me/claude/check', limit, async (req) => {
    const { claude, connect } = await providersFor(providers, requireUser(req).id);
    if (!claude) throw new HttpError(409, connect ?? 'Claude Code is not available on this computer.', 'connect_claude');
    return claude.checkStatus({ probeTask: true });
  });

  app.delete('/api/me/claude', limit, async (req) => {
    const user = requireUser(req);
    // Its folder is in use until then: removing it would break the step that is running, or the sign-in.
    if (connections.signingIn(user.id)) throw new HttpError(409, 'A sign-in is open: finish it in the browser window, or wait for it to close.', 'signing_in');
    const [busy] = await ctx.db.query("SELECT 1 FROM jobs WHERE user_id=$1 AND status='running' AND type<>'render' LIMIT 1", [user.id]);
    if (busy) throw new HttpError(409, 'Your Claude is working on a step right now. Remove it when that step has finished.', 'claude_busy');
    await connections.remove(user.id);
    await audit(ctx, user.id, null, 'claude.disconnect', {});
    return view(req);
  });

  // The cloud task on the person's own claude.ai account (part 2).
  const tasks = new CloudTasks(ctx);
  const taskView = async (req: FastifyRequest) => {
    const user = requireUser(req);
    const connected = !!(await tasks.read(user.id));
    const setup = await setupFor(ctx.cfg);
    return { connected, hint: connected ? await tasks.hint(user.id) : null, setup, reason: setup ? '' : NEEDS_BUCKET };
  };

  app.get('/api/me/cloud-task', taskView);

  app.put('/api/me/cloud-task', limit, async (req) => {
    const user = requireUser(req);
    const { url, token } = parse(TaskSchema, req.body);
    if (!ctx.cfg.s3.bucket) throw new HttpError(409, NEEDS_BUCKET, 'needs_bucket');
    await tasks.save(user.id, url, token);
    await audit(ctx, user.id, null, 'claude.task_connect', {});
    return taskView(req);
  });

  app.delete('/api/me/cloud-task', limit, async (req) => {
    const user = requireUser(req);
    await tasks.remove(user.id);
    await audit(ctx, user.id, null, 'claude.task_disconnect', {});
    return taskView(req);
  });
}
