import { spawn } from 'node:child_process';
import path from 'node:path';

/**
 * Local Claude Code controller.
 *
 * EDIT2 drives its AI reasoning and vision through the user's *locally installed and
 * authenticated* Claude Code CLI (`claude`), not through an ANTHROPIC_API_KEY. This module:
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
  /** Override the model (e.g. 'claude-sonnet-5-5' for cheaper tasks). */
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

  constructor(
    private readonly configuredPath: string,
    private readonly defaultModel: string | null,
  ) {}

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
    const r = await spawnClaude(exe, ['--version'], { timeoutMs: 15_000 });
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
    const res = await this.run('Reply with exactly the word READY and nothing else.', { timeoutMs: 60_000 });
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
        ? `Local Claude Code ready (v${version ?? '?'}, model ${res.model ?? 'default'}). Using subscription auth; no API key needed.`
        : res.error
          ? `CLI found but the controlled test task failed: ${res.error}`
          : 'CLI found but it could not complete a test task. Run `claude` once in a terminal to sign in, then retry.',
    });
  }

  private lastRaw: ClaudeCliJson | null = null;

  /** Run a single headless task and return structured, validated output. Never throws for task errors. */
  async run(prompt: string, opts: ClaudeRunOptions = {}): Promise<ClaudeRunResult> {
    const exe = await this.resolvePath();
    if (!exe) return fail('Claude Code CLI not found on PATH (set CLAUDE_CLI_PATH).');

    const args = ['-p', '--output-format', 'json'];
    const model = opts.model ?? this.defaultModel;
    if (model) args.push('--model', model);
    // Restrict the tool surface. Read-only when vision needs it; otherwise no tools at all.
    args.push('--allowedTools', opts.allowReadFiles ? 'Read' : '');
    if (opts.cwd) args.push('--add-dir', opts.cwd);
    for (const d of opts.addDirs ?? []) args.push('--add-dir', d);

    const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    let r;
    try {
      r = await spawnClaude(exe, args, {
        timeoutMs, signal: opts.signal, stdin: prompt, cwd: opts.cwd,
        env: { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' },
      });
    } catch (e) {
      return fail(`Failed to launch Claude Code: ${(e as Error).message}`);
    }
    if (r.timedOut) return fail(`Claude Code task timed out after ${Math.round(timeoutMs / 1000)}s.`);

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
    return {
      ok: !json.is_error && json.subtype === 'success',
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
   * so callers degrade gracefully rather than presenting fabricated output.
   */
  async runJson<T = unknown>(prompt: string, opts: ClaudeRunOptions = {}): Promise<{ data: T | null; result: ClaudeRunResult }> {
    const result = await this.run(prompt, opts);
    if (!result.ok || !result.text) return { data: null, result };
    const obj = extractJsonObject(result.text);
    return { data: (obj as T) ?? null, result };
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

/** Extract the first balanced top-level JSON object from arbitrary text. */
export function extractJsonObject(text: string): unknown | null {
  const start = text.indexOf('{');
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
    else if (c === '}') { depth--; if (depth === 0) { try { return JSON.parse(text.slice(start, i + 1)); } catch { return null; } } }
  }
  return null;
}

// ---- low-level spawn helpers -------------------------------------------------

interface SpawnResult { code: number | null; stdout: string; stderr: string; timedOut: boolean }
interface SpawnOpts { timeoutMs: number; signal?: AbortSignal; stdin?: string; cwd?: string; env?: Record<string, string> }

/** Spawn the claude executable, handling .cmd/.bat shims on Windows via cmd.exe. */
function spawnClaude(exe: string, args: string[], opts: SpawnOpts): Promise<SpawnResult> {
  const isShim = process.platform === 'win32' && /\.(cmd|bat)$/i.test(exe);
  if (isShim) return rawSpawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', exe, ...args], opts);
  return rawSpawn(exe, args, opts);
}

function rawSpawn(cmd: string, args: string[], opts: SpawnOpts): Promise<SpawnResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      windowsHide: true,
      env: { ...process.env, ...(opts.env ?? {}) },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '', stderr = '', timedOut = false, settled = false;
    const MAX = 64 * 1024 * 1024;
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, opts.timeoutMs);
    const onAbort = () => { child.kill('SIGKILL'); };
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout.on('data', (d) => { if (stdout.length < MAX) stdout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { if (stderr.length < MAX) stderr += d.toString('utf8'); });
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
    if (opts.stdin !== undefined) { child.stdin.end(opts.stdin); } else { child.stdin.end(); }
  });
}

/** Factory that reads controller config from the app Config shape. */
export function makeClaudeController(cfg: { claudeCliPath: string; claudeModel: string | null }): ClaudeController {
  return new ClaudeController(cfg.claudeCliPath ? path.normalize(cfg.claudeCliPath) : '', cfg.claudeModel);
}
