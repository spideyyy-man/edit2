// Thin typed client. Every mutating call carries the CSRF header the server requires.

export class ApiError extends Error {
  constructor(public status: number, message: string, public code: string) {
    super(message);
  }
}

/** Messages the server sent because Claude refused the sign-in. Notes and toasts that show one add the way to fix it. */
export const claudeRefusals = new Set<string>();

let onSignedOut = () => {};
/** `f` runs when the server says nobody is signed in any more, whichever call finds out. */
export const whenSignedOut = (f: () => void) => { onSignedOut = f; };

async function request<T>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, {
    method,
    credentials: 'same-origin',
    headers: { 'x-requested-with': 'cutroom', ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  const data = text ? (() => { try { return JSON.parse(text); } catch { return text; } })() : null;
  if (!res.ok) {
    const e = new ApiError(res.status, (data && typeof data === 'object' && 'error' in data ? String(data.error) : res.statusText) || 'Request failed', data?.code ?? 'error');
    if (e.code === 'claude_refused') claudeRefusals.add(e.message);
    if (e.status === 401) onSignedOut();
    throw e;
  }
  return data as T;
}

export const api = {
  get: <T>(url: string) => request<T>('GET', url),
  post: <T>(url: string, body: unknown = {}) => request<T>('POST', url, body),
  put: <T>(url: string, body: unknown) => request<T>('PUT', url, body),
  patch: <T>(url: string, body: unknown) => request<T>('PATCH', url, body),
  del: <T>(url: string) => request<T>('DELETE', url),
};

/** Single-file upload with progress (XHR exposes upload progress; fetch does not). */
function uploadFile(projectId: string, file: File, onProgress: (f: number) => void, signal?: AbortSignal): Promise<UploadResult> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `/api/projects/${projectId}/assets`);
    xhr.setRequestHeader('x-requested-with', 'cutroom');
    xhr.upload.onprogress = (e) => e.lengthComputable && onProgress(e.loaded / e.total);
    xhr.onload = () => {
      try {
        const data = JSON.parse(xhr.responseText);
        const r = data.results?.[0];
        if (r) return resolve(r);
        reject(new ApiError(xhr.status, data.error ?? 'Upload failed', data.code ?? 'error'));
      } catch {
        reject(new ApiError(xhr.status, 'Upload failed', 'error'));
      }
    };
    xhr.onerror = () => reject(new ApiError(0, 'Network error during upload', 'network'));
    xhr.onabort = () => reject(new ApiError(0, 'Upload cancelled', 'aborted'));
    signal?.addEventListener('abort', () => xhr.abort());
    const form = new FormData();
    form.append('file', file);
    xhr.send(form);
  });
}

/** Files above this go through the resumable chunked API. */
const RESUMABLE_THRESHOLD = 32 * 1024 * 1024;

function putChunk(uploadId: string, offset: number, blob: Blob, onProgress: (loaded: number) => void, signal?: AbortSignal): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', `/api/uploads/${uploadId}?offset=${offset}`);
    xhr.setRequestHeader('x-requested-with', 'cutroom');
    xhr.setRequestHeader('content-type', 'application/octet-stream');
    xhr.upload.onprogress = (e) => onProgress(e.loaded);
    xhr.onload = () => { let body: any = null; try { body = JSON.parse(xhr.responseText); } catch { /* non-JSON error */ } resolve({ status: xhr.status, body }); };
    xhr.onerror = () => reject(new ApiError(0, 'Network error during upload', 'network'));
    xhr.onabort = () => reject(new ApiError(0, 'Upload cancelled', 'aborted'));
    signal?.addEventListener('abort', () => xhr.abort());
    xhr.send(blob);
  });
}

/**
 * Resumable upload: the server owns the byte offset. Network failures retry from the server's offset,
 * and a page reload resumes the same session (id remembered per file in localStorage).
 */
