import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Config } from './config';
import { audit, HttpError, parse, requireUser, type Ctx } from './http';
import { detectProviders, type Providers } from './providers';
import { run } from './media/ffmpeg';
import { cloudStatus, REPO_NAME } from './render/cloud';

// Instance settings editable in the UI by admins. Values override environment variables at runtime;
// API keys are encrypted at rest (AES-256-GCM) and never returned to the browser.

const SettingsSchema = z.object({
  brandName: z.string().trim().min(1).max(40),
  maxUploadMb: z.number().int().min(1).max(102_400),
  maxFilesPerUpload: z.number().int().min(1).max(200),
  maxAssetsPerProject: z.number().int().min(1).max(10_000),
  anthropicModel: z.string().trim().regex(/^[\w.:-]{3,100}$/, 'Invalid model id'),
  // Must point at a Python interpreter; the worker executes it for local transcription.
  whisperPython: z.string().trim().max(500).refine((p) => /(^|[\\/])python[\d.]*(\.exe)?$/i.test(p), 'Must be a path to a python executable'),
  whisperModel: z.enum(['tiny', 'base', 'small', 'medium', 'large-v3']),
  cloudRenderRepo: z.string().trim().max(140).refine((r) => !r || REPO_NAME.test(r), 'Must be in the form owner/name'),
});
type Settings = z.infer<typeof SettingsSchema>;
const SECRET_KEYS = ['openaiApiKey', 'anthropicApiKey'] as const;
type SecretKey = (typeof SECRET_KEYS)[number];

const ENV: Record<keyof Settings | SecretKey, string> = {
  brandName: 'BRAND_NAME', maxUploadMb: 'MAX_UPLOAD_MB', maxFilesPerUpload: 'MAX_FILES_PER_UPLOAD', maxAssetsPerProject: 'MAX_ASSETS_PER_PROJECT',
  anthropicModel: 'ANTHROPIC_MODEL', whisperPython: 'WHISPER_PYTHON', whisperModel: 'WHISPER_MODEL', cloudRenderRepo: 'CLOUD_RENDER_REPO', openaiApiKey: 'OPENAI_API_KEY', anthropicApiKey: 'ANTHROPIC_API_KEY',
};

const UpdateSchema = z.object({
  // null resets a value to its environment/default
  settings: z.object(Object.fromEntries(Object.entries(SettingsSchema.shape).map(([k, v]) => [k, v.nullable().optional()])) as {
    [K in keyof Settings]: z.ZodOptional<z.ZodNullable<(typeof SettingsSchema.shape)[K]>>;
  }).strict().default({}),
  secrets: z.object({ openaiApiKey: z.string().trim().min(10).max(500).nullable().optional(), anthropicApiKey: z.string().trim().min(10).max(500).nullable().optional() }).strict().default({}),
});

// ---------- encryption ----------

export function loadKey(dataDir: string): Buffer {
  const fromEnv = process.env.SETTINGS_KEY;
  if (fromEnv) {
    const k = Buffer.from(fromEnv, 'base64');
    if (k.length === 32) return k;
    // Hosts generate secrets in their own format; any long random string is accepted and hashed to 32 bytes.
    if (fromEnv.length < 32) throw new Error('SETTINGS_KEY must be at least 32 characters (or 32 bytes base64)');
    return crypto.createHash('sha256').update(fromEnv).digest();
  }
  // shortcut: without SETTINGS_KEY a key file is created next to the data; set SETTINGS_KEY in production so a stolen DB backup can't be decrypted.
  const file = path.join(dataDir, 'settings.key');
  if (!fs.existsSync(file)) {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(file, crypto.randomBytes(32).toString('base64'), { mode: 0o600, flag: 'wx' });
  }
  return Buffer.from(fs.readFileSync(file, 'utf8').trim(), 'base64');
}

export function encrypt(key: Buffer, plain: string): string {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return ['v1', iv.toString('base64'), c.getAuthTag().toString('base64'), data.toString('base64')].join('.');
}

export function decrypt(key: Buffer, box: string): string {
  const [v, iv, tag, data] = box.split('.');
  if (v !== 'v1' || !iv || !tag || !data) throw new Error('Unknown secret format');
  const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64'));
  d.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([d.update(Buffer.from(data, 'base64')), d.final()]).toString('utf8');
}

// ---------- service ----------

export class SettingsService {
  private readonly base: Config;
  private readonly key: Buffer;
  private revision = -1;
  private checkedAt = 0;
  private detectedAt = 0;
  private data: Partial<Settings> = {};
  private secretSet: Partial<Record<SecretKey, string>> = {};

  constructor(private ctx: Ctx, private providers: Providers) {
    this.base = { ...ctx.cfg };
    this.key = loadKey(ctx.cfg.dataDir);
  }

