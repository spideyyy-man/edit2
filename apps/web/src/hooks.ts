import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { useParams } from 'react-router-dom';
import { api, sendFile, type Asset, type Job, type Project, type ProviderStatus } from './api';
import { saveFirst, useEditor } from './store';

export const useProjectId = () => useParams<{ projectId: string }>().projectId!;

export function useProject(id: string) {
  return useQuery({ queryKey: ['project', id], queryFn: () => api.get<Project>(`/api/projects/${id}`) });
}

export function useAssets(id: string) {
  const jobs = useJobs(id);
  const active = (jobs.data ?? []).some((j) => j.type === 'probe' && (j.status === 'queued' || j.status === 'running'));
  return useQuery({
    queryKey: ['assets', id],
    queryFn: () => api.get<{ assets: Asset[]; totalBytes: number }>(`/api/projects/${id}/assets`),
    refetchInterval: active ? 1500 : false,
  });
}

/** Polls job status while anything is queued/running; invalidates dependent data when jobs finish. */
export function useJobs(id: string) {
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: ['jobs', id],
    queryFn: () => api.get<Job[]>(`/api/projects/${id}/jobs`),
    refetchInterval: (query) => ((query.state.data ?? []).some((j) => j.status === 'queued' || j.status === 'running') ? 1200 : 8000),
  });
  const prev = useRef<Map<string, string>>(new Map());
  useEffect(() => {
    if (!q.data) return;
    let changed = false;
    for (const j of q.data) {
      const before = prev.current.get(j.id);
      if (before && before !== j.status && (j.status === 'succeeded' || j.status === 'failed')) changed = true;
      prev.current.set(j.id, j.status);
    }
    if (changed) {
      void qc.invalidateQueries({ queryKey: ['assets', id] });
      void qc.invalidateQueries({ queryKey: ['asset'] });
      void qc.invalidateQueries({ queryKey: ['sync', id] });
      void qc.invalidateQueries({ queryKey: ['exports', id] });
    }
  }, [q.data, qc, id]);
  return q;
}

const SITE = typeof document === 'undefined' ? '' : document.title;
/** Names the browser tab, so a film that needs someone is seen from another tab. */
export function useTitle(title: string | undefined) {
  useEffect(() => {
    if (!title) return;
    document.title = `${title} · ${SITE}`;
    return () => { document.title = SITE; };
  }, [title]);
}

/** While `active`, the browser asks before the page is closed or reloaded. */
export function useLeaveWarning(active: boolean) {
  useEffect(() => {
    if (!active) return;
    const ask = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', ask);
    return () => window.removeEventListener('beforeunload', ask);
  }, [active]);
}

/** Uploads files one after another and says how far the current one is. Problems become toasts; the other files still go. */
export function useUploads() {
  const [uploading, setUploading] = useState<{ name: string; progress: number } | null>(null);
  useLeaveWarning(!!uploading);
  const upload = async (files: File[], project: () => string | Promise<string>, onEach: (projectId: string) => Promise<unknown>) => {
    if (!files.length || uploading) return;
    const { toast } = useEditor.getState();
    setUploading({ name: files[0]!.name, progress: 0 });
    try {
      const id = await project();
      for (const f of files) {
        try {
          const r = await sendFile(id, f, (progress) => setUploading({ name: f.name, progress }));
          if (r.error) toast('error', `${f.name}: ${r.error}`);
        } catch (e) { toast('error', `${f.name}: ${(e as Error).message}`); }
        await onEach(id);
      }
    } catch (e) { toast('error', (e as Error).message); } finally { setUploading(null); }
  };
  return { uploading, upload };
}

export async function copyText(text: string, what: string) {
  const { toast } = useEditor.getState();
  // The clipboard is missing outside https and localhost, and can refuse: say so either way.
  try { await navigator.clipboard.writeText(text); toast('ok', `${what} copied`); } catch { toast('error', `Copy failed; select the ${what.toLowerCase()} and copy it`); }
}

export function useProviders() {
  return useQuery({ queryKey: ['providers'], queryFn: () => api.get<ProviderStatus>('/api/providers'), staleTime: 60_000 });
}

/** Loads the shared timeline document for editing stages. */
export function useTimeline(projectId: string) {
  const load = useEditor((s) => s.load);
  const tl = useEditor((s) => (s.projectId === projectId ? s.tl : null));
  useEffect(() => {
    void load(projectId).catch((e) => useEditor.getState().toast('error', `Could not load timeline: ${(e as Error).message}`));
  }, [projectId, load]);
  return tl;
}

/** Saves pending edits, runs a server-side timeline operation, then reloads the document. */
export async function serverEdit<T>(projectId: string, op: () => Promise<T>): Promise<T> {
  await saveFirst();
  const out = await op();
  await useEditor.getState().load(projectId, true);
  return out;
}
