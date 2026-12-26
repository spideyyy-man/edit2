import { spawn } from 'node:child_process';
import path from 'node:path';

/**
 * Local Claude Code controller.
 *
 * EDIT2 drives its AI reasoning and vision through the installed Claude Code CLI (`claude`). A plain
 * controller uses the login this computer is signed in with; one with `ownEnv` runs as one person, on
 * their API key or their own sign-in folder (claude/connections.ts). This module:
 *   - detects the executable (configurable, never hard-coded),
 *   - verifies it can run a controlled, non-interactive task (and is therefore authenticated),
 *   - runs structured, timeout-bounded, cancellable tasks in headless (`-p`) mode,
 *   - exposes only a restricted tool surface (Read) so the agent cannot perform destructive FS ops,
 *   - never extracts, copies, stores or logs subscription credentials.
 *
 * Verified against claude CLI 2.1.327 on Windows:
 *   `claude -p <prompt> --output-format json [--allowedTools "Read"]`
 *   → JSON with { result: string, is_error: bool, subtype: "success", credential_expires_at, ... }
 */

export interface ClaudeStatus {
  /** Executable was found and `--version` succeeded. */
  available: boolean;
  /** A controlled test task completed without error (implies valid subscription auth). */
  authenticated: boolean;
  path: string | null;
  version: string | null;
  /** Model the CLI reported using in the last successful task. */
  model: string | null;
  /** ISO timestamp the subscription credential expires, if the CLI reported it. */
  credentialExpiresAt: string | null;
  /** Human-readable explanation of the current state / blocker. */
  reason: string;
  checkedAt: string;
}

export interface ClaudeRunOptions {
  /** Allow the agent to use the Read tool (needed for vision: reading image frames by path). */
  allowReadFiles?: boolean;
  /** Override the model (e.g. 'claude-sonnet-5-6' for cheaper tasks). */
  model?: string;
  /** Hard timeout; the process is killed when it elapses. Default 120s. */
  timeoutMs?: number;
  /** External cancellation. */
  signal?: AbortSignal;
  /**
   * Working directory the agent runs in. When allowReadFiles is set, this bounds which files
   * the Read tool can reach. Defaults to a caller-provided jail; never the repo root.
   */
  cwd?: string;
  /** Extra absolute paths/dirs the agent may Read (added to --add-dir). */
  addDirs?: string[];
}

export interface ClaudeAgentOptions {
  /** The agent's working folder; its .claude/settings.json and CLAUDE.md load as project settings. */
  cwd: string;
  /** The whole tool set, e.g. "Read,Write,Edit,Glob,Bash,Skill". */
  tools: string;
  /** Permission rules that let tools run without asking, e.g. "Read(/**),Bash(node helper.mjs:*)". */
  allowedTools: string;
  maxTurns: number;
  model?: string;
  timeoutMs: number;
  signal?: AbortSignal;
}

export interface ClaudeRunResult {
  ok: boolean;
  /** The assistant's final text (`result` field). Empty when the task errored before producing output. */
  text: string;
  isError: boolean;
  model: string | null;
  costUsd: number | null;
  durationMs: number | null;
  /** Non-fatal diagnostics (permission denials, non-JSON stderr lines). */
  notes: string[];
  /** Populated when the controller itself failed (spawn error, timeout, non-JSON output). */
  error?: string;
}

const DEFAULT_TIMEOUT_MS = 120_000;

interface ClaudeCliJson {
  result?: string;
  is_error?: boolean;
  subtype?: string;
  credential_expires_at?: string | null;
  total_cost_usd?: number;
  duration_ms?: number;
  permission_denials?: { tool_name?: string }[];
  modelUsage?: Record<string, unknown>;
}

export class ClaudeController {
  private resolvedPath: string | null = null;
  private lastStatus: ClaudeStatus | null = null;
  /** Set when the CLI reported the usage limit: every call fails fast until it resets (or clearUsageLimit). */
  private limit: UsageLimitError | null = null;

