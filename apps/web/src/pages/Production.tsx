import { useEffect, useRef, useState } from 'react';
import { keepPreviousData, queryOptions, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import {
  AlertTriangle, ArrowLeft, BookmarkPlus, Check, CheckCircle2, CircleDashed, Clock, Download, History, Loader2, Play, RefreshCw, Sparkles, Trash2, Upload, Wand2, X, XCircle,
} from 'lucide-react';
import { api, ApiError, fileUrl, sendFile, type ApprovalMode, type ApprovalPreset, type Asset, type ExportRow, type MediaCapability, type ProducedAsset, type ProductionStage, type ProductionSummary, type ProductionTemplate, type ProductionView, type StageState } from '../api';
import { FEEDBACK_STAGES, ITEM_STAGES } from '@cutroom/shared';
import { toast } from '../store';
import { TopBar } from './Dashboard';
import { useClients } from './Clients';
import { ADD_TOOLS, ClaudeNotice, linkButton, MissingTools, useClaudeState } from '../components/Claude';
import { useMe } from '../App';
import { StageItems, type ItemEditing } from './StageItems';
import { ask as askFirst, Badge, Button, CANCELLED, cx, Dialog, Empty, ErrorNote, Field, Input, LoadFailed, Panel, Progress, Select, Spinner, StepPicker, Textarea, Thumb, fmtAgo, fmtDur } from '../ui';
import { copyText, useLeaveWarning, useProject, useTitle, useUploads } from '../hooks';
import { CloudChoice } from './CloudChoice';
import { VoicePicker } from '../components/VoicePicker';

interface IntakePreview {
  scenario: string; selected?: boolean; detectedScenario?: string; summary: string; reasons: string[]; needsInput: boolean;
  stagePlan: { key: string; title: string; applies: boolean; reason?: string }[];
}

const SCENARIO_LABEL: Record<string, string> = {
  video_plus_audio: 'Video + clean audio', audio_only: 'Audio only', video_only: 'Video only', idea_only: 'Idea only',
};

// The mode the user can pick on the start page. 'auto' keeps intake auto-detection.
type ProductionMode = 'auto' | 'audio_only' | 'video_only' | 'video_plus_audio' | 'idea_only';

const PRESETS: { value: ApprovalPreset; label: string; hint: string }[] = [
  { value: 'approval', label: 'Approval-driven', hint: 'You approve every department.' },
  { value: 'balanced', label: 'Balanced', hint: 'The storyboard waits for you; the rest carries on and is flagged for your review.' },
  { value: 'autonomous', label: 'Autonomous', hint: 'Specialists and critics sign off. You still approve creative direction and the final cut.' },
];
const APPROVAL_MODES: { value: ApprovalMode; label: string; hint: string }[] = [
  { value: 'decide', label: 'I decide', hint: 'Stops here until you approve.' },
  { value: 'review', label: 'Show me', hint: 'Carries on, and flags this for your review.' },
  { value: 'trust', label: 'Trust', hint: 'Specialists and critics sign it off.' },
];
const MODE_SHORT: Record<ApprovalMode, string> = { decide: 'you decide', review: 'show me', trust: 'trusted' };

/** Native radios in a label: arrow keys, checked state and focus come from the browser. */
const radioLabel = 'cursor-pointer has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-accent has-[:focus-visible]:outline-offset-1';
const MODE_OPTIONS: { value: ProductionMode; label: string }[] = [
  { value: 'auto', label: 'Auto-detect from media' },
  { value: 'audio_only', label: 'Audio only' },
  { value: 'video_only', label: 'Video only' },
  { value: 'video_plus_audio', label: 'Audio and video' },
  { value: 'idea_only', label: 'No audio, no video (idea only)' },
];

const STATE: Record<StageState, { word: string; tone: 'neutral' | 'ok' | 'warn' | 'bad' | 'accent' }> = {
  NOT_STARTED: { word: 'Not started', tone: 'neutral' }, PROCESSING: { word: 'Running', tone: 'accent' }, AWAITING_APPROVAL: { word: 'Needs approval', tone: 'warn' },
  APPROVED: { word: 'Approved', tone: 'ok' }, REJECTED: { word: 'Rejected', tone: 'bad' }, REVISION_REQUESTED: { word: 'Changes requested', tone: 'warn' },
  FAILED: { word: 'Failed', tone: 'bad' }, SKIPPED: { word: 'Skipped', tone: 'neutral' },
};
const stateOf = (s: ProductionStage) => (s.error === CANCELLED ? { word: 'Cancelled', tone: 'neutral' as const } : STATE[s.status]);

function StageBadge({ stage }: { stage: ProductionStage }) {
  const { word, tone } = stateOf(stage);
  return <Badge tone={tone}>{stage.status === 'PROCESSING' && <Loader2 size={11} className="animate-spin" />}{word}</Badge>;
}

const FILM: Record<ProductionSummary['status'], { word: string; tone: 'neutral' | 'ok' | 'warn' | 'bad' | 'accent' }> = {
  active: { word: 'In progress', tone: 'accent' }, paused: { word: 'Paused', tone: 'warn' }, completed: { word: 'Finished', tone: 'ok' },
  failed: { word: 'Failed', tone: 'bad' }, cancelled: { word: 'Cancelled', tone: 'neutral' },
};
const FilmBadge = ({ status }: { status: ProductionSummary['status'] }) => <Badge tone={FILM[status].tone}>{FILM[status].word}</Badge>;

const exportsOf = (projectId: string) => queryOptions({ queryKey: ['exports', projectId], queryFn: () => api.get<ExportRow[]>(`/api/projects/${projectId}/exports`) });
const rendering = (e?: ExportRow) => e?.status === 'queued' || e?.status === 'rendering';
/** A tab in the background asks now and then, enough to keep its title true. */
const BACKGROUND_MS = 30_000;

function StageIcon({ status }: { status: StageState }) {
  const c = 'shrink-0';
  switch (status) {
    case 'PROCESSING': return <Loader2 size={15} className={cx(c, 'animate-spin text-accent')} />;
    case 'AWAITING_APPROVAL': return <Clock size={15} className={cx(c, 'text-warn')} />;
    case 'APPROVED': return <CheckCircle2 size={15} className={cx(c, 'text-ok')} />;
    case 'FAILED': case 'REJECTED': return <XCircle size={15} className={cx(c, 'text-bad')} />;
    case 'REVISION_REQUESTED': return <AlertTriangle size={15} className={cx(c, 'text-warn')} />;
    case 'SKIPPED': return <CircleDashed size={15} className={cx(c, 'text-faint')} />;
    default: return <CircleDashed size={15} className={cx(c, 'text-dim')} />;
  }
}

// ----------------------------------------------------------------------------
// Dashboard: list productions + launch a new one.
// ----------------------------------------------------------------------------

export function ProductionsDashboard() {
  const nav = useNavigate();
  const [params, setParams] = useSearchParams();
  const clientId = params.get('client') ?? '';
  const clients = useClients(true);
  const list = useQuery({
    queryKey: ['productions', clientId],
    queryFn: () => api.get<ProductionSummary[]>(`/api/productions${clientId ? `?clientId=${encodeURIComponent(clientId)}` : ''}`),
    refetchInterval: (q) => (q.state.data?.some((p) => p.status === 'active') ? 5000 : q.state.data?.some((p) => p.status === 'paused') ? 30_000 : false),
  });
  return (
    <div className="h-full flex flex-col">
      <TopBar />
      <main className="flex-1 overflow-auto">
        <div className="max-w-5xl mx-auto px-4 sm:px-6 py-6">
          <div className="flex flex-wrap items-end gap-3 mb-5">
            <div className="flex-1 min-w-full sm:min-w-48">
              <h1 className="text-xl font-semibold tracking-tight flex items-center gap-2"><Sparkles size={20} className="text-accent" />Productions</h1>
              <p className="text-dim">Give EDIT2 an idea, audio, footage, or footage with separate audio. It plans the production, does the work, and pauses for your approval at each creative decision.</p>
            </div>
            <Button variant="primary" onClick={() => nav('/ai/new')}><Wand2 size={15} />New production</Button>
          </div>
          <ClaudeNotice className="mb-4" />
          {(!!clients.data?.length || !!clientId) && (
            <Field label="Client" className="w-64 max-w-full mb-4">
              <Select value={clientId} onChange={(e) => setParams(e.target.value ? { client: e.target.value } : {}, { replace: true })}>
                <option value="">All clients</option>
                {(clients.data ?? []).map((c) => <option key={c.id} value={c.id}>{c.name}{c.archived_at ? ' (archived)' : ''}</option>)}
              </Select>
            </Field>
          )}
          {list.isLoading ? <Spinner label="Loading" />
            : !list.data ? <ErrorNote error={list.error} onRetry={() => void list.refetch()} />
            : !list.data.length && clientId ? (
              <Empty icon={<Sparkles size={28} />} title="No productions for this client yet"
                action={<Button variant="primary" onClick={() => nav('/ai/new')}><Wand2 size={15} />New production</Button>}>
                Start a production and pick this client to see it here.
              </Empty>
            ) : !list.data.length ? (
              <Empty icon={<Sparkles size={28} />} title="No productions yet"
                action={<Button variant="primary" onClick={() => nav('/ai/new')}><Wand2 size={15} />Start your first production</Button>}>
                Give it an idea, footage or a recording. Everything is saved as it goes, so you can close the tab and come back when something needs your approval.
              </Empty>
            ) : (
              <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                {list.data.map((p) => (
                  <li key={p.id}>
                    <Link to={`/ai/${p.id}`} className="block bg-panel border border-line rounded-[var(--radius-md)] p-4 hover:border-line-strong">
                      <div className="flex items-center gap-2 mb-1">
                        <span className="font-medium truncate flex-1">{p.title}</span>
                        <FilmBadge status={p.status} />
                      </div>
                      <div className="text-[12px] text-dim truncate">{SCENARIO_LABEL[p.scenario] ?? p.scenario}{p.client && ` · ${p.client.name}`}</div>
                      <div className="mt-2 h-1 bg-line rounded overflow-hidden">
                        <div className="h-full bg-accent/70" style={{ width: `${p.active_stages ? (p.approved_stages / p.active_stages) * 100 : 0}%` }} />
                      </div>
                      <div className="mt-2 text-[11px] text-faint flex flex-wrap items-center gap-2">
                        <span>{p.approved_stages}/{p.active_stages} stages</span><span aria-hidden>·</span><span>{fmtAgo(p.updated_at)}</span>
                        {p.status === 'active' && (p.failed_stage ? <Badge tone="bad">{p.failed_stage} failed</Badge>
                          : p.waiting_stage && <Badge tone="warn">Needs you: {p.waiting_stage}</Badge>)}
                      </div>
                    </Link>
                  </li>
                ))}
              </ul>
            )}
        </div>
      </main>
    </div>
  );
}

// ----------------------------------------------------------------------------
// New production.
// ----------------------------------------------------------------------------

const ROLE_OPTIONS: { value: string; label: string }[] = [
  { value: 'aroll', label: 'Main footage' }, { value: 'voiceover', label: 'Voiceover / narration' }, { value: 'broll', label: 'B-roll' },
  { value: 'music', label: 'Music' }, { value: 'sfx', label: 'Sound effect' },
];

function UploadLine({ now }: { now: { name: string; progress: number } | null }) {
  if (!now) return null;
  return (
    <div className="flex items-center gap-2 text-[12px] text-dim">
      <span className="truncate max-w-40">{now.name}</span><Progress value={now.progress} label={`Uploading ${now.name}`} className="flex-1" /><span className="tc">{Math.round(now.progress * 100)}%</span>
    </div>
  );
}

interface Draft {
  name: string; idea: string; objective: string; audience: string; mode: ProductionMode; aspect: '16:9' | '9:16' | '1:1' | '4:5'; voice: string; preset: ApprovalPreset; clientId: string;
  tplId: string; tplSettings: Partial<ProductionTemplate['settings']>; projectId: string | null; projectWs: string | null;
}
const NO_DRAFT: Draft = {
  name: '', idea: '', objective: '', audience: '', mode: 'auto', aspect: '16:9', voice: '', preset: 'balanced', clientId: '', tplId: '', tplSettings: {}, projectId: null, projectWs: null,
};
function readDraft(key: string): Draft {
  try { return { ...NO_DRAFT, ...(JSON.parse(sessionStorage.getItem(key) ?? '{}') as Partial<Draft>) }; } catch { return NO_DRAFT; }
}

export function NewProduction() {
  const nav = useNavigate();
  const qc = useQueryClient();
  const claude = useClaudeState();
  // The form survives a look at Settings or a new client. Per person: two accounts can share a tab.
  const draftKey = `edit2.new-production.${useMe().data?.id ?? ''}`;
  const [draft] = useState(() => readDraft(draftKey));
  const [name, setName] = useState(draft.name);
  const [idea, setIdea] = useState(draft.idea);
  const [objective, setObjective] = useState(draft.objective);
  const [audience, setAudience] = useState(draft.audience);
  const [mode, setMode] = useState<ProductionMode>(draft.mode);
  const [aspect, setAspect] = useState(draft.aspect);
  const [voice, setVoice] = useState(draft.voice);
  const [preset, setPreset] = useState<ApprovalPreset>(draft.preset);
  const [clientId, setClientId] = useState(draft.clientId);
  const clients = useClients();
  const templates = useQuery({ queryKey: ['templates'], queryFn: () => api.get<ProductionTemplate[]>('/api/templates') });
  // The template the form was filled from; its settings the form has no field for (style, grade, frame rate...) carry over.
  const [tplId, setTplId] = useState(draft.tplId);
  const [tplSettings, setTplSettings] = useState(draft.tplSettings);
  const [deletingTpl, setDeletingTpl] = useState(false);
  const tpl = templates.data?.find((t) => t.id === tplId);
  const [projectId, setProjectId] = useState(draft.projectId);
  const [projectWs, setProjectWs] = useState(draft.projectWs);
  const { uploading, upload } = useUploads();
  const fileInput = useRef<HTMLInputElement>(null);
  const projectRef = useRef(draft.projectId);
  useEffect(() => {
    try {
      sessionStorage.setItem(draftKey, JSON.stringify({ name, idea, objective, audience, mode, aspect, voice, preset, clientId, tplId, tplSettings, projectId, projectWs } satisfies Draft));
    } catch { /* storage unavailable: the form still works, it just does not survive leaving the page */ }
  }, [draftKey, name, idea, objective, audience, mode, aspect, voice, preset, clientId, tplId, tplSettings, projectId, projectWs]);
  const dropDraft = () => { try { sessionStorage.removeItem(draftKey); } catch { /* nothing kept */ } };

  // Assets + intake preview (only once a draft project exists because files were added).
  const assets = useQuery({
    queryKey: ['new-prod-assets', projectId],
    queryFn: () => api.get<{ assets: Asset[] }>(`/api/projects/${projectId}/assets`),
    enabled: !!projectId,
    refetchInterval: (q) => ((q.state.data?.assets ?? []).some((a) => a.status === 'processing') ? 1500 : false),
  });
  // The kept form's project was deleted meanwhile: carry on without it.
  const gone = assets.error instanceof ApiError && assets.error.status === 404;
  useEffect(() => { if (gone) { projectRef.current = null; setProjectId(null); setProjectWs(null); } }, [gone]);
  // Asked once the typing rests, not at every letter; the last answer stays on screen meanwhile.
  const [settled, setSettled] = useState(idea);
  useEffect(() => { const t = setTimeout(() => setSettled(idea), 500); return () => clearTimeout(t); }, [idea]);
  const intake = useQuery({
    queryKey: ['new-prod-intake', projectId, settled, mode, assets.dataUpdatedAt],
    queryFn: () => api.post<IntakePreview>(`/api/projects/${projectId}/intake`, { idea: settled.trim(), scenario: mode === 'auto' ? undefined : mode }),
    enabled: !!projectId,
    placeholderData: keepPreviousData,
  });

  const applyTemplate = (id: string) => {
    const t = templates.data?.find((x) => x.id === id);
    setTplId(t?.id ?? '');
    setTplSettings(t?.settings ?? {});
    if (!t) return;
    setIdea(t.settings.brief ?? ''); setObjective(t.settings.objective ?? ''); setAudience(t.settings.audience ?? '');
    setAspect(t.settings.aspect ?? '16:9'); setVoice(t.settings.voice ?? ''); setMode((t.scenario ?? 'auto') as ProductionMode); setPreset(t.approval_preset); setClientId(t.client_id ?? '');
  };
  const formSettings = () => ({ ...tplSettings, aspect, voice, brief: idea.trim(), objective: objective.trim(), audience: audience.trim() });

  async function ensureProject(): Promise<string> {
    if (projectRef.current) return projectRef.current;
    // A chosen client decides the workspace the project is made in, else the template's (where the person can write).
    const workspaceId = clients.data?.find((c) => c.id === clientId)?.workspace_id ?? (tpl && tpl.role !== 'viewer' ? tpl.workspace_id : undefined);
    const p = await api.post<{ id: string; workspace_id: string }>('/api/projects', { name: name.trim() || 'Untitled production', settings: formSettings(), workspaceId });
    projectRef.current = p.id;
    setProjectId(p.id);
    setProjectWs(p.workspace_id);
    return p.id;
  }

  const onFiles = (files: FileList | null) => {
    // Array.from first: emptying the input empties its FileList too.
    void upload(Array.from(files ?? []), ensureProject, (id) => qc.invalidateQueries({ queryKey: ['new-prod-assets', id] }));
    if (fileInput.current) fileInput.current.value = '';
  };

  const setRole = useMutation({
    mutationFn: (v: { id: string; role: string }) => api.patch(`/api/assets/${v.id}`, { role: v.role }),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: ['new-prod-assets', projectId] }); void qc.invalidateQueries({ queryKey: ['new-prod-intake', projectId] }); },
    onError: (e) => toast('error', (e as Error).message),
  });
  const removeAsset = useMutation({
    mutationFn: (id: string) => api.del(`/api/assets/${id}`),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: ['new-prod-assets', projectId] }); void qc.invalidateQueries({ queryKey: ['new-prod-intake', projectId] }); },
    onError: (e) => toast('error', (e as Error).message),
  });

  const start = useMutation({
    mutationFn: async () => {
      const id = await ensureProject();
      await api.patch(`/api/projects/${id}`, { name: name.trim() || 'Untitled production', settings: formSettings() });
      return api.post<{ id: string }>(`/api/projects/${id}/productions`, { scenario: mode === 'auto' ? undefined : mode, approvalPreset: preset, clientId: pickedClient || undefined });
    },
    onSuccess: (p) => { dropDraft(); nav(`/ai/${p.id}`); },
  });
  const saveTplChanges = useMutation({
    mutationFn: () => api.patch<ProductionTemplate>(`/api/templates/${tplId}`, { scenario: mode === 'auto' ? null : mode, approvalPreset: preset, clientId: pickedClient || null, settings: formSettings() }),
    onSuccess: (t) => { setTplSettings(t.settings); void qc.invalidateQueries({ queryKey: ['templates'] }); toast('ok', `Template "${t.name}" updated. Productions already made from it keep their setup.`); },
    onError: (e) => toast('error', (e as Error).message),
  });
  const deleteTpl = useMutation({
    mutationFn: () => api.del(`/api/templates/${tplId}`),
    onSuccess: () => { setDeletingTpl(false); applyTemplate(''); void qc.invalidateQueries({ queryKey: ['templates'] }); toast('ok', 'Template deleted'); },
    onError: (e) => toast('error', (e as Error).message),
  });

  // Once a project exists (files were added) only its own workspace's clients apply.
  const pickable = (clients.data ?? []).filter((c) => !projectWs || c.workspace_id === projectWs);
  const pickedClient = pickable.some((c) => c.id === clientId) ? clientId : '';
  const list = assets.data?.assets ?? [];
  const hasMedia = list.length > 0;
  // Why Start cannot be pressed yet, in the order a person can do something about it.
  const waitingFor = claude === 'connect' ? 'Connect your Claude at the top of this page first.'
    : uploading ? 'Wait for the upload to finish.'
      : list.some((a) => a.status === 'processing') ? 'Reading your files. This takes a moment.'
        : !hasMedia && !idea.trim() ? 'Write an idea or add a file to start.' : '';

  return (
    <div className="h-full flex flex-col">
      <TopBar />
      <main className="flex-1 overflow-auto">
        <div className="max-w-2xl mx-auto px-4 sm:px-6 py-8">
          <button onClick={() => nav('/ai')} className="text-dim hover:text-fg text-[12px] inline-flex items-center gap-1 mb-4"><ArrowLeft size={13} />Back</button>
          <h1 className="text-xl font-semibold tracking-tight mb-1">New AI production</h1>
          <p className="text-dim mb-5">Write an idea, add footage or a recording, or both. Everything else is optional: EDIT2 works out what kind of film it is and shows you each step for approval.</p>
          <div className="flex flex-col gap-4">
            <ClaudeNotice />
            <MissingTools />
            {!!templates.data?.length && (
              <div className="flex flex-col gap-2">
                <Field label="Start from template (optional)" hint="Fills in the form. Change anything before you start; the production keeps its own copy.">
                  <Select value={tplId} onChange={(e) => applyTemplate(e.target.value)} className="w-full">
                    <option value="">No template</option>
                    {templates.data.map((t) => <option key={t.id} value={t.id}>{t.name}{t.client ? ` · ${t.client.name}` : ''}</option>)}
                  </Select>
                </Field>
                {tpl && tpl.role !== 'viewer' && (
                  <div className="flex flex-wrap gap-2">
                    <Button size="sm" busy={saveTplChanges.isPending} onClick={() => saveTplChanges.mutate()}>Save this form to the template</Button>
                    <Button size="sm" variant="danger" onClick={() => setDeletingTpl(true)}><Trash2 size={13} />Delete template…</Button>
                  </div>
                )}
              </div>
            )}
            <Field label="Title"><Input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. How tides work — 30s explainer" maxLength={120} autoFocus /></Field>
            <Field label="Idea / brief" hint="Used for idea-only productions and to steer creative direction when you also upload media.">
              <Textarea value={idea} onChange={(e) => setIdea(e.target.value)} rows={4} maxLength={10000} placeholder="A punchy 30-second explainer about how ocean tides work, calm and clear." />
            </Field>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Goal" hint="What should viewers do or feel afterwards?">
                <Input value={objective} onChange={(e) => setObjective(e.target.value)} maxLength={500} placeholder="e.g. Order a bag of the new roast" />
              </Field>
              <Field label="Audience" hint="Who is it for?">
                <Input value={audience} onChange={(e) => setAudience(e.target.value)} maxLength={500} placeholder="e.g. Specialty coffee buyers, 25–40" />
              </Field>
            </div>
            <Field label="Mode" hint="Pick the kind of production, or leave on auto-detect to let EDIT2 decide from the media you upload.">
              <Select value={mode} onChange={(e) => setMode(e.target.value as ProductionMode)} className="w-full">
                {MODE_OPTIONS.map((m) => <option key={m.value} value={m.value}>{m.label}</option>)}
              </Select>
            </Field>
            <Field label="Client (optional)" hint={<>The film follows this client's tone, colours and fonts. You can change it until the concept is made. <Link to="/clients?new=1" className="text-accent hover:underline">Create a client</Link></>}>
              <Select value={pickedClient} onChange={(e) => setClientId(e.target.value)} className="w-full">
                <option value="">No client</option>
                {pickable.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
              </Select>
            </Field>
            <div role="group" aria-labelledby="np-aspect" className="flex flex-col gap-1">
              <span id="np-aspect" className="text-[11px] font-medium uppercase tracking-wide text-faint">Shape</span>
              <div className="flex flex-wrap gap-2">
                {([['16:9', 'Wide'], ['9:16', 'Phone'], ['1:1', 'Square'], ['4:5', 'Portrait']] as const).map(([a, says]) => (
                  <button key={a} type="button" aria-pressed={aspect === a} onClick={() => setAspect(a)} className={cx('h-8 px-3 rounded-[var(--radius-sm)] border text-[12px]', aspect === a ? 'border-accent text-fg bg-accent/10' : 'border-line-strong text-dim hover:text-fg')}>{says} <span className="text-faint">{a}</span></button>
                ))}
              </div>
            </div>

            <VoicePicker value={voice} onChange={setVoice} hint="Reads the narration when the film has no recording of its own." />

            {/* Media upload: a group, not a Field, whose label would open the file picker on any click inside */}
            <div role="group" aria-labelledby="np-media" className="flex flex-col gap-1">
              <span id="np-media" className="text-[11px] font-medium uppercase tracking-wide text-faint">Media (optional)</span>
              <div
                onDragOver={(e) => e.preventDefault()}
                onDrop={(e) => { e.preventDefault(); onFiles(e.dataTransfer.files); }}
                className="border border-dashed border-line-strong rounded-[var(--radius-md)] p-4 flex flex-col gap-3">
                <div className="flex items-center gap-2">
                  <Button onClick={() => fileInput.current?.click()} busy={!!uploading}><Upload size={14} />Add media</Button>
                  <span className="text-faint text-[12px]">or drag files here</span>
                  <input ref={fileInput} type="file" multiple accept="video/*,audio/*,image/*" className="hidden" aria-label="Media files" onChange={(e) => onFiles(e.target.files)} />
                </div>
                <UploadLine now={uploading} />
                {assets.isError && !gone && <ErrorNote error={assets.error} />}
                {!!list.length && (
                  <ul className="flex flex-col divide-y divide-line">
                    {list.map((a) => (
                      <li key={a.id} className="flex flex-wrap items-center gap-2 py-1.5 text-[13px]">
                        <Badge tone="neutral">{a.kind}</Badge>
                        <span className="flex-1 min-w-32 truncate">{a.name}</span>
                        <span className="text-faint text-[11px]">{fmtDur(a.metadata?.duration)}</span>
                        {a.status === 'processing' ? <Spinner label="Reading" /> : a.status === 'failed' ? <Badge tone="bad" title={a.error ?? undefined}>Could not be read; remove it</Badge>
                          : <Select value={a.role} aria-label={`What ${a.name} is`} onChange={(e) => setRole.mutate({ id: a.id, role: e.target.value })} className="w-40 h-7">
                              {ROLE_OPTIONS.map((r) => <option key={r.value} value={r.value}>{r.label}</option>)}
                              {!ROLE_OPTIONS.some((r) => r.value === a.role) && <option value={a.role}>{a.role}</option>}
                            </Select>}
                        <button type="button" onClick={() => removeAsset.mutate(a.id)} className="btn-icon grid place-items-center h-7 w-7 text-faint hover:text-bad" aria-label={`Remove ${a.name}`}><Trash2 size={14} /></button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
              <span className="text-[11px] text-faint">Video, separate clean audio, music or images. Say what each file is, so it is used the right way.</span>
            </div>

            {/* Scenario confirmation + plan preview */}
            {projectId && intake.data && (
              <Panel title={intake.data.selected ? 'Selected mode' : mode === 'auto' ? 'Detected scenario' : 'Mode'}>
                <div className="flex items-center gap-2 mb-1">
                  <Badge tone="accent">{SCENARIO_LABEL[intake.data.scenario] ?? intake.data.scenario}</Badge>
                  {intake.data.selected && intake.data.detectedScenario && intake.data.detectedScenario !== intake.data.scenario && (
                    <span className="text-faint text-[11px]">auto-detect would pick {SCENARIO_LABEL[intake.data.detectedScenario] ?? intake.data.detectedScenario}</span>
                  )}
                </div>
                <p className="text-dim text-[13px]">{intake.data.summary}</p>
                {!!intake.data.reasons?.length && <p className="text-faint text-[12px] mt-1">{intake.data.reasons[0]}</p>}
                <div className="mt-3 flex flex-wrap gap-1.5">
                  {intake.data.stagePlan.filter((s) => s.key !== 'brief' && s.key !== 'upload').map((s) => (
                    <span key={s.key} title={s.reason} className={cx('text-[11px] px-1.5 h-5 inline-flex items-center rounded border',
                      s.applies ? 'border-line-strong text-dim' : 'border-line text-faint line-through')}>{s.title}</span>
                  ))}
                </div>
              </Panel>
            )}

            <fieldset className="flex flex-col gap-1 min-w-0">
              <legend className="text-[11px] font-medium uppercase tracking-wide text-faint mb-1">How much do you want to approve?</legend>
              <div className="grid gap-2 sm:grid-cols-3">
                {PRESETS.map((p) => (
                  <label key={p.value} className={cx(radioLabel, 'rounded-[var(--radius-md)] border p-3 flex flex-col gap-1',
                    preset === p.value ? 'border-accent bg-accent/10' : 'border-line-strong hover:bg-hover')}>
                    <input type="radio" name="approval-preset" value={p.value} checked={preset === p.value} onChange={() => setPreset(p.value)} className="sr-only" />
                    <span className="font-medium text-[13px]">{p.label}{p.value === 'balanced' && <span className="text-faint font-normal"> · default</span>}</span>
                    <span className="text-[12px] text-dim">{p.hint}</span>
                  </label>
                ))}
              </div>
              <span className="text-[11px] text-faint">You can change this for each department later.</span>
            </fieldset>

            {start.isError && <ErrorNote error={start.error} />}
            <div className="flex flex-wrap items-center justify-end gap-2 mt-1">
              {waitingFor && <span id="np-waiting" className="flex-1 min-w-48 text-[12px] text-dim">{waitingFor}</span>}
              <Button onClick={() => { dropDraft(); nav('/ai'); }}>Cancel</Button>
              <Button variant="primary" busy={start.isPending} disabled={!!waitingFor} aria-describedby={waitingFor ? 'np-waiting' : undefined} onClick={() => start.mutate()}>
                <Wand2 size={15} />Start production
              </Button>
            </div>
          </div>
        </div>
      </main>
      <Dialog open={deletingTpl} onClose={() => setDeletingTpl(false)} title="Delete template?"
        footer={<><Button onClick={() => setDeletingTpl(false)}>Cancel</Button><Button variant="danger" busy={deleteTpl.isPending} onClick={() => deleteTpl.mutate()}>Delete template</Button></>}>
        <p className="text-dim">"{tpl?.name}" is removed for everyone in its workspace. Productions made from it keep their setup.</p>
      </Dialog>
    </div>
  );
}

// ----------------------------------------------------------------------------
// Production workspace.
// ----------------------------------------------------------------------------

/** The stages this one still waits for. The server refuses to run it before they are approved or skipped. */
const waitsFor = (s: ProductionStage, all: ProductionStage[]) => all.filter((d) => s.depends_on.includes(d.stage_key) && d.status !== 'APPROVED' && d.status !== 'SKIPPED');

/** What happens next in this stage, and what the person can do about it. */
function nextStep(s: ProductionStage, all: ProductionStage[], production: ProductionView['production']['status']): string {
  if (production === 'cancelled') return 'This production was cancelled. What was made so far is kept, and you can carry on from here.';
  if (s.needs_review) return 'The film carried on after this. Have a look, and ask for changes if something is off.';
  switch (s.status) {
    case 'PROCESSING': return 'Working on it. You can close this page: the work goes on, and waits when it needs you.';
    case 'AWAITING_APPROVAL': return 'Your turn. Approve this to carry on, or say what should change.';
    case 'REJECTED': return 'You turned this down, so the film waits here. Run the stage again for a new version.';
    case 'REVISION_REQUESTED': return 'Run the stage again to make the changes you asked for.';
    case 'FAILED': return s.error === CANCELLED ? 'This was cancelled. Run the stage again when you are ready. Finished stages are kept.' : 'The film waits here. Run the stage again once the problem above is solved. Finished stages are kept.';
    // Version 0: the plan left it out. Later: it ran and had nothing to work with, such as no voice installed.
    case 'SKIPPED': return s.version > 0 ? 'This stage ran but had nothing to do. If that has changed, for example a missing tool was added, run it again.' : 'This film does not need this stage.';
    case 'NOT_STARTED': {
      const waits = waitsFor(s, all).map((d) => d.title);
      if (waits.length) return `Starts after ${waits.length > 1 ? `${waits.slice(0, -1).join(', ')} and ` : ''}${waits.at(-1)}.`;
      return production === 'paused' ? 'Paused. It carries on by itself, or press Resume now.' : 'Ready to run.';
    }
    default: return '';
  }
}

export function ProductionWorkspace() {
  const pid = useParams<{ pid: string }>().pid!;
  const qc = useQueryClient();
  const nav = useNavigate();
  const [selected, setSelected] = useState<string | null>(null);
  // The note dialog: asks for changes, or (when the production has a client) approves with an optional note to remember.
  const [ask, setAsk] = useState<{ stage: ProductionStage; positive: boolean; review: boolean } | null>(null);
  const [feedback, setFeedback] = useState('');
  const [remember, setRemember] = useState(false);
  // The save-as-template dialog's name; null while it is closed.
  const [tplName, setTplName] = useState<string | null>(null);
  // A crew film's scene regenerate asks for an optional note first: the scene's index, and the note; null while closed.
  const [regen, setRegen] = useState<number | null>(null);
  const [regenNote, setRegenNote] = useState('');
  const clients = useClients();

  const q = useQuery({
    queryKey: ['production', pid],
    queryFn: () => api.get<ProductionView>(`/api/productions/${pid}`),
    refetchInterval: (query) => {
      const d = query.state.data;
      const busy = d?.stages.some((s) => s.status === 'PROCESSING');
      if (!busy && d?.production.status !== 'active' && d?.production.status !== 'paused') return false;
      if (document.hidden) return BACKGROUND_MS;
      // Waiting for the person: only a teammate or a timed resume can change it.
      return busy ? 1500 : d?.production.status === 'active' ? 4000 : 15_000;
    },
    refetchIntervalInBackground: true,
    refetchOnWindowFocus: true,
  });
  // Read only: ExportPanel, on this page, is the one that asks.
  const renders = useQuery({ ...exportsOf(q.data?.production.project_id ?? ''), enabled: false });
  const film = q.data?.production;
  const render = renders.data?.find((e) => !e.settings.preview);
  useTitle(film && (film.status === 'active' && q.data?.stages.some((s) => s.status === 'AWAITING_APPROVAL') ? `Needs you: ${film.title}`
    : rendering(render) ? `Rendering ${Math.round((render?.progress ?? 0) * 100)}%: ${film.title}` : film.title));
  const refresh = () => qc.invalidateQueries({ queryKey: ['production', pid] });

  const act = useMutation({
    mutationFn: (fn: () => Promise<unknown>) => fn(),
    onSuccess: () => void refresh(),
    onError: (e) => toast('error', (e as Error).message),
  });
  // Mode and review calls answer with the whole production view; use it as-is. A 409 carries its reason.
  const viewAct = useMutation({
    mutationFn: (fn: () => Promise<ProductionView>) => fn(),
    // Only a whole view replaces the page's copy; anything else (an older server, a bare { ok }) just refetches it.
    onSuccess: (v) => (v?.production?.id === pid && Array.isArray(v.stages) ? qc.setQueryData(['production', pid], v) : void qc.invalidateQueries({ queryKey: ['production', pid] })),
    onError: (e) => toast('error', (e as Error).message),
  });
  const saveTpl = useMutation({
    mutationFn: (name: string) => api.post<ProductionTemplate>(`/api/productions/${pid}/template`, { name }),
    onSuccess: (t) => { setTplName(null); void qc.invalidateQueries({ queryKey: ['templates'] }); toast('ok', `Template "${t.name}" saved. Pick it when you start a new production.`); },
    onError: (e) => toast('error', (e as Error).message),
  });

  if (q.isLoading) return <div className="h-full grid place-items-center"><Spinner label="Loading production" /></div>;
  // A failed poll keeps the page, and whatever is being typed in it.
  if (!q.data) return <div className="h-full flex flex-col"><TopBar /><LoadFailed error={q.error} onRetry={() => void q.refetch()} back={<Link to="/ai" className="text-accent hover:underline">All productions</Link>} /></div>;
  const view = q.data;
  const { production: prod, stages, capabilities } = view;
  const visible = stages;
  const current = visible.find((s) => s.stage_key === selected)
    ?? visible.find((s) => s.status === 'AWAITING_APPROVAL' || s.status === 'PROCESSING' || s.status === 'FAILED')
    ?? visible.find((s) => s.status === 'NOT_STARTED')
    ?? visible[visible.length - 1];

  const decide = (stage: ProductionStage, decision: 'approved' | 'rejected' | 'changes', fb?: string, rem?: boolean, done?: () => void) =>
    act.mutate(() => api.post(`/api/productions/${pid}/stages/${stage.stage_key}/decision`, { decision, feedback: fb, remember: rem || undefined }), {
      // Approved: let the page move on to whatever needs the person next.
      onSuccess: () => { done?.(); if (decision === 'approved') setSelected(null); },
    });
  const setMode = (stage: ProductionStage, m: ApprovalMode) =>
    viewAct.mutate(() => api.post<ProductionView>(`/api/productions/${pid}/stages/${stage.stage_key}/mode`, { mode: m }));
  const review = (stage: ProductionStage, decision: 'ok' | 'changes', fb?: string, rem?: boolean, done?: () => void) =>
    viewAct.mutate(() => api.post<ProductionView>(`/api/productions/${pid}/stages/${stage.stage_key}/review`, { decision, feedback: fb, remember: rem || undefined }), { onSuccess: done });
  const openAsk = (stage: ProductionStage, positive: boolean, review: boolean) => { setAsk({ stage, positive, review }); setFeedback(''); setRemember(false); };
  const sendAsk = () => {
    const note = feedback.trim();
    const rem = !!view.client && !!note && remember;
    // Closed only once it has arrived: a refused note stays in the dialog.
    if (ask!.review) review(ask!.stage, ask!.positive ? 'ok' : 'changes', note || undefined, rem, () => setAsk(null));
    else decide(ask!.stage, ask!.positive ? 'approved' : 'changes', note || undefined, rem, () => setAsk(null));
  };
  // The client can change until the concept has been made from its brand (the server enforces the same rule).
  const concept = stages.find((s) => s.stage_key === 'concept');
  const canPickClient = (prod.status === 'active' || prod.status === 'paused') && (!concept || concept.status === 'NOT_STARTED' || concept.status === 'FAILED');
  const firstFlagged = stages.find((s) => s.needs_review);
  const over = prod.status === 'completed';
  const deciding = act.isPending || viewAct.isPending;
  const canRun = !!current && prod.status !== 'paused' && prod.status !== 'cancelled' && !waitsFor(current, stages).length;
  const finalVideo = <ExportPanel projectId={prod.project_id} productionId={prod.id} stages={stages} />;
  const runStage = (stage: ProductionStage) => act.mutate(() => api.post(`/api/productions/${pid}/stages/${stage.stage_key}/run`));
  const cancel = async () => {
    if (await askFirst({ title: 'Cancel this production?', body: 'The stage that is running stops. What was made so far is kept, and you can carry on later.', action: 'Cancel production', keep: 'Keep going', danger: true }))
      act.mutate(() => api.post(`/api/productions/${pid}/cancel`));
  };
  const cancelButton = (prod.status === 'active' || prod.status === 'paused') && <Button size="sm" variant="ghost" disabled={act.isPending} onClick={() => void cancel()}>Cancel</Button>;
  const inEditor = stages.some((s) => ['roughcut', 'compose', 'edit'].includes(s.stage_key) && s.version > 0);

  return (
    <div className="h-full flex flex-col">
      <TopBar>
        {/* Below 2xl the header has room only for the essentials (the section nav already leads back to Productions); the editor link and scenario wait for 1800 px. */}
        <span className="text-faint hidden 2xl:inline" aria-hidden>/</span>
        <button onClick={() => nav('/ai')} className="text-dim hover:text-fg hidden 2xl:inline-flex items-center gap-1 text-[13px] whitespace-nowrap"><Sparkles size={14} />Productions</button>
        <span className="text-faint hidden 2xl:inline" aria-hidden>/</span>
        <span className="font-medium truncate hidden sm:inline">{prod.title}</span>
        <span className={cx('hidden shrink-0', prod.status === 'active' ? '2xl:inline-flex' : 'sm:inline-flex')}><FilmBadge status={prod.status} /></span>
        {firstFlagged && (
          <button onClick={() => setSelected(firstFlagged.stage_key)} className="whitespace-nowrap shrink-0 rounded-[3px]" title="Go to the first stage waiting for your review">
            <Badge tone="warn">{view.reviewCount}<span className="sr-only sm:not-sr-only"> to review</span></Badge>
          </button>
        )}
        <Link to={`/p/${prod.project_id}/timeline`} className="text-dim hover:text-fg text-[12px] whitespace-nowrap hidden min-[1800px]:inline">Open in editor →</Link>
        <span className="flex-1" />
        <span className="text-[12px] text-dim hidden min-[1800px]:inline whitespace-nowrap">{SCENARIO_LABEL[prod.scenario] ?? prod.scenario}</span>
        {/* The header has little room: icon only below 2xl, and not on phones (their header has no space left; they still start from templates).
            On phones the title, status and Cancel have a line of their own under the header. */}
        <span className="hidden sm:inline-flex"><Button size="sm" variant="ghost" aria-label="Save as template" title="Save as template" onClick={() => setTplName(prod.title)}><BookmarkPlus size={14} /><span className="hidden 2xl:inline">Save as template</span></Button></span>
        <span className="hidden sm:inline-flex">{cancelButton}</span>
      </TopBar>
      <div className="sm:hidden flex items-center gap-2 px-4 py-1.5 border-b border-line bg-panel">
        <span className="font-medium flex-1 min-w-0 break-words">{prod.title}</span><FilmBadge status={prod.status} />{cancelButton}
      </div>
      {q.isError && <div role="status" className="px-4 py-2 border-b border-warn/30 bg-warn/5 text-warn text-[13px]">EDIT2 is not answering. This page shows what it last said, and updates when it is back.</div>}
      {prod.status === 'paused' && (
        <div role="status" className="flex flex-wrap items-center gap-2 px-4 py-2 border-b border-warn/30 bg-warn/5 text-warn text-[13px]">
          <AlertTriangle size={15} aria-hidden />
          <span className="flex-1 min-w-0">{prod.pause_reason ?? 'Paused: Claude usage limit reached.'}</span>
          <Button size="sm" busy={viewAct.isPending} onClick={() => viewAct.mutate(() => api.post<ProductionView>(`/api/productions/${pid}/resume`))}><Play size={14} />Resume now</Button>
        </div>
      )}
      {(view.client || canPickClient) && (
        <div className="flex flex-wrap items-center gap-2 px-4 py-1.5 border-b border-line bg-panel text-[12px]">
          <label htmlFor={canPickClient ? 'prod-client' : undefined} className="text-[11px] font-medium uppercase tracking-wide text-faint">Client</label>
          {canPickClient ? (
            <span className="w-56 max-w-full"><Select id="prod-client" value={view.client?.id ?? ''} disabled={viewAct.isPending} className="h-7"
              onChange={(e) => viewAct.mutate(() => api.patch<ProductionView>(`/api/productions/${pid}`, { clientId: e.target.value || null }))}>
              <option value="">No client</option>
              {view.client && !clients.data?.some((c) => c.id === view.client!.id) && <option value={view.client.id}>{view.client.name}</option>}
              {(clients.data ?? []).filter((c) => c.workspace_id === view.workspaceId).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </Select></span>
          ) : <Link to={`/clients/${view.client!.id}`} className="font-medium text-fg hover:text-accent">{view.client!.name}</Link>}
          {canPickClient ? <span className="text-faint">Can change until the concept is made.</span> : <span className="text-faint">Fixed once the concept is made.</span>}
        </div>
      )}
      <div className="flex-1 flex flex-col lg:flex-row min-h-0">
        <StepPicker label="Production stages" current={current?.stage_key} onPick={setSelected}
          steps={visible.map((s) => ({ key: s.stage_key, title: s.title, note: s.needs_review ? 'Needs your review' : stateOf(s).word, icon: <StageIcon status={s.status} /> }))} />
        {/* Stage rail */}
        <nav aria-label="Production stages" className="hidden lg:block w-64 shrink-0 border-r border-line bg-panel overflow-y-auto py-2">
          <ol>
            {visible.map((s, i) => (
              <li key={s.id}>
                <button onClick={() => setSelected(s.stage_key)} title={s.title} aria-current={current?.stage_key === s.stage_key ? 'step' : undefined}
                  aria-label={`${s.title}, ${stateOf(s).word}${s.needs_review ? ', needs your review' : ''}`}
                  className={cx('w-full flex items-center gap-2.5 h-10 px-2.5 text-left text-[13px] border-l-2',
                    current?.stage_key === s.stage_key ? 'bg-raised border-accent text-fg' : 'border-transparent text-dim hover:text-fg hover:bg-hover',
                    s.status === 'SKIPPED' && 'opacity-55')}>
                  <StageIcon status={s.status} />
                  <span className="flex flex-col min-w-0 flex-1">
                    <span className="truncate">{s.title}{s.stale && <span className="text-warn"> · out of date</span>}</span>
                    <span className="text-[10px] text-faint truncate">
                      {s.kind === 'creative' ? 'creative' : 'technical'}
                      {s.approval_mode ? ` · ${s.mode_locked ? 'always yours' : MODE_SHORT[s.approval_mode]}` : s.requires_approval ? ' · approval' : ''}
                    </span>
                  </span>
                  {s.needs_review && <Badge tone="warn">Review</Badge>}
                  <span className="tc text-[10px] text-faint">{String(i + 1).padStart(2, '0')}</span>
                </button>
              </li>
            ))}
          </ol>
        </nav>

        {/* Main */}
        <main className="flex-1 min-w-0 overflow-auto">
          <div className="max-w-3xl mx-auto px-4 sm:px-6 py-5 flex flex-col gap-4">
            {over && finalVideo}
            {current && (
              <section>
                <div className="flex flex-wrap items-center gap-2 mb-1">
                  <h1 className="text-lg font-semibold tracking-tight flex-1">{current.title}</h1>
                  <StageBadge stage={current} />
                  {current.needs_review && <Badge tone="warn">Needs your review</Badge>}
                  {current.version > 0 && <span className="text-[11px] text-faint">v{current.version}</span>}
                </div>
                {current.reasoning && <p className="text-dim whitespace-pre-wrap">{current.reasoning}</p>}
                {current.error && current.error !== CANCELLED && <div className="mt-2"><ErrorNote error={new Error(current.error)} /></div>}
                {current.stale && <p className="text-warn text-[12px] mt-2">Something this stage was made from has changed. Run it again to bring it up to date.</p>}

                <StageOutputs stage={current} busy={act.isPending} items={{
                  pid, projectId: prod.project_id,
                  stock: { footage: !!capabilities.find((c) => c.kind === 'stock')?.available, music: !!capabilities.find((c) => c.kind === 'music')?.available },
                  change: (key, item, body, done) => act.mutate(() => api.post(`/api/productions/${pid}/stages/${key}/items/${item}`, body).finally(() => qc.invalidateQueries({ queryKey: ['prod-media', prod.project_id] })), { onSuccess: done }),
                }}
                  onRegenerate={(i) => {
                    if (prod.config?.engine === 'crew') { setRegenNote(''); setRegen(i); } // the crew re-makes only this scene, with the note
                    else act.mutate(() => api.post(`/api/productions/${pid}/scenes/${i}/regenerate`));
                  }} />

                {current.stage_key === 'voiceover' && prod.scenario !== 'audio_only' && current.outputs?.source !== 'uploaded' && (
                  <StageVoice projectId={prod.project_id} busy={act.isPending} made={current.version > 0}
                    canUse={canRun && current.status !== 'PROCESSING' && !(current.status === 'SKIPPED' && !current.version)} onUse={() => runStage(current)} />
                )}

                {/* Controls */}
                {nextStep(current, stages, prod.status) && <p className="mt-4 text-[13px] text-fg">{nextStep(current, stages, prod.status)}</p>}
                <div className="flex flex-wrap items-center gap-2 mt-2">
                  {prod.status === 'cancelled' && (
                    <Button variant="primary" busy={act.isPending} onClick={() => act.mutate(() => api.post(`/api/productions/${pid}/start`))}><Play size={14} />Carry on with this film</Button>
                  )}
                  {current.status === 'FAILED' && /not connected|your claude/i.test(current.error ?? '') && <Link to="/settings" className={linkButton()}>Connect Claude in Settings</Link>}
                  {current.status === 'AWAITING_APPROVAL' && (
                    <>
                      <Button variant="primary" busy={act.isPending} disabled={deciding} onClick={() => (view.client ? openAsk(current, true, false) : decide(current, 'approved'))}><Check size={15} />Approve</Button>
                      <Button disabled={deciding} onClick={() => openAsk(current, false, false)}><RefreshCw size={14} />Request changes</Button>
                      <Button variant="danger" disabled={deciding} onClick={async () => { if (await askFirst({ title: `Reject ${current.title}?`, body: 'The film stops here. To get a new version with your notes, use Request changes instead.', action: 'Reject and stop', keep: 'Go back', danger: true })) decide(current, 'rejected'); }}><X size={14} />Reject</Button>
                    </>
                  )}
                  {current.needs_review && (
                    <>
                      <Button variant="primary" busy={viewAct.isPending} onClick={() => (view.client ? openAsk(current, true, true) : review(current, 'ok'))}><Check size={15} />Looks good</Button>
                      <Button disabled={deciding} onClick={() => openAsk(current, false, true)}><RefreshCw size={14} />Request changes</Button>
                    </>
                  )}
                  {canRun && (['NOT_STARTED', 'FAILED', 'REJECTED', 'REVISION_REQUESTED'].includes(current.status) || (current.status === 'SKIPPED' && current.version > 0)) && (
                    <Button variant={current.status === 'SKIPPED' ? undefined : 'primary'} busy={act.isPending} onClick={async () => { if (current.status !== 'SKIPPED' || await askFirst({ title: `Run ${current.title} again?`, body: 'Later stages that were built without it are redone too.', action: 'Run again' })) runStage(current); }}>
                      <Play size={14} />{current.version > 0 ? 'Run stage again' : 'Run stage'}
                    </Button>
                  )}
                  {current.status === 'APPROVED' && canRun && (
                    <Button busy={act.isPending} onClick={async () => { if (await askFirst({ title: `Make ${current.title} again?`, body: 'Later stages that were built on it are redone too. This version stays under Earlier versions.', action: 'Make again', keep: 'Keep it' })) runStage(current); }}>
                      <RefreshCw size={14} />Make this again
                    </Button>
                  )}
                </div>
                <ModeControl stage={current} busy={viewAct.isPending} onChange={(m) => setMode(current, m)} />
                <StageHistory pid={pid} stage={current} busy={viewAct.isPending}
                  onRestore={(v) => viewAct.mutate(() => api.post<ProductionView>(`/api/productions/${pid}/stages/${current.stage_key}/versions/${v}/restore`))} />
              </section>
            )}
            {inEditor && <Link to={`/p/${prod.project_id}/timeline`} className="self-start text-dim hover:text-fg text-[13px] min-[1800px]:hidden">Open in editor →</Link>}

            {!over && finalVideo}
            <RevisePanel projectId={prod.project_id} stages={stages} />
            <ClientReviewPanel pid={prod.id} busy={viewAct.isPending} onUse={(stage, note, done) => review(stage, 'changes', note, false, done)}
              stages={stages.filter((s) => prod.status !== 'paused' && prod.status !== 'cancelled' && s.status === 'APPROVED' && FEEDBACK_STAGES.includes(s.stage_key) && (s.stage_key !== 'sound' || prod.config?.engine === 'crew'))} />
            <MediaPanel projectId={prod.project_id} pid={pid} onChanged={() => refresh()} />
            <StockPanel pid={pid} capabilities={capabilities} onAdded={() => { void qc.invalidateQueries({ queryKey: ['prod-media', prod.project_id] }); refresh(); }} />
            <SourcesPanel items={view.producedAssets} />
            <CapabilitiesPanel capabilities={capabilities} />
            <EventsPanel view={view} />
          </div>
        </main>
      </div>

      <Dialog open={tplName !== null} onClose={() => setTplName(null)} title="Save as template"
        footer={<><Button onClick={() => setTplName(null)}>Cancel</Button>
          <Button variant="primary" busy={saveTpl.isPending} disabled={!tplName?.trim()} onClick={() => saveTpl.mutate(tplName!.trim())}>Save template</Button></>}>
        <Field label="Template name" hint="Keeps the mode, brief, style, format, approval level and client. New productions copy it, so changing the template later never changes them.">
          <Input value={tplName ?? ''} onChange={(e) => setTplName(e.target.value)} maxLength={80} autoFocus />
        </Field>
      </Dialog>
      <Dialog open={regen !== null} onClose={() => setRegen(null)} title={`Regenerate scene ${(regen ?? 0) + 1}`}
        footer={<><Button onClick={() => setRegen(null)}>Cancel</Button>
          <Button variant="primary" busy={act.isPending} onClick={() => {
            const note = regenNote.trim();
            act.mutate(() => api.post(`/api/productions/${pid}/scenes/${regen}/regenerate`, note ? { note } : {}), { onSuccess: () => setRegen(null) });
          }}>Regenerate</Button></>}>
        <Field label="What should change? (optional)" hint={`${regenNote.length}/500 · Only this scene is re-made, with your note. The other scenes stay as they are.`}>
          <Textarea value={regenNote} onChange={(e) => setRegenNote(e.target.value)} rows={4} maxLength={500} autoFocus placeholder="e.g. A slower reveal, and less text on screen." />
        </Field>
      </Dialog>
      <Dialog open={!!ask} onClose={() => setAsk(null)} title={ask ? `${ask.positive ? (ask.review ? 'Looks good' : 'Approve') : 'Request changes'} — ${ask.stage.title}` : ''}
        footer={<><Button onClick={() => setAsk(null)}>Cancel</Button>
          <Button variant="primary" busy={deciding} disabled={!!ask && !ask.positive && !feedback.trim()} onClick={sendAsk}>{ask?.positive ? (ask.review ? 'Looks good' : 'Approve') : 'Send & revise'}</Button></>}>
        <div className="flex flex-col gap-3">
          {ask?.positive ? (
            <Field label="Anything to note? (optional)" hint="What worked, in a line or two.">
              <Textarea value={feedback} onChange={(e) => setFeedback(e.target.value)} rows={3} autoFocus placeholder="e.g. The calm pacing and the warm colours." />
            </Field>
          ) : (
            <Field label="What should change?" hint="EDIT2 revises this stage with your feedback straight away. Earlier feedback since the last approval is applied too.">
              <Textarea value={feedback} onChange={(e) => setFeedback(e.target.value)} rows={4} autoFocus placeholder="e.g. Make the tone more energetic and cut it to 20 seconds." />
            </Field>
          )}
          {view.client && (
            <label className="flex items-start gap-2 cursor-pointer has-[:disabled]:cursor-not-allowed has-[:disabled]:opacity-60">
              <input type="checkbox" checked={remember && !!feedback.trim()} disabled={!feedback.trim()} onChange={(e) => setRemember(e.target.checked)} className="mt-0.5 accent-[var(--color-accent)]" />
              <span>Remember this for {view.client.name}
                <span className="block text-[11px] text-faint">{feedback.trim() ? `Your note is saved to their ${ask?.positive ? 'liked' : 'rejected'} list and guides later films.` : 'Write a note first.'}</span>
              </span>
            </label>
          )}
        </div>
      </Dialog>
    </div>
  );
}

/** A stage's earlier versions: look at one, or bring it back (work after the stage that used the current one is redone). */
function StageHistory({ pid, stage, busy, onRestore }: { pid: string; stage: ProductionStage; busy: boolean; onRestore: (version: number) => void }) {
  const [open, setOpen] = useState(false);
  const [shown, setShown] = useState<number | null>(null);
  const history = useQuery({
    queryKey: ['stage-versions', pid, stage.stage_key, stage.version], enabled: open,
    queryFn: () => api.get<{ current: number; versions: { version: number; approved: boolean; outputs: unknown; reasoning: string; created_at: string }[] }>(`/api/productions/${pid}/stages/${stage.stage_key}/versions`),
  });
  if (stage.version < 2) return null;
  const earlier = (history.data?.versions ?? []).filter((v) => v.version !== stage.version);
  return (
    <div className="mt-3 border-t border-line pt-3">
      <button onClick={() => setOpen(!open)} aria-expanded={open} className="text-dim hover:text-fg text-[12px] inline-flex items-center gap-1"><History size={13} />Earlier versions</button>
      {open && (history.isLoading ? <div className="mt-2"><Spinner /></div> : !history.data ? <div className="mt-2"><ErrorNote error={history.error} onRetry={() => void history.refetch()} /></div> : !earlier.length ? <p className="text-dim text-[12px] mt-2">No earlier versions were kept.</p> : (
        <ul className="mt-2 flex flex-col divide-y divide-line text-[13px]">
          {earlier.map((v) => (
            <li key={v.version} className="py-1.5 flex flex-col gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium">v{v.version}</span>
                <span className="text-faint text-[12px]">{fmtAgo(v.created_at)}</span>
                {v.approved && <Badge tone="ok">approved</Badge>}
                <span className="flex-1" />
                <Button size="sm" variant="ghost" aria-expanded={shown === v.version} onClick={() => setShown(shown === v.version ? null : v.version)}>{shown === v.version ? 'Hide' : 'Show'}</Button>
                <Button size="sm" disabled={busy || stage.status === 'PROCESSING'}
                  onClick={async () => { if (await askFirst({ title: `Bring back v${v.version} of ${stage.title}?`, body: 'Later stages that used the current version are redone.', action: 'Bring it back', keep: 'Keep the current one' })) onRestore(v.version); }}>Restore</Button>
              </div>
              {shown === v.version && (
                <div className="border border-line rounded-[var(--radius-md)] p-2">
                  <StageOutputsBody stage={{ ...stage, outputs: v.outputs as ProductionStage['outputs'], reasoning: v.reasoning }} busy onRegenerate={() => undefined} />
                </div>
              )}
            </li>
          ))}
        </ul>
      ))}
    </div>
  );
}

/** How much of this department the person wants to approve. Locked stages (creative direction, final cut) are always theirs. */
function ModeControl({ stage, busy, onChange }: { stage: ProductionStage; busy: boolean; onChange: (m: ApprovalMode) => void }) {
  if (!stage.approval_mode) return null; // technical stage: EDIT2 just does it
  const labelId = `mode-label-${stage.stage_key}`;
  if (stage.mode_locked) {
    return <p className="mt-4 border-t border-line pt-3 text-[12px] text-faint"><span className="font-medium uppercase tracking-wide text-[11px]">Approval</span> · <span className="text-fg">Always yours</span> — you decide this one in every preset.</p>;
  }
  const active = APPROVAL_MODES.find((m) => m.value === stage.approval_mode)!;
  return (
    <div className="mt-4 border-t border-line pt-3">
      <div id={labelId} className="text-[11px] font-medium uppercase tracking-wide text-faint mb-1.5">Approval for {stage.title}</div>
      <div role="radiogroup" aria-labelledby={labelId} className="inline-flex max-w-full rounded-[var(--radius-sm)] border border-line-strong divide-x divide-line-strong">
        {APPROVAL_MODES.map((m) => (
          <label key={m.value} className={cx(radioLabel, 'h-8 px-3 inline-flex items-center text-[12px] first:rounded-l-[var(--radius-sm)] last:rounded-r-[var(--radius-sm)]',
            stage.approval_mode === m.value ? 'bg-accent/10 text-fg font-medium' : 'text-dim hover:text-fg hover:bg-hover', busy && 'opacity-60')}>
            <input type="radio" name={`mode-${stage.stage_key}`} value={m.value} checked={stage.approval_mode === m.value} onChange={() => onChange(m.value)} className="sr-only" />
            {m.label}
          </label>
        ))}
      </div>
      <p className="text-[12px] text-faint mt-1.5">{active.hint}</p>
    </div>
  );
}

// ----- Stage output previews (scenario-aware) -----

/** The narrator, on the voiceover stage: a new voice speaks once the stage is made again with it. */
function StageVoice({ projectId, busy, made, canUse, onUse }: { projectId: string; busy: boolean; made: boolean; canUse: boolean; onUse: () => void }) {
  const qc = useQueryClient();
  const project = useProject(projectId);
  const saved = project.data?.settings.voice ?? '';
  const [picked, setPicked] = useState<string | null>(null);
  const voice = picked ?? saved;
  const use = useMutation({
    mutationFn: () => api.patch(`/api/projects/${projectId}`, { settings: { voice } }),
    onSuccess: () => { setPicked(null); void qc.invalidateQueries({ queryKey: ['project', projectId] }); if (made) onUse(); },
    onError: (e) => toast('error', (e as Error).message),
  });
  const file = useRef<HTMLInputElement>(null);
  const record = useMutation({
    mutationFn: async (f: File) => {
      const up = await sendFile(projectId, f, () => {});
      const id = up.id ?? up.duplicateOf; // a file the project already has is used as it is
      if (!id) throw new Error(up.error ?? 'The recording could not be uploaded.');
      // The stage uses it once it has been read.
      for (;;) {
        const a = (await api.get<{ assets: Asset[] }>(`/api/projects/${projectId}/assets`)).assets.find((x) => x.id === id);
        if (!a || a.status === 'failed') throw new Error(a?.error ?? 'The recording could not be read.');
        if (a.status !== 'processing') break;
        await new Promise((r) => setTimeout(r, 1000));
      }
      await api.patch(`/api/assets/${id}`, { role: 'voiceover' });
    },
    onSuccess: () => { void qc.invalidateQueries({ queryKey: ['prod-media', projectId] }); if (made) onUse(); else toast('ok', 'Your recording will be used for the voiceover.'); },
    onError: (e) => toast('error', (e as Error).message),
  });
  useLeaveWarning(record.isPending);
  if (!project.data) return null;
  return (
    <div className="mt-4 flex flex-col gap-2 items-start max-w-md">
      <input ref={file} type="file" accept="audio/*" className="hidden" aria-label="Your recording" onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) record.mutate(f); }} />
      <Button busy={record.isPending} disabled={!canUse || busy} onClick={() => file.current?.click()}><Upload size={14} />Use my own recording…</Button>
      <p className="text-dim text-[13px]">Read the storyboard's lines in order, in one recording. To return to a generated voice, remove it under Media and run this stage again.</p>
      <div className="w-full"><VoicePicker value={voice} onChange={setPicked} disabled={!canUse} hint={made ? 'Making the voiceover again also redoes the stages built on it.' : undefined} /></div>
      {voice !== saved && <Button variant="primary" busy={use.isPending || busy} disabled={!canUse || record.isPending} onClick={() => use.mutate()}>{made ? 'Make the voiceover with this voice' : 'Use this voice'}</Button>}
    </div>
  );
}

function StageOutputs(p: { stage: ProductionStage; busy: boolean; onRegenerate: (sceneIndex: number) => void; items?: ItemEditing }) {
  const c = p.stage.outputs?.critique;
  return <>{c && Array.isArray(c.critics) && <CritiqueBlock c={c} />}<StageOutputsBody {...p} /></>;
}

/** What the specialist critics found before the stage waited for approval, and whether it was revised for them. */
function CritiqueBlock({ c }: { c: { critics: string[]; issues?: { critic: string; severity: string; note: string }[]; revised?: boolean; skipped?: string[] } }) {
  const issues = [...(c.issues ?? [])].sort((a, b) => Number(b.severity === 'must') - Number(a.severity === 'must'));
  const skipped = c.skipped ?? [];
  const fixes = issues.filter((i) => i.severity === 'must').length;
  return (
    <div className="mt-3 border border-line rounded-[var(--radius-sm)] p-2.5 text-[13px] flex flex-col gap-1.5">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-faint text-[12px]">Checked by</span>
        {c.critics.map((id) => <Badge key={id} tone={skipped.includes(id) ? 'warn' : 'neutral'}>{id.replace('-', ' ')}{skipped.includes(id) ? ' · skipped' : ''}</Badge>)}
        {c.revised && <Badge tone="ok">{fixes} fix{fixes === 1 ? '' : 'es'} applied</Badge>}
      </div>
      {issues.length ? (
        <ul className="flex flex-col gap-1">
          {issues.map((it, i) => (
            <li key={i} className="flex items-start gap-2">
              <Badge tone={it.severity === 'must' ? 'warn' : 'neutral'}>{it.severity}</Badge>
              <span className="text-dim flex-1 min-w-0 break-words">{it.note}</span>
            </li>
          ))}
        </ul>
      ) : skipped.length === c.critics.length
        ? <p className="text-faint text-[12px]">Not reviewed: the critic could not run.</p>
        : <p className="text-ok text-[12px]">No issues found.</p>}
    </div>
  );
}

const GRAPHIC_KINDS: Record<string, string> = { hook: 'Opening title', name: 'Name', point: 'Key point', number: 'Figure', cta: 'Call to action' };

function StageOutputsBody({ stage, busy, onRegenerate, items: itemEditing }:
  { stage: ProductionStage; busy: boolean; onRegenerate: (sceneIndex: number) => void; items?: ItemEditing }) {
  const o = stage.outputs ?? {};
  if (stage.stage_key === 'concept' && o.concept) {
    const a = o.analysis, d = o.direction;
    return (
      <div className="mt-3 flex flex-col gap-2 text-[13px]">
        {a?.message && <KV k="The one takeaway" v={a.message} />}
        <KV k="Concept" v={o.concept} />
        {a?.format && <div><Badge tone="info">{a.format}</Badge></div>}
        {a?.audience && <KV k="Audience" v={a.audience} />}
        {a?.emotion && <KV k="Emotion" v={a.emotion} />}
        {o.narrative && <KV k="Story" v={o.narrative} />}
        {d && <DirectionCard d={d} />}
        {!d && o.toneAndStyle && <KV k="Tone & style" v={o.toneAndStyle} />}
        {o.musicDirection && <KV k="Music" v={o.musicDirection} />}
        {a && (a.assumptions?.length || a.avoidClaims?.length) ? (
          <details className="text-dim">
            <summary className="cursor-pointer text-[12px] text-faint">Assumptions and claims it will not make</summary>
            {a.assumptions?.length ? <ul className="list-disc pl-5 mt-1">{a.assumptions.map((x: string, i: number) => <li key={i}>{x}</li>)}</ul> : null}
            {a.avoidClaims?.length ? <p className="mt-1"><span className="text-faint">Avoids: </span>{a.avoidClaims.join('; ')}</p> : null}
          </details>
        ) : null}
        {Array.isArray(o.problems) && o.problems.length ? <p className="text-warn text-[12px]">Still open after one rewrite: {o.problems.join(' ')}</p> : null}
        {Array.isArray(o.scenes) && <SceneList scenes={o.scenes} />}
      </div>
    );
  }
  if (ITEM_STAGES.includes(stage.stage_key)) {
    const s = stage.stage_key === 'music' ? o.spec : null;
    return (
      <>
        {s && <p className="mt-3 text-[13px] text-dim">Synthesised score: {s.key} {s.mode}, {s.tempo} BPM, chords {s.progression.join(' – ')}, {s.instruments.join(', ')}.</p>}
        <StageItems key={stage.id} stage={stage} busy={busy} edit={itemEditing} />
      </>
    );
  }
  if (stage.stage_key === 'script' && o.fullScript) {
    return <Panel title="Script" className="mt-3"><pre className="whitespace-pre-wrap text-[13px] text-fg">{o.fullScript}</pre></Panel>;
  }
  if (stage.stage_key === 'storyboard' && Array.isArray(o.scenes)) {
    return <div className="mt-3"><SceneList scenes={o.scenes} /></div>;
  }
  if (stage.stage_key === 'design' && Array.isArray(o.styleFrames) && o.styleFrames.length) {
    return (
      <div className="mt-3 grid grid-cols-1 sm:grid-cols-3 gap-2">
        {o.styleFrames.map((f: { assetId: string }, i: number) => (
          <figure key={f.assetId} className="border border-line rounded-[var(--radius-sm)] overflow-hidden bg-canvas">
            <a href={fileUrl(f.assetId)} target="_blank" rel="noreferrer" title="Open the full picture"><Thumb assetId={f.assetId} alt={`Style frame ${i + 1} of ${o.styleFrames.length}`} className="w-full aspect-video object-contain bg-black" /></a>
            <figcaption className="px-2 py-1 text-[11px] text-faint">Style frame {i + 1}</figcaption>
          </figure>
        ))}
      </div>
    );
  }
  if (stage.stage_key === 'rhythm' && o.scoreSource) {
    return (
      <div className="mt-3 flex flex-col gap-1 text-[13px]">
        <p className="text-dim">{o.bpm ? `${o.bpm} BPM · ` : ''}{o.scoreSource === 'uploaded' ? 'your own music' : o.scoreSource === 'synth' ? 'synthesised score' : 'score from instrument samples'}</p>
        {o.scoreSource === 'synth' && (
          <p className="text-warn text-[12px]">
            {o.reason}
          </p>
        )}
        {o.scoreSource === 'synth' && (
          <details className="text-dim text-[12px]">
            <summary className="cursor-pointer hover:text-fg">For the person who runs EDIT2</summary>
            <p className="mt-1">To use real instruments, fetch the samples: <code className="break-all">npx tsx apps/server/scripts/fetch-samples.mts all</code></p>
          </details>
        )}
      </div>
    );
  }
  if (stage.stage_key === 'edit' && o.filmAssetId) {
    return <video controls preload="metadata" aria-label="The edited film" src={fileUrl(o.filmAssetId, 'original')} className="mt-3 w-full aspect-video bg-black rounded-[var(--radius-sm)]" />;
  }
  if (stage.stage_key === 'visuals') {
    const items = (Array.isArray(o.items) ? o.items : []) as { sceneIndex: number; assetId: string; kind?: string; provider?: string; fallback?: boolean; review?: { score: number; notes: string } | null; attempts?: number }[];
    if (!items.length) return null;
    const canRegen = stage.status === 'AWAITING_APPROVAL' || stage.status === 'APPROVED';
    const rendered = Number(o.rendered ?? 0);
    return (
      <div className="mt-3">
        {rendered ? <p className="text-dim text-[12px] mb-2">{rendered} scene{rendered === 1 ? '' : 's'} made on this computer as animated video. Press play to watch.</p> : null}
        {o.fallbacks ? <p className="text-warn text-[12px] mb-2">{o.fallbacks} of {items.length} are plain placeholder cards, because this computer could not make those pictures. To add what is missing, {ADD_TOOLS}, then regenerate them.</p> : null}
        <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
          {items.map((it) => (
            <figure key={it.assetId} className="border border-line rounded-[var(--radius-sm)] overflow-hidden bg-canvas flex flex-col">
              {it.kind === 'video'
                ? <video controls src={fileUrl(it.assetId)} aria-label={`Scene ${it.sceneIndex + 1}`} className="w-full aspect-video object-contain bg-black" muted loop playsInline preload="metadata" />
                : <a href={fileUrl(it.assetId)} target="_blank" rel="noreferrer" title="Open the full picture"><Thumb assetId={it.assetId} alt={`Scene ${it.sceneIndex + 1}`} className="w-full aspect-video object-contain bg-black" /></a>}
              <figcaption className="px-2 py-1 flex flex-wrap items-center gap-1.5 text-[11px]">
                {it.fallback ? <Badge tone="warn">placeholder</Badge>
                  : it.kind === 'video' ? <Badge tone="info">AI · animated</Badge>
                  : <Badge tone="info">AI · {it.provider?.split(':')[0]}</Badge>}
                {it.review && <Badge tone={it.review.score >= 7 ? 'ok' : it.review.score >= 5 ? 'neutral' : 'warn'}><span title={it.review.notes}>{it.review.score}/10</span></Badge>}
                <span className="flex-1 text-faint">shot {it.sceneIndex + 1}{(it.attempts ?? 1) > 1 ? ' · rewritten' : ''}</span>
                {canRegen && <button disabled={busy} onClick={() => onRegenerate(it.sceneIndex)} className="text-dim hover:text-fg disabled:opacity-40 inline-flex items-center gap-1" title="Regenerate this scene" aria-label={`Redo scene ${it.sceneIndex + 1}`}><RefreshCw size={12} />Redo</button>}
                {it.review && it.review.score < 7 && it.review.notes && <span className="basis-full text-dim text-[12px] break-words">{it.review.notes}</span>}
              </figcaption>
            </figure>
          ))}
        </div>
      </div>
    );
  }
  if (stage.stage_key === 'qc' && Array.isArray(o.issues)) {
    return (
      <div className="mt-3 flex flex-col gap-3">
        {(typeof o.score === 'number' || o.hardRejects?.length) ? <QcSummary o={o} /> : null}
        {o.issues.length ? (
          <ul className="flex flex-col gap-1.5 text-[13px]">
            {o.issues.slice(0, 20).map((it: { severity: string; message: string; hint?: string }, i: number) => (
              <li key={i} className="flex items-start gap-2">
                <Badge tone={it.severity === 'error' ? 'bad' : it.severity === 'warning' ? 'warn' : 'info'}>{it.severity}</Badge>
                <span className="text-dim flex-1">{it.message}{it.hint && <span className="block text-faint text-[12px]">{it.hint}</span>}</span>
              </li>
            ))}
          </ul>
        ) : <p className="text-ok text-[13px]">No issues found.</p>}
      </div>
    );
  }
  if (stage.stage_key === 'graphics' && Array.isArray(o.items) && o.items.length) {
    return (
      <ol className="mt-3 flex flex-col gap-1.5">
        {o.items.map((g: { kind: string; text: string; atSec: number; durationSec: number }, i: number) => (
          <li key={i} className="flex flex-wrap items-baseline gap-x-2 gap-y-1 border border-line rounded-[var(--radius-sm)] p-2.5 text-[13px]">
            <Badge tone="info">{GRAPHIC_KINDS[g.kind] ?? g.kind}</Badge>
            <span className="min-w-0 break-words">{g.text}</span>
            <span className="text-faint text-[11px] sm:ml-auto">{g.atSec.toFixed(1)} to {(g.atSec + g.durationSec).toFixed(1)} s</span>
          </li>
        ))}
      </ol>
    );
  }
  if (stage.stage_key === 'compose' && o.revision) {
    return <p className="mt-3 text-[13px] text-dim">The edit is put together from {o.clipCount} clips.</p>;
  }
  return null;
}

function SceneList({ scenes }: { scenes: any[] }) {
  return (
    <ol className="flex flex-col gap-2 mt-1">
      {scenes.slice(0, 40).map((s, i) => (
        <li key={i} className="border border-line rounded-[var(--radius-sm)] p-2.5 text-[13px]">
          <div className="flex flex-wrap items-center gap-2 text-faint text-[11px] mb-0.5">
            <span>{s.shot ? 'Shot' : 'Scene'} {(s.index ?? i) + 1}</span><span aria-hidden>·</span><span>{Math.round(s.durationSec ?? 0)}s</span>
            {s.purpose && <span>· {s.purpose}</span>}
            {s.shot && <Badge tone="neutral">{s.shot.size} · {s.shot.camera}</Badge>}
            {s.render && <Badge tone="neutral">{s.render === 'scene3d' ? '3D scene' : s.render === 'motion2d' ? 'motion graphics' : 'still'}</Badge>}
            {s.transition && i > 0 && <span>{s.transition} in</span>}
            {s.sourceHint && !s.shot && <Badge tone="neutral">{s.sourceHint}</Badge>}
          </div>
          <div>{s.visual}</div>
          {s.shot?.subjectMotion && <div className="text-faint text-[12px] mt-0.5">{s.shot.subjectMotion}</div>}
          {s.onScreenText && <div className="text-accent mt-1">“{s.onScreenText}”</div>}
          {s.narration && <div className="text-dim mt-1 italic">{s.narration}</div>}
        </li>
      ))}
    </ol>
  );
}

/** The blueprint's art direction: palette swatches, the typeface set in itself, and the reasoning. */
function DirectionCard({ d }: { d: { palette: string[]; typeface: string; lighting?: string; motionLanguage?: string; editingLanguage?: string; rationale?: string } }) {
  return (
    <div className="border border-line rounded-[var(--radius-sm)] p-2.5 flex flex-col gap-2">
      <div className="flex items-center gap-3 flex-wrap">
        <div className="flex" role="img" aria-label={`Palette ${d.palette.join(', ')}`}>
          {d.palette.map((c) => <span key={c} title={c} className="w-6 h-6 first:rounded-l-[4px] last:rounded-r-[4px] border border-line" style={{ background: c }} />)}
        </div>
        <span className="text-fg text-[15px]" style={{ fontFamily: d.typeface }}>{d.typeface}</span>
      </div>
      {d.rationale && <p className="text-dim">{d.rationale}</p>}
      <details className="text-dim">
        <summary className="cursor-pointer text-[12px] text-faint">Lighting, motion and editing language</summary>
        {d.lighting && <p className="mt-1"><span className="text-faint">Light: </span>{d.lighting}</p>}
        {d.motionLanguage && <p className="mt-1"><span className="text-faint">Motion: </span>{d.motionLanguage}</p>}
        {d.editingLanguage && <p className="mt-1"><span className="text-faint">Edit: </span>{d.editingLanguage}</p>}
      </details>
    </div>
  );
}

const QC_DIMS: [string, string][] = [['creative', 'Creative'], ['narrative', 'Story'], ['visual', 'Visuals'], ['cinematography', 'Camera'], ['motion', 'Motion'], ['editing', 'Editing'], ['audio', 'Audio'], ['technical', 'Technical']];

/** Render-level QC: overall score, the eight dimensions, hard rejects and shots QC re-made. */
function QcSummary({ o }: { o: any }) {
  const rejects: string[] = o.hardRejects ?? [];
  return (
    <div className="border border-line rounded-[var(--radius-sm)] p-2.5 flex flex-col gap-2 text-[13px]">
      <div className="flex items-baseline gap-2">
        <span className={cx('text-[22px] font-semibold tabular-nums', rejects.length ? 'text-bad' : 'text-fg')}>{typeof o.score === 'number' ? o.score : '–'}</span>
        <span className="text-faint">/ 100 · judged on the rendered film</span>
        {rejects.length ? <Badge tone="bad">rejected for delivery</Badge> : <Badge tone="ok">deliverable</Badge>}
      </div>
      {o.dimensions && (
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-x-3 gap-y-1">
          {QC_DIMS.filter(([k]) => typeof o.dimensions[k] === 'number').map(([k, label]) => (
            <div key={k} className="flex flex-col">
              <span className="text-[11px] text-faint">{label} {o.dimensions[k]}/10</span>
              <span className="h-1.5 rounded bg-line overflow-hidden"><span className="block h-full bg-accent" style={{ width: `${o.dimensions[k] * 10}%` }} /></span>
            </div>
          ))}
        </div>
      )}
      {o.review?.summary && <p className="text-dim">{o.review.summary}</p>}
      {rejects.length ? <ul className="list-disc pl-5 text-bad">{rejects.map((r, i) => <li key={i}>{r}</li>)}</ul> : null}
      {o.remade?.length ? <p className="text-dim text-[12px]">QC re-made shot{o.remade.length === 1 ? '' : 's'} {o.remade.map((r: any) => `${r.shot} (was ${r.before}/10)`).join(', ')} and inspected the new render.</p> : null}
    </div>
  );
}

function KV({ k, v }: { k: string; v: string }) {
  return <div><span className="text-[11px] uppercase tracking-wide text-faint">{k}</span><p className="text-fg">{v}</p></div>;
}

// ----- Panels -----

/** Renders the film's timeline as it is now, with the settings of the render before it. */
function useRenderNow(projectId: string) {
  const qc = useQueryClient();
  const project = useProject(projectId);
  return useMutation({
    mutationFn: (last?: ExportRow) => api.post(`/api/projects/${projectId}/exports`, { ...last?.settings, where: project.data?.settings.renderIn ?? 'local' }),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: ['exports', projectId] }); toast('ok', 'Rendering the new version.'); },
    onError: (e) => toast('error', (e as Error).message),
  });
}

function ExportPanel({ projectId, productionId, stages }: { projectId: string; productionId: string; stages: ProductionStage[] }) {
  const exportStage = stages.find((s) => s.stage_key === 'export');
  const active = exportStage && exportStage.status !== 'NOT_STARTED' && exportStage.status !== 'SKIPPED';
  const failed = exportStage?.status === 'FAILED';
  const exports = useQuery({
    ...exportsOf(projectId),
    enabled: !!active,
    // The row appears only after the stage has started, so an empty list is asked again too.
    refetchInterval: ({ state: { data } }) => ((data ?? []).some(rendering) || exportStage?.status === 'PROCESSING' || (data && !data.length && !failed) ? (document.hidden ? BACKGROUND_MS : 2000) : false),
    refetchIntervalInBackground: true,
    refetchOnWindowFocus: true,
  });
  const qc = useQueryClient();
  const latest = exports.data?.find((e) => !e.settings.preview);
  // The last film that came out stays on screen while a newer one is rendering, or did not work out.
  const film = exports.data?.find((e) => !e.settings.preview && e.status === 'succeeded');
  const timeline = useQuery({
    queryKey: ['film-revision', projectId], enabled: !!film, refetchOnWindowFocus: true,
    queryFn: async () => (await api.get<{ revision: number }>(`/api/projects/${projectId}/timeline`)).revision,
  });
  const changed = !!film && latest === film && !stages.some((s) => s.status === 'PROCESSING') && (timeline.data ?? 0) > film.timeline_revision;
  const renderNow = useRenderNow(projectId);
  // How a render ends opens the client review panel, or fails the export stage even after the production was completed.
  const ended = latest?.status === 'succeeded' || latest?.status === 'failed' ? `${latest.id} ${latest.status}` : null;
  useEffect(() => {
    if (!ended) return;
    void qc.invalidateQueries({ queryKey: ['review', productionId] });
    void qc.invalidateQueries({ queryKey: ['production', productionId] });
  }, [ended, qc, productionId]);
  const again = useMutation({
    mutationFn: (jobId: string) => api.post(`/api/jobs/${jobId}/retry`),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['exports', projectId] }),
    onError: (e) => toast('error', (e as Error).message),
  });
  const project = useProject(projectId);
  const where = useMutation({
    mutationFn: (cloud: boolean) => api.patch(`/api/projects/${projectId}`, { settings: { renderIn: cloud ? 'cloud' : 'local' } }),
    onSettled: () => qc.invalidateQueries({ queryKey: ['project', projectId] }),
    onError: (e) => toast('error', (e as Error).message),
  });
  if (!exportStage || exportStage.status === 'SKIPPED') return null;
  return (
    <Panel title="Final video" bodyClass="p-3 flex flex-col gap-3">
      {!active && <p className="text-dim text-[13px]">Your film appears here after the last stage, ready to download.</p>}
      {active && (!latest ? (exports.isError ? <ErrorNote error={exports.error} onRetry={() => void exports.refetch()} />
        : failed ? <p className="text-bad text-[13px]">The film was not rendered. Open the {exportStage.title} stage to see why and run it again.</p> : <Spinner label="Preparing render" />) : latest === film ? null : rendering(latest) ? (
        <div className="flex flex-col gap-2 text-dim"><span className="flex items-center gap-2"><Loader2 size={14} className="animate-spin" />Rendering{latest.settings.where === 'cloud' && ' in the cloud'}… ({Math.round((latest.progress ?? 0) * 100)}%)</span><Progress label="Rendering the film" value={latest.progress ?? 0} /></div>
      ) : (
        <div className="flex flex-col items-start gap-2">
          <div className="w-full"><ErrorNote error={new Error(latest.error ?? (latest.status === 'failed' ? 'The film could not be rendered.' : 'This render was stopped.'))} /></div>
          {latest.job_id && <Button busy={again.isPending} onClick={() => again.mutate(latest.job_id!)}><RefreshCw size={14} />Render again</Button>}
        </div>
      ))}
      {active && film && (
        <div className="flex flex-col gap-2">
          {latest !== film && <p className="text-dim text-[13px]">The last film that was finished:</p>}
          <video src={`/api/exports/${film.id}/file`} controls preload="metadata" aria-label="The finished film" className="w-full rounded-[var(--radius-sm)] bg-black max-h-80" />
          <div className="flex flex-wrap items-center gap-2">
            <Badge tone="ok">Rendered</Badge>
            <a href={`/api/exports/${film.id}/file?download=1`} className={linkButton(latest === film)}><Download size={14} />Download MP4</a>
          </div>
          {changed && (
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-warn text-[13px]">The edit has changed since this film.</span>
              <Button size="sm" busy={renderNow.isPending} onClick={() => renderNow.mutate(film)}>Render this version</Button>
            </div>
          )}
        </div>
      )}
      <CloudChoice productionId={productionId} value={project.data?.settings.renderIn === 'cloud'} disabled={!project.data || where.isPending} onChange={(c) => where.mutate(c)} />
    </Panel>
  );
}

