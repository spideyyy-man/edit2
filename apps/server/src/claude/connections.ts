import fsp from 'node:fs/promises';
import path from 'node:path';
import type { Ctx } from '../http';
import { visionFor, type Providers } from '../providers';
import { decrypt, encrypt, loadKey } from '../settings';
import { ClaudeController, type ClaudeSpawner } from './controller';

/**
 * Each person's own Claude (design 2026-12-20, part 1): an API key, stored encrypted, or a Claude account they signed in
 * to with the real `claude` program. Either way the program runs with a settings folder of that person's own, where it
 * keeps the sign-in itself; EDIT2 never opens, copies or logs what is in there.
 */

export const CONNECT_CLAUDE = 'Connect your Claude in Settings, under "Your Claude", then run this again.';

/** Why a sign-in ended without success: fixed texts, never anything the program printed. */
const SIGN_IN_TIMED_OUT = 'The sign-in was not finished in time, so it was closed. Start it again.';
const SIGN_IN_FAILED = 'The sign-in did not finish, so nothing changed. Start it again.';
const SIGN_IN_BROKE = 'The sign-in could not run on this computer. Check that the claude program is installed, then start it again.';

interface Row { kind: 'key' | 'account'; secret: string | null; hint: string | null; revision: string }

export class ClaudeConnections {
  /** One controller per person, so their usage limit is remembered; a saved change (a new revision) replaces it. */
  private readonly controllers = new Map<string, { revision: string; controller: ClaudeController }>();

  /** Sign-ins open now, by person. */
  private readonly signIns = new Set<string>();
  /** Why each person's last sign-in did not work. */
  private readonly problems = new Map<string, string>();
  /** How long a sign-in may wait for the person to finish it in the browser. */
  signInMs = 5 * 60_000;

  constructor(private readonly ctx: Ctx, /** Tests swap in a fake CLI here. */ public spawner?: ClaudeSpawner) {}

  signingIn(userId: string): boolean {
    return this.signIns.has(userId);
  }

  signInProblem(userId: string): string | null {
    return this.problems.get(userId) ?? null;
  }

  /**
   * Runs `claude auth login` as this person, which opens Anthropic's own sign-in page in a browser on this computer.
   * Null while one is already open. The connection becomes their account only if the program then says they are signed in.
   */
  signIn(userId: string): Promise<void> | null {
    if (this.signIns.has(userId)) return null;
    this.signIns.add(userId);
    this.problems.delete(userId);
    return (async () => {
      const claude = this.program(await this.env(userId));
      const login = await claude.auth(['login', '--claudeai'], this.signInMs);
      if (!login) throw new Error('The claude program is not installed on this computer');
      // Left open too long (stopped) or failed: nothing changes, whatever sign-in the folder already holds.
      if (login.timedOut || login.code !== 0) {
        this.problems.set(userId, login.timedOut ? SIGN_IN_TIMED_OUT : SIGN_IN_FAILED);
        return;
      }
      // The status can hold account details: only loggedIn is read, and none of it is logged.
      const status = await claude.auth(['status']);
      let loggedIn = false;
      try { loggedIn = JSON.parse(status?.stdout ?? '').loggedIn === true; } catch { /* not signed in */ }
      if (loggedIn) await this.saveAccount(userId);
      else this.problems.set(userId, SIGN_IN_FAILED);
    })().catch((e) => {
      this.problems.set(userId, SIGN_IN_BROKE);
      throw e;
    }).finally(() => this.signIns.delete(userId));
  }

