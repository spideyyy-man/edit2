# Security model

## Trust boundaries
Browser ↔ API (untrusted input), uploaded media (untrusted bytes parsed by ffmpeg), AI providers (untrusted output), storage/DB (trusted, private).

## Controls in place
- **Auth**: scrypt (N=2^15) password hashes; 32-byte random session tokens stored as SHA-256; `HttpOnly`, `SameSite=Lax`, `Secure` in production; logout deletes the session; constant-time compare and dummy hash for unknown emails.
- **CSRF**: every non-GET `/api/*` request must send `X-Requested-With: cutroom` (forces CORS preflight; no CORS is enabled) and, if present, a same-host `Origin`.
- **Authorization / IDOR**: every project/asset/job/export/suggestion/version route resolves ownership through `workspace_members`; foreign and missing IDs both return 404. Viewers are read-only; only owners delete/restore.
- **Rate limits**: 600 req/min/IP globally, 10/min on register/login.
- **Validation**: zod schemas on every body; UUID checks on params; timeline documents validated (schema + overlap/consistency) before every write.
- **Uploads**: streamed to a random temp name (`wx`), size limit, per-request file count and per-project asset limits; type detected from content (ffprobe container whitelist, or a strict SRT/VTT parse) — never from extension or client MIME; client filename is display-only; storage keys are server-generated and checked against a `[a-z0-9/_.-]` whitelist with root-escape protection; ffprobe errors are stripped of server paths.
- **ffmpeg**: spawned with argument arrays (no shell), `-protocol_whitelist file` on every input (blocks http/concat/playlist tricks), per-job timeouts and abort-on-cancel, optional thread cap, render graph built from validated numbers and server keys only; ASS text is escaped.
- **Resumable uploads**: sessions belong to the creating user and are re-authorised against the project on every call; the server's file length is the only offset authority; chunks are capped (32 MB), bytes beyond the declared size are rejected and truncated; content validation and dedupe run at completion exactly as for multipart; idle sessions expire after 24 h.
- **Team access**: invites are single-use, 7-day, bound to the invited email (accepting with another account is refused), tokens stored as SHA-256 and shown once; only owners invite, change roles or remove members; the owner can't be removed or demoted; removal takes effect on the next request. New projects default to the creator's own workspace.
- **S3 storage**: private bucket; media reaches browsers only through short-lived presigned GET URLs issued after the normal access check (`SIGNED_URL_TTL_SEC`, default 15 min); small derived files are proxied; CSP allows the bucket origin for media only.
- **Instance settings**: only administrators (first account; `users.is_admin`) can read or change them; API keys are encrypted with AES-256-GCM (`SETTINGS_KEY`, else a 0600 key file in the data dir), only a 4-character hint is ever returned, and every change is audited. "Test" calls the provider's model-list endpoint with the key server-side. The Whisper path must name a Python executable that exists. Password change signs out all other sessions.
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
- `/api/health` is public and reports which AI providers are configured (no secrets).
