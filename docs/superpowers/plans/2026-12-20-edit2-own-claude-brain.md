# Each Person's Own Claude, Part 1 (the brain) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Each person connects their own Claude in Settings, by API key or Claude account, and every Claude step of their work runs on it.

**Architecture:** EDIT2 keeps driving the unmodified `claude` program through `ClaudeController`. A person's controller differs only in its environment: their API key, or a settings folder holding their own sign-in. `Providers.forUser` swaps that controller in where work starts, so stages, critics and checks do not change.

**Tech Stack:** TypeScript (Node 22), Fastify, PGlite/Postgres, zod, vitest, React, Playwright. No new dependency.

**Spec:** `docs/superpowers/specs/2026-12-20-edit2-own-claude-design.md`, part 1. Rendering (part 2), cloud workers (part 3) and hosting (part 4) get their own plans. Tracker: `edit2-83w`.

## Global Constraints

- One person's job never runs on another person's Claude, and nobody but an administrator uses the computer's own signed-in Claude.
- The `claude` program is run as published. EDIT2 never opens, copies or logs a sign-in file.
- API keys are encrypted with `encrypt`/`decrypt`/`loadKey` from `settings.ts`, never returned to the browser, never logged, and reach the program only through its environment.
- With no connection, the message is exactly: `Connect your Claude in Settings, under "Your Claude", then run this again.`
- An administrator with no connection keeps today's behaviour exactly. Existing tests pass unedited.
- Tests use a fake `claude`; no live Claude, network or browser sign-in. Live checks need the user's yes.
- The laptop runs single test files. The full suite and browser checks run on CI.
- No `git commit` or push: the user commits on request. Each task ends at a checkpoint.

## Review Focus

1. **The owner's login is in the server's environment** (`ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN`, an `ant` profile, a Bedrock switch). Claude Code ranks some of these above a person's key, so the owner would pay. Pinned in Task 1.
2. **A revoked or empty key** must stop the step and say so, not quietly make a weaker film with the non-Claude rules. Pinned in Task 1 and Task 3.
3. **The encryption key changed**, so a stored key cannot be read. The person is asked to connect again; nothing falls back to the owner. Pinned in Task 2.
4. **A connection replaced or removed while a production is under way.** The running step finishes; the next one uses the new connection. Pinned in Task 2.
5. **A sign-in window closed without finishing.** It ends after 5 minutes, nothing is marked connected, and the person can try again. Pinned in Task 4.

## Files

| File | Responsibility |
|---|---|
| `apps/server/src/claude/controller.ts` | Runs `claude` as one person; reports a refused login |
| `apps/server/src/claude/connections.ts` (new) | Stores connections; picks the right Claude for a person |
| `apps/server/src/routes/ownClaude.ts` (new) | The Settings card's API |
| `apps/server/src/migrations.ts` | Migration 14 |
| `apps/server/src/providers.ts`, `jobs.ts`, `processing.ts`, `app.ts`, `worker-main.ts` | `forUser`, and who a job belongs to |
| `apps/server/src/ai/production/{handler,engine}.ts`, `ai/clips/job.ts`, `routes/{ai,editing,production,clips}.ts` | Ask for the person's Claude where work starts |
| `apps/web/src/pages/Settings.tsx` | The "Your Claude" card |
| `apps/server/test/own-claude.test.ts` (new), `e2e/own-claude.spec.ts` (new) | Tests |

---

### Task 1: The controller can run as one person

**Files:** Modify `apps/server/src/claude/controller.ts`. Test: `apps/server/test/own-claude.test.ts`.

**Interfaces produced:**
- `childEnv(extra?: Record<string, string>, own?: boolean): NodeJS.ProcessEnv`
- `SpawnOpts.own?: boolean`, passed from `rawSpawn` to `childEnv`
- `new ClaudeController(configuredPath, defaultModel, spawner?, ownEnv?: Record<string, string>)`
- `class ClaudeRefusedError extends Error`, and `isRefusedLogin(text: string | null | undefined): boolean`