async function uploadResumable(projectId: string, file: File, onProgress: (f: number) => void, signal?: AbortSignal): Promise<UploadResult> {
  const memo = `cutroom.upload.${projectId}.${file.name}.${file.size}.${file.lastModified}`;
  const remember = (v: string | null) => { try { v ? localStorage.setItem(memo, v) : localStorage.removeItem(memo); } catch { /* storage unavailable: no resume after reload */ } };
  let id: string | null = null;
  try { id = localStorage.getItem(memo); } catch { /* ignore */ }
  let offset = 0;
  let chunk = 8 * 1024 * 1024;
  if (id) {
    const s = await api.get<{ status: string; received: number; chunkSize: number }>(`/api/uploads/${id}`).catch(() => null);
    if (s?.status === 'open') { offset = s.received; chunk = s.chunkSize; } else id = null;
  }
  if (!id) {
    const s = await api.post<{ id: string; chunkSize: number }>(`/api/projects/${projectId}/uploads`, { name: file.name, size: file.size });
    id = s.id;
    chunk = s.chunkSize;
    remember(id);
  }
  let failures = 0;
  while (offset < file.size) {
    if (signal?.aborted) throw new ApiError(0, 'Upload cancelled', 'aborted');
    try {
      const end = Math.min(file.size, offset + chunk);
      const r = await putChunk(id, offset, file.slice(offset, end), (l) => onProgress((offset + l) / file.size), signal);
      if (r.status === 200) { offset = r.body.received; failures = 0; continue; }
      if (r.status === 409 && r.body?.code === 'offset_mismatch') { offset = (await api.get<{ received: number }>(`/api/uploads/${id}`)).received; continue; }
      throw new ApiError(r.status, r.body?.error ?? 'Upload failed', r.body?.code ?? 'error');
    } catch (e) {
      if (e instanceof ApiError && (e.code === 'aborted' || (e.status >= 400 && e.status < 500))) throw e;
      if (++failures > 5) throw e;
      await new Promise((res) => setTimeout(res, 1000 * 2 ** failures));
      // Resume where the server is. Still no connection: the next chunk fails as well, counts, and waits longer.
      offset = await api.get<{ received: number }>(`/api/uploads/${id}`).then((s) => s.received, () => offset);
    }
  }
  onProgress(1);
  const res = await fetch(`/api/uploads/${id}/complete`, { method: 'POST', headers: { 'x-requested-with': 'cutroom' } });
  const body = await res.json().catch(() => ({}));
  // Kept after a server that did not answer properly or a sign-in that ended, so Retry sends only what is missing.
  if (body.result || (res.status >= 400 && res.status < 500 && res.status !== 401)) remember(null);
  return body.result ?? { name: file.name, error: body.error ?? 'Upload failed' };
}

/** Sends one file the way its size calls for: large files can carry on after a lost connection. */
export function sendFile(projectId: string, file: File, onProgress: (f: number) => void, signal?: AbortSignal): Promise<UploadResult> {
  return (file.size > RESUMABLE_THRESHOLD ? uploadResumable : uploadFile)(projectId, file, onProgress, signal);
}

// ---------- response types ----------

export interface Project {
  id: string;
  name: string;
  settings: import('@cutroom/shared').ProjectSettings;
  stage: string;
  archived_at: string | null;
  created_at: string;
  updated_at: string;
  thumbnail_asset_id: string | null;
  asset_count?: number;
  active_jobs?: number;
  role?: 'owner' | 'editor' | 'viewer';
  shared_by?: string | null;
  /** Latest AI production built on this project, if any (links the editor and AI Production). */
  production_id?: string | null;
}

export interface Workspace { id: string; name: string; role: 'owner' | 'editor' | 'viewer'; owner_email: string; own: boolean; member_count: number }

export interface MediaMeta {
  kind?: string; duration?: number; width?: number; height?: number; fps?: number; videoCodec?: string; audioCodec?: string;
  hasAudio?: boolean; hasVideo?: boolean; audioChannels?: number; sampleRate?: number; container?: string; bitRate?: number; cues?: number;
}

export interface Asset {
  id: string;
  project_id: string;
  kind: 'video' | 'audio' | 'image' | 'subtitle';
  role: string;
  name: string;
  original_name: string;
  size: number;
  mime: string;
  status: 'processing' | 'ready' | 'failed';
  metadata: MediaMeta;
  description: string;
  tags: string[];
  error: string | null;
  created_at: string;
  analysis_count?: number;
  has_transcript?: boolean;
}

export interface UploadResult extends Partial<Asset> {
  name: string;
  error?: string | null;
  duplicateOf?: string;
}

export interface Job {
  id: string; asset_id: string | null; type: string; status: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';
  progress: number; error: string | null; attempts: number; max_attempts: number; result: any; created_at: string; finished_at: string | null;
}

export interface AnalysisResult { kind: string; method: string; provider: string; source: 'real' | 'manual' | 'rule' | 'unavailable'; data: any; error: string | null; created_at: string }
export interface TranscriptSegment { start: number; end: number; text: string; words?: { text: string; start: number; end: number }[] }
export interface AssetDetail extends Asset {
  analysis: AnalysisResult[];
  transcript: { provider: string; source: 'real' | 'manual'; language: string | null; text: string; segments: TranscriptSegment[]; updated_at: string } | null;
}

export interface SyncRecord {
  id: string; video_asset_id: string; audio_asset_id: string; offset_ms: number; confidence: number | null; method: string;
  detail: { usable?: boolean; reason?: string; peak?: number; prominence?: number }; approved: boolean; updated_at: string;
}

export interface Suggestion { id: string; kind: 'cut' | 'broll'; status: 'pending' | 'accepted' | 'rejected' | 'applied'; payload: any; reason: string; confidence: number | null; method: string; created_at: string }

export interface QcIssue { severity: 'error' | 'warning' | 'info'; stage: string; message: string; clipId?: string; at?: number }

export interface ExportRow {
  id: string; settings: any; timeline_revision: number; status: string; size: number | null; probe: MediaMeta | null; error: string | null;
  qc: { checks: { id: string; ok: boolean; warn?: boolean; detail: string }[]; warnings: string[] } | null; created_at: string; finished_at: string | null; job_id: string | null; progress: number | null;
}

