import { lazy, Suspense, useEffect, useState } from 'react';
import { Link, NavLink, Navigate, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import {
  AudioWaveform, Captions, CheckSquare, Clapperboard, Download, FileText, Layers, ListChecks, Scissors, Shapes, Sparkles, Upload, Workflow, X,
} from 'lucide-react';
import { api, type Job } from '../api';
import { useJobs, useProject, useProjectId, useTitle } from '../hooks';
import { useEditor } from '../store';
import { Badge, Button, cx, ErrorNote, IconButton, LoadFailed, Progress, Spinner, StepPicker } from '../ui';
import { fmtAgo } from '../ui';
import { TopBar } from './Dashboard';

export const STAGES = [
  { id: 'brief', label: 'Brief & settings', icon: FileText },
  { id: 'import', label: 'Media import', icon: Upload },
  { id: 'analysis', label: 'Media analysis', icon: Sparkles },
  { id: 'sync', label: 'Audio sync', icon: Workflow },
  { id: 'roughcut', label: 'Rough cut', icon: Scissors },
  { id: 'broll', label: 'B-roll', icon: Clapperboard },
  { id: 'graphics', label: 'Motion graphics', icon: Shapes },
  { id: 'captions', label: 'Captions', icon: Captions },
  { id: 'sound', label: 'Sound design', icon: AudioWaveform },
  { id: 'timeline', label: 'Timeline', icon: Layers },
  { id: 'qc', label: 'Preview & QC', icon: ListChecks },
  { id: 'export', label: 'Export', icon: Download },
] as const;

const pages = {
  brief: lazy(() => import('./stages/Brief')),
  import: lazy(() => import('./stages/Import')),
  analysis: lazy(() => import('./stages/Analysis')),
  sync: lazy(() => import('./stages/Sync')),
  roughcut: lazy(() => import('./stages/RoughCut')),
  broll: lazy(() => import('./stages/Broll')),
  graphics: lazy(() => import('./stages/Graphics')),
  captions: lazy(() => import('./stages/CaptionsStage')),
  sound: lazy(() => import('./stages/Sound')),
  timeline: lazy(() => import('./stages/TimelineStage')),
  qc: lazy(() => import('./stages/Qc')),
  export: lazy(() => import('./stages/Export')),
};

const JOB_LABEL: Record<string, string> = { probe: 'Process upload', analyze: 'Analyse media', transcribe: 'Transcribe', sync: 'Sync audio', render: 'Render', qc: 'Quality check' };

function SaveStatus() {
  const s = useEditor((x) => x.saveState);
  const err = useEditor((x) => x.saveError);
  const projectId = useEditor((x) => x.projectId);
  if (s === 'conflict')
    return (
      <span className="flex items-center gap-2"><Badge tone="bad" title={err ?? ''}>Changed elsewhere</Badge>
        <Button size="sm" onClick={() => projectId && void useEditor.getState().load(projectId, true)}>Reload latest</Button></span>
    );
  if (s === 'error')
    return (
      <span className="flex items-center gap-2"><Badge tone="bad" title={err ?? ''}>Save failed</Badge>
        <Button size="sm" onClick={() => void useEditor.getState().flush()}>Try again</Button></span>
    );
  const map = { idle: null, dirty: <Badge>Unsaved</Badge>, saving: <Spinner label="Saving" />, saved: <Badge tone="ok">Saved</Badge> } as const;
  return map[s];
}

function JobsDrawer({ jobs, onClose }: { jobs: Job[]; onClose: () => void }) {
  const qc = useQueryClient();
  const projectId = useProjectId();
  const act = async (url: string) => {
    try { await api.post(url); } catch (e) { useEditor.getState().toast('error', (e as Error).message); }
    void qc.invalidateQueries({ queryKey: ['jobs', projectId] });
  };
  return (
    <aside className="fixed right-0 top-12 bottom-0 z-40 w-[min(380px,100vw)] bg-panel border-l border-line flex flex-col shadow-2xl shadow-black/50" aria-label="Background jobs">
      <div className="h-10 flex items-center justify-between px-3 border-b border-line"><span className="font-semibold">Background jobs</span><IconButton label="Close" onClick={onClose}><X size={15} /></IconButton></div>
      <ul className="flex-1 overflow-auto divide-y divide-line">
        {!jobs.length && <li className="p-4 text-dim">No jobs yet. Uploads, analysis, sync and renders run here.</li>}
        {jobs.map((j) => (
          <li key={j.id} className="p-3 flex flex-col gap-1.5">
            <div className="flex items-center gap-2">
              <span className="flex-1 font-medium">{JOB_LABEL[j.type] ?? j.type}</span>
              <Badge tone={j.status === 'succeeded' ? 'ok' : j.status === 'failed' ? 'bad' : j.status === 'cancelled' ? 'neutral' : 'accent'}>{j.status}</Badge>
            </div>
            {(j.status === 'running' || j.status === 'queued') && <Progress label={JOB_LABEL[j.type] ?? j.type} value={j.progress} />}
            {j.error && <ErrorNote error={new Error(j.error)} />}
            <div className="flex items-center gap-2 text-[11px] text-faint">
              <span>{fmtAgo(j.created_at)}</span>{j.attempts > 1 && <span>attempt {j.attempts}/{j.max_attempts}</span>}
              <span className="flex-1" />
              {(j.status === 'failed' || j.status === 'cancelled') && <Button size="sm" onClick={() => void act(`/api/jobs/${j.id}/retry`)}>Retry</Button>}
              {(j.status === 'running' || j.status === 'queued') && <Button size="sm" variant="ghost" onClick={() => void act(`/api/jobs/${j.id}/cancel`)}>Cancel</Button>}
            </div>
          </li>
        ))}
      </ul>
    </aside>
  );
}

export function Workspace() {
  const projectId = useProjectId();
  const project = useProject(projectId);
  const jobs = useJobs(projectId);
  const [drawer, setDrawer] = useState(false);
  const loc = useLocation();
  const nav = useNavigate();
  const current = loc.pathname.split('/')[3] ?? 'import';
  const active = (jobs.data ?? []).filter((j) => j.status === 'queued' || j.status === 'running');
  const failed = (jobs.data ?? []).filter((j) => j.status === 'failed').length;

  const render = active.find((j) => j.type === 'render');
  const title = project.data?.name;
  useTitle(title && (render ? `Rendering ${Math.round(render.progress * 100)}%: ${title}` : title));

  // Remember the last stage visited so the dashboard can resume there.
  useEffect(() => {
    if (STAGES.some((s) => s.id === current) && project.data?.role !== 'viewer')
      void api.put(`/api/projects/${projectId}/stage`, { stage: current }).catch(() => {});
  }, [current, projectId, project.data?.role]);

  if (project.isError && !project.data) return <div className="h-full flex flex-col"><TopBar /><LoadFailed error={project.error} onRetry={() => void project.refetch()} back={<Link to="/" className="text-accent hover:underline">All projects</Link>} /></div>;
  return (
    <div className="h-full flex flex-col">
      <TopBar>
        <span className="text-faint hidden sm:inline" aria-hidden>/</span>
        <span className="font-medium truncate hidden sm:inline">{project.data?.name ?? '…'}</span>
        {project.data?.production_id && (
          <Link to={`/ai/${project.data.production_id}`} className="text-dim hover:text-fg text-[12px] whitespace-nowrap hidden sm:inline">AI production →</Link>
        )}
        <span className="flex-1" />
        <SaveStatus />
        <Button size="sm" variant="ghost" onClick={() => setDrawer(!drawer)} aria-expanded={drawer}>
          {active.length ? <Spinner /> : <CheckSquare size={14} />}
          {active.length ? `${active.length} running` : 'Jobs'}
          {!!failed && <Badge tone="bad">{failed} failed</Badge>}
        </Button>
      </TopBar>
      {/* A phone's top bar has room for one letter of the name. */}
      <p className="sm:hidden shrink-0 px-4 py-1.5 truncate font-medium text-[12px] bg-panel border-b border-line">{project.data?.name ?? '…'}</p>
      <div className="flex-1 flex flex-col lg:flex-row min-h-0">
        <StepPicker label="Editing stages" steps={STAGES.map((s) => ({ key: s.id, title: s.label, icon: <s.icon size={15} aria-hidden className="shrink-0" /> }))} current={current} onPick={(id) => nav(`/p/${projectId}/${id}`)} />
        <nav aria-label="Editing stages" className="hidden lg:block w-52 shrink-0 border-r border-line bg-panel overflow-y-auto py-2">
          <ol>
            {STAGES.map((s, i) => (
              <li key={s.id}>
                <NavLink to={`/p/${projectId}/${s.id}`} title={s.label}
                  className={({ isActive }) => cx('flex items-center gap-2.5 h-9 mx-1.5 px-2.5 rounded-[var(--radius-sm)] text-[13px]',
                    isActive ? 'bg-raised text-fg shadow-[inset_2px_0_0_var(--color-accent)]' : 'text-dim hover:text-fg hover:bg-hover')}>
                  <s.icon size={15} aria-hidden className="shrink-0" />
                  <span className="flex-1 truncate">{s.label}</span>
                  <span className="tc text-[10px] text-faint">{String(i + 1).padStart(2, '0')}</span>
                </NavLink>
              </li>
            ))}
          </ol>
        </nav>
        <main className="flex-1 min-w-0 overflow-auto">
          <Suspense fallback={<div className="p-6"><Spinner label="Loading" /></div>}>
            <Routes>
              {STAGES.map((s) => { const C = pages[s.id]; return <Route key={s.id} path={s.id} element={<C />} />; })}
              <Route path="*" element={<Navigate to="import" replace />} />
            </Routes>
          </Suspense>
        </main>
      </div>
      {drawer && <JobsDrawer jobs={jobs.data ?? []} onClose={() => setDrawer(false)} />}
    </div>
  );
}

export function StageHeader({ title, children, description }: { title: string; description?: React.ReactNode; children?: React.ReactNode }) {
  return (
    <div className="flex flex-wrap items-end gap-3 px-4 sm:px-6 pt-5 pb-4">
      <div className="flex-1 min-w-full sm:min-w-60">
        <h1 className="text-lg font-semibold tracking-tight">{title}</h1>
        {description && <p className="text-dim max-w-3xl">{description}</p>}
      </div>
      <div className="flex flex-wrap items-center gap-2">{children}</div>
    </div>
  );
}