- [ ] **Step 1: Write the failing tests**

```ts
describe('childEnv for one person', () => {
  it('keeps the owner\'s logins out and the person\'s key in', () => {
    vi.stubEnv('ANTHROPIC_API_KEY', 'owner-key'); vi.stubEnv('ANTHROPIC_AUTH_TOKEN', 'owner-token');
    vi.stubEnv('CLAUDE_CODE_OAUTH_TOKEN', 'owner-oauth'); vi.stubEnv('ANTHROPIC_PROFILE', 'owner');
    vi.stubEnv('CLAUDE_CODE_USE_BEDROCK', '1'); vi.stubEnv('DATABASE_URL', 'db');
    vi.stubEnv('CLAUDE_CODE_GIT_BASH_PATH', 'C:/bash.exe');
    const env = childEnv({ ANTHROPIC_API_KEY: 'person-key', CLAUDE_CONFIG_DIR: 'D:/p' }, true);
    expect(env.ANTHROPIC_API_KEY).toBe('person-key');
    expect(env.CLAUDE_CONFIG_DIR).toBe('D:/p');
    expect(env.CLAUDE_CODE_GIT_BASH_PATH).toBe('C:/bash.exe'); // the program needs it on Windows
    for (const k of ['ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_PROFILE', 'CLAUDE_CODE_USE_BEDROCK', 'DATABASE_URL']) expect(env[k]).toBeUndefined();
  });
  it('is unchanged for the computer\'s own Claude', () => {
    vi.stubEnv('ANTHROPIC_API_KEY', 'owner-key'); vi.stubEnv('CLAUDE_CODE_OAUTH_TOKEN', 'owner-oauth');
    const env = childEnv({ A: '1' });
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe('owner-oauth');
    expect(env.A).toBe('1');
  });
});
```

Also, with a fake spawner that records its options:
  - `run()` and `runAgent()` on a controller with `ownEnv` pass `own: true`, the `ownEnv` values, and `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: '1'`; without `ownEnv` they pass neither.
  - A reply of `{ is_error: true, result: 'Invalid API key · Fix external API key' }` makes `run()` reject with `ClaudeRefusedError`; so does `'Credit balance is too low'`. A reply of `{ is_error: true, result: 'Overloaded' }` still returns `ok: false`.
  - `isRefusedLogin` is true for each of Anthropic's documented messages: `Invalid API key`, `Not logged in · Please run /login`, `Login expired · Please run /login`, `Failed to authenticate: OAuth token revoked`, `Your account does not have access to Claude.`, `This organization has been disabled`, `Credit balance is too low`. It is false for a usage limit, `Overloaded` and null.
  - `rethrowIfLimit(new ClaudeRefusedError('x'))` throws.

