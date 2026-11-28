import { z } from 'zod';

// ---------- API contracts shared by server (validation) and web (types) ----------

export const ASPECT_PRESETS = {
  '16:9': { width: 1920, height: 1080 },
  '9:16': { width: 1080, height: 1920 },
  '1:1': { width: 1080, height: 1080 },
  '4:5': { width: 1080, height: 1350 },
} as const;
export type Aspect = keyof typeof ASPECT_PRESETS;

export const RESOLUTION_SCALE = { '720p': 2 / 3, '1080p': 1, '1440p': 4 / 3, '2160p': 2 } as const;

export const ProjectSettingsSchema = z.object({
  objective: z.string().max(500).default(''),
  category: z.enum(['talking-head', 'tutorial', 'podcast', 'promo', 'vlog', 'interview', 'other']).default('talking-head'),
  style: z.enum(['clean', 'energetic', 'cinematic', 'minimal', 'documentary']).default('clean'),
  aspect: z.enum(['16:9', '9:16', '1:1', '4:5']).default('16:9'),
  resolution: z.enum(['720p', '1080p', '1440p', '2160p']).default('1080p'),
  fps: z.union([z.literal(24), z.literal(25), z.literal(30), z.literal(50), z.literal(60)]).default(30),
  targetDurationSec: z.number().int().min(0).max(4 * 3600).default(0),
  language: z.string().min(2).max(10).default('en'),
  brief: z.string().max(10_000).default(''),
  reference: z.string().max(2000).default(''),
  audience: z.string().max(500).default(''),
  mustInclude: z.string().max(1000).default(''),
  avoid: z.string().max(1000).default(''),
});
export type ProjectSettings = z.infer<typeof ProjectSettingsSchema>;

export function frameSize(s: Pick<ProjectSettings, 'aspect' | 'resolution'>): { width: number; height: number } {
  const base = ASPECT_PRESETS[s.aspect];
  const k = RESOLUTION_SCALE[s.resolution];
  const even = (n: number) => Math.round((n * k) / 2) * 2;
  return { width: even(base.width), height: even(base.height) };
}

export const CreateProjectSchema = z.object({
  name: z.string().trim().min(1).max(120),
  settings: ProjectSettingsSchema.default({}),
});

export const UpdateProjectSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  settings: ProjectSettingsSchema.partial().optional(),
  archived: z.boolean().optional(),
});

export const CredentialsSchema = z.object({
  email: z.string().trim().toLowerCase().email().max(254),
  password: z.string().min(10).max(200),
});

export const ASSET_KINDS = ['video', 'audio', 'image', 'subtitle'] as const;
export type AssetKind = (typeof ASSET_KINDS)[number];
export const ASSET_ROLES = ['aroll', 'voiceover', 'broll', 'music', 'sfx', 'logo', 'graphic', 'subtitle', 'other'] as const;
export type AssetRole = (typeof ASSET_ROLES)[number];

export const UpdateAssetSchema = z.object({
  name: z.string().trim().min(1).max(200).optional(),
  role: z.enum(ASSET_ROLES).optional(),
  description: z.string().max(2000).optional(),
  tags: z.array(z.string().trim().min(1).max(40)).max(30).optional(),
});

export const JOB_TYPES = ['probe', 'analyze', 'transcribe', 'sync', 'render', 'qc', 'production_stage'] as const;
export type JobType = (typeof JOB_TYPES)[number];
export type JobStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';

// ---------- AI Production workflow (shared vocabulary) ----------

export const PRODUCTION_SCENARIOS = ['video_plus_audio', 'audio_only', 'video_only', 'idea_only'] as const;
export type ProductionScenario = (typeof PRODUCTION_SCENARIOS)[number];

export const PRODUCTION_STATUSES = ['active', 'completed', 'failed', 'cancelled'] as const;
export type ProductionStatus = (typeof PRODUCTION_STATUSES)[number];