interface RevisionResult { changed: boolean; explanation: string; applied: string[]; revision?: number; undoVersionId?: string | null }

/** Describe a change in plain words; EDIT2 edits the timeline, then you render it or undo it. */
function RevisePanel({ projectId, stages }: { projectId: string; stages: ProductionStage[] }) {
  const qc = useQueryClient();
  const [instruction, setInstruction] = useState('');
  const [result, setResult] = useState<RevisionResult | null>(null);
  const exportStage = stages.find((s) => s.stage_key === 'export');
  const exports = useQuery({ ...exportsOf(projectId), enabled: !!exportStage });
  const claude = useClaudeState();
  const edited = () => qc.invalidateQueries({ queryKey: ['film-revision', projectId] });
  const revise = useMutation({
    mutationFn: () => api.post<RevisionResult>(`/api/projects/${projectId}/revise`, { instruction: instruction.trim() }),
    onSuccess: (r) => { setResult(r); if (r.changed) { setInstruction(''); void edited(); } },
    onError: (e) => toast('error', (e as Error).message),
  });
  const render = useRenderNow(projectId);
  const undo = useMutation({
    mutationFn: (vid: string) => api.post(`/api/projects/${projectId}/versions/${vid}/restore`),
    onSuccess: () => { setResult(null); void edited(); toast('ok', 'Change undone.'); },
    onError: (e) => toast('error', (e as Error).message),
  });
  if (!exportStage || exportStage.status === 'NOT_STARTED' || exportStage.status === 'SKIPPED') return null;
  return (
    <Panel title="Ask for a change">
      <ClaudeNotice className="mb-3" />
      <Field label="What should change?" hint="Plain words are fine. EDIT2 edits the timeline, keeps your original narration and footage audio intact, and you choose whether to render it.">
        <Textarea rows={3} maxLength={1000} value={instruction} onChange={(e) => setInstruction(e.target.value)}
          placeholder="e.g. The music is distracting. Make the title feel more premium." />
      </Field>
      <div className="flex items-center gap-2 mt-2">
        <Button variant="primary" busy={revise.isPending} disabled={instruction.trim().length < 3 || (claude !== 'ok' && claude !== null)} onClick={() => revise.mutate()}>Make the change</Button>
        {revise.isPending && <span className="text-dim text-[12px]">Working out the edit…</span>}
      </div>
      {result && (
        <div className="mt-3 border-t border-line pt-3 text-[13px]" role="status">
          <p className={result.changed ? 'text-fg' : 'text-warn'}>{result.explanation}</p>
          {result.applied.length > 0 && <ul className="mt-1.5 list-disc pl-5 text-dim text-[12px]">{result.applied.map((a, i) => <li key={i}>{a}</li>)}</ul>}
          {result.changed && (
            <div className="flex flex-wrap items-center gap-2 mt-2.5">
              <Button variant="primary" size="sm" busy={render.isPending} onClick={() => render.mutate(exports.data?.find((e) => !e.settings.preview), { onSuccess: () => setResult(null) })}>Render this version</Button>
              {result.undoVersionId && <Button size="sm" busy={undo.isPending} onClick={() => undo.mutate(result.undoVersionId!)}>Undo</Button>}
              <Link to={`/p/${projectId}/timeline`} className="text-dim hover:text-fg text-[12px]">See it in the editor →</Link>
            </div>
          )}
        </div>
      )}
    </Panel>
  );
}