  /**
   * Applies DB settings over the environment config. Cheap revision check, throttled unless forced. Finding the tools
   * starts Python and Claude Code, so a forced one does that again only for changed settings or after two minutes (a tool may have been installed).
   */
  async refresh(force = false): Promise<void> {
    if (!force && Date.now() - this.checkedAt < 5000) return;
    this.checkedAt = Date.now();
    const [row] = await this.ctx.db.query<{ revision: number; data: Partial<Settings>; secrets: Record<string, string> }>('SELECT revision, data, secrets FROM app_settings WHERE id=1');
    if (!row || (row.revision === this.revision && (!force || Date.now() - this.detectedAt < 120_000))) return;
    this.data = row.data;
    this.secretSet = {};
    for (const k of SECRET_KEYS) if (row.secrets[k]) {
      try { this.secretSet[k] = decrypt(this.key, row.secrets[k]!); } catch { /* wrong key: treat as unset, visible in the UI */ }
    }
    const d = this.data;
    Object.assign(this.ctx.cfg, {
      brandName: d.brandName ?? this.base.brandName,
      maxUploadBytes: d.maxUploadMb ? d.maxUploadMb * 1024 * 1024 : this.base.maxUploadBytes,
      maxFilesPerUpload: d.maxFilesPerUpload ?? this.base.maxFilesPerUpload,
      maxAssetsPerProject: d.maxAssetsPerProject ?? this.base.maxAssetsPerProject,
      anthropicModel: d.anthropicModel ?? this.base.anthropicModel,
      whisperPython: d.whisperPython ?? this.base.whisperPython,
      whisperModel: d.whisperModel ?? this.base.whisperModel,
      cloudRenderRepo: d.cloudRenderRepo ?? this.base.cloudRenderRepo,
      openaiApiKey: this.secretSet.openaiApiKey ?? this.base.openaiApiKey,
      anthropicApiKey: this.secretSet.anthropicApiKey ?? this.base.anthropicApiKey,
    } satisfies Partial<Config>);
    Object.assign(this.providers, await detectProviders(this.ctx.cfg));
    this.detectedAt = Date.now();
    this.revision = row.revision;
  }

  private source(k: keyof Settings | SecretKey): 'app' | 'environment' | 'default' {
    if ((SECRET_KEYS as readonly string[]).includes(k) ? this.secretSet[k as SecretKey] : this.data[k as keyof Settings] !== undefined) return 'app';
    return process.env[ENV[k]] ? 'environment' : 'default';
  }

  view() {
    const c = this.ctx.cfg;
    const effective: Settings = {
      brandName: c.brandName, maxUploadMb: Math.round(c.maxUploadBytes / 1048576), maxFilesPerUpload: c.maxFilesPerUpload,
      maxAssetsPerProject: c.maxAssetsPerProject, anthropicModel: c.anthropicModel, whisperPython: c.whisperPython, whisperModel: c.whisperModel as Settings['whisperModel'],
      cloudRenderRepo: c.cloudRenderRepo,
    };
    const settings = Object.fromEntries((Object.keys(effective) as (keyof Settings)[]).map((k) => [k, { value: effective[k], source: this.source(k) }]));
    const secrets = Object.fromEntries(SECRET_KEYS.map((k) => {
      const v = c[k];
      return [k, { set: !!v, hint: v ? `…${v.slice(-4)}` : null, source: v ? this.source(k) : 'default' }];
    }));
    return { settings, secrets, providers: this.providers.status, revision: this.revision };
  }

  async update(userId: string, body: z.infer<typeof UpdateSchema>) {
    await this.ctx.db.tx(async (t) => {
      const [row] = await t.query<{ data: Record<string, unknown>; secrets: Record<string, string> }>('SELECT data, secrets FROM app_settings WHERE id=1 FOR UPDATE');
      const data = { ...row!.data };
      for (const [k, v] of Object.entries(body.settings)) {
        if (v === undefined) continue;
        if (v === null || v === '') delete data[k];
        else data[k] = v;
      }
      const secrets = { ...row!.secrets };
      for (const [k, v] of Object.entries(body.secrets)) {
        if (v === undefined) continue;
        if (v === null) delete secrets[k];
        else secrets[k] = encrypt(this.key, v);
      }
      await t.query('UPDATE app_settings SET data=$1, secrets=$2, revision=revision+1, updated_by=$3, updated_at=now() WHERE id=1', [JSON.stringify(data), JSON.stringify(secrets), userId]);
    });
    await audit(this.ctx, userId, null, 'settings.update', { settings: Object.keys(body.settings), secrets: Object.keys(body.secrets) });
    await this.refresh(true);
  }

  secret(k: SecretKey): string { return this.ctx.cfg[k]; }
}

// ---------- routes ----------

async function requireAdmin(ctx: Ctx, req: FastifyRequest) {
  const user = requireUser(req);
  const [u] = await ctx.db.query<{ is_admin: boolean }>('SELECT is_admin FROM users WHERE id=$1', [user.id]);
  if (!u?.is_admin) throw new HttpError(403, 'Only an administrator can change instance settings', 'forbidden');
  return user;
}

