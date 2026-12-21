# EDIT2

A unified professional video production app: a manual multitrack editor **and** an AI Production mode
powered by **Claude Code**: this computer's, or each person's own Claude (see below). Upload footage/audio — or just an idea — then sync,
cut, caption, add graphics, mix, check and export a real MP4. Every AI/rule decision is inspectable and
editable. Built as an isolated fork of the proven `EDIT` engine; see **`EDIT2_HANDOFF.md`** for exactly
what works, what is scaffolded, and what is blocked.

## Run locally (Windows, one click)

**Double-click `START_EDIT2.bat`** — it checks Node/ffmpeg/Claude, does first-run setup, starts the
server, waits for health, and opens `http://127.0.0.1:8799`. Then `STOP_EDIT2.bat` / `EDIT2_STATUS.bat`.

Requirements: Node 22+, ffmpeg/ffprobe on PATH (or `FFMPEG_PATH`/`FFPROBE_PATH`), and the `claude` CLI
installed & signed in for AI features (the manual editor works without it).

### Manual / cross-platform
```bash
npm install
npm run build          # builds the web app into apps/web/dist
npm start              # API + inline worker + built UI on http://127.0.0.1:8799
# or, for development with hot reload:
npm run dev            # API on :8799, Vite on :5273 (proxies /api)
```

With no `DATABASE_URL`, an embedded Postgres (PGlite) is created under `./data`. First start takes ~1 minute while it initialises. Internal package scope is `@cutroom/*`; brand is `BRAND_NAME` (default `EDIT2`).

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
dismiss each one and make the reels. It needs transcription, and YouTube links need `yt-dlp` (`pip install yt-dlp`, or set `YT_DLP_PATH`).

## Cloud rendering (optional)

Renders run on this computer unless someone ticks **Render in the cloud** for one. Those run on GitHub Actions in a **private**
repository of yours; a public one is refused. Set it up once, with the GitHub CLI signed in (`gh auth login`):

```bash
npm run cloud:setup -- owner/edit2-renders   # makes the private repository if needed and adds the render workflow
```

Then enter `owner/edit2-renders` in **Settings → General → Cloud render repository** (or set `CLOUD_RENDER_REPO`). The media a film
uses is uploaded there and deleted when the render ends. Private repositories use your GitHub plan's Actions minutes.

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