- [ ] **Step 2: Run and see them fail.** `npx vitest run apps/server/test/own-claude.test.ts`
- [ ] **Step 3: Implement.** With `own`, drop every inherited name starting `ANTHROPIC_` or `CLAUDE_` (any case), except `CLAUDE_CODE_GIT_BASH_PATH`, and every `SERVER_SECRETS` name; then add `extra`. In `exec`, after the usage-limit check, throw `ClaudeRefusedError` only for controllers with `ownEnv`, so the owner's path stays as it is. Its message: `Your Claude refused the request: <the program's reason>. Check the connection in Settings, under "Your Claude".` `checkStatus` catches it and reports `authenticated: false` with that message. The scrub setting hides the key and the settings folder from the commands a worker runs.
- [ ] **Step 4: Run.** The new file, `usage-limit.test.ts` and `studio.test.ts` pass; `npm run typecheck` exits 0.
- [ ] **Step 5: Checkpoint.**

### Task 2: Store connections and pick the right Claude

**Files:** Create `apps/server/src/claude/connections.ts`. Modify `migrations.ts`, `providers.ts`. Test: `own-claude.test.ts`.

**Interfaces consumed:** Task 1's constructor. `loadKey`, `encrypt`, `decrypt` from `settings.ts`.

**Interfaces produced:**
```ts
// providers.ts
interface Providers { /* as today, plus: */
  forUser?: (base: Providers, userId: string | null) => Promise<Providers>;
  /** Set when this person must connect a Claude first; `claude` is then null. */
  connect?: string;
}
export async function providersFor(p: Providers, userId: string | null): Promise<Providers>; // p itself when forUser is unset
export function visionFor(cfg: Config, claude: ClaudeController | null): VisionProvider | null; // today's choice, moved out of detectProviders
// connections.ts
export const CONNECT_CLAUDE: string; // the exact text in Global Constraints
export class ClaudeConnections {
  constructor(ctx: Ctx, spawner?: ClaudeSpawner);
  forUser(base: Providers, userId: string | null): Promise<Providers>;
  folder(userId: string): string;                      // <dataDir>/claude/<userId>
  row(userId: string): Promise<{ kind: 'key' | 'account'; hint: string | null } | null>;
  saveKey(userId: string, key: string): Promise<void>;
  saveAccount(userId: string): Promise<void>;
  remove(userId: string): Promise<void>;
}
```

- [ ] **Step 1: Add migration 14**

```sql
CREATE TABLE claude_connections (
  user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('key','account')),
  secret text,
  hint text,
  revision uuid NOT NULL DEFAULT gen_random_uuid(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((kind = 'key') = (secret IS NOT NULL))
);
ALTER TABLE jobs ADD COLUMN user_id uuid REFERENCES users(id) ON DELETE SET NULL;
```

- [ ] **Step 2: Write the failing tests** (first registered user is the administrator, second is not)
  - When `base.claude` is null (the program is missing or switched off), `forUser` returns `base`: there is no owner's Claude to protect, and today's rules without Claude stay.
  - Administrator with no row, and `userId` null: `forUser(base, …)` returns `base` itself. Null only happens for work older than this change, because no route deletes a user.
  - Second user with no row: `claude` is null, `connect` equals `CONNECT_CLAUDE`, and `status.claude.reason` equals it too.
  - After `saveKey(second, 'sk-ant-test-1234')`: a `run()` through `forUser(...).claude` reaches the fake program with that key, `CLAUDE_CONFIG_DIR` equal to `folder(second)` and `ANTHROPIC_CONFIG_DIR` inside it. The stored `secret` does not contain the key. `row().hint` is `…1234`.
  - After `saveAccount(second)`: the environment has the same two folders and no `ANTHROPIC_API_KEY`.
  - Two calls to `forUser` return the same controller, so a usage limit is remembered; a limit on one person's controller leaves another person's working; after `saveKey` with a new key the next call returns a new controller.
  - A `secret` that cannot be decrypted gives the `connect` message, never `base`.
  - An administrator with a key uses the key, not the computer's Claude.
  - `visionFor` is applied to the swapped controller: `vision.name` starts `claude-code:` for a connected person. With no connection, `vision` is the Anthropic-key provider when the administrator has set that key, else null.
- [ ] **Step 3: Run and see them fail.**
- [ ] **Step 4: Implement.** Keep controllers in a `Map` from user id to `{ revision, controller }`; every save writes a new `revision`. Create the folder with mode `0o700`. `remove` deletes the row and then the person's folder; the path must be a direct child of `<dataDir>/claude`, and a user id that is not a UUID is refused.
- [ ] **Step 5: Run.** The new file and `settings.test.ts` pass; typecheck exits 0.
- [ ] **Step 6: Checkpoint.**

### Task 3: Work runs on its owner's Claude

**Files:** Modify `jobs.ts`, `app.ts`, `worker-main.ts`, `processing.ts`, `ai/production/handler.ts`, `ai/production/engine.ts`, `ai/clips/job.ts`, `ai/clips/find.ts`, `routes/ai.ts`, `routes/editing.ts`, `routes/production.ts`, `routes/clips.ts`, `routes/assets.ts`. Test: `own-claude.test.ts`.

**Interfaces consumed:** `providersFor`, `Providers.connect`, `ClaudeConnections`, `ClaudeRefusedError`.

**Interfaces produced:** `EnqueueOpts.userId?: string | null`; `JobRow.user_id: string | null`.

Whose Claude each kind of work uses:

| Work | Person | With no connection |
|---|---|---|
| Production stages, item redo, scene remake, resume | `production.created_by`, also when a teammate approves | The step fails with the message and can be run again after connecting. `export` still runs: it renders an approved film and needs no Claude |
| Clips | `clip_runs.created_by` | Today's rule-based clips; the run's note starts `Your Claude is not connected, so these were chosen by simple rules` |
| Media analysis (shot descriptions) | `jobs.user_id` | Today's "unavailable" result, with the message as the reason |
| Concept and "revise by description" routes | `req.user.id` | 409 with the message |

- [ ] **Step 1: Write the failing tests**
  - `enqueue` stores `userId`; a job queued from inside a job inherits `job.user_id`; an explicit `userId` wins.
  - An administrator and a second, connected user each run a one-stage production: each stage's `ec.providers.claude` is their own. The administrator approving a stage of the second user's production does not change that.
  - The second user, not connected: the stage ends `FAILED` with exactly `CONNECT_CLAUDE`, and the administrator's fake Claude was never started.
  - The same user's `export` stage runs.
  - A stage whose Claude throws `ClaudeRefusedError` ends `FAILED` with its message, also when it is thrown while a critic runs; a clips run ends `failed` with it (its job lists which errors a person may read, so add this one).
  - `POST /api/projects/:id/revise` by that user answers 409 with the message.
  - A usage limit on the second user's production pauses it; the administrator's production still runs. Resuming clears the latch of the second user's controller.
- [ ] **Step 2: Run and see them fail.**
- [ ] **Step 3: Implement.** Set `providers.forUser` once in `app.ts` and once in `worker-main.ts`. `enqueue` reads the parent job from its `ctx` when that is a `JobContext`. Stage, resume and clips jobs pass `created_by`; the jobs queued in `routes/assets.ts` and `routes/editing.ts` pass the person who asked. The production handler resolves the person's providers after the "no longer exists" checks and before the memory gate; the same object goes into `ExecCtx` and `completeStage`.
- [ ] **Step 4: Run in small batches.** The new file, `usage-limit`, `memory-gate`, `clips`, `item-actions`, `production`, `creative`, `critique`, `shot-resume` and `studio-shot` pass unedited; typecheck exits 0.
- [ ] **Step 5: Checkpoint.**

### Task 4: The API behind the Settings card

**Files:** Create `apps/server/src/routes/ownClaude.ts`. Modify `app.ts`, `settings.ts` (export `probeProvider`), `claude/connections.ts`, `routes/ai.ts`. Test: `own-claude.test.ts`.

**Interfaces produced** (all need a signed-in user, act only on that user, and allow 10 requests a minute):

| Route | Does |
|---|---|
| `GET /api/me/claude` | `{ kind: 'key' \| 'account' \| null, hint: string \| null, usesComputer: boolean, canSignInHere: boolean, signingIn: boolean }` |
| `PUT /api/me/claude/key` `{ apiKey }` | Checks the key with `probeProvider('anthropic', …)`, then saves it; 400 with the provider's message if refused |
| `POST /api/me/claude/sign-in` | Starts `claude auth login --claudeai` for that person; 202 |
| `POST /api/me/claude/check` | `checkStatus({ probeTask: true })` on the person's Claude |
| `DELETE /api/me/claude` | Signs out (`claude auth logout`) if it is an account, then `remove` |

- [ ] **Step 1: Write the failing tests**
  - No response, audit entry or log line contains a saved key.
  - One user cannot see or change another's connection; without a session every route answers 401.
  - A refused key is not saved, and an existing connection stays.
  - Sign-in: the fake program gets `['auth', 'login', '--claudeai']` with the person's folders and no key. When it ends and `['auth', 'status']` prints `{"loggedIn": true}`, the connection becomes `account`. With `{"loggedIn": false}`, nothing changes and `signingIn` is false again.
  - A sign-in not finished in 5 minutes is stopped, only that process, and a new one can start. A second request while one is open answers 409.
  - Sign-in from another computer answers 409 with `Signing in with a Claude account works only on the computer EDIT2 runs on for now. Use an API key here.`
  - `DELETE` removes the row and the person's folder and leaves a neighbour's folder alone.
- [ ] **Step 2: Run and see them fail.**
- [ ] **Step 3: Implement.** "Here" means `req.ip` is a loopback address and the `Host` header names `localhost`, `127.0.0.1` or `[::1]`. Keep the sign-in's input stream open, because the program may wait on it. `auth status` exits 1 when signed out, so read its JSON and not its exit code. Read only `loggedIn`: the output can hold account details, so never log it. `/api/claude/status` and `/api/claude/verify` answer for the asking person.
- [ ] **Step 4: Run.** The new file, `settings.test.ts`, `auth-lockdown.test.ts` and `isolation.test.ts` pass; typecheck exits 0.
- [ ] **Step 5: Checkpoint.**

### Task 5: The "Your Claude" card

**Files:** Modify `apps/web/src/pages/Settings.tsx`. Test: `e2e/own-claude.spec.ts`.

**Interfaces consumed:** Task 4's routes.

A `Panel` titled `Your Claude`, above "Your account", shown to everyone. It reuses `Badge`, `Input`, `Button`, `TestResult` and the `KeyField` layout.

- Badge: `API key …1234`, `Claude account`, `This computer's Claude` (administrator with none), or `Not connected`.
- Two choices with these texts: **Claude account**: "Uses your Pro, Max, Ultra or Team plan. You sign in on Anthropic's own page." **API key**: "Billed to your Claude Console account."
- While `signingIn`, show "Finish signing in in the browser window that opened" and ask the server again every 2 seconds.
- When `canSignInHere` is false, the sign-in button is disabled with Task 4's sentence beside it.
- **Check** shows the result; **Remove** asks first with `confirm()`, as `Production.tsx` does.