export async function probeProvider(kind: 'openai' | 'anthropic' | 'whisper', ctx: Ctx, key: string | undefined): Promise<{ ok: boolean; message: string }> {
  const timeout = AbortSignal.timeout(15_000);
  try {
    if (kind === 'whisper') {
      if (!ctx.cfg.whisperPython) return { ok: false, message: 'No Python path set' };
      const r = await run(ctx.cfg.whisperPython, ['-I', '-c', 'import faster_whisper; print(faster_whisper.__version__)'], { timeoutMs: 60_000 });
      return r.code === 0 ? { ok: true, message: `faster-whisper ${r.stdout.trim()} found` } : { ok: false, message: 'faster_whisper is not installed for that Python' };
    }
    if (!key) return { ok: false, message: 'No API key set' };
    const res = kind === 'openai'
      ? await fetch('https://api.openai.com/v1/models', { headers: { Authorization: `Bearer ${key}` }, signal: timeout })
      : await fetch('https://api.anthropic.com/v1/models', { headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01' }, signal: timeout });
    if (res.ok) return { ok: true, message: 'Key accepted by the provider' };
    if (res.status === 401 || res.status === 403) return { ok: false, message: 'The provider rejected this key' };
    return { ok: false, message: `Provider responded with HTTP ${res.status}` };
  } catch (e) {
    return { ok: false, message: `Could not reach the provider: ${(e as Error).message}` };
  }
}

export function registerSettingsRoutes(app: FastifyInstance, ctx: Ctx, settings: SettingsService) {
  // Keep this process in sync with changes made by other API instances (throttled).
  app.addHook('onRequest', async (req) => {
    if (req.url.startsWith('/api/')) await settings.refresh();
  });

  app.get('/api/settings', async (req) => {
    await requireAdmin(ctx, req);
    await settings.refresh(true);
    return settings.view();
  });

  app.put('/api/settings', async (req) => {
    const user = await requireAdmin(ctx, req);
    const body = parse(UpdateSchema, req.body);
    if (body.settings.whisperPython) {
      const st = await fs.promises.stat(body.settings.whisperPython).catch(() => null);
      if (!st?.isFile()) throw new HttpError(400, 'Python executable not found at that path', 'validation');
    }
    if (body.settings.cloudRenderRepo) {
      const cloud = await cloudStatus({ ...ctx.cfg, cloudRenderRepo: body.settings.cloudRenderRepo });
      if (!cloud.ready) throw new HttpError(400, cloud.reason, 'validation');
    }
    await settings.update(user.id, body);
    return settings.view();
  });

  app.post('/api/settings/test', { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (req) => {
    await requireAdmin(ctx, req);
    const b = parse(z.object({ provider: z.enum(['openai', 'anthropic', 'whisper']), apiKey: z.string().trim().min(10).max(500).optional() }), req.body);
    const key = b.apiKey ?? (b.provider === 'openai' ? settings.secret('openaiApiKey') : b.provider === 'anthropic' ? settings.secret('anthropicApiKey') : undefined);
    return probeProvider(b.provider, ctx, key || undefined);
  });

  app.get('/api/system', async (req) => {
    await requireAdmin(ctx, req);
    const version = async (bin: string) => {
      const r = await run(bin, ['-version'], { timeoutMs: 15_000 }).catch(() => null);
      return r?.code === 0 ? r.stdout.split('\n')[0]!.replace(/ Copyright.*/, '') : 'not found';
    };
    const disk = await fs.promises.statfs(ctx.cfg.dataDir).catch(() => null);
    const [{ queued, running, failed } = { queued: 0, running: 0, failed: 0 }] = await ctx.db.query<{ queued: number; running: number; failed: number }>(
      `SELECT count(*) FILTER (WHERE status='queued')::int AS queued, count(*) FILTER (WHERE status='running')::int AS running,
              count(*) FILTER (WHERE status='failed' AND finished_at > now() - interval '24 hours')::int AS failed FROM jobs`);
    return {
      ffmpeg: await version(ctx.cfg.ffmpeg), ffprobe: await version(ctx.cfg.ffprobe), node: process.version, platform: `${os.platform()} ${os.release()}`,
      database: ctx.db.kind === 'pg' ? 'PostgreSQL' : 'Embedded PostgreSQL (PGlite, development only)',
      storage: ctx.storage.kind === 's3' ? `S3 bucket ${ctx.cfg.s3.bucket}` : 'Local disk',
      worker: ctx.cfg.inlineWorker ? 'Inline (inside the API process)' : 'Separate worker process',
      diskFreeGb: disk ? Math.round((disk.bavail * disk.bsize) / 1e9 * 10) / 10 : null,
      jobs: { queued, running, failedLast24h: failed },
      encryptionKey: process.env.SETTINGS_KEY ? 'From SETTINGS_KEY' : 'Key file in the data directory (set SETTINGS_KEY in production)',
    };
  });
}