  constructor(
    private readonly configuredPath: string,
    private readonly defaultModel: string | null,
    /** Tests inject a fake CLI here. */
    private readonly spawner: ClaudeSpawner = spawnClaude,
    /** One person's login as environment values. Set, the owner's own logins are kept from the program. */
    private readonly ownEnv?: Record<string, string>,
  ) {}

  /** Lifts the latch, e.g. when the person resumes a paused production before the reset time. */
  clearUsageLimit(): void {
    this.limit = null;
  }

  /** Last computed status without re-running the controlled task. */
  get cachedStatus(): ClaudeStatus | null {
    return this.lastStatus;
  }

  /** Resolve the executable path once. Honors an explicit configured path, else probes PATH. */
  private async resolvePath(): Promise<string | null> {
    if (this.resolvedPath) return this.resolvedPath;
    if (this.configuredPath) {
      const ok = await this.probeVersion(this.configuredPath).catch(() => null);
      if (ok) { this.resolvedPath = this.configuredPath; return this.resolvedPath; }
    }
    // Probe common invocation names; `where.exe` resolves PATHEXT on Windows.
    for (const candidate of await this.whichCandidates()) {
      const ok = await this.probeVersion(candidate).catch(() => null);
      if (ok) { this.resolvedPath = candidate; return this.resolvedPath; }
    }
    return null;
  }

