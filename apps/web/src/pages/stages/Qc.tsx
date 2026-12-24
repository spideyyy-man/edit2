import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { AlertOctagon, AlertTriangle, Info, RefreshCw } from 'lucide-react';
import { api, type ExportRow, type QcIssue } from '../../api';
import { useAssets, useProjectId, useTimeline } from '../../hooks';
import { saveFirst, toast, useEditor } from '../../store';
import { Badge, Button, Empty, ErrorNote, Panel, Progress, Spinner } from '../../ui';
import { Player, useAssetMap } from '../../components/Player';
import { StageHeader } from '../Workspace';
import { RenderChecks } from './Export';

const ICON = { error: AlertOctagon, warning: AlertTriangle, info: Info };
const TONE = { error: 'text-bad', warning: 'text-warn', info: 'text-info' };
const CHECKLIST = ['Watched the full preview render with sound', 'Lip sync looks right on close-ups', 'Names and titles are spelled correctly', 'Captions read naturally and are correctly timed', 'Music never covers dialogue', 'Opening and ending are clean'];

export default function Qc() {
  const projectId = useProjectId();
  const qc = useQueryClient();
  const assets = useAssets(projectId);
  const map = useAssetMap(assets.data?.assets);
  const tl = useTimeline(projectId);
  const [checked, setChecked] = useState<Set<number>>(new Set());
  const issues = useQuery({
    queryKey: ['qc', projectId],
    queryFn: async () => { await useEditor.getState().flush(); return api.get<{ revision: number; issues: QcIssue[] }>(`/api/projects/${projectId}/qc`); },
  });
  const exports = useQuery({
    queryKey: ['exports', projectId], queryFn: () => api.get<ExportRow[]>(`/api/projects/${projectId}/exports`),
    refetchInterval: (q) => ((q.state.data ?? []).some((e) => e.status === 'queued' || e.status === 'rendering') ? 1500 : false),
  });
  const preview = exports.data?.find((e) => e.settings.preview);
  const list = issues.data?.issues ?? [];
  const counts = { error: list.filter((i) => i.severity === 'error').length, warning: list.filter((i) => i.severity === 'warning').length };
  const renderPreview = async () => {
    try {
      await saveFirst();
      await api.post(`/api/projects/${projectId}/exports`, { preview: true, quality: 'draft', resolution: '720p' });
      void qc.invalidateQueries({ queryKey: ['exports', projectId] });
      void qc.invalidateQueries({ queryKey: ['jobs', projectId] });
    } catch (e) { toast('error', (e as Error).message); }
  };
  return (
    <>
      <StageHeader title="Preview & quality control" description="Checks run on the saved timeline. Errors block export; warnings link to the stage that fixes them. A preview render runs the real export engine at 540p.">
        <Button onClick={() => void issues.refetch()} busy={issues.isFetching}><RefreshCw size={14} />Re-run checks</Button>
        <Button variant="primary" onClick={() => void renderPreview()} disabled={!issues.data || counts.error > 0}>Render preview</Button>
      </StageHeader>
      <div className="px-4 sm:px-6 pb-8 grid gap-4 xl:grid-cols-[minmax(0,1fr)_380px]">
        <div className="flex flex-col gap-4 min-w-0">
          <Panel title="Live preview">{tl ? <Player tl={tl} assets={map} /> : <Spinner />}</Panel>
          <Panel title="Rendered preview">
            {!preview ? <p className="text-dim">No preview render yet. It shows exactly what the export will contain: captions, graphics, mix and all.</p>
              : preview.status === 'succeeded' ? (
                <div className="flex flex-col gap-2">
                  <video src={`/api/exports/${preview.id}/file`} controls className="w-full rounded bg-black" />
                  {preview.qc && <RenderChecks checks={preview.qc.checks} />}
                  {issues.data && preview.timeline_revision !== issues.data.revision && <span className="text-[12px] text-warn">The timeline has changed since this preview. Render again to review the latest.</span>}
                </div>
              ) : preview.status === 'failed' ? <p className="text-bad">Preview failed: {preview.error}</p>
                : <div className="flex flex-col gap-2"><Spinner label="Rendering preview" /><Progress label="Rendering preview" value={preview.progress ?? 0} /></div>}
          </Panel>
        </div>
        <div className="flex flex-col gap-4">
          <Panel title="Checks" actions={issues.data && <><Badge tone={counts.error ? 'bad' : 'ok'}>{counts.error} errors</Badge><Badge tone={counts.warning ? 'warn' : 'ok'}>{counts.warning} warnings</Badge></>} bodyClass="p-0">
            {issues.isError && <div className="p-3"><ErrorNote error={new Error(`The checks could not run: ${(issues.error as Error).message}`)} onRetry={() => void issues.refetch()} /></div>}
            {!issues.data ? !issues.isError && <div className="p-3"><Spinner label="Checking" /></div> : !list.length ? !issues.isError && <div className="p-3"><Empty title="No issues found">The automated checks passed. Watch the preview render before exporting.</Empty></div> : (
              <ul className="divide-y divide-line max-h-[60vh] overflow-auto">
                {list.map((i, n) => {
                  const Icon = ICON[i.severity];
                  return (
                    <li key={n} className="flex items-start gap-2 px-3 py-2">
                      <Icon size={14} className={`${TONE[i.severity]} mt-0.5 shrink-0`} aria-label={i.severity} />
                      <div className="flex-1 min-w-0">{i.message}</div>
                      <Link to={`/p/${projectId}/${i.stage}`} onClick={() => { if (i.clipId) useEditor.getState().select(i.clipId); if (i.at !== undefined && tl) useEditor.getState().setFrame(i.at * tl.fps); }}
                        className="text-[12px] text-accent hover:underline whitespace-nowrap">Fix</Link>
                    </li>
                  );
                })}
              </ul>
            )}
          </Panel>
          <Panel title="Final review">
            <ul className="flex flex-col gap-1.5">
              {CHECKLIST.map((c, i) => (
                <li key={c}><label className="flex items-start gap-2"><input type="checkbox" className="mt-0.5" checked={checked.has(i)} onChange={() => setChecked((s) => { const n = new Set(s); n.has(i) ? n.delete(i) : n.add(i); return n; })} />{c}</label></li>
              ))}
            </ul>
            <p className="text-[11px] text-faint mt-2">{checked.size}/{CHECKLIST.length} reviewed. This list is for you; it isn't saved.</p>
          </Panel>
        </div>
      </div>
    </>
  );
}
