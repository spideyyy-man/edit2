import { useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useParams } from 'react-router-dom';
import {
  AlertTriangle, ArrowLeft, Check, CheckCircle2, CircleDashed, Clock, Download, Loader2, Play, RefreshCw, Sparkles, Trash2, Upload, Wand2, X, XCircle,
} from 'lucide-react';
import { api, fileUrl, uploadFile, type Asset, type ExportRow, type MediaCapability, type ProducedAsset, type ProductionStage, type ProductionSummary, type ProductionView, type StageState } from '../api';
import { toast } from '../store';
import { TopBar } from './Dashboard';
import { Badge, Button, cx, Dialog, Empty, ErrorNote, Field, Input, Panel, Select, Spinner, Textarea, fmtAgo, fmtDur } from '../ui';

interface IntakePreview {
  scenario: string; selected?: boolean; detectedScenario?: string; summary: string; reasons: string[]; needsInput: boolean;
  stagePlan: { key: string; title: string; applies: boolean; reason?: string }[];
}

const SCENARIO_LABEL: Record<string, string> = {
  video_plus_audio: 'Video + clean audio', audio_only: 'Audio only', video_only: 'Video only', idea_only: 'Idea only',
};

// The mode the user can pick on the start page. 'auto' keeps intake auto-detection.
type ProductionMode = 'auto' | 'audio_only' | 'video_only' | 'video_plus_audio' | 'idea_only';
const MODE_OPTIONS: { value: ProductionMode; label: string }[] = [
  { value: 'auto', label: 'Auto-detect from media' },
  { value: 'audio_only', label: 'Audio only' },
  { value: 'video_only', label: 'Video only' },
  { value: 'video_plus_audio', label: 'Audio and video' },
  { value: 'idea_only', label: 'No audio, no video (idea only)' },
];

