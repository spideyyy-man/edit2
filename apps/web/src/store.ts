import { create } from 'zustand';
import { EditError, type Timeline } from '@cutroom/shared';
import { api, ApiError, claudeRefusals } from './api';

// Editor state shared by every editing stage. All edits go through `apply`, which keeps undo history
// and schedules an autosave guarded by the server revision (409 => conflict, never silent overwrite).

type SaveState = 'idle' | 'dirty' | 'saving' | 'saved' | 'conflict' | 'error';

interface Toast { id: number; kind: 'info' | 'error' | 'ok'; text: string }

interface EditorState {
  projectId: string | null;
  revision: number;
  tl: Timeline | null;
  past: Timeline[];
  future: Timeline[];
  selected: string | null;
  frame: number;
  playing: boolean;
  snapping: boolean;
  saveState: SaveState;
  saveError: string | null;
  toasts: Toast[];
  load(projectId: string, force?: boolean): Promise<void>;
  apply(fn: (tl: Timeline) => Timeline): boolean;
  undo(): void;
  redo(): void;
  flush(): Promise<void>;
  select(id: string | null): void;
  setFrame(f: number): void;
  setPlaying(p: boolean): void;
  setSnapping(s: boolean): void;
  toast(kind: Toast['kind'], text: string): void;
  dismiss(id: number): void;
}

let saveTimer: ReturnType<typeof setTimeout> | null = null;
let toastId = 0;
const HISTORY = 200;

export const useEditor = create<EditorState>((set, get) => ({
  projectId: null, revision: 0, tl: null, past: [], future: [], selected: null, frame: 0, playing: false, snapping: true,
  saveState: 'idle', saveError: null, toasts: [],

  async load(projectId, force = false) {
    const s = get();
    if (!force && s.projectId === projectId && s.tl) return;
    if (s.projectId && s.projectId !== projectId) await get().flush();
    const r = await api.get<{ revision: number; data: Timeline }>(`/api/projects/${projectId}/timeline`);
    set({
      projectId, revision: r.revision, tl: r.data, saveState: 'idle', saveError: null,
      ...(s.projectId !== projectId ? { past: [], future: [], selected: null, frame: 0, playing: false } : {}),
    });
  },

  apply(fn) {
    const { tl } = get();
    if (!tl) return false;
    try {
      const next = fn(tl);
      if (next === tl) return true;
      set((s) => ({ tl: next, past: [...s.past.slice(-HISTORY), tl], future: [], saveState: 'dirty' }));
      scheduleSave();
      return true;
    } catch (e) {
      get().toast('error', e instanceof EditError || e instanceof Error ? e.message : 'Edit failed');
      return false;
    }
  },

  undo() {
    const { past, tl, future } = get();
    if (!past.length || !tl) return;
    set({ tl: past[past.length - 1]!, past: past.slice(0, -1), future: [tl, ...future], saveState: 'dirty' });
    scheduleSave();
  },
  redo() {
    const { past, tl, future } = get();
    if (!future.length || !tl) return;
    set({ tl: future[0]!, future: future.slice(1), past: [...past, tl], saveState: 'dirty' });
    scheduleSave();
  },

  async flush() {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = null;
    const { projectId, tl, revision, saveState } = get();
    if (!projectId || !tl || (saveState !== 'dirty' && saveState !== 'error')) return;
    set({ saveState: 'saving' });
    try {
      const r = await api.put<{ revision: number }>(`/api/projects/${projectId}/timeline`, { baseRevision: revision, data: tl });
      // An edit may have happened while saving; keep it dirty if so.
      set((s) => ({ revision: r.revision, saveState: s.tl === tl ? 'saved' : 'dirty', saveError: null }));
      if (get().saveState === 'dirty') scheduleSave();
    } catch (e) {
      const conflict = e instanceof ApiError && e.status === 409;
      set({ saveState: conflict ? 'conflict' : 'error', saveError: (e as Error).message });
      if (!conflict) get().toast('error', `Autosave failed: ${(e as Error).message}`);
    }
  },

  select: (id) => set({ selected: id }),
  setFrame: (f) => set({ frame: Math.max(0, Math.round(f)) }),
  setPlaying: (p) => set({ playing: p }),
  setSnapping: (s) => set({ snapping: s }),
  toast(kind, text) {
    const id = ++toastId;
    set((s) => ({ toasts: [...s.toasts.slice(-3), { id, kind, text }] }));
    setTimeout(() => get().dismiss(id), claudeRefusals.has(text) ? 20_000 : kind === 'error' ? 7000 : 3500);
  },
  dismiss: (id) => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })),
}));

function scheduleSave() {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => void useEditor.getState().flush(), 800);
}

// Recovery from interrupted editing: try to save pending edits when the tab is hidden or closed.
if (typeof window !== 'undefined') {
  window.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') void useEditor.getState().flush();
  });
  window.addEventListener('beforeunload', (e) => {
    const s = useEditor.getState().saveState;
    if (s === 'dirty' || s === 'saving') e.preventDefault();
  });
}

export const toast = (kind: Toast['kind'], text: string) => useEditor.getState().toast(kind, text);
