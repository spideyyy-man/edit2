# EDIT2

A unified professional video production app: a manual multitrack editor **and** an AI Production mode
powered by **Claude Code**: this computer's, or each person's own Claude (see below). Upload footage/audio — or just an idea — then sync,
cut, caption, add graphics, mix, check and export a real MP4. Every AI/rule decision is inspectable and
editable. Built as an isolated fork of the proven `EDIT` engine; see **`EDIT2_HANDOFF.md`** for exactly
what works, what is scaffolded, and what is blocked.

## Run it

You need a computer with about 5 GB free, an internet connection for the first run, and a Claude account.

1. Install **Node.js 22 or newer** (the LTS version) from [nodejs.org](https://nodejs.org).
2. Get EDIT2: on GitHub choose **Code → Download ZIP** and unpack it, or `git clone` it.
3. Start it:
   - **Windows**: double-click `START_EDIT2.bat`.
   - **macOS and Linux**: open a terminal in the folder and run `sh start.sh`.
4. The first start downloads what is missing (up to 1.5 GB) and takes several minutes. Then your browser opens EDIT2.
   Create your account there; the first one is the administrator.
5. Go to **Settings → Your Claude** and sign in.

| | Windows | macOS and Linux |
|---|---|---|
| Stop | `STOP_EDIT2.bat` | `sh stop.sh` |
| Check what works | `EDIT2_STATUS.bat` | `node scripts/launch.mjs status` |

Forgot your password? Run `node scripts/launch.mjs reset-password you@example.com` in the EDIT2 folder; it shows a one-time code for the sign-in page.

After getting a newer version, stop and start EDIT2: it updates its packages and the web app by itself.

### What the setup installs

Setup uses what your computer already has and fetches the rest into the EDIT2 folder, without administrator rights: ffmpeg,
Claude Code, Python with the transcription tools, a voice (Piper), yt-dlp and Sculta. The browser for rendering scenes and the
speech model go to `.cache` in your home folder. If an optional tool cannot be installed, EDIT2 still starts, and the window says
which feature is missing and what to do. Run `npm run setup` to try again, or `npm run setup -- --check` to only look.

Each download is a fixed version from its project's own site. ffmpeg, yt-dlp, Sculta, uv (which installs Python) and the voice are
checked against the sha256 in `scripts/setup.mjs`; npm, uv and HyperFrames check or fetch the rest their own way.

### For development
```bash
npm run setup
npm start              # API + inline worker + built UI on http://127.0.0.1:8799
npm run dev            # or with hot reload: API on :8799, Vite on :5273 (proxies /api)
```

With no `DATABASE_URL`, an embedded Postgres (PGlite) is created under `./data`. Its first start takes about a minute. Internal package scope is `@cutroom/*`; brand is `BRAND_NAME` (default `EDIT2`).

## Your own Claude

Each person connects their own Claude in **Settings → Your Claude**, and all their AI work (productions, clips, shot
descriptions, "revise by description") runs on it:

- **Claude account**: uses their Pro, Max, Ultra or Team plan. They sign in on Anthropic's own page, which opens in a
  browser on the computer EDIT2 runs on, so for now this works only there. EDIT2 never sees the password or the sign-in.
- **API key**: billed to their Claude Console account. The key is checked with Anthropic (free) and stored encrypted.

The administrator's work uses this computer's signed-in Claude Code unless they connect their own. Everyone else needs
their own: without it a step stops and asks them to connect (an export still renders, and Clips falls back to simple rules).
Sign-ins are kept in `DATA_DIR/claude/<user id>`, one folder per person.

## Clips

**Clips** turns one long video into captioned vertical reels. Upload a file, paste a YouTube link or a direct `https` link to a
video. Claude picks the moments from the transcript (simple rules do it when Claude is not connected); you approve, change or
dismiss each one and make the reels. It needs transcription, and YouTube links need `yt-dlp`; setup installs both.

## Cloud rendering (optional)

Renders run on this computer unless someone ticks **Render in the cloud** for one. Those run on GitHub Actions in a **private**
repository of yours; a public one is refused. Set it up once, with the GitHub CLI signed in (`gh auth login`):

```bash
npm run cloud:setup -- owner/edit2-renders   # makes the private repository if needed and adds the render workflow
```

Then enter `owner/edit2-renders` in **Settings → General → Cloud render repository** (or set `CLOUD_RENDER_REPO`). The media a film
uses is uploaded there and deleted when the render ends. Private repositories use your GitHub plan's Actions minutes.

### On each person's own Claude

A person can also render on their own claude.ai account (Pro, Max, Ultra, Team or Enterprise). Not proven on a real account yet.

1. An administrator sets a private bucket: `S3_BUCKET` and the other `S3_*` settings in `DEPLOYMENT.md`. `STORAGE` can stay `local`.
2. The person follows the steps in **Settings → Your Claude → Render on your Claude** once: they save a task on claude.ai and paste
   its API address and token into EDIT2. claude.ai needs GitHub connected for this.

From then on their *Render in the cloud* uses that task instead of GitHub Actions. Each render counts toward their Claude plan.
The media goes to the bucket under `cloud/` and is deleted when the render ends. A film with more than 12 GB of media has to
render on this computer. Forks: the task copies the default branch of `spideyyy-man/edit2`, named in `claude/cloudTasks.ts`.

## Verify

```bash
npm test               # unit + real-media integration + crash recovery (needs ffmpeg)
npm run e2e            # Playwright browser journey (uses installed Edge; E2E_CHANNEL=chromium to change)
npm run test:large     # opt-in 1.1 GB upload test
npm run typecheck
```

## Docs

| File | What it covers |
|---|---|
| [AGENTS.md](AGENTS.md) | Context for future agent sessions (Claude Code / ChatGPT) |
| [PROJECT.md](PROJECT.md) | Scope and feature status |
| [ARCHITECTURE.md](ARCHITECTURE.md) | Architecture, data model, decisions |
| [IMPLEMENTATION_PLAN.md](IMPLEMENTATION_PLAN.md) | Phases, status, what's left |
| [SECURITY.md](SECURITY.md) | Threat model and controls |
| [TESTING.md](TESTING.md) | Test strategy and latest results |
| [CHANGELOG.md](CHANGELOG.md) | Changes |
| [DEPLOYMENT.md](DEPLOYMENT.md) | Environment variables, production setup |