interface ReviewLinkRow { id: string; created_at: string; expires_at: string; revoked_at: string | null; live: boolean; decision: 'approved' | 'changes' | null; decided_by: string | null; decision_note: string | null; decided_at: string | null }
interface ReviewState { links: ReviewLinkRow[]; delivered: { to: string; note: string; at: string; by: string } | null; finalExportId: string | null }

/** Send the finished film to the client for review, and record where it was delivered (spec §3c, M3c). */
function ClientReviewPanel({ pid, stages, busy, onUse }: { pid: string; stages: ProductionStage[]; busy: boolean; onUse: (stage: ProductionStage, note: string, done: () => void) => void }) {
  const qc = useQueryClient();
  // The client's comment on its way into the film: the note as it will be sent, and the stage that takes it.
  const [use, setUse] = useState<{ note: string; key: string } | null>(null);
  const target = stages.find((s) => s.stage_key === use?.key);
  const review = useQuery({ queryKey: ['review', pid], queryFn: () => api.get<ReviewState>(`/api/productions/${pid}/review`),
    refetchInterval: (query) => (query.state.data?.links.some((l) => l.live && !l.decision) ? 30_000 : false) }); // only while a client's answer is awaited
  const [made, setMade] = useState<string | null>(null);
  const [to, setTo] = useState('');
  const refresh = () => qc.invalidateQueries({ queryKey: ['review', pid] });
  const make = useMutation({
    mutationFn: () => api.post<{ path: string }>(`/api/productions/${pid}/review-links`),
    onSuccess: (r) => { setMade(`${window.location.origin}${r.path}`); void refresh(); },
    onError: (e) => toast('error', (e as Error).message),
  });
  const deliver = useMutation({
    mutationFn: () => api.post(`/api/productions/${pid}/delivered`, { to: to.trim() }),
    onSuccess: () => { setTo(''); void refresh(); toast('ok', 'Marked as delivered.'); },
    onError: (e) => toast('error', (e as Error).message),
  });
  const d = review.data;
  if (!d?.finalExportId) return null;
  return (
    <Panel title="Client review" actions={<Button size="sm" busy={make.isPending} onClick={() => make.mutate()}>Make review link</Button>}>
      {made && (
        <div className="flex flex-col gap-1.5 mb-3" role="status">
          <Field label="Review link" hint={`Copy it now: EDIT2 keeps only a fingerprint of it. It shows the latest export, needs no account, and works for 14 days.`}>
            <div className="flex gap-2">
              <Input readOnly value={made} onFocus={(e) => e.currentTarget.select()} />
              <Button size="sm" onClick={() => void copyText(made, 'Link')}>Copy</Button>
            </div>
          </Field>
        </div>
      )}
      {!d.links.length ? <p className="text-dim text-[13px]">No review links yet. Make one to let the client watch the film and approve it or ask for changes.</p> : (
        <ul className="flex flex-col divide-y divide-line text-[13px]">
          {d.links.map((l) => (
            <li key={l.id} className="py-2 flex flex-col gap-1">
              <div className="flex flex-wrap items-center gap-2">
                <span>Link from {fmtAgo(l.created_at)}</span>
                <Badge tone={l.live ? 'info' : 'neutral'}>{l.live ? 'live' : l.revoked_at ? 'withdrawn' : 'expired'}</Badge>
                {l.decision && <Badge tone={l.decision === 'approved' ? 'ok' : 'warn'}>{l.decision === 'approved' ? 'approved' : 'changes asked'} by {l.decided_by}</Badge>}
                <span className="flex-1" />
                {l.live && <Button size="sm" onClick={async () => { if (await askFirst({ title: 'Withdraw this link?', body: 'It stops working for the client. You can make a new one at any time.', action: 'Withdraw link', keep: 'Keep it', danger: true })) void api.del(`/api/productions/${pid}/review-links/${l.id}`).then(refresh).catch((e) => toast('error', (e as Error).message)); }}>Withdraw</Button>}
              </div>
              {l.decision_note && <p className="text-dim">“{l.decision_note}”</p>}
              {l.decision === 'changes' && !!stages.length && (
                <Button size="sm" className="self-start" onClick={() => setUse({ note: l.decision_note ?? '', key: (['edit', 'roughcut', 'storyboard'].map((k) => stages.find((s) => s.stage_key === k)).find(Boolean) ?? stages[0]!).stage_key })}>
                  <RefreshCw size={13} />Make this change…
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
      <div className="border-t border-line mt-3 pt-3">
        {d.delivered && <p className="text-[13px] mb-2"><CheckCircle2 size={13} className="inline text-ok mr-1" />Delivered to {d.delivered.to} {fmtAgo(d.delivered.at)} by {d.delivered.by}.</p>}
        <form className="flex flex-wrap items-end gap-2" onSubmit={(e) => { e.preventDefault(); if (to.trim()) deliver.mutate(); }}>
          <Field label={d.delivered ? 'Delivered again to' : 'Delivered to'} className="flex-1 min-w-[180px]"><Input value={to} maxLength={200} onChange={(e) => setTo(e.target.value)} placeholder="e.g. Acme, via WeTransfer" /></Field>
          <Button type="submit" busy={deliver.isPending} disabled={!to.trim()}>Mark delivered</Button>
        </form>
      </div>
      <Dialog open={!!use} onClose={() => setUse(null)} title="Use the client's comments"
        footer={<><Button onClick={() => setUse(null)}>Cancel</Button><Button variant="primary" busy={busy} disabled={!use?.note.trim() || !target} onClick={() => onUse(target!, use!.note.trim(), () => setUse(null))}>Make the change</Button></>}>
        <div className="flex flex-col gap-3">
          <Field label="What should change?"><Textarea rows={4} maxLength={4000} value={use?.note ?? ''} onChange={(e) => setUse((u) => u && { ...u, note: e.target.value })} /></Field>
          <Field label="Which stage makes the change?" hint="That stage is made again with the comment, and so are the stages built on it. If the timeline was edited by hand, that edit is kept as a version.">
            <Select value={use?.key ?? ''} onChange={(e) => setUse((u) => u && { ...u, key: e.target.value })} className="w-full">
              {stages.map((s) => <option key={s.stage_key} value={s.stage_key}>{s.title}</option>)}
            </Select>
          </Field>
        </div>
      </Dialog>
    </Panel>
  );
}

function MediaPanel({ projectId, pid, onChanged }: { projectId: string; pid: string; onChanged: () => void }) {
  const qc = useQueryClient();
  const fileInput = useRef<HTMLInputElement>(null);
  const { uploading, upload } = useUploads();
  const [resetting, setResetting] = useState(false);
  const assets = useQuery({
    queryKey: ['prod-media', projectId],
    queryFn: () => api.get<{ assets: Asset[] }>(`/api/projects/${projectId}/assets`),
    refetchInterval: (q) => ((q.state.data?.assets ?? []).some((a) => a.status === 'processing') ? 1500 : false),
  });
  const refresh = () => qc.invalidateQueries({ queryKey: ['prod-media', projectId] });
  const onFiles = (files: FileList | null) => {
    void upload(Array.from(files ?? []), () => projectId, refresh);
    if (fileInput.current) fileInput.current.value = '';
  };
  // Explain what will regenerate before re-running (dependency-aware).
  const rerun = async () => {
    setResetting(true);
    try {
      const plan = await api.get<{ willRegenerate: string[] }>(`/api/productions/${pid}/reset/plan`);
      if (!plan.willRegenerate.length) { toast('ok', 'Nothing to re-run — no completed stages to refresh.'); return; }
      if (!(await askFirst({
        title: 'Remake the film with this media?', action: 'Remake these stages', keep: 'Leave it as it is',
        body: <>These stages are made again:<ul className="list-disc pl-5 my-2 text-fg">{plan.willRegenerate.map((t) => <li key={t}>{t}</li>)}</ul>Earlier approved work and skipped stages are kept.</>,
      }))) return;
      await api.post(`/api/productions/${pid}/reset`, { advance: true });
      onChanged();
    } catch (e) { toast('error', (e as Error).message); } finally { setResetting(false); }
  };
  const list = assets.data?.assets ?? [];
  return (
    <Panel title="Media" actions={<><Button size="sm" busy={!!uploading} onClick={() => fileInput.current?.click()}><Upload size={13} />Add</Button><Button size="sm" busy={resetting} onClick={rerun}><RefreshCw size={13} />Use in the film</Button></>}>
      <input ref={fileInput} type="file" multiple accept="video/*,audio/*,image/*" className="hidden" aria-label="Media files" onChange={(e) => onFiles(e.target.files)} />
      <UploadLine now={uploading} />
      {assets.isLoading ? <Spinner label="Loading media" /> : !assets.data ? <ErrorNote error={assets.error} onRetry={() => void assets.refetch()} />
        : !list.length ? <p className="text-dim text-[13px]">No media yet. Add footage, audio, music or images, then press Use in the film to remake it with them.</p> : (
        <ul className="flex flex-col divide-y divide-line">
          {list.map((a) => (
            <li key={a.id} className="flex flex-wrap items-center gap-2 py-1.5 text-[13px]">
              {a.kind === 'image' ? <img src={fileUrl(a.id, 'thumb')} alt="" loading="lazy" className="w-10 h-6 object-cover rounded-sm bg-canvas" onError={(e) => (e.currentTarget.style.visibility = 'hidden')} /> : <Badge tone="neutral">{a.kind}</Badge>}
              <span className="flex-1 min-w-32 truncate">{a.name}</span>
              {a.status === 'processing' ? <Spinner label="Reading" /> : a.status === 'failed' ? <Badge tone="bad" title={a.error ?? undefined}>Could not be read</Badge> : (
                <Select value={a.role} aria-label={`What ${a.name} is`} className="w-32 h-7" onChange={(e) => api.patch(`/api/assets/${a.id}`, { role: e.target.value }).then(refresh).catch((err) => toast('error', (err as Error).message))}>
                  {ROLE_OPTIONS.map((r) => <option key={r.value} value={r.value}>{r.label}</option>)}
                  {!ROLE_OPTIONS.some((r) => r.value === a.role) && <option value={a.role}>{a.role}</option>}
                </Select>
              )}
              <button onClick={async () => { if (await askFirst({ title: 'Remove this file?', body: <><span className="text-fg break-all">{a.name}</span> is deleted from this film's media. To use it again you would have to upload it again.</>, action: 'Remove file', keep: 'Keep it', danger: true })) void api.del(`/api/assets/${a.id}`).then(refresh).catch((err) => toast('error', (err as Error).message)); }} className="btn-icon grid place-items-center h-7 w-7 text-faint hover:text-bad" aria-label={`Remove ${a.name}`}><Trash2 size={13} /></button>
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}

export interface StockResult {
  provider: string; kind: 'image' | 'video' | 'music'; ref: string; hasPreview: boolean;
  title?: string; author?: string; authorUrl?: string; sourceUrl?: string; license: string; width?: number; height?: number; durationSec?: number;
}

function StockPanel({ pid, capabilities, onAdded }: { pid: string; capabilities: MediaCapability[]; onAdded: () => void }) {
  const stockOk = capabilities.find((c) => c.kind === 'stock')?.available;
  const musicOk = capabilities.find((c) => c.kind === 'music')?.available;
  const [kind, setKind] = useState<'image' | 'video' | 'music'>(stockOk ? 'image' : 'music');
  const [q, setQ] = useState('');
  const [data, setData] = useState<{ results: StockResult[]; errors: { provider: string; message: string }[] } | null>(null);
  const [added, setAdded] = useState<string[]>([]);
  // Same-origin preview proxy keeps the strict CSP intact and only fetches server-signed URLs.
  const preview = (ref: string, what: 'thumb' | 'media') => `/api/productions/${pid}/stock/preview?ref=${encodeURIComponent(ref)}&what=${what}`;
  const search = useMutation({
    mutationFn: () => api.get<{ results: StockResult[]; errors: { provider: string; message: string }[] }>(`/api/productions/${pid}/stock?q=${encodeURIComponent(q)}&kind=${kind}`),
    onSuccess: (r) => setData(r),
    onError: (e) => toast('error', (e as Error).message),
  });
  const add = useMutation({
    mutationFn: (c: StockResult) => api.post(`/api/productions/${pid}/stock/select`, { ref: c.ref }),
    onSuccess: (_r, c) => { setAdded((refs) => [...refs, c.ref]); toast('ok', 'Added to media (licence recorded)'); onAdded(); },
    onError: (e) => toast('error', (e as Error).message),
  });
  if (!stockOk && !musicOk) return null;
  const results = data?.results ?? [];
  const addButton = (c: StockResult) => <Button size="sm" busy={add.isPending && add.variables?.ref === c.ref} disabled={add.isPending || added.includes(c.ref)} onClick={() => add.mutate(c)}>{added.includes(c.ref) ? 'Added' : 'Add'}</Button>;
  return (
    <Panel title="Stock library">
      <div className="flex gap-2 mb-2">
        <Select value={kind} aria-label="Kind of stock" onChange={(e) => { setKind(e.target.value as 'image'); setData(null); }} className="w-28 h-8">
          {stockOk && <option value="image">Photos</option>}
          {stockOk && <option value="video">Clips</option>}
          {musicOk && <option value="music">Music</option>}
        </Select>
        <Input value={q} aria-label="Search licensed stock" onChange={(e) => setQ(e.target.value)} placeholder="Search licensed stock…" onKeyDown={(e) => e.key === 'Enter' && q.trim() && search.mutate()} />
        <Button busy={search.isPending} disabled={!q.trim()} onClick={() => search.mutate()}>Search</Button>
      </div>
      {data?.errors?.map((e, i) => <p key={i} className="text-bad text-[12px] mb-1">{e.provider}: {e.message}</p>)}
      {data && !results.length && <p className="text-dim text-[13px]">No results.</p>}
      {kind === 'music' ? (
        <ul className="flex flex-col divide-y divide-line">
          {results.slice(0, 12).map((c) => (
            <li key={c.ref} className="py-2 flex flex-col gap-1 text-[13px]">
              <div className="flex items-center gap-2">
                <span className="flex-1 truncate">{c.title ?? 'Track'} <span className="text-faint">· {c.author}</span></span>
                <span className="text-faint text-[11px]">{fmtDur(c.durationSec)}</span>
                {addButton(c)}
              </div>
              {c.hasPreview && <audio src={preview(c.ref, 'media')} controls preload="none" className="w-full h-8" />}
              <span className="text-faint text-[11px]">{c.provider} · {c.license}</span>
            </li>
          ))}
        </ul>
      ) : (
        <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
          {results.slice(0, 12).map((c) => (
            <figure key={c.ref} className="border border-line rounded-[var(--radius-sm)] overflow-hidden bg-canvas flex flex-col">
              {c.kind === 'video' && c.hasPreview
                ? <video src={preview(c.ref, 'media')} poster={preview(c.ref, 'thumb')} controls preload="none" className="w-full aspect-video object-cover bg-black" />
                : <img src={preview(c.ref, 'thumb')} alt={c.title ?? ''} className="w-full aspect-video object-cover" loading="lazy" />}
              <figcaption className="px-2 py-1 text-[11px] flex flex-col gap-1">
                <span className="truncate text-faint" title={`${c.title ?? ''} — ${c.author ?? ''} · ${c.license}`}>
                  {c.author ?? c.title ?? c.provider}{c.width ? ` · ${c.width}×${c.height}` : ''}{c.durationSec ? ` · ${fmtDur(c.durationSec)}` : ''}
                </span>
                {addButton(c)}
              </figcaption>
            </figure>
          ))}
        </div>
      )}
      <p className="text-faint text-[11px] mt-2">Previews are proxied; downloads record author + licence. After adding, press Use in the film under Media.</p>
    </Panel>
  );
}

/** What each made or sourced asset really is, so a placeholder is never mistaken for footage. */
function provenance(a: ProducedAsset): { label: string; tone: 'ok' | 'warn' | 'info' | 'neutral' } {
  const m = a.meta ?? {};
  if (a.stage_key === 'stock') return { label: `Stock · ${m.license ?? 'licence not recorded'}`, tone: m.license ? 'ok' : 'warn' };
  if (m.fallback) return { label: 'Placeholder card, not real footage', tone: 'warn' };
  if (m.animated) return { label: 'Motion graphic rendered from code', tone: 'info' };
  if (a.stage_key === 'voiceover') return { label: 'Synthetic voice', tone: 'info' };
  if (a.source === 'rule') return { label: 'Generated locally by a fixed recipe', tone: 'neutral' };
  if (a.kind === 'image') return { label: 'AI-generated image', tone: 'info' };
  return { label: a.source === 'real' ? 'Generated' : a.source, tone: 'neutral' };
}

function SourcesPanel({ items }: { items: ProducedAsset[] }) {
  if (!items.length) return null;
  const placeholders = items.filter((a) => a.meta?.fallback).length;
  return (
    <Panel title="Sources & rights">
      {placeholders > 0 && <p className="text-warn text-[12px] mb-2">{placeholders} visual{placeholders === 1 ? ' is a placeholder' : 's are placeholders'}: no image provider produced {placeholders === 1 ? 'it' : 'them'}. Regenerate once a provider is set up, or replace with your own media.</p>}
      <ul className="flex flex-col gap-2 text-[12px]">
        {items.map((a, i) => {
          const p = provenance(a);
          const url = a.meta?.sourceUrl && /^https?:\/\//i.test(a.meta.sourceUrl) ? a.meta.sourceUrl : null;
          return (
            <li key={i} className="flex flex-col sm:flex-row items-start gap-1 sm:gap-2">
              <Badge tone={p.tone}>{p.label}</Badge>
              <span className="text-dim flex-1 min-w-0 w-full">
                <span className="text-fg">{a.name ?? 'Removed asset'}</span> · {a.provider}{a.meta?.regenerated ? ' · regenerated' : ''}
                {a.meta?.author && <> · by {a.meta.author}</>}
                {url && <> · <a href={url} target="_blank" rel="noreferrer noopener" className="underline hover:text-fg">source</a></>}
                {a.meta?.prompt && <span className="block text-faint truncate" title={a.meta.prompt}>Prompt: {a.meta.prompt}</span>}
              </span>
            </li>
          );
        })}
      </ul>
    </Panel>
  );
}

const CAPABILITY: Record<MediaCapability['kind'], string> = {
  stt: 'Speech to text', tts: 'Narrator voice', image: 'Images', video: 'Animated scenes', music: 'Music library', sfx: 'Sound effects', stock: 'Stock footage',
};

function CapabilitiesPanel({ capabilities }: { capabilities: MediaCapability[] }) {
  if (!capabilities.length) return null;
  return (
    <Panel title="What this computer can do">
      <ul className="grid sm:grid-cols-2 gap-x-4 gap-y-1.5 text-[12px]">
        {capabilities.map((c) => (
          <li key={c.kind} className="flex items-start gap-2">
            <Badge tone={c.available ? 'ok' : 'warn'}>{CAPABILITY[c.kind] ?? c.kind}</Badge>
            <span className="text-dim flex-1 min-w-0 break-words">{c.available ? (c.provider ?? 'available') : 'not set up'}{c.remote && c.available ? ' · remote' : ''}<span className="block text-faint">{c.reason}</span></span>
          </li>
        ))}
      </ul>
    </Panel>
  );
}

function EventsPanel({ view }: { view: ProductionView }) {
  return (
    <Panel title="Activity">
      <ul className="flex flex-col gap-1 text-[12px] max-h-64 overflow-auto">
        {view.events.map((e, i) => (
          <li key={i} className="flex items-start gap-2">
            <span className={cx('mt-1 h-1.5 w-1.5 rounded-full shrink-0', e.level === 'error' ? 'bg-bad' : e.level === 'warn' ? 'bg-warn' : 'bg-accent/60')} />
            <span className="text-dim flex-1">{e.stage_key && <span className="text-faint">{view.stages.find((s) => s.stage_key === e.stage_key)?.title ?? e.stage_key}: </span>}{e.message}</span>
            <span className="text-faint whitespace-nowrap">{fmtAgo(e.at)}</span>
          </li>
        ))}
      </ul>
    </Panel>
  );
}