function StageBadge({ status }: { status: StageState }) {
  switch (status) {
    case 'PROCESSING': return <Badge tone="accent"><Loader2 size={11} className="animate-spin" />Running</Badge>;
    case 'AWAITING_APPROVAL': return <Badge tone="warn">Needs approval</Badge>;
    case 'APPROVED': return <Badge tone="ok">Approved</Badge>;
    case 'REJECTED': return <Badge tone="bad">Rejected</Badge>;
    case 'REVISION_REQUESTED': return <Badge tone="warn">Changes requested</Badge>;
    case 'FAILED': return <Badge tone="bad">Failed</Badge>;
    case 'SKIPPED': return <Badge tone="neutral">Skipped</Badge>;
    default: return <Badge tone="neutral">Not started</Badge>;
  }
}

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
  const list = useQuery({ queryKey: ['productions'], queryFn: () => api.get<ProductionSummary[]>('/api/productions'), refetchInterval: 5000 });
  return (
    <div className="h-full flex flex-col">
      <TopBar />
      <main className="flex-1 overflow-auto">
        <div className="max-w-5xl mx-auto px-4 sm:px-6 py-6">
          <div className="flex flex-wrap items-end gap-3 mb-5">
            <div className="flex-1 min-w-48">
              <h1 className="text-xl font-semibold tracking-tight flex items-center gap-2"><Sparkles size={20} className="text-accent" />AI Production</h1>
              <p className="text-dim">Give EDIT2 an idea, audio, footage, or footage with separate audio. It plans the production, does the work, and pauses for your approval at each creative decision.</p>
            </div>
            <Button variant="primary" onClick={() => nav('/ai/new')}><Wand2 size={15} />New production</Button>
          </div>
          {list.isLoading ? <Spinner label="Loading" />
            : list.isError ? <ErrorNote error={list.error} />
            : !list.data?.length ? (
              <Empty icon={<Sparkles size={28} />} title="No productions yet"
                action={<Button variant="primary" onClick={() => nav('/ai/new')}><Wand2 size={15} />Start your first production</Button>}>
                An AI production is a persistent, resumable workflow. Progress is saved — you can close the tab and the work continues; approvals and revisions are remembered.
              </Empty>
            ) : (
              <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                {list.data.map((p) => (
                  <li key={p.id}>
                    <Link to={`/ai/${p.id}`} className="block bg-panel border border-line rounded-[var(--radius-md)] p-4 hover:border-line-strong">
                      <div className="flex items-center gap-2 mb-1">
                        <span className="font-medium truncate flex-1">{p.title}</span>
                        <Badge tone={p.status === 'completed' ? 'ok' : p.status === 'failed' ? 'bad' : p.status === 'cancelled' ? 'neutral' : 'accent'}>{p.status}</Badge>
                      </div>
                      <div className="text-[12px] text-dim">{SCENARIO_LABEL[p.scenario] ?? p.scenario}</div>
                      <div className="mt-2 h-1 bg-line rounded overflow-hidden">
                        <div className="h-full bg-accent/70" style={{ width: `${p.active_stages ? (p.approved_stages / p.active_stages) * 100 : 0}%` }} />
                      </div>
                      <div className="mt-2 text-[11px] text-faint flex items-center gap-2">
                        <span>{p.approved_stages}/{p.active_stages} stages</span><span aria-hidden>·</span><span>{fmtAgo(p.updated_at)}</span>
                        {p.current_stage && p.status === 'active' && <Badge tone="accent">{p.current_stage}</Badge>}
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

export function NewProduction() {
  const nav = useNavigate();
  const qc = useQueryClient();
  const [name, setName] = useState('');
  const [idea, setIdea] = useState('');
  const [objective, setObjective] = useState('');
  const [audience, setAudience] = useState('');
  const [mode, setMode] = useState<ProductionMode>('auto');
  const [aspect, setAspect] = useState<'16:9' | '9:16' | '1:1' | '4:5'>('16:9');
  const [projectId, setProjectId] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const projectRef = useRef<string | null>(null);

  // Assets + intake preview (only once a draft project exists because files were added).
  const assets = useQuery({
    queryKey: ['new-prod-assets', projectId],
    queryFn: () => api.get<{ assets: Asset[] }>(`/api/projects/${projectId}/assets`),
    enabled: !!projectId,
    refetchInterval: (q) => ((q.state.data?.assets ?? []).some((a) => a.status === 'processing') ? 1500 : false),
  });
  const intake = useQuery({
    queryKey: ['new-prod-intake', projectId, idea, mode, assets.dataUpdatedAt],
    queryFn: () => api.post<IntakePreview>(`/api/projects/${projectId}/intake`, { idea: idea.trim(), scenario: mode === 'auto' ? undefined : mode }),
    enabled: !!projectId,
  });

  async function ensureProject(): Promise<string> {
    if (projectRef.current) return projectRef.current;
    const p = await api.post<{ id: string }>('/api/projects', { name: name.trim() || 'Untitled production', settings: { aspect, brief: idea.trim(), objective: objective.trim(), audience: audience.trim() } });
    projectRef.current = p.id;
    setProjectId(p.id);
    return p.id;
  }

  const onFiles = async (files: FileList | null) => {
    if (!files?.length) return;
    setUploading(true);
    try {
      const id = await ensureProject();
      for (const f of Array.from(files)) {
        try { await uploadFile(id, f, () => {}); } catch (e) { toast('error', `${f.name}: ${(e as Error).message}`); }
      }
      await qc.invalidateQueries({ queryKey: ['new-prod-assets', id] });
    } finally {
      setUploading(false);
      if (fileInput.current) fileInput.current.value = '';
    }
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
      await api.patch(`/api/projects/${id}`, { name: name.trim() || 'Untitled production', settings: { brief: idea.trim(), aspect, objective: objective.trim(), audience: audience.trim() } });
      return api.post<{ id: string }>(`/api/projects/${id}/productions`, { scenario: mode === 'auto' ? undefined : mode });
    },
    onSuccess: (p) => nav(`/ai/${p.id}`),
    onError: (e) => toast('error', (e as Error).message),
  });

  const list = assets.data?.assets ?? [];
  const hasMedia = list.length > 0;
  const canStart = (hasMedia || idea.trim().length > 0) && !list.some((a) => a.status === 'processing');

  return (
    <div className="h-full flex flex-col">
      <TopBar />
      <main className="flex-1 overflow-auto">
        <div className="max-w-2xl mx-auto px-4 sm:px-6 py-8">
          <button onClick={() => nav('/ai')} className="text-dim hover:text-fg text-[12px] inline-flex items-center gap-1 mb-4"><ArrowLeft size={13} />Back</button>
          <h1 className="text-xl font-semibold tracking-tight mb-1">New AI production</h1>
          <p className="text-dim mb-5">Describe an idea, or upload footage and/or audio, then pick a <strong className="text-fg font-medium">Mode</strong> — or leave it on auto-detect and EDIT2 chooses which of the four scenarios applies. The stage plan below updates to match.</p>
          <div className="flex flex-col gap-4">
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
            <Field label="Aspect ratio">
              <div className="flex gap-2">
                {(['16:9', '9:16', '1:1', '4:5'] as const).map((a) => (
                  <button key={a} onClick={() => setAspect(a)} className={cx('h-8 px-3 rounded-[var(--radius-sm)] border text-[12px]', aspect === a ? 'border-accent text-fg bg-accent/10' : 'border-line-strong text-dim hover:text-fg')}>{a}</button>
                ))}
              </div>
            </Field>

            {/* Media upload */}
            <Field label="Media (optional)" hint="Upload video, separate clean audio, music or images. Set each file's role so intake classifies correctly.">
              <div
                onDragOver={(e) => e.preventDefault()}
                onDrop={(e) => { e.preventDefault(); void onFiles(e.dataTransfer.files); }}
                className="border border-dashed border-line-strong rounded-[var(--radius-md)] p-4 flex flex-col gap-3">
                <div className="flex items-center gap-2">
                  <Button onClick={() => fileInput.current?.click()} busy={uploading}><Upload size={14} />Add media</Button>
                  <span className="text-faint text-[12px]">or drag files here</span>
                  <input ref={fileInput} type="file" multiple accept="video/*,audio/*,image/*" className="hidden" onChange={(e) => void onFiles(e.target.files)} />
                </div>
                {!!list.length && (
                  <ul className="flex flex-col divide-y divide-line">
                    {list.map((a) => (
                      <li key={a.id} className="flex items-center gap-2 py-1.5 text-[13px]">
                        <Badge tone="neutral">{a.kind}</Badge>
                        <span className="flex-1 truncate">{a.name}</span>
                        <span className="text-faint text-[11px]">{fmtDur(a.metadata?.duration)}</span>
                        {a.status === 'processing' ? <Spinner /> : a.status === 'failed' ? <Badge tone="bad">failed</Badge>
                          : <Select value={a.role} onChange={(e) => setRole.mutate({ id: a.id, role: e.target.value })} className="w-40 h-7">
                              {ROLE_OPTIONS.map((r) => <option key={r.value} value={r.value}>{r.label}</option>)}
                              {!ROLE_OPTIONS.some((r) => r.value === a.role) && <option value={a.role}>{a.role}</option>}
                            </Select>}
                        <button onClick={() => removeAsset.mutate(a.id)} className="text-faint hover:text-bad" aria-label={`Remove ${a.name}`}><Trash2 size={14} /></button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </Field>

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

            <div className="flex justify-end gap-2 mt-1">
              <Button onClick={() => nav('/ai')}>Cancel</Button>
              <Button variant="primary" busy={start.isPending} disabled={!canStart} onClick={() => start.mutate()}>
                <Wand2 size={15} />Start production
              </Button>
            </div>
            {start.isError && <ErrorNote error={start.error} />}
          </div>
        </div>
      </main>
    </div>
  );
}

// ----------------------------------------------------------------------------
// Production workspace.
// ----------------------------------------------------------------------------

export function ProductionWorkspace() {
  const pid = useParams<{ pid: string }>().pid!;
  const qc = useQueryClient();
  const nav = useNavigate();
  const [selected, setSelected] = useState<string | null>(null);
  const [changesFor, setChangesFor] = useState<ProductionStage | null>(null);
  const [feedback, setFeedback] = useState('');

  const q = useQuery({
    queryKey: ['production', pid],
    queryFn: () => api.get<ProductionView>(`/api/productions/${pid}`),
    refetchInterval: (query) => {
      const d = query.state.data as ProductionView | undefined;
      const busy = d?.stages.some((s) => s.status === 'PROCESSING') || d?.production.status === 'active';
      return busy ? 1500 : false;
    },
  });
  const refresh = () => qc.invalidateQueries({ queryKey: ['production', pid] });

  const act = useMutation({
    mutationFn: (fn: () => Promise<unknown>) => fn(),
    onSuccess: () => void refresh(),
    onError: (e) => toast('error', (e as Error).message),
  });

  if (q.isLoading) return <div className="h-full grid place-items-center"><Spinner label="Loading production" /></div>;
  if (q.isError) return <div className="p-6"><ErrorNote error={q.error} /></div>;
  const view = q.data!;
  const { production: prod, stages, capabilities } = view;
  const visible = stages;
  const current = visible.find((s) => s.stage_key === selected)
    ?? visible.find((s) => s.status === 'AWAITING_APPROVAL' || s.status === 'PROCESSING' || s.status === 'FAILED')
    ?? visible.find((s) => s.status === 'NOT_STARTED')
    ?? visible[visible.length - 1];

  const decide = (stage: ProductionStage, decision: 'approved' | 'rejected' | 'changes', fb?: string) =>
    act.mutate(() => api.post(`/api/productions/${pid}/stages/${stage.stage_key}/decision`, { decision, feedback: fb }));
  const runStage = (stage: ProductionStage) => act.mutate(() => api.post(`/api/productions/${pid}/stages/${stage.stage_key}/run`));

  return (
    <div className="h-full flex flex-col">
      <TopBar>
        <span className="text-faint hidden sm:inline" aria-hidden>/</span>
        <button onClick={() => nav('/ai')} className="text-dim hover:text-fg hidden sm:inline-flex items-center gap-1 text-[13px]"><Sparkles size={14} />AI Production</button>
        <span className="text-faint hidden sm:inline" aria-hidden>/</span>
        <span className="font-medium truncate">{prod.title}</span>
        <span className="hidden sm:inline-flex"><Badge tone={prod.status === 'completed' ? 'ok' : prod.status === 'failed' ? 'bad' : prod.status === 'cancelled' ? 'neutral' : 'accent'}>{prod.status}</Badge></span>
        <Link to={`/p/${prod.project_id}/timeline`} className="text-dim hover:text-fg text-[12px] whitespace-nowrap hidden sm:inline">Open in editor →</Link>
        <span className="flex-1" />
        <span className="text-[12px] text-dim hidden sm:inline">{SCENARIO_LABEL[prod.scenario] ?? prod.scenario}</span>
        {prod.status === 'active' && <Button size="sm" variant="ghost" onClick={() => act.mutate(() => api.post(`/api/productions/${pid}/cancel`))}>Cancel</Button>}
      </TopBar>
      <div className="flex-1 flex min-h-0">
        {/* Stage rail */}
        <nav aria-label="Production stages" className="w-16 lg:w-64 shrink-0 border-r border-line bg-panel overflow-y-auto py-2">
          <ol>
            {visible.map((s, i) => (
              <li key={s.id}>
                <button onClick={() => setSelected(s.stage_key)}
                  className={cx('w-full flex items-center gap-2.5 h-10 px-2.5 text-left text-[13px] border-l-2',
                    current?.stage_key === s.stage_key ? 'bg-raised border-accent text-fg' : 'border-transparent text-dim hover:text-fg hover:bg-hover',
                    s.status === 'SKIPPED' && 'opacity-55')}>
                  <StageIcon status={s.status} />
                  <span className="hidden lg:flex flex-col min-w-0 flex-1">
                    <span className="truncate">{s.title}{s.stale && <span className="text-warn"> · stale</span>}</span>
                    <span className="text-[10px] text-faint">{s.kind === 'creative' ? 'creative' : 'technical'}{s.requires_approval ? ' · approval' : ''}</span>
                  </span>
                  <span className="hidden lg:block tc text-[10px] text-faint">{String(i + 1).padStart(2, '0')}</span>
                </button>
              </li>
            ))}
          </ol>
        </nav>

        {/* Main */}
        <main className="flex-1 min-w-0 overflow-auto">
          <div className="max-w-3xl mx-auto px-4 sm:px-6 py-5 flex flex-col gap-4">
            {current && (
              <section>
                <div className="flex flex-wrap items-center gap-2 mb-1">
                  <h1 className="text-lg font-semibold tracking-tight flex-1">{current.title}</h1>
                  <StageBadge status={current.status} />
                  {current.version > 0 && <span className="text-[11px] text-faint">v{current.version}</span>}
                </div>
                {current.reasoning && <p className="text-dim whitespace-pre-wrap">{current.reasoning}</p>}
                {current.error && <div className="mt-2"><ErrorNote error={new Error(current.error)} /></div>}
                {current.stale && <p className="text-warn text-[12px] mt-2">An upstream decision changed — re-run this stage to bring it up to date.</p>}

                <StageOutputs stage={current} busy={act.isPending}
                  onRegenerate={(i) => act.mutate(() => api.post(`/api/productions/${pid}/scenes/${i}/regenerate`))} />

                {/* Controls */}
                <div className="flex flex-wrap items-center gap-2 mt-4">
                  {current.status === 'AWAITING_APPROVAL' && (
                    <>
                      <Button variant="primary" busy={act.isPending} onClick={() => decide(current, 'approved')}><Check size={15} />Approve</Button>
                      <Button onClick={() => { setChangesFor(current); setFeedback(''); }}><RefreshCw size={14} />Request changes</Button>
                      <Button variant="danger" onClick={() => decide(current, 'rejected')}><X size={14} />Reject</Button>
                    </>
                  )}
                  {['NOT_STARTED', 'FAILED', 'REJECTED', 'REVISION_REQUESTED'].includes(current.status) && current.status !== 'SKIPPED' && (
                    <Button variant="primary" busy={act.isPending} onClick={() => runStage(current)}>
                      <Play size={14} />{current.version > 0 ? 'Re-run stage' : 'Run stage'}
                    </Button>
                  )}
                  {current.status === 'APPROVED' && (
                    <Button busy={act.isPending} onClick={() => { if (confirm('Re-running an approved stage will invalidate the stages that depend on it. Continue?')) runStage(current); }}>
                      <RefreshCw size={14} />Re-run (invalidates downstream)
                    </Button>
                  )}
                </div>
              </section>
            )}

            <ExportPanel projectId={prod.project_id} stages={stages} />
            <RevisePanel projectId={prod.project_id} stages={stages} />
            <MediaPanel projectId={prod.project_id} pid={pid} onChanged={() => refresh()} />
            <StockPanel pid={pid} capabilities={capabilities} onAdded={() => { void qc.invalidateQueries({ queryKey: ['prod-media', prod.project_id] }); refresh(); }} />
            <SourcesPanel items={view.producedAssets} />
            <CapabilitiesPanel capabilities={capabilities} />
            <EventsPanel view={view} />
          </div>
        </main>
      </div>

      <Dialog open={!!changesFor} onClose={() => setChangesFor(null)} title={`Request changes — ${changesFor?.title ?? ''}`}
        footer={<><Button onClick={() => setChangesFor(null)}>Cancel</Button>
          <Button variant="primary" disabled={!feedback.trim()} onClick={() => { decide(changesFor!, 'changes', feedback.trim()); setChangesFor(null); }}>Send &amp; revise</Button></>}>
        <Field label="What should change?" hint="EDIT2 revises this stage with your feedback straight away. Earlier feedback since the last approval is applied too.">
          <Textarea value={feedback} onChange={(e) => setFeedback(e.target.value)} rows={4} autoFocus placeholder="e.g. Make the tone more energetic and cut it to 20 seconds." />
        </Field>
      </Dialog>
    </div>
  );
}

// ----- Stage output previews (scenario-aware) -----

function StageOutputs({ stage, busy, onRegenerate }:
  { stage: ProductionStage; busy: boolean; onRegenerate: (sceneIndex: number) => void }) {
  const o = stage.outputs ?? {};
  if (stage.stage_key === 'concept' && o.concept) {
    return (
      <div className="mt-3 flex flex-col gap-2 text-[13px]">
        <KV k="Concept" v={o.concept} />
        {o.toneAndStyle && <KV k="Tone & style" v={o.toneAndStyle} />}
        {o.musicDirection && <KV k="Music" v={o.musicDirection} />}
        {Array.isArray(o.scenes) && <SceneList scenes={o.scenes} />}
      </div>
    );
  }
  if (stage.stage_key === 'script' && o.fullScript) {
    return <Panel title="Script" className="mt-3"><pre className="whitespace-pre-wrap text-[13px] text-fg">{o.fullScript}</pre></Panel>;
  }
  if (stage.stage_key === 'storyboard' && Array.isArray(o.scenes)) {
    return <div className="mt-3"><SceneList scenes={o.scenes} /></div>;
  }
  if (stage.stage_key === 'visuals') {
    const items = (Array.isArray(o.items) ? o.items : []) as { sceneIndex: number; assetId: string; kind?: string; provider?: string; fallback?: boolean }[];
    if (!items.length) return null;
    const canRegen = stage.status === 'AWAITING_APPROVAL' || stage.status === 'APPROVED';
    const rendered = Number(o.rendered ?? 0);
    return (
      <div className="mt-3">
        {rendered ? <p className="text-dim text-[12px] mb-2">{rendered} scene{rendered === 1 ? '' : 's'} rendered locally by Claude as animated video (Three.js, offline — hover to play).</p> : null}
        {o.fallbacks ? <p className="text-warn text-[12px] mb-2">{o.fallbacks} of {items.length} are placeholder gradient cards, not generated visuals — install a Chromium for local rendering, or configure an image generator.</p> : null}
        <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
          {items.map((it) => (
            <figure key={it.assetId} className="border border-line rounded-[var(--radius-sm)] overflow-hidden bg-canvas flex flex-col">
              {it.kind === 'video'
                ? <video src={fileUrl(it.assetId, 'original')} className="w-full aspect-video object-cover bg-black" muted loop playsInline preload="metadata"
                    onMouseEnter={(e) => { void e.currentTarget.play().catch(() => {}); }} onMouseLeave={(e) => { e.currentTarget.pause(); e.currentTarget.currentTime = 0; }} />
                : <img src={fileUrl(it.assetId, 'original')} alt={`Scene ${it.sceneIndex + 1}`} className="w-full aspect-video object-cover" loading="lazy" />}
              <figcaption className="px-2 py-1 flex items-center gap-1.5 text-[11px]">
                {it.fallback ? <Badge tone="warn">placeholder</Badge>
                  : it.kind === 'video' ? <Badge tone="info">AI · animated</Badge>
                  : <Badge tone="info">AI · {it.provider?.split(':')[0]}</Badge>}
                <span className="flex-1 text-faint">scene {it.sceneIndex + 1}</span>
                {canRegen && <button disabled={busy} onClick={() => onRegenerate(it.sceneIndex)} className="text-dim hover:text-fg disabled:opacity-40 inline-flex items-center gap-1" title="Regenerate this scene"><RefreshCw size={12} /></button>}
              </figcaption>
            </figure>
          ))}
        </div>
      </div>
    );
  }
  if (stage.stage_key === 'qc' && Array.isArray(o.issues)) {
    if (!o.issues.length) return <p className="mt-3 text-ok text-[13px]">No issues found.</p>;
    return (
      <ul className="mt-3 flex flex-col gap-1.5 text-[13px]">
        {o.issues.slice(0, 20).map((it: { severity: string; message: string; hint?: string }, i: number) => (
          <li key={i} className="flex items-start gap-2">
            <Badge tone={it.severity === 'error' ? 'bad' : it.severity === 'warning' ? 'warn' : 'info'}>{it.severity}</Badge>
            <span className="text-dim flex-1">{it.message}{it.hint && <span className="block text-faint text-[12px]">{it.hint}</span>}</span>
          </li>
        ))}
      </ul>
    );
  }
  if (stage.stage_key === 'compose' && o.revision) {
    return <p className="mt-3 text-[13px] text-dim">Timeline revision {o.revision} · {o.clipCount} clips.</p>;
  }
  return null;
}

function SceneList({ scenes }: { scenes: any[] }) {
  return (
    <ol className="flex flex-col gap-2 mt-1">
      {scenes.slice(0, 40).map((s, i) => (
        <li key={i} className="border border-line rounded-[var(--radius-sm)] p-2.5 text-[13px]">
          <div className="flex items-center gap-2 text-faint text-[11px] mb-0.5"><span>Scene {(s.index ?? i) + 1}</span><span aria-hidden>·</span><span>{Math.round(s.durationSec ?? 0)}s</span>{s.sourceHint && <Badge tone="neutral">{s.sourceHint}</Badge>}</div>
          <div>{s.visual}</div>
          {s.onScreenText && <div className="text-accent mt-1">“{s.onScreenText}”</div>}
          {s.narration && <div className="text-dim mt-1 italic">{s.narration}</div>}
        </li>
      ))}
    </ol>
  );
}

function KV({ k, v }: { k: string; v: string }) {
  return <div><span className="text-[11px] uppercase tracking-wide text-faint">{k}</span><p className="text-fg">{v}</p></div>;
}

// ----- Panels -----

function ExportPanel({ projectId, stages }: { projectId: string; stages: ProductionStage[] }) {
  const exportStage = stages.find((s) => s.stage_key === 'export');
  const active = exportStage && exportStage.status !== 'NOT_STARTED' && exportStage.status !== 'SKIPPED';
  const exports = useQuery({
    queryKey: ['exports', projectId],
    queryFn: () => api.get<ExportRow[]>(`/api/projects/${projectId}/exports`),
    enabled: !!active,
    refetchInterval: (query) => ((query.state.data ?? []).some((e) => e.status === 'queued' || e.status === 'rendering') ? 2000 : false),
  });
  if (!active) return null;
  const latest = exports.data?.[0];
  return (
    <Panel title="Final video">
      {!latest ? <Spinner label="Preparing render" /> : latest.status === 'succeeded' ? (
        <div className="flex flex-col gap-2">
          <video src={`/api/exports/${latest.id}/file`} controls className="w-full rounded-[var(--radius-sm)] bg-black max-h-80" />
          <div className="flex items-center gap-2">
            <Badge tone="ok">Rendered</Badge>
            <a href={`/api/exports/${latest.id}/file?download=1`} className="inline-flex items-center gap-1.5 h-8 px-3 rounded-[var(--radius-md)] border border-line-strong bg-raised hover:bg-hover text-[13px]"><Download size={14} />Download MP4</a>
            <Link to={`/p/${projectId}/timeline`} className="text-dim hover:text-fg text-[12px]">Open in the editor →</Link>
          </div>
        </div>
      ) : latest.status === 'failed' ? <ErrorNote error={new Error(latest.error ?? 'Render failed')} />
        : <div className="flex items-center gap-2 text-dim"><Loader2 size={14} className="animate-spin" />Rendering… ({Math.round((latest.progress ?? 0) * 100)}%)</div>}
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
  const exports = useQuery({ queryKey: ['exports', projectId], queryFn: () => api.get<ExportRow[]>(`/api/projects/${projectId}/exports`), enabled: !!exportStage });
  const revise = useMutation({
    mutationFn: () => api.post<RevisionResult>(`/api/projects/${projectId}/revise`, { instruction: instruction.trim() }),
    onSuccess: (r) => { setResult(r); if (r.changed) setInstruction(''); },
    onError: (e) => toast('error', (e as Error).message),
  });
  const render = useMutation({
    mutationFn: () => api.post(`/api/projects/${projectId}/exports`, exports.data?.[0]?.settings ?? {}),
    onSuccess: () => { setResult(null); void qc.invalidateQueries({ queryKey: ['exports', projectId] }); toast('ok', 'Rendering the new version.'); },
    onError: (e) => toast('error', (e as Error).message),
  });
  const undo = useMutation({
    mutationFn: (vid: string) => api.post(`/api/projects/${projectId}/versions/${vid}/restore`),
    onSuccess: () => { setResult(null); toast('ok', 'Change undone.'); },
    onError: (e) => toast('error', (e as Error).message),
  });
  if (!exportStage || exportStage.status === 'NOT_STARTED' || exportStage.status === 'SKIPPED') return null;
  return (
    <Panel title="Ask for a change">
      <Field label="What should change?" hint="Plain words are fine. EDIT2 edits the timeline, keeps your original narration and footage audio intact, and you choose whether to render it.">
        <Textarea rows={3} maxLength={1000} value={instruction} onChange={(e) => setInstruction(e.target.value)}
          placeholder="e.g. The music is distracting. Make the title feel more premium." />
      </Field>
      <div className="flex items-center gap-2 mt-2">
        <Button variant="primary" busy={revise.isPending} disabled={instruction.trim().length < 3} onClick={() => revise.mutate()}>Make the change</Button>
        {revise.isPending && <span className="text-dim text-[12px]">Working out the edit…</span>}
      </div>
      {result && (
        <div className="mt-3 border-t border-line pt-3 text-[13px]" role="status">
          <p className={result.changed ? 'text-fg' : 'text-warn'}>{result.explanation}</p>
          {result.applied.length > 0 && <ul className="mt-1.5 list-disc pl-5 text-dim text-[12px]">{result.applied.map((a, i) => <li key={i}>{a}</li>)}</ul>}
          {result.changed && (
            <div className="flex flex-wrap items-center gap-2 mt-2.5">
              <Button variant="primary" size="sm" busy={render.isPending} onClick={() => render.mutate()}>Render this version</Button>
              {result.undoVersionId && <Button size="sm" busy={undo.isPending} onClick={() => undo.mutate(result.undoVersionId!)}>Undo</Button>}
              <Link to={`/p/${projectId}/timeline`} className="text-dim hover:text-fg text-[12px]">See it in the editor →</Link>
            </div>
          )}
        </div>
      )}
    </Panel>
  );
}

function MediaPanel({ projectId, pid, onChanged }: { projectId: string; pid: string; onChanged: () => void }) {
  const qc = useQueryClient();
  const fileInput = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);
  const [resetting, setResetting] = useState(false);
  const assets = useQuery({
    queryKey: ['prod-media', projectId],
    queryFn: () => api.get<{ assets: Asset[] }>(`/api/projects/${projectId}/assets`),
    refetchInterval: (q) => ((q.state.data?.assets ?? []).some((a) => a.status === 'processing') ? 1500 : false),
  });
  const refresh = () => qc.invalidateQueries({ queryKey: ['prod-media', projectId] });
  const onFiles = async (files: FileList | null) => {
    if (!files?.length) return;
    setUploading(true);
    try { for (const f of Array.from(files)) { try { await uploadFile(projectId, f, () => {}); } catch (e) { toast('error', `${f.name}: ${(e as Error).message}`); } } await refresh(); }
    finally { setUploading(false); if (fileInput.current) fileInput.current.value = ''; }
  };
  // Explain what will regenerate before re-running (dependency-aware).
  const rerun = async () => {
    setResetting(true);
    try {
      const plan = await api.get<{ willRegenerate: string[] }>(`/api/productions/${pid}/reset/plan`);
      if (!plan.willRegenerate.length) { toast('ok', 'Nothing to re-run — no completed stages to refresh.'); return; }
      if (!confirm(`Re-run with the current media? These stages will be regenerated:\n\n• ${plan.willRegenerate.join('\n• ')}\n\nEarlier approved work and skipped stages are kept.`)) return;
      await api.post(`/api/productions/${pid}/reset`, { advance: true });
      onChanged();
    } catch (e) { toast('error', (e as Error).message); } finally { setResetting(false); }
  };
  const list = assets.data?.assets ?? [];
  return (
    <Panel title="Media" actions={<><Button size="sm" busy={uploading} onClick={() => fileInput.current?.click()}><Upload size={13} />Add</Button><Button size="sm" busy={resetting} onClick={rerun}><RefreshCw size={13} />Re-run</Button></>}>
      <input ref={fileInput} type="file" multiple accept="video/*,audio/*,image/*" className="hidden" onChange={(e) => void onFiles(e.target.files)} />
      {!list.length ? <p className="text-dim text-[13px]">No media. Add footage, audio, music or images — then Re-run to recompose with them.</p> : (
        <ul className="flex flex-col divide-y divide-line">
          {list.map((a) => (
            <li key={a.id} className="flex items-center gap-2 py-1.5 text-[13px]">
              {a.kind === 'image' ? <img src={fileUrl(a.id, 'thumb')} alt="" className="w-10 h-6 object-cover rounded-sm bg-canvas" onError={(e) => (e.currentTarget.style.visibility = 'hidden')} /> : <Badge tone="neutral">{a.kind}</Badge>}
              <span className="flex-1 truncate">{a.name}</span>
              {a.status === 'processing' ? <Spinner /> : (
                <Select value={a.role} className="w-32 h-7" onChange={(e) => api.patch(`/api/assets/${a.id}`, { role: e.target.value }).then(refresh).catch((err) => toast('error', (err as Error).message))}>
                  {ROLE_OPTIONS.map((r) => <option key={r.value} value={r.value}>{r.label}</option>)}
                  {!ROLE_OPTIONS.some((r) => r.value === a.role) && <option value={a.role}>{a.role}</option>}
                </Select>
              )}
              <button onClick={() => api.del(`/api/assets/${a.id}`).then(refresh).catch((err) => toast('error', (err as Error).message))} className="text-faint hover:text-bad" aria-label={`Remove ${a.name}`}><Trash2 size={13} /></button>
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}

interface StockResult {
  provider: string; kind: 'image' | 'video' | 'music'; ref: string; hasPreview: boolean;
  title?: string; author?: string; authorUrl?: string; sourceUrl?: string; license: string; width?: number; height?: number; durationSec?: number;
}

function StockPanel({ pid, capabilities, onAdded }: { pid: string; capabilities: MediaCapability[]; onAdded: () => void }) {
  const stockOk = capabilities.find((c) => c.kind === 'stock')?.available;
  const musicOk = capabilities.find((c) => c.kind === 'music')?.available;
  const [kind, setKind] = useState<'image' | 'video' | 'music'>(stockOk ? 'image' : 'music');
  const [q, setQ] = useState('');
  const [data, setData] = useState<{ results: StockResult[]; errors: { provider: string; message: string }[] } | null>(null);
  // Same-origin preview proxy keeps the strict CSP intact and only fetches server-signed URLs.
  const preview = (ref: string, what: 'thumb' | 'media') => `/api/productions/${pid}/stock/preview?ref=${encodeURIComponent(ref)}&what=${what}`;
  const search = useMutation({
    mutationFn: () => api.get<{ results: StockResult[]; errors: { provider: string; message: string }[] }>(`/api/productions/${pid}/stock?q=${encodeURIComponent(q)}&kind=${kind}`),
    onSuccess: (r) => setData(r),
    onError: (e) => toast('error', (e as Error).message),
  });
  const add = useMutation({
    mutationFn: (c: StockResult) => api.post(`/api/productions/${pid}/stock/select`, { ref: c.ref }),
    onSuccess: () => { toast('ok', 'Added to media (licence recorded)'); onAdded(); },
    onError: (e) => toast('error', (e as Error).message),
  });
  if (!stockOk && !musicOk) return null;
  const results = data?.results ?? [];
  return (
    <Panel title="Stock library">
      <div className="flex gap-2 mb-2">
        <Select value={kind} onChange={(e) => { setKind(e.target.value as 'image'); setData(null); }} className="w-28 h-8">
          {stockOk && <option value="image">Photos</option>}
          {stockOk && <option value="video">Clips</option>}
          {musicOk && <option value="music">Music</option>}
        </Select>
        <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search licensed stock…" onKeyDown={(e) => e.key === 'Enter' && q.trim() && search.mutate()} />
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
                <Button size="sm" busy={add.isPending} onClick={() => add.mutate(c)}>Add</Button>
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
                <Button size="sm" busy={add.isPending} onClick={() => add.mutate(c)}>Add</Button>
              </figcaption>
            </figure>
          ))}
        </div>
      )}
      <p className="text-faint text-[11px] mt-2">Previews are proxied; downloads record author + licence. Use “Re-run” after adding to recompose.</p>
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

function CapabilitiesPanel({ capabilities }: { capabilities: MediaCapability[] }) {
  return (
    <Panel title="Media providers">
      <ul className="grid sm:grid-cols-2 gap-x-4 gap-y-1.5 text-[12px]">
        {capabilities.map((c) => (
          <li key={c.kind} className="flex items-start gap-2">
            <Badge tone={c.available ? 'ok' : 'warn'}>{c.kind}</Badge>
            <span className="text-dim flex-1">{c.available ? (c.provider ?? 'available') : 'unavailable'}{c.remote && c.available ? ' · remote' : ''}<span className="block text-faint">{c.reason}</span></span>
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
            <span className="text-dim flex-1">{e.stage_key && <span className="text-faint">[{e.stage_key}] </span>}{e.message}</span>
            <span className="text-faint whitespace-nowrap">{fmtAgo(e.at)}</span>
          </li>
        ))}
      </ul>
    </Panel>
  );
}
