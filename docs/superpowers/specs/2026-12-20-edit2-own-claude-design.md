# Each person's own Claude: hybrid brain and cloud rendering

Date: 2026-12-20. Status: approved by the user on 2026-12-20, except the account column of part 2, which the
first test changed and which waits for a new yes. Part 1 (each person's own Claude) is built on `edit2-0.8`, not yet
committed; its browser test and full suite wait for a CI run. Parts 2 to 4 are not started.

Requested by the user on 2026-12-20: "make this edit2 a platform where people connect thier claude account using api keys
or thier claude acc [...] and the rendeing uses claude's own clouds instead of thier laptops". Then: "preserve our system,
change the rendering machine alone and the brain [...] now make a hybrid which allows api and accounts".

Who and why (their words): "for a editor using claude - right now they cant edit easily, it takes time for setup and actual
edits". They want each step wrapped "with necessary instructions and tools for claude to edit being token efficient".

Tracker: `edit2-5ux` (M8 cloud workers) covers part 3. Parts 1, 2 and 4 get their own issues once this is approved.

## Goals

- Each person connects their own Claude, with an API key or a Claude account. Both work for every step.
- Claude's cloud does the rendering, so the laptop does not.
- The stages, approvals, item decisions, timeline, craft packs, critics, checks and mastering stay as they are.

## Not goals

- No new pipeline, editor or stage. No billing or reselling of Claude usage. No "Sign in with Claude" button for EDIT2's own
  login: it shares a name and email only, and cannot power any work.
- Shortening the crew's instructions. It is worth doing for token use, but it changes output quality, so it is separate work.

## What would make this a failure

- One person's job running on another person's Claude.
- A Claude login or key visible to EDIT2's logs, another person, or a worker's job folder.
- A render that looks finished but was not checked.

## Anthropic's rules that shape this

Read on 2026-12-20 in Claude Code's "Legal and compliance" page.

- A product may host Claude Code if the program is unmodified, every built-in sign-in method stays available, and each person
  uses their own API key or plan. This needs Anthropic's Commercial Terms.
- A product may not offer Claude.ai login of its own, or collect, store or pass along Claude.ai logins or session tokens.
  Signing in has to go through Anthropic's own flow.
- EDIT2 may not pay for or resell other people's Claude usage. So nobody else may run on the owner's Claude.
- "Claude" and "Anthropic" may not be part of the product's name or logo.

Open point: on a server, Claude Code keeps each person's login in a folder on that server. Anthropic allows hosting, and also
says developers may not store logins. How the two fit for EDIT2 should be confirmed with Anthropic before strangers sign up,
together with whether a product may keep its users' task tokens for part 2.

## Approaches considered

| | What changes | Trade-off |
|---|---|---|
| **A. Same program, each person's own sign-in (chosen)** | Who a Claude call runs as, and where heavy jobs run | Smallest change; both connections share one path |
| B. Call the Claude API directly for key users, and the program for account users | Every one of the 14 Claude call sites needs two versions | Two brains to test and keep equal in quality |
| C. Move the whole edit into a Claude cloud session | The stages, approvals and timeline move or get lost | Breaks "preserve our system" |

The user chose the hybrid and asked to preserve the system. A is the builder's recommendation for doing that.

## Part 1: the brain

Today one `ClaudeController` is built at start-up and shared by everyone. It runs the installed `claude` program.

- New table `claude_connections`: one row per person, `kind` (`key` or `account`), the encrypted key for `key`, and when it
  was last checked. Keys use the existing `encrypt`/`decrypt` in `settings.ts` and never return to the browser.
- The controller takes extra environment values. Nothing else about how it calls Claude changes.
  - `key`: the person's `ANTHROPIC_API_KEY`, plus an empty settings folder of their own (`CLAUDE_CONFIG_DIR`).
  - `account`: only `CLAUDE_CONFIG_DIR`, a private folder where Claude Code keeps that person's sign-in. EDIT2 never opens it.
- `childEnv` currently deletes `ANTHROPIC_API_KEY` after adding extra values, which would delete the person's key too. The
  server's own secrets must be removed first and the person's value added after.
- One function, `providersFor(userId)`, returns the existing providers with `claude` and `vision` swapped for that person's.
  It is called where work starts: the production, resume, clips and analysis jobs, and the AI, editing and item routes.
  The stages keep reading `ec.providers.claude`.
- Productions and clip runs already store `created_by`. Other jobs get a `user_id` column, passed on to jobs they queue.
  A production runs on the Claude of the person who created it, including when a teammate approves a step.
- Usage limits are held per controller, so one person reaching a limit pauses only their own productions.
- No connection: the step stops with "Connect your Claude". The computer's own signed-in Claude stays available to the
  administrator only, so today's setup keeps working unchanged.

Settings gets one card:

```
Your Claude                                        Connected: API key ...4f2a
( ) Claude account   uses your Pro, Max, Ultra or Team plan      [Sign in]
(*) API key          billed to your Claude Console account       [Replace] [Remove]
[Check connection]
```

- **Sign in** runs the real `claude auth login`, which opens Anthropic's page, where Google sign-in is available.
- On EDIT2's own computer the browser opens there. On a server Claude Code asks for a code to be pasted into its terminal,
  so part 4 gives the person a terminal window running the real program, not an EDIT2 form.

## Part 2: the rendering machine

`render.ts` chooses the machine in one line, and `cloudRender` already packs a render into a folder: the full ffmpeg command,
the filter graph, captions, fonts and media. The folder stays; only the way it travels is new.

One new function, `runCloudJob(folder, command)`, returns the output files. It has two ways to travel:

| | API key | Claude account |
|---|---|---|
| Runs in | Claude Managed Agents (beta) | A saved cloud task in the person's account, started through its API trigger (research preview) |
| Files in | Files API, then mounted | Links that expire |
| Film back | `/mnt/session/outputs`, then the Files API | Uploaded to an expiring link in the storage bucket |
| Machine | up to 8 GB RAM, 10 GB disk | about 4 CPUs, 16 GB RAM, 30 GB disk |
| Limit per media file | 500 MB | none known; the disk is the limit |
| Cost to the person | $0.08 per running hour, plus Claude usage | counts toward their plan; at most 30 starts an hour |
| Needs | `@anthropic-ai/sdk` (new dependency) | an S3 or R2 bucket; `apt install ffmpeg` at the start |

- Claude's only job here is to start one script and wait, so it uses few tokens. Haiku 5.5 runs it on the key route
  (builder's call). The account route uses the model the person's cloud sessions use.
- The script writes a result file with ffmpeg's exit code. EDIT2 waits for that file, never for Claude saying it is done.
- The film is then checked and mastered by the same code as a local render. Those passes still run where EDIT2 runs.
- Expiring links are for one file each and stop working after the job's limit. The start request carries one link, to the
  job's list of files.
- Uploaded files and the API session are deleted when the job ends, also after a failure or a cancel.
- Account route, once per person: they create the task on claude.ai from text EDIT2 shows, add an API trigger, and paste its
  address and token into EDIT2. The token can only start that one task, is stored encrypted, and they can revoke it any time.
- The script the task runs is fixed and lives in EDIT2's public repository, which the task clones. The start request is treated
  as data only, so a leaked token cannot make the task run other code. The person needs GitHub connected to Claude for the clone.
- A repeated start request makes a second session, so EDIT2 sends it once per attempt and never retries a request whose answer it lost
  without first looking for that attempt's result file.
- A project too big for the person's machine is refused before uploading, with the reason and the local option.
- The GitHub Actions renderer stays until this one has proved itself on real films. Removing it is a separate decision.

## Part 3: the heavy creative work

Animated shots and crew workers also render, with a browser that needed 2 to 5 GB of RAM per shot in the 2026-12-06 spike.
Each already runs in a self-contained job folder and returns files that are checked before use. They go through the same
`runCloudJob`, with the role's own prompt in place of a fixed command. `helper.mjs` has this computer's paths written into it,
so the cloud copy gets the cloud's paths and installs HyperFrames first.

With this, the laptop needs no free memory for shots, and the memory pause applies only to work that stays local.

## Part 4: opening it to other people

EDIT2 is online, with Postgres and a bucket. `render.yaml` is ready but no service exists. Before strangers can sign up:

- Part 3 is in use, so no person's worker runs commands on the shared server.
- Each person's Claude folder is out of reach of every other person's jobs. This gets its own security review.
- The Commercial Terms are accepted by the user, and the open point above is answered.

## Testing

- Unit: the person's key reaches the program and the server's own secrets do not; a job never picks another person's
  connection; no connection gives the clear message; a limit pauses only its owner; a result file with a failure fails the
  render; clean-up runs after failure and cancel. The program and both clouds are faked.
- On CI, not the laptop: the full suite, and browser checks of the Settings card at desktop and phone widths.
- Live, with the user's yes each time, because it uses their Claude.

## Tested, and not proven yet

Found on 2026-12-20 with Claude Code 2.1.353:

- `claude --cloud "task"` refuses to start from a program: "--cloud requires an interactive terminal". Nothing was uploaded.
  EDIT2 does not fake a terminal to get past that. The API trigger is the documented way for an app to start a cloud run.
- Baseline: this laptop renders the 30 s test (1080p in, 1080x1920 out, captions, loudness, x264 medium) in 27.8 s.

Built on 2026-12-22 (account route only): `docs/superpowers/plans/2026-12-22-edit2-own-claude-cloud-render.md`. Anthropic's docs settle
point 4 as far as they go: a task is described as having a repository, and runs need GitHub connected.

Still open:

1. Whether a cloud run finishes the script with nobody watching, and can install ffmpeg. These runs start in auto mode.
2. Render speed on either machine.
3. Sending a film from a cloud run to an expiring link. Needs a bucket.
4. Whether a task with an API trigger can do without a repository, which would spare people the GitHub step.
5. Any of the API-key route, which needs a Console key.

If 1 fails, the account route falls back to a button that opens claude.ai/code with the job filled in, and the person presses send.

## Order

Test, then part 1, part 2, part 3, part 4. Each part is useful by itself and leaves EDIT2 working.

## Left to the builder

File names, the wording of messages, how often to check for the result file, and the size limits inside the machines above.
