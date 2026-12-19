# Security model

## Trust boundaries
Browser ↔ API (untrusted input), uploaded media (untrusted bytes parsed by ffmpeg), AI providers (untrusted output), storage/DB (trusted, private).

## Controls in place
- **Auth**: scrypt (N=2^15) password hashes; 32-byte random session tokens stored as SHA-256; `HttpOnly`, `SameSite=Lax`, `Secure` in production; logout deletes the session; constant-time compare and dummy hash for unknown emails.
- **CSRF**: every non-GET `/api/*` request must send `X-Requested-With: cutroom` (forces CORS preflight; no CORS is enabled) and, if present, a same-host `Origin`.
- **Authorization / IDOR**: every project/asset/job/export/suggestion/version route resolves ownership through `workspace_members`; foreign and missing IDs both return 404. Viewers are read-only; only owners delete/restore.
- **Accounts**: the first account (the administrator) needs a one-time setup code from `DATA_DIR/setup-code.txt`, so nobody who merely reaches a new instance can claim it; later accounts need a pending invite unless `REGISTRATION=open`.
- **Rate limits**: 600 req/min/IP globally, 10/min on register/login, and 10 failed sign-ins per account per 15 minutes from any address. The client address comes from `X-Forwarded-For` only through `TRUST_PROXY_HOPS` proxies, so it cannot be forged to dodge limits.
- **Validation**: zod schemas on every body; UUID checks on params; timeline documents validated (schema + overlap/consistency) before every write.
- **Uploads**: streamed to a random temp name (`wx`), size limit, per-request file count and per-project asset limits; type detected from content (ffprobe container whitelist, or a strict SRT/VTT parse) — never from extension or client MIME; client filename is display-only; storage keys are server-generated and checked against a `[a-z0-9/_.-]` whitelist with root-escape protection; ffprobe errors are stripped of server paths.
- **ffmpeg**: spawned with argument arrays (no shell), `-protocol_whitelist file` on every input (blocks http/concat/playlist tricks), per-job timeouts and abort-on-cancel, optional thread cap, render graph built from validated numbers and server keys only; ASS text is escaped.
- **Upload capacity**: at most `MAX_OPEN_UPLOADS` uploads in progress per person, uploads in progress count towards the project's asset limit, and every upload must leave `MIN_FREE_DISK_MB` free on the storage drive. Upload errors return EDIT2's own messages only; system errors go to the log.
- **Resumable uploads**: sessions belong to the creating user and are re-authorised against the project on every call; the server's file length is the only offset authority; chunks are capped (32 MB), bytes beyond the declared size are rejected and truncated; content validation and dedupe run at completion exactly as for multipart; idle sessions expire after 24 h.
- **Team access**: invites are single-use, 7-day, bound to the invited email (accepting with another account is refused), tokens stored as SHA-256 and shown once; only owners invite, change roles or remove members; the owner can't be removed or demoted; removal takes effect on the next request. New projects default to the creator's own workspace.
- **S3 storage**: private bucket; media reaches browsers only through short-lived presigned GET URLs issued after the normal access check (`SIGNED_URL_TTL_SEC`, default 15 min); small derived files are proxied; CSP allows the bucket origin for media only.
- **Instance settings**: only administrators (first account; `users.is_admin`) can read or change them; API keys are encrypted with AES-256-GCM (`SETTINGS_KEY`, else a 0600 key file in the data dir), only a 4-character hint is ever returned, and every change is audited. "Test" calls the provider's model-list endpoint with the key server-side. The Whisper path must name a Python executable that exists. Password change signs out all other sessions.
- **Agent workers** (Claude Code shot and crew jobs): each runs in its own job folder with deny rules on its helper, checks, rules and settings; the helper runs only the verbs its job lists (it refuses everything when none are listed) and confines every path to the folder; workers and every child they start get the environment without the server's secrets (database URL, settings key, S3 and provider keys).
- **Clip links**: only `https` on public IPv4 addresses. Every redirect is checked again and the connection is pinned to the address that was checked, so a link cannot reach this network. Of a YouTube link only the 11-character video id reaches `yt-dlp`. Size and length are capped.
- **Cloud rendering**: off until an administrator names a repository, and used only for a render where someone chose it. The repository must be private, which is asked again before every upload. The GitHub CLI keeps its own sign-in, so EDIT2 holds no token. The files are deleted when the render ends; a failed delete is shown on the export, and files left by a crash go with the next cloud render.
- **Client review links**: a random token stored as SHA-256, valid 14 days, revocable, showing one finished export read-only; unknown, expired and withdrawn links answer the same 404; the client's answer is recorded and re-runs nothing.
- **Stock downloads**: signed references, listed https hosts only, private addresses blocked on every redirect, and bodies read only up to their size cap.
- **Headers**: CSP (`default-src 'self'`, no inline scripts), `X-Frame-Options: DENY`, `nosniff`, `Referrer-Policy`.
- **Secrets**: only from environment; never sent to the client; request logs redact cookie/authorization.
- **Audit log**: register/login/failed login, project create/update/delete/restore/duplicate, uploads, deletes, sync approval, exports/downloads.
- **Retention**: expired sessions purged; temp files >24 h removed; projects deleted >30 days ago have media, exports and rows purged (shared files kept while referenced).

## Known gaps (accepted for now, must be addressed before public launch)
- No malware scanning of uploads (media is only ever parsed by ffmpeg, never executed or served with active content types).
- No OS-level sandbox/cgroup memory limit around ffmpeg on Windows; run workers in containers with CPU/memory limits in production.
- Signed S3 URLs work for anyone holding them until they expire (standard presigned-URL behaviour); keep the TTL short.
- Invite links are delivered by the owner (no email sending); anyone who obtains a link still needs the invited account.
- No email verification, password reset, or MFA.
- `/api/health` is public and reports only whether Claude Code is available.
- Without `SETTINGS_KEY`, the key that encrypts saved API keys lives in the data folder, so a backup of that folder can decrypt them. Set `SETTINGS_KEY` in production (refusing to start without it would lock existing installs out of their saved keys).
- Not yet verified: that HyperFrames' Chrome (run with `--no-sandbox`) blocks network and `file://` reads for worker-written pages, and that the `load(` check before Sculta covers every way a script can read a file.