- [ ] **Step 1: Write the browser test** with the API faked at the network layer: the four badges, saving a key empties the field, a refused key shows the reason, the disabled sign-in state, and no sideways scrolling at 1280 and 390 px.
- [ ] **Step 2: Implement, then look at it** in a browser at both widths, light and dark.
- [ ] **Step 3: Run.** Typecheck exits 0. The browser test runs on CI.
- [ ] **Step 4: Checkpoint.**

### Task 6: Documents and proof

**Files:** Modify `README.md`, `DEPLOYMENT.md`, `CHANGELOG.md`, the spec's status line.

- [ ] **Step 1: Document** both ways to connect, who pays, that sign-ins live in `<dataDir>/claude` (so back up and protect that folder like the database), and that account sign-in on a hosted server waits for part 4.
- [ ] **Step 2: Full suite and browser checks on CI.** Needs a push, so it needs the user's yes.
- [ ] **Step 3: Live check, with the user's yes.** Sign in through the card on this computer, run **Check**, then one "revise by description". Confirm the program waits for the browser and returns. With a Console key, repeat.
- [ ] **Step 4: Report** what passed, what was skipped, and close the tracker items that are done.

## Known and left alone

- The design's "last checked" time is dropped: the card checks on demand, so nothing would read it.
- `handler.ts` already has an older uncommitted change. Commit that first, so the two stay separate.
- On Linux the scrub setting also isolates a worker's processes. Part 4 checks that film workers still run there.
- `worker-main.ts` (the separate worker) has no production handlers today, so hosted productions need the built-in worker. Part 4 decides.
- The administrator's Anthropic key in Settings still serves shot descriptions for people without a Claude, as today.