  private async whichCandidates(): Promise<string[]> {
    const names = process.platform === 'win32' ? ['claude.exe', 'claude.cmd', 'claude'] : ['claude'];
    const found: string[] = [];
    const tool = process.platform === 'win32' ? 'where.exe' : 'which';
    for (const name of names) {
      const r = await rawSpawn(tool, [name], { timeoutMs: 8_000 }).catch(() => null);
      if (r && r.code === 0) {
        for (const line of r.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)) {
          if (!found.includes(line)) found.push(line);
        }
      }
    }
    // Always include the bare name as a last resort (shell-based spawn below handles .cmd shims).
    const primary = names[0] ?? 'claude';
    if (!found.includes(primary)) found.push(primary);
    return found;
  }

  private async probeVersion(exe: string): Promise<string | null> {
    const r = await this.spawner(exe, ['--version'], { timeoutMs: 15_000 });
    if (r.code !== 0) return null;
    const m = /([0-9]+\.[0-9]+\.[0-9]+)/.exec(r.stdout);
    return (m ? m[1] : r.stdout.trim().slice(0, 40)) || null;
  }

  /** Detect the CLI and run a controlled task to confirm it is authenticated and functional. */
  async checkStatus(opts: { probeTask?: boolean } = {}): Promise<ClaudeStatus> {
    const checkedAt = new Date().toISOString();
    const exe = await this.resolvePath();
    if (!exe) {
      return (this.lastStatus = {
        available: false, authenticated: false, path: null, version: null, model: null,
        credentialExpiresAt: null, checkedAt,
        reason: 'Claude Code CLI not found. Install it and ensure `claude` is on PATH, or set CLAUDE_CLI_PATH.',
      });
    }
    const version = await this.probeVersion(exe).catch(() => null);
    if (opts.probeTask === false) {
      return (this.lastStatus = {
        available: true, authenticated: false, path: exe, version, model: null,
        credentialExpiresAt: null, checkedAt, reason: 'CLI found; authentication not yet verified.',
      });
    }
    // Controlled, side-effect-free task. Success => the local subscription is authenticated.
    let res: ClaudeRunResult;
    try {
      res = await this.run('Reply with exactly the word READY and nothing else.', { timeoutMs: 60_000 });
    } catch (e) {
      if (!this.ownEnv && !(e instanceof ClaudeRefusedError)) throw e;
      return (this.lastStatus = {
        available: true, authenticated: e instanceof UsageLimitError, path: exe, version, model: null,
        credentialExpiresAt: null, checkedAt, reason: (e as Error).message,
      });
    }
    const authed = res.ok && !res.isError && /READY/i.test(res.text);
    const raw = this.lastRaw;
    return (this.lastStatus = {
      available: true,
      authenticated: authed,
      path: exe,
      version,
      model: res.model ?? this.defaultModel,
      credentialExpiresAt: raw?.credential_expires_at ?? null,
      checkedAt,
      reason: authed
        ? this.ownEnv ? `Your Claude is ready (model ${res.model ?? 'default'}).` : `Local Claude Code ready (v${version ?? '?'}, model ${res.model ?? 'default'}). Using subscription auth; no API key needed.`
        : res.error
          ? `CLI found but the controlled test task failed: ${res.error}`
          : 'CLI found but it could not complete a test task. Run `claude` once in a terminal to sign in, then retry.',
    });
  }

  private lastRaw: ClaudeCliJson | null = null;

  /** Run a single headless task and return structured, validated output. Task errors come back as a result; only the usage limit (UsageLimitError) and a refused login (ClaudeRefusedError) throw. */
  async run(prompt: string, opts: ClaudeRunOptions = {}): Promise<ClaudeRunResult> {
    // Isolate from the operator's own Claude Code setup: their CLAUDE.md, hooks, plugins, skills and MCP
    // servers otherwise load into every call (~6x the tokens) and can append prose to bare-code replies.
    const args = ['-p', '--output-format', 'json', '--setting-sources', '', '--strict-mcp-config', '--disable-slash-commands', '--no-session-persistence'];
    // Restrict the tool surface. Read-only when vision needs it; otherwise no tools at all.
    args.push('--allowedTools', opts.allowReadFiles ? 'Read' : '');
    if (opts.cwd) args.push('--add-dir', opts.cwd);
    for (const d of opts.addDirs ?? []) args.push('--add-dir', d);
    return this.exec(args, opts.model ?? this.defaultModel, prompt, {
      timeoutMs: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS, signal: opts.signal, cwd: opts.cwd,
      env: { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' },
    });
  }

  /**
   * Run a confined agent in `cwd` (the studio worker, spec 2026-12-07 §5.6). Unlike run(), it loads that
   * folder's own project settings, CLAUDE.md and skills, and may use tools: `tools` is the whole tool set,
   * `allowedTools` the rules that let them run without asking (anything else is denied in -p mode).
   */
  async runAgent(prompt: string, o: ClaudeAgentOptions): Promise<ClaudeRunResult> {
    const args = ['-p', '--output-format', 'json', '--setting-sources', 'project', '--strict-mcp-config', '--no-session-persistence',
      '--tools', o.tools, '--allowedTools', o.allowedTools, '--max-turns', String(o.maxTurns)];
    return this.exec(args, o.model ?? this.defaultModel, prompt, {
      timeoutMs: o.timeoutMs, signal: o.signal, cwd: o.cwd,
      env: {
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', HYPERFRAMES_NO_TELEMETRY: '1',
        // Claude Code stops any one command at 10 min; a long film's render may need its worker's whole time.
        ...(o.timeoutMs > 600_000 ? { BASH_DEFAULT_TIMEOUT_MS: String(o.timeoutMs), BASH_MAX_TIMEOUT_MS: String(o.timeoutMs) } : {}),
      },
    });
  }

  /** `claude auth …` as this controller's person: sign in, sign out, status. Null when the program is not installed. */
  async auth(args: string[], timeoutMs = 60_000): Promise<SpawnResult | null> {
    const exe = await this.resolvePath();
    if (!exe) return null;
    // A sign-in may wait for a code pasted into it, so its input stays open until it ends.
    return this.spawner(exe, ['auth', ...args], { timeoutMs, own: true, env: { ...this.ownEnv, CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: '1' }, stdin: args[0] === 'login' ? null : undefined });
  }

  private async exec(args: string[], model: string | null, prompt: string, o: Omit<SpawnOpts, 'stdin'>): Promise<ClaudeRunResult> {
    if (this.limit && Date.now() < this.limit.resetsAt.getTime()) throw this.limit;
    this.limit = null;
    const exe = await this.resolvePath();
    if (!exe) return fail('Claude Code CLI not found on PATH (set CLAUDE_CLI_PATH).');
    if (model) args = [...args, '--model', model];
    if (this.ownEnv) o = { ...o, own: true, env: { ...o.env, ...this.ownEnv, CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: '1' } };
    let r;
    try {
      r = await this.spawner(exe, args, { ...o, stdin: prompt });
    } catch (e) {
      return fail(`Failed to launch Claude Code: ${(e as Error).message}`);
    }
    if (r.timedOut) return fail(`Claude Code task timed out after ${Math.round(o.timeoutMs / 1000)}s.`);

    const json = extractCliJson(r.stdout);
    if (!json) {
      return fail(
        `Claude Code did not return parseable JSON (exit ${r.code}). ${r.stderr.trim().split('\n').slice(-2).join(' | ').slice(0, 300)}`,
      );
    }
    this.lastRaw = json;
    const notes: string[] = [];
    for (const d of json.permission_denials ?? []) if (d.tool_name) notes.push(`tool denied: ${d.tool_name}`);
    const model2 = json.modelUsage ? Object.keys(json.modelUsage)[0] ?? null : null;
    const ok = !json.is_error && json.subtype === 'success';
    if (!ok && isUsageLimit(json.result)) {
      const text = (json.result ?? '').trim().slice(0, 300);
      throw (this.limit = new UsageLimitError(parseUsageLimitReset(text), text));
    }
    if (!ok && isRefusedLogin(json.result)) throw new ClaudeRefusedError((json.result ?? '').trim().slice(0, 300), !this.ownEnv);
    return {
      // On failure `result` holds the CLI's reason (e.g. a usage limit); surface it instead of a generic "no output".
      ...(ok ? {} : { error: `Claude Code reported an error (${json.subtype ?? 'unknown'}): ${(json.result ?? '').trim().slice(0, 300) || 'no detail'}` }),
      ok,
      text: (json.result ?? '').trim(),
      isError: !!json.is_error,
      model: model2 ?? model,
      costUsd: typeof json.total_cost_usd === 'number' ? json.total_cost_usd : null,
      durationMs: typeof json.duration_ms === 'number' ? json.duration_ms : null,
      notes,
    };
  }

  /**
   * Run a task that must return a JSON object, and parse it. Returns null (not throws) on any failure,
   * so callers degrade gracefully rather than presenting fabricated output. The exceptions are the usage
   * limit (UsageLimitError) and a refused login (ClaudeRefusedError): no later call can succeed, so no
   * caller may degrade past them.
   */
  async runJson<T = unknown>(prompt: string, opts: ClaudeRunOptions = {}): Promise<{ data: T | null; result: ClaudeRunResult }> {
    const result = await this.run(prompt, opts);
    if (!result.ok || !result.text) return { data: null, result };
    const obj = extractJsonObject(result.text);
    return { data: (obj as T) ?? null, result };
  }
}