/** The eight persisted stage states. A creative stage pauses at AWAITING_APPROVAL; a technical one auto-approves. */
export const STAGE_STATES = [
  'NOT_STARTED', 'PROCESSING', 'AWAITING_APPROVAL', 'APPROVED', 'REJECTED', 'REVISION_REQUESTED', 'FAILED', 'SKIPPED',
] as const;
export type StageState = (typeof STAGE_STATES)[number];

export const APPROVAL_DECISIONS = ['approved', 'rejected', 'changes'] as const;
export type ApprovalDecision = (typeof APPROVAL_DECISIONS)[number];

// A zod enum over the shared production scenarios (above), used to accept a user-selected mode.
// 'empty' is never user-selectable — it only arises when there is nothing to produce yet.
export const ProductionScenarioSchema = z.enum(PRODUCTION_SCENARIOS);

export const CreateProductionSchema = z.object({
  name: z.string().trim().min(1).max(120),
  idea: z.string().max(10_000).default(''),
  settings: ProjectSettingsSchema.partial().default({}),
  // Optional explicit mode; omitted ⇒ intake auto-detects from the uploaded media.
  scenario: ProductionScenarioSchema.optional(),
});

export const ApprovalSchema = z.object({
  decision: z.enum(APPROVAL_DECISIONS),
  feedback: z.string().max(4000).optional(),
});

export const SyncRequestSchema = z.object({
  videoAssetId: z.string().uuid(),
  audioAssetId: z.string().uuid(),
  maxOffsetSec: z.number().min(1).max(600).default(60),
});

export const ManualSyncSchema = z.object({
  offsetMs: z.number().int().min(-600_000).max(600_000),
  approved: z.boolean().default(true),
});

export const RoughCutRequestSchema = z.object({
  videoAssetId: z.string().uuid(),
  /** Silences longer than this are cut (seconds). */
  minSilence: z.number().min(0.2).max(10).default(0.7),
  /** Padding kept around speech (seconds). */
  padding: z.number().min(0).max(2).default(0.15),
  /** Silence threshold in dBFS. null = auto: derive a recording-aware floor from the clip's own level. */
  noiseDb: z.number().min(-90).max(-10).nullable().default(null),
  removeFillers: z.boolean().default(true),
  /** Emphasis-aware pacing: longest beat (seconds) held after an emphasised line; 0 disables pacing. */
  maxHold: z.number().min(0).max(2).default(0.6),
});

/**
 * Integrated-loudness delivery targets (EBU R128 / ITU-R BS.1770), measured on the rendered file.
 * web: what YouTube, Instagram and TikTok normalise to; speech: podcast / spoken-word convention;
 * broadcast: EBU R128. All keep true peak at or below -1 dBTP so lossy encoders don't clip.
 */
export const LOUDNESS_TARGETS = {
  web: { lufs: -14, truePeakDb: -1, label: 'Web & social (-14 LUFS)' },
  speech: { lufs: -16, truePeakDb: -1, label: 'Spoken word / podcast (-16 LUFS)' },
  broadcast: { lufs: -23, truePeakDb: -1, label: 'Broadcast, EBU R128 (-23 LUFS)' },
} as const;
export type LoudnessTargetKey = keyof typeof LOUDNESS_TARGETS;

export const ExportSettingsSchema = z.object({
  resolution: z.enum(['720p', '1080p', '1440p', '2160p']).default('1080p'),
  fps: z.union([z.literal(24), z.literal(25), z.literal(30), z.literal(50), z.literal(60)]).optional(),
  quality: z.enum(['draft', 'standard', 'high']).default('standard'),
  audioBitrateKbps: z.union([z.literal(128), z.literal(192), z.literal(256), z.literal(320)]).default(192),
  burnCaptions: z.boolean().default(true),
  loudness: z.enum(['web', 'speech', 'broadcast']).default('web'),
  preview: z.boolean().default(false),
});
export type ExportSettings = z.infer<typeof ExportSettingsSchema>;

/** Status vocabulary for every AI/processing result shown in the UI. */
export type ResultSource = 'real' | 'manual' | 'rule' | 'unavailable';