  /** `base` with `claude` and `vision` swapped for this person's. Only an administrator, or work that has no person, gets the computer's own. */
  async forUser(base: Providers, userId: string | null): Promise<Providers> {
    if (!base.claude || !userId) return base;
    const [u] = await this.ctx.db.query<Omit<Row, 'kind'> & { kind: Row['kind'] | null; is_admin: boolean }>(
      'SELECT u.is_admin, c.kind, c.secret, c.hint, c.revision FROM users u LEFT JOIN claude_connections c ON c.user_id=u.id WHERE u.id=$1', [userId]);
    const row = u?.kind ? { ...u, kind: u.kind } : null;
    if (!row && u?.is_admin) return base;
    const claude = row && await this.controller(userId, row);
    const vision = visionFor(this.ctx.cfg, claude);
    const reason = !claude ? CONNECT_CLAUDE : `Your Claude (${row!.kind === 'key' ? `API key ${row!.hint}` : 'your Claude account'}). Use Check in Settings to test it.`;
    return {
      ...base, claude, vision,
      forUser: undefined, // already one person's: asking again must not swap it for somebody else's
      connect: claude ? undefined : CONNECT_CLAUDE,
      status: {
        ...base.status,
        claude: !claude ? { available: false, authenticated: false, reason }
          : claude.cachedStatus ?? { available: true, authenticated: false, path: null, version: null, model: null, credentialExpiresAt: null, reason, checkedAt: new Date().toISOString() },
        vision: { name: vision?.name ?? null, available: !!vision, reason: claude || !vision ? reason : base.status.vision.reason },
      },
    };
  }

  /** This person's settings folder for the `claude` program: always a direct child of <dataDir>/claude. */
  folder(userId: string): string {
    if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(userId)) throw new Error('Not a user id');
    return path.join(this.ctx.cfg.dataDir, 'claude', userId);
  }

  async row(userId: string): Promise<{ kind: 'key' | 'account'; hint: string | null } | null> {
    const r = await this.read(userId);
    return r && { kind: r.kind, hint: r.hint };
  }

  async saveKey(userId: string, key: string): Promise<void> {
    await this.save(userId, 'key', encrypt(loadKey(this.ctx.cfg.dataDir), key), `…${key.slice(-4)}`);
  }

  async saveAccount(userId: string): Promise<void> {
    await this.save(userId, 'account', null, null);
  }

  /** Signs an account out first; its folder, with the sign-in in it, goes either way. */
  async remove(userId: string): Promise<void> {
    const dir = this.folder(userId);
    if ((await this.read(userId))?.kind === 'account') await this.program(await this.env(userId)).auth(['logout']);
    await this.ctx.db.query('DELETE FROM claude_connections WHERE user_id=$1', [userId]);
    this.controllers.delete(userId);
    this.problems.delete(userId);
    await fsp.rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }

  /** The environment that makes the `claude` program this person's. Creates their folder. */
  private async env(userId: string, key?: string): Promise<Record<string, string>> {
    const dir = this.folder(userId);
    await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
    return { CLAUDE_CONFIG_DIR: dir, ANTHROPIC_CONFIG_DIR: path.join(dir, 'anthropic'), ...(key ? { ANTHROPIC_API_KEY: key } : {}) };
  }

  private async controller(userId: string, row: Row): Promise<ClaudeController | null> {
    let key: string | undefined;
    if (row.kind === 'key') {
      // Unreadable (SETTINGS_KEY changed): the person connects again; nothing falls back to the owner.
      try { key = decrypt(loadKey(this.ctx.cfg.dataDir), row.secret!); } catch { return null; }
    }
    let kept = this.controllers.get(userId);
    if (kept?.revision === row.revision) return kept.controller;
    const env = await this.env(userId, key);
    // Another call may have built one meanwhile: keep that one, with the usage limit it remembers.
    kept = this.controllers.get(userId);
    if (kept?.revision === row.revision) return kept.controller;
    const controller = this.program(env);
    this.controllers.set(userId, { revision: row.revision, controller });
    return controller;
  }

  private program(env: Record<string, string>): ClaudeController {
    const { claudeCliPath, claudeModel } = this.ctx.cfg;
    return new ClaudeController(claudeCliPath ? path.normalize(claudeCliPath) : '', claudeModel || null, this.spawner, env);
  }

  private async read(userId: string): Promise<Row | null> {
    const [r] = await this.ctx.db.query<Row>('SELECT kind, secret, hint, revision FROM claude_connections WHERE user_id=$1', [userId]);
    return r ?? null;
  }

  private async save(userId: string, kind: Row['kind'], secret: string | null, hint: string | null): Promise<void> {
    await this.ctx.db.query(
      `INSERT INTO claude_connections(user_id, kind, secret, hint) VALUES ($1,$2,$3,$4)
       ON CONFLICT (user_id) DO UPDATE SET kind=$2, secret=$3, hint=$4, revision=gen_random_uuid(), updated_at=now()`,
      [userId, kind, secret, hint]);
    this.problems.delete(userId);
  }
}