/** True when the CLI refused because the account's usage limit is reached: every call fails until it resets. */
export function isUsageLimit(reason: string | null | undefined): boolean {
  return /hit your [\w -]*limit|usage limit reached/i.test(reason ?? '');
}

/** The CLI refused because the account's usage limit is reached; `resetsAt` is when calls work again. */
export class UsageLimitError extends Error {
  constructor(readonly resetsAt: Date, detail = '') {
    super(`Claude usage limit reached${detail ? `: ${detail}` : ''}`);
    this.name = 'UsageLimitError';
  }
}

/** True when the CLI's reason is the login itself: signed out, revoked, a bad key, a closed account or no credit. */
export function isRefusedLogin(reason: string | null | undefined): boolean {
  return /invalid api key|not logged in|login expired|oauth token|failed to authenticate|run \/login|does not have access to claude|organization has been disabled|disabled organization|credit balance/i.test(reason ?? '');
}

/** Claude refused the login, a person's own or this computer's: the step stops and says so, instead of making a weaker film without Claude. */
export class ClaudeRefusedError extends Error {
  constructor(detail: string, computers = false) {
    const why = detail.replace(/\.$/, '');
    super(computers
      ? `Claude Code on this computer refused the request: ${why}. Run "claude" in a terminal on it once to sign in, or connect your own Claude in Settings, under "Your Claude".`
      : `Your Claude refused the request: ${why}. Check the connection in Settings, under "Your Claude".`);
    this.name = 'ClaudeRefusedError';
  }
}

