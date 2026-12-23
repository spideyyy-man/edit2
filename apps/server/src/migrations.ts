// Append-only. Never edit a migration that has shipped; add a new one.
export const MIGRATIONS: string[] = [
  `
CREATE TABLE users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text NOT NULL UNIQUE,
  password_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE sessions (
  id text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  user_agent text
);
CREATE INDEX sessions_user_idx ON sessions(user_id);

CREATE TABLE workspaces (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  owner_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE workspace_members (
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('owner','editor','viewer')),
  PRIMARY KEY (workspace_id, user_id)
);
CREATE INDEX workspace_members_user_idx ON workspace_members(user_id);

CREATE TABLE projects (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  name text NOT NULL,
  settings jsonb NOT NULL,
  stage text NOT NULL DEFAULT 'import',
  thumbnail_asset_id uuid,
  archived_at timestamptz,
  deleted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX projects_ws_idx ON projects(workspace_id, updated_at DESC);

CREATE TABLE assets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('video','audio','image','subtitle')),
  role text NOT NULL DEFAULT 'other',
  name text NOT NULL,
  original_name text NOT NULL,
  storage_key text NOT NULL,
  size bigint NOT NULL,
  sha256 text NOT NULL,
  mime text NOT NULL,
  status text NOT NULL DEFAULT 'processing' CHECK (status IN ('processing','ready','failed')),
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  description text NOT NULL DEFAULT '',
  tags text[] NOT NULL DEFAULT '{}',
  error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);
CREATE INDEX assets_project_idx ON assets(project_id, created_at);
CREATE UNIQUE INDEX assets_dedupe_idx ON assets(project_id, sha256) WHERE deleted_at IS NULL;

CREATE TABLE jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  asset_id uuid REFERENCES assets(id) ON DELETE SET NULL,
  type text NOT NULL,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','succeeded','failed','cancelled')),
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  result jsonb,
  error text,
  progress real NOT NULL DEFAULT 0,
  attempts int NOT NULL DEFAULT 0,
  max_attempts int NOT NULL DEFAULT 2,
  timeout_ms int NOT NULL,
  dedupe_key text,
  run_after timestamptz NOT NULL DEFAULT now(),
  locked_at timestamptz,
  locked_by text,
  created_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz,
  finished_at timestamptz
);
CREATE INDEX jobs_claim_idx ON jobs(status, run_after);
CREATE INDEX jobs_project_idx ON jobs(project_id, created_at DESC);
CREATE UNIQUE INDEX jobs_dedupe_idx ON jobs(dedupe_key) WHERE status IN ('queued','running');

CREATE TABLE job_events (
  id bigserial PRIMARY KEY,
  job_id uuid NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  at timestamptz NOT NULL DEFAULT now(),
  level text NOT NULL,
  message text NOT NULL
);
CREATE INDEX job_events_job_idx ON job_events(job_id, id);

CREATE TABLE analysis_results (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  asset_id uuid NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  kind text NOT NULL,
  method text NOT NULL,
  provider text NOT NULL,
  source text NOT NULL CHECK (source IN ('real','manual','rule','unavailable')),
  data jsonb NOT NULL,
  error text,
  approval text NOT NULL DEFAULT 'pending' CHECK (approval IN ('pending','approved','rejected')),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (asset_id, kind)
);

CREATE TABLE transcripts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  asset_id uuid NOT NULL UNIQUE REFERENCES assets(id) ON DELETE CASCADE,
  provider text NOT NULL,
  source text NOT NULL CHECK (source IN ('real','manual')),
  language text,
  text text NOT NULL,
  segments jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE sync_records (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  video_asset_id uuid NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  audio_asset_id uuid NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  offset_ms int NOT NULL DEFAULT 0,
  confidence real,
  method text NOT NULL,
  detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  approved boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (project_id, video_asset_id)
);

CREATE TABLE suggestions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('cut','broll')),
  batch text NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','accepted','rejected','applied')),
  payload jsonb NOT NULL,
  reason text NOT NULL,
  confidence real,
  method text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX suggestions_project_idx ON suggestions(project_id, kind, created_at);

CREATE TABLE timelines (
  project_id uuid PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  revision int NOT NULL DEFAULT 1,
  data jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE project_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  revision int NOT NULL,
  label text NOT NULL,
  data jsonb NOT NULL,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX project_versions_idx ON project_versions(project_id, created_at DESC);

CREATE TABLE exports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  job_id uuid REFERENCES jobs(id) ON DELETE SET NULL,
  settings jsonb NOT NULL,
  timeline_revision int NOT NULL,
  status text NOT NULL DEFAULT 'queued',
  storage_key text,
  size bigint,
  probe jsonb,
  qc jsonb,
  error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);
CREATE INDEX exports_project_idx ON exports(project_id, created_at DESC);

CREATE TABLE audit_log (
  id bigserial PRIMARY KEY,
  user_id uuid,
  project_id uuid,
  action text NOT NULL,
  detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  at timestamptz NOT NULL DEFAULT now()
);
`,
  // 2: resumable uploads + workspace invitations
  `
CREATE TABLE uploads (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name text NOT NULL,
  size bigint NOT NULL CHECK (size > 0),
  role text,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','completed','aborted')),
  asset_id uuid REFERENCES assets(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX uploads_project_idx ON uploads(project_id, status);

CREATE TABLE workspace_invites (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  email text NOT NULL,
  role text NOT NULL CHECK (role IN ('editor','viewer')),
  token_hash text NOT NULL UNIQUE,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  accepted_by uuid REFERENCES users(id) ON DELETE SET NULL,
  accepted_at timestamptz,
  revoked_at timestamptz,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX workspace_invites_ws_idx ON workspace_invites(workspace_id, created_at DESC);
`,
  // 3: instance settings (admin-editable) and admin flag
  `
ALTER TABLE users ADD COLUMN is_admin boolean NOT NULL DEFAULT false;
UPDATE users SET is_admin = true WHERE id = (SELECT id FROM users ORDER BY created_at LIMIT 1);
CREATE TABLE app_settings (
  id int PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  revision int NOT NULL DEFAULT 0,
  data jsonb NOT NULL DEFAULT '{}'::jsonb,
  secrets jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_by uuid REFERENCES users(id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO app_settings(id) VALUES (1);
`,
  // 4: AI Production — persistent, resumable, approval-driven workflow engine.
  // A production is anchored to a project (reusing its assets, timeline, exports and render path).
  // Stages carry their own IO, status, dependency edges, versioned history and persisted approvals,
  // so progress survives a browser close or a server restart and nothing approved is silently lost.
  `
CREATE TABLE productions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  title text NOT NULL,
  scenario text NOT NULL CHECK (scenario IN ('video_plus_audio','audio_only','video_only','idea_only')),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','completed','failed','cancelled')),
  -- intake result, settings snapshot, audio content type, chosen options.
  config jsonb NOT NULL DEFAULT '{}'::jsonb,
  -- original idea text and the asset ids present at creation.
  inputs jsonb NOT NULL DEFAULT '{}'::jsonb,
  current_stage text,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX productions_project_idx ON productions(project_id, created_at DESC);

CREATE TABLE production_stages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  production_id uuid NOT NULL REFERENCES productions(id) ON DELETE CASCADE,
  stage_key text NOT NULL,
  seq int NOT NULL,
  title text NOT NULL,
  kind text NOT NULL DEFAULT 'technical' CHECK (kind IN ('technical','creative')),
  status text NOT NULL DEFAULT 'NOT_STARTED'
    CHECK (status IN ('NOT_STARTED','PROCESSING','AWAITING_APPROVAL','APPROVED','REJECTED','REVISION_REQUESTED','FAILED','SKIPPED')),
  requires_approval boolean NOT NULL DEFAULT false,
  depends_on text[] NOT NULL DEFAULT '{}',
  inputs jsonb,
  outputs jsonb,
  reasoning text NOT NULL DEFAULT '',
  -- most recent user feedback that a re-run must address.
  feedback text,
  job_id uuid REFERENCES jobs(id) ON DELETE SET NULL,
  error text,
  -- bumps on every (re)run so approvals and history pin to an exact output.
  version int NOT NULL DEFAULT 0,
  -- set when an upstream change invalidated a previously-approved stage.
  stale boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (production_id, stage_key)
);
CREATE INDEX production_stages_prod_idx ON production_stages(production_id, seq);

CREATE TABLE production_stage_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  stage_id uuid NOT NULL REFERENCES production_stages(id) ON DELETE CASCADE,
  version int NOT NULL,
  outputs jsonb,
  reasoning text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX production_stage_versions_idx ON production_stage_versions(stage_id, version DESC);

CREATE TABLE production_approvals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  stage_id uuid NOT NULL REFERENCES production_stages(id) ON DELETE CASCADE,
  decision text NOT NULL CHECK (decision IN ('approved','rejected','changes')),
  feedback text,
  stage_version int NOT NULL,
  user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX production_approvals_idx ON production_approvals(stage_id, created_at DESC);

-- Provenance for every asset a production generated or sourced (links to the shared assets table).
CREATE TABLE production_assets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  production_id uuid NOT NULL REFERENCES productions(id) ON DELETE CASCADE,
  stage_key text NOT NULL,
  asset_id uuid REFERENCES assets(id) ON DELETE SET NULL,
  provider text NOT NULL,
  source text NOT NULL CHECK (source IN ('real','rule','manual','unavailable')),
  meta jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX production_assets_idx ON production_assets(production_id, created_at);

CREATE TABLE production_events (
  id bigserial PRIMARY KEY,
  production_id uuid NOT NULL REFERENCES productions(id) ON DELETE CASCADE,
  stage_key text,
  level text NOT NULL DEFAULT 'info',
  message text NOT NULL,
  at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX production_events_idx ON production_events(production_id, id DESC);
`,
  // 5: whether an asset's role is still the upload-time filename guess (true) or was chosen by a person
  // (false). Lets probe-time speech/music measurement correct a wrong guess without overriding a user.
  `
ALTER TABLE assets ADD COLUMN role_auto boolean NOT NULL DEFAULT false;
`,
  // 6: approval levels. requires_approval still means "this stage is a gate". approval_mode says how a gate is
  // approved (decide: the person; review: auto-approved then flagged needs_review; trust: auto-approved) and is
  // NULL for non-gate (technical) stages, which have no mode. Existing gates keep today's behaviour: decide.
  `
ALTER TABLE production_stages ADD COLUMN approval_mode text CHECK (approval_mode IN ('decide','review','trust'));
ALTER TABLE production_stages ADD COLUMN needs_review boolean NOT NULL DEFAULT false;
UPDATE production_stages SET approval_mode = 'decide' WHERE requires_approval;
ALTER TABLE productions ADD COLUMN approval_preset text NOT NULL DEFAULT 'approval' CHECK (approval_preset IN ('approval','balanced','autonomous'));
`,
  // 7: a production waits (paused) while Claude's usage limit is reached; resume_at is when the limit resets.
  `
ALTER TABLE productions DROP CONSTRAINT productions_status_check;
ALTER TABLE productions ADD CONSTRAINT productions_status_check CHECK (status IN ('active','paused','completed','failed','cancelled'));
ALTER TABLE productions ADD COLUMN pause_reason text;
ALTER TABLE productions ADD COLUMN resume_at timestamptz;
`,
  // 8: keep finished shots across a usage-limit pause. paused_run marks a stage whose last run ended in that pause
  // (so its next run is a resume); each shot is stored as soon as it is made, keyed by a hash of what shaped it.
  `
ALTER TABLE production_stages ADD COLUMN paused_run boolean NOT NULL DEFAULT false;
CREATE TABLE production_shot_cache (
  production_id uuid NOT NULL REFERENCES productions(id) ON DELETE CASCADE,
  stage_key text NOT NULL,
  shot_hash text NOT NULL,
  asset_id uuid NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  made jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (production_id, stage_key, shot_hash)
);
`,
  // 9: consecutive low-memory pauses of a production's heavy stage (reset when the stage starts), so the wait is bounded.
  `
ALTER TABLE productions ADD COLUMN memory_pauses integer NOT NULL DEFAULT 0;
`,
  // 10: clients and their brand profiles (spec 2026-12-10 §3c). liked / disliked are the client's feedback memory.
  // Deleting a client leaves its productions running with no client.
  `
CREATE TABLE clients (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  name text NOT NULL,
  tone text NOT NULL DEFAULT '',
  colors text[] NOT NULL DEFAULT '{}',
  fonts text[] NOT NULL DEFAULT '{}',
  "references" text NOT NULL DEFAULT '',
  notes text NOT NULL DEFAULT '',
  liked text[] NOT NULL DEFAULT '{}',
  disliked text[] NOT NULL DEFAULT '{}',
  logo_path text,
  archived_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX clients_ws_idx ON clients(workspace_id, name);
ALTER TABLE productions ADD COLUMN client_id uuid REFERENCES clients(id) ON DELETE SET NULL;
CREATE INDEX productions_client_idx ON productions(client_id);
`,
  // 11: production templates (spec 2026-12-10 §3c, M3b): a saved setup a new production copies, so editing a
  // template never reaches a production made from it. scenario NULL = auto-detect from the media.
  `
CREATE TABLE production_templates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  name text NOT NULL,
  scenario text CHECK (scenario IN ('video_plus_audio','audio_only','video_only','idea_only')),
  approval_preset text NOT NULL CHECK (approval_preset IN ('approval','balanced','autonomous')),
  client_id uuid REFERENCES clients(id) ON DELETE SET NULL,
  settings jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX production_templates_ws_idx ON production_templates(workspace_id, name);
`,
  // 12: client review and delivery (spec 2026-12-10 §3c, M3c). A review link is public by design: only the token's hash
  // is kept, it shows one finished export, and it expires or can be revoked. delivered records what went out, to whom.
  `
CREATE TABLE review_links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  production_id uuid NOT NULL REFERENCES productions(id) ON DELETE CASCADE,
  export_id uuid NOT NULL REFERENCES exports(id) ON DELETE CASCADE,
  token_hash text NOT NULL UNIQUE,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  decision text CHECK (decision IN ('approved','changes')),
  decided_by text,
  decision_note text,
  decided_at timestamptz
);
CREATE INDEX review_links_production_idx ON review_links(production_id, created_at DESC);
ALTER TABLE productions ADD COLUMN delivered jsonb;
`,
  // 13: clips (spec 2026-12-19 §2): a long video and the moments of it proposed as reels. Both go with their project.
  `
CREATE TABLE clip_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL UNIQUE REFERENCES projects(id) ON DELETE CASCADE,
  source_url text,
  asset_id uuid REFERENCES assets(id) ON DELETE SET NULL,
  status text NOT NULL CHECK (status IN ('waiting','importing','transcribing','finding','ready','failed')),
  method text CHECK (method IN ('claude','rules')),
  note text,
  error text,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE clips (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id uuid NOT NULL REFERENCES clip_runs(id) ON DELETE CASCADE,
  start_sec double precision NOT NULL CHECK (start_sec >= 0),
  end_sec double precision NOT NULL,
  title text NOT NULL,
  hook text NOT NULL DEFAULT '',
  show_hook boolean NOT NULL DEFAULT true,
  reason text NOT NULL DEFAULT '',
  score int NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed','approved','dismissed')),
  export_id uuid REFERENCES exports(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (end_sec > start_sec)
);
CREATE INDEX clips_run_idx ON clips(run_id);
`,
  // 14: each person's own Claude (design 2026-12-20, part 1): an encrypted API key, or a sign-in the claude program keeps in
  // that person's folder. revision changes on every save, so a running server drops its old controller. A job belongs to the
  // person whose Claude it uses; NULL on jobs queued before this.
  `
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
`,
  // 15: each person's cloud task on their own claude.ai account (design 2026-12-20, part 2): its start address and,
  // encrypted, the token that can only start it.
  `
CREATE TABLE cloud_tasks (
  user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  url text NOT NULL,
  secret text NOT NULL,
  hint text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
`,
  // 16: the same file found in another project of the workspace, so its analysis and transcript are not made twice.
  `CREATE INDEX assets_sha_idx ON assets(sha256) WHERE deleted_at IS NULL;`,
  // 17: clips. edited: a person renamed or trimmed it, so "Find again" keeps it. reel_key: what the reel was made from,
  // so the page can say when the clip has changed since.
  `
ALTER TABLE clips ADD COLUMN edited boolean NOT NULL DEFAULT false;
ALTER TABLE clips ADD COLUMN reel_key text;
`,
];
