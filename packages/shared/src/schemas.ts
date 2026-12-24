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
  /** Finishing colour grade; 'auto' follows the style (or the idea's art direction). */
  grade: z.enum(['auto', 'none', 'warm', 'cool', 'punchy', 'filmic', 'mono']).default('auto'),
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
  /** Where an AI production renders its final video; 'cloud' is the person's consent to send this project's media there. */
  renderIn: z.enum(['local', 'cloud']).default('local'),
  /** The narrator's voice id, one the text-to-speech in use has. Empty: its default voice. */
  voice: z.string().max(80).default(''),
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

export const JOB_TYPES = ['probe', 'analyze', 'transcribe', 'sync', 'render', 'qc', 'production_stage', 'production_resume', 'clips'] as const;
export type JobType = (typeof JOB_TYPES)[number];
export type JobStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';

/** How long a proposed clip may be. A person can trim one outside this, up to the Reels limit. */
export const CLIP_MIN_SEC = 15;
export const CLIP_MAX_SEC = 90;

// ---------- AI Production workflow (shared vocabulary) ----------

export const PRODUCTION_SCENARIOS = ['video_plus_audio', 'audio_only', 'video_only', 'idea_only'] as const;
export type ProductionScenario = (typeof PRODUCTION_SCENARIOS)[number];

export const PRODUCTION_STATUSES = ['active', 'paused', 'completed', 'failed', 'cancelled'] as const;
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

/** How a department stage is approved: the person decides, is shown the result afterwards, or trusts EDIT2. */
export const APPROVAL_MODES = ['decide', 'review', 'trust'] as const;
export type ApprovalMode = (typeof APPROVAL_MODES)[number];
export const APPROVAL_PRESETS = ['approval', 'balanced', 'autonomous'] as const;
export type ApprovalPreset = (typeof APPROVAL_PRESETS)[number];
export const ApprovalPresetSchema = z.enum(APPROVAL_PRESETS);

export const StageModeSchema = z.object({ mode: z.enum(APPROVAL_MODES) });
/** The stages that read a change request, so a client's comments can be sent to them. */
export const FEEDBACK_STAGES = ['concept', 'script', 'storyboard', 'design', 'rhythm', 'visuals', 'roughcut', 'voiceover', 'broll', 'edit', 'sound'];

export const StageReviewSchema = z.object({
  decision: z.enum(['ok', 'changes']),
  feedback: z.string().max(4000).optional(),
  /** Add the note to the production's client as a liked / disliked example. */
  remember: z.boolean().optional(),
}).refine((b) => b.decision === 'ok' || !!b.feedback?.trim(), { message: 'Feedback is required to request changes', path: ['feedback'] });

export const CreateProductionSchema = z.object({
  name: z.string().trim().min(1).max(120),
  idea: z.string().max(10_000).default(''),
  settings: ProjectSettingsSchema.partial().default({}),
  // Optional explicit mode; omitted ⇒ intake auto-detects from the uploaded media.
  scenario: ProductionScenarioSchema.optional(),
  // Omitted ⇒ the server default ('approval': the person decides every gate).
  approvalPreset: ApprovalPresetSchema.optional(),
  clientId: z.string().uuid().optional(),
});

export const ApprovalSchema = z.object({
  decision: z.enum(APPROVAL_DECISIONS),
  feedback: z.string().max(4000).optional(),
  /** Add the note to the production's client as a liked (approved) / disliked (changes) example. */
  remember: z.boolean().optional(),
});

/** A client's brand profile. Fonts are checked against the bundled families on the server. */
export const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;
export const ClientFieldsSchema = z.object({
  name: z.string().trim().min(1).max(80),
  tone: z.string().trim().max(500),
  colors: z.array(z.string().regex(HEX_COLOR, 'Use a #rrggbb colour')).max(6),
  fonts: z.array(z.string().trim().min(1).max(60)).max(4),
  references: z.string().max(2000),
  notes: z.string().max(2000),
  liked: z.array(z.string().trim().min(1).max(500)).max(20),
  disliked: z.array(z.string().trim().min(1).max(500)).max(20),
});
export const CreateClientSchema = ClientFieldsSchema.partial().required({ name: true });
export const UpdateClientSchema = ClientFieldsSchema.partial();

/** A production template: saved from a production, edited by name or setup. scenario null = auto-detect. */
const TemplateNameSchema = z.string().trim().min(1).max(80);
export const SaveTemplateSchema = z.object({ name: TemplateNameSchema });
export const UpdateTemplateSchema = z.object({
  name: TemplateNameSchema.optional(),
  scenario: ProductionScenarioSchema.nullable().optional(),
  approvalPreset: ApprovalPresetSchema.optional(),
  clientId: z.string().uuid().nullable().optional(),
  /** Merged over the saved settings. */
  settings: ProjectSettingsSchema.partial().optional(),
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

/**
 * Delivery profiles: where the film is going. A profile sets the frame (footage is reframed around the speaker) and
 * suggests captions, frame rate and loudness; `maxSec` is the platform's length limit, checked on the rendered file.
 */
export const DELIVERY_PROFILES = {
  project: { label: 'As the project', aspect: null, burnCaptions: null, fps: null, maxSec: null },
  reels: { label: 'Reels, TikTok, Shorts (9:16)', aspect: '9:16', burnCaptions: true, fps: 30, maxSec: 180 },
  youtube: { label: 'YouTube (16:9)', aspect: '16:9', burnCaptions: false, fps: null, maxSec: null },
  square: { label: 'Square feed (1:1)', aspect: '1:1', burnCaptions: true, fps: 30, maxSec: null },
  portrait: { label: 'Portrait feed (4:5)', aspect: '4:5', burnCaptions: true, fps: 30, maxSec: null },
} as const satisfies Record<string, { label: string; aspect: Aspect | null; burnCaptions: boolean | null; fps: 30 | null; maxSec: number | null }>;
export type DeliveryProfile = keyof typeof DELIVERY_PROFILES;

export const ExportSettingsSchema = z.object({
  profile: z.enum(Object.keys(DELIVERY_PROFILES) as [DeliveryProfile, ...DeliveryProfile[]]).default('project'),
  resolution: z.enum(['720p', '1080p', '1440p', '2160p']).default('1080p'),
  fps: z.union([z.literal(24), z.literal(25), z.literal(30), z.literal(50), z.literal(60)]).optional(),
  quality: z.enum(['draft', 'standard', 'high']).default('standard'),
  audioBitrateKbps: z.union([z.literal(128), z.literal(192), z.literal(256), z.literal(320)]).default(192),
  burnCaptions: z.boolean().default(true),
  loudness: z.enum(['web', 'speech', 'broadcast']).default('web'),
  preview: z.boolean().default(false),
  /** 'cloud' is the person's consent to send this export's media to the cloud render repository. */
  where: z.enum(['local', 'cloud']).default('local'),
});
export type ExportSettings = z.infer<typeof ExportSettingsSchema>;

/** Status vocabulary for every AI/processing result shown in the UI. */
export type ResultSource = 'real' | 'manual' | 'rule' | 'unavailable';