/** For a catch block on a path that calls Claude: lets the usage limit and a refused login through instead of degrading past them. */
export function rethrowIfLimit(e: unknown): void {
  if (e instanceof UsageLimitError || e instanceof ClaudeRefusedError) throw e;
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/** The wall clock in `timeZone` at `at`, as the same fields in UTC (so a difference from `at` is the zone's offset). */
function wallClockAsUtc(at: number, timeZone: string | undefined): number {
  const f = new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' });
  const p = Object.fromEntries(f.formatToParts(new Date(at)).map((x) => [x.type, Number(x.value)]));
  return Date.UTC(p.year!, p.month! - 1, p.day!, p.hour, p.minute, p.second);
}

/**
 * When the CLI's limit text says calls work again: "resets Dec 10, 4:30pm (Asia/Kolkata)" or "resets 12:40am
 * (Asia/Kolkata)" (today, or tomorrow once past). Anything unreadable is 30 minutes from now.
 */
export function parseUsageLimitReset(text: string, now: Date = new Date()): Date {
  const fallback = new Date(now.getTime() + 30 * 60_000);
  const m = /resets\s+(?:([a-z]{3})[a-z]*\.?\s+(\d{1,2}),?\s+)?(\d{1,2})(?::(\d{2}))?\s*([ap])m\b(?:\s*\(([^)]+)\))?/i.exec(text);
  if (!m) return fallback;
  const zone = m[6]?.trim() || undefined;
  try {
    const hour = Number(m[3]) % 12 + (m[5]!.toLowerCase() === 'p' ? 12 : 0);
    const minute = Number(m[4] ?? 0);
    const month = m[1] ? MONTHS.indexOf(m[1].toLowerCase()) : -1;
    if (m[1] && month < 0) return fallback;
    // Today's date in the zone, then that date's wall-clock time as an instant: the guess is shifted by the zone's offset.
    const today = new Date(wallClockAsUtc(now.getTime(), zone));
    const at = (y: number, mo: number, d: number): number => {
      const guess = Date.UTC(y, mo, d, hour, minute);
      let t = guess - (wallClockAsUtc(guess, zone) - guess);
      t = guess - (wallClockAsUtc(t, zone) - t); // once more: the offset can differ on the other side of a DST change
      return t;
    };
    const y = today.getUTCFullYear(), d = today.getUTCDate();
    let t = month >= 0 ? at(y, month, Number(m[2])) : at(y, today.getUTCMonth(), d);
    if (t <= now.getTime()) t = month >= 0 ? at(y + 1, month, Number(m[2])) : at(y, today.getUTCMonth(), d + 1);
    return Number.isFinite(t) ? new Date(t) : fallback;
  } catch {
    return fallback; // an unknown time zone name
  }
}

function fail(error: string): ClaudeRunResult {
  return { ok: false, text: '', isError: true, model: null, costUsd: null, durationMs: null, notes: [], error };
}

/** Pull the single CLI result JSON object from stdout (the CLI prints one JSON doc in json mode). */
function extractCliJson(stdout: string): ClaudeCliJson | null {
  const trimmed = stdout.trim();
  try { return JSON.parse(trimmed) as ClaudeCliJson; } catch { /* fall through */ }
  // Be tolerant of leading non-JSON noise: take the last balanced {...}.
  const obj = extractJsonObject(trimmed);
  return obj ? (obj as ClaudeCliJson) : null;
}

/** The first balanced JSON object in arbitrary text that parses (a sentence before it may have braces of its own). */
export function extractJsonObject(text: string): unknown | null {
  let start = text.indexOf('{');
  if (start < 0) return null;
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
    } else if (c === '"') inStr = true;
    else if (c === '{') depth++;
    else if (c === '}') { depth--; if (depth === 0) { try { return JSON.parse(text.slice(start, i + 1)); } catch { start = text.indexOf('{', i + 1); if (start < 0) return null; i = start - 1; } } }
  }
  return null;
}

