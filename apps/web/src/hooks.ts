import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import { useParams } from 'react-router-dom';
import { api, type Asset, type Job, type Project, type ProviderStatus } from './api';
import { useEditor } from './store';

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
  const ed = useEditor.getState();
  await ed.flush();
  if (useEditor.getState().saveState === 'conflict') throw new Error('Resolve the timeline conflict first (reload).');
  const out = await op();
  await useEditor.getState().load(projectId, true);
  return out;
}