export interface ProviderStatus {
  transcription: { name: string | null; available: boolean; reason: string };
  vision: { name: string | null; available: boolean; reason: string };
  tts: { name: string | null; available: boolean; reason: string };
  claude: { available: boolean; reason: string };
}

export const fileUrl = (assetId: string, variant: 'original' | 'thumb' | 'proxy' | 'waveform' | 'preview' = 'original') => `/api/assets/${assetId}/file?variant=${variant}`;

// ---------- AI Production ----------

export type StageState =
  | 'NOT_STARTED' | 'PROCESSING' | 'AWAITING_APPROVAL' | 'APPROVED' | 'REJECTED' | 'REVISION_REQUESTED' | 'FAILED' | 'SKIPPED';

export interface ProductionSummary {
  id: string; title: string; scenario: string; status: 'active' | 'paused' | 'completed' | 'failed' | 'cancelled';
  current_stage: string | null; project_id: string; created_at: string; updated_at: string;
  approved_stages: number; active_stages: number;
  /** Title of the first stage that failed, while the production itself is still active. */
  failed_stage: string | null;
  /** Title of the first stage that waits for the person. Missing from an older server. */
  waiting_stage?: string | null;
  client_id: string | null;
  client: { id: string; name: string } | null;
}

export interface ProductionStage {
  id: string; stage_key: string; seq: number; title: string; kind: 'technical' | 'creative';
  status: StageState; requires_approval: boolean; depends_on: string[];
  outputs: any | null; reasoning: string; feedback: string | null; error: string | null; version: number; stale: boolean;
  approval_mode: ApprovalMode | null; needs_review: boolean; mode_locked: boolean;
}

export type ApprovalMode = 'decide' | 'review' | 'trust';
export type ApprovalPreset = 'approval' | 'balanced' | 'autonomous';

export interface MediaCapability {
  kind: 'stt' | 'tts' | 'image' | 'video' | 'music' | 'sfx' | 'stock';
  available: boolean; provider: string | null; source: 'real' | 'manual' | 'rule' | 'unavailable'; remote: boolean; reason: string;
}

export interface ProductionEvent { stage_key: string | null; level: string; message: string; at: string }
export interface ProducedAsset {
  stage_key: string; provider: string; source: string; asset_id: string | null; name: string | null; kind: string | null; created_at: string;
  meta: { prompt?: string; fallback?: boolean; animated?: boolean; regenerated?: boolean; license?: string; author?: string; sourceUrl?: string; title?: string };
}
export interface ProductionApproval { stage_key: string; decision: string; feedback: string | null; stage_version: number; created_at: string }

export interface ProductionView {
  production: {
    id: string; title: string; scenario: string; status: 'active' | 'paused' | 'completed' | 'failed' | 'cancelled';
    /** While paused (Claude usage limit): why, and when it resumes by itself. */
    pause_reason: string | null; resume_at: string | null;
    config: any; inputs: any; current_stage: string | null; project_id: string; created_at: string; updated_at: string;
    approval_preset: ApprovalPreset;
  };
  /** The client whose brand shapes this film, if any. */
  client: { id: string; name: string } | null;
  /** The workspace of the production's project: only its clients can be attached. */
  workspaceId: string | null;
  stages: ProductionStage[];
  reviewCount: number;
  events: ProductionEvent[];
  producedAssets: ProducedAsset[];
  approvals: ProductionApproval[];
  capabilities: MediaCapability[];
}

// ---------- Clients ----------

export interface Client {
  id: string; workspace_id: string; name: string; tone: string; colors: string[]; fonts: string[]; references: string; notes: string;
  /** Feedback memory: what this client liked, and what they asked to change (newest 20 each). */
  liked: string[]; disliked: string[];
  has_logo: boolean; archived_at: string | null; created_at: string; updated_at: string; role: 'owner' | 'editor' | 'viewer';
}
export type ClientFields = Pick<Client, 'name' | 'tone' | 'colors' | 'fonts' | 'references' | 'notes' | 'liked' | 'disliked'>;

/** A saved production setup. scenario null = auto-detect; settings are the project settings it starts with. */
export interface ProductionTemplate {
  id: string; workspace_id: string; name: string; scenario: string | null; approval_preset: ApprovalPreset;
  client_id: string | null; client: { id: string; name: string } | null; settings: import('@cutroom/shared').ProjectSettings;
  created_at: string; updated_at: string; role: 'owner' | 'editor' | 'viewer';
}

/** `v` (the client's updated_at) busts the browser's one-minute cache after a new upload. */
export const clientLogoUrl = (c: Pick<Client, 'id' | 'updated_at'>) => `/api/clients/${c.id}/logo?v=${encodeURIComponent(c.updated_at)}`;

export const removeClientLogo = (id: string) => api.del<Client>(`/api/clients/${id}/logo`);

export async function uploadClientLogo(id: string, file: File): Promise<Client> {
  const form = new FormData();
  form.append('file', file);
  const res = await fetch(`/api/clients/${id}/logo`, { method: 'POST', credentials: 'same-origin', headers: { 'x-requested-with': 'cutroom' }, body: form });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new ApiError(res.status, data?.error ?? 'Upload failed', data?.code ?? 'error');
  return data as Client;
}