// ---- low-level spawn helpers -------------------------------------------------

export type ClaudeSpawner = typeof spawnClaude;
interface SpawnResult { code: number | null; stdout: string; stderr: string; timedOut: boolean }
interface SpawnOpts { timeoutMs: number; signal?: AbortSignal; /** null: left open */ stdin?: string | null; cwd?: string; env?: Record<string, string>; /** Run as one person: see childEnv. */ own?: boolean }

/** Spawn the claude executable, handling .cmd/.bat shims on Windows via cmd.exe. */
function spawnClaude(exe: string, args: string[], opts: SpawnOpts): Promise<SpawnResult> {
  const isShim = process.platform === 'win32' && /\.(cmd|bat)$/i.test(exe);
  if (isShim) return rawSpawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', exe, ...args], opts);
  return rawSpawn(exe, args, opts);
}

/**
 * The server's own secrets, kept from every child it starts: an agent worker's shell (and the HyperFrames and Chrome it
 * runs) only needs its tools and the Claude CLI's sign-in. ANTHROPIC_API_KEY goes too, so the CLI runs on the subscription.
 * With `own`, every Claude and Anthropic setting of the server's goes as well: the CLI ranks some of them above the
 * person's login, and the owner would pay. `extra` (the person's login) is added last.
 */
const SERVER_SECRETS = ['DATABASE_URL', 'SETTINGS_KEY', 'OPENAI_API_KEY', 'PEXELS_API_KEY', 'ANTHROPIC_API_KEY', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY'];
export function childEnv(extra: Record<string, string> = {}, own = false): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...(own ? {} : extra) };
  for (const k of SERVER_SECRETS) delete env[k];
  if (!own) return env;
  for (const k of Object.keys(env)) if (/^(anthropic|claude)_/i.test(k) && k.toUpperCase() !== 'CLAUDE_CODE_GIT_BASH_PATH') delete env[k];
  return { ...env, ...extra };
}

export function rawSpawn(cmd: string, args: string[], opts: SpawnOpts): Promise<SpawnResult> {
  return new Promise((resolve, reject) => {
    if (opts.signal?.aborted) return reject(new Error('Aborted')); // no more of the person's plan for work already stopped
    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      windowsHide: true,
      env: childEnv(opts.env, opts.own),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '', stderr = '', timedOut = false, settled = false;
    const MAX = 64 * 1024 * 1024;
    // On Windows, killing claude.exe alone leaves what its shell started (a render, its Chrome) running.
    const kill = () => {
      if (process.platform !== 'win32' || !child.pid) { child.kill('SIGKILL'); return; }
      spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
        .on('error', () => child.kill('SIGKILL'));
    };
    const timer = setTimeout(() => { timedOut = true; kill(); }, opts.timeoutMs);
    const onAbort = () => { kill(); };
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    // Decoded as one stream: a letter split across two chunks would come out garbled.
    child.stdout.setEncoding('utf8').on('data', (d: string) => { if (stdout.length < MAX) stdout += d; });
    child.stderr.setEncoding('utf8').on('data', (d: string) => { if (stderr.length < MAX) stderr += d; });
    child.on('error', (e) => {
      if (settled) return; settled = true;
      clearTimeout(timer); opts.signal?.removeEventListener('abort', onAbort);
      reject(e);
    });
    child.on('close', (code) => {
      if (settled) return; settled = true;
      clearTimeout(timer); opts.signal?.removeEventListener('abort', onAbort);
      resolve({ code, stdout, stderr, timedOut });
    });
    child.stdin.on('error', () => { /* the child quit before reading it all (EPIPE); its exit code tells why */ });
    if (opts.stdin !== null) child.stdin.end(opts.stdin);
  });
}

/** Factory that reads controller config from the app Config shape. */
export function makeClaudeController(cfg: { claudeCliPath: string; claudeModel: string | null }): ClaudeController {
  return new ClaudeController(cfg.claudeCliPath ? path.normalize(cfg.claudeCliPath) : '', cfg.claudeModel);
}
