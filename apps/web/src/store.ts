import { create } from 'zustand';
import { EditError, type Timeline } from '@cutroom/shared';
import { api, ApiError, claudeRefusals } from './api';

// Editor state shared by every editing stage. All edits go through `apply`, which keeps undo history
// and schedules an autosave guarded by the server revision (409 => conflict, never silent overwrite).

type SaveState = 'idle' | 'dirty' | 'saving' | 'saved' | 'conflict' | 'error';

/** The server has everything that is in memory. */
export const isSaved = (s: SaveState) => s === 'idle' || s === 'saved';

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
  /** `mergeKey` names what is being changed: quick changes to the same thing (a slider, typing) are one undo step. */
  apply(fn: (tl: Timeline) => Timeline, mergeKey?: string): boolean;
  undo(): void;
  redo(): void;
  flush(): Promise<void>;
  /** Forgets the timeline, for example when someone else signs in. */
  reset(): void;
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
const MERGE_MS = 600;
let lastEdit: { key: string; at: number } | null = null;
let saving: Promise<void> | null = null;
let loads = 0;
const EMPTY = { projectId: null, revision: 0, tl: null, past: [], future: [], selected: null, frame: 0, playing: false, saveState: 'idle', saveError: null } as const;

export const useEditor = create<EditorState>((set, get) => ({
  ...EMPTY, past: [], future: [], snapping: true, toasts: [],

  async load(projectId, force = false) {
    if (get().projectId && get().projectId !== projectId) await get().flush();
    const before = get();
    const refresh = !force && before.projectId === projectId && !!before.tl;
    // The film page or another tab may have changed the timeline, so ask again; but never over edits that are not saved.
    if (refresh && !isSaved(before.saveState)) return;
    const mine = ++loads;
    const r = await api.get<{ revision: number; data: Timeline }>(`/api/projects/${projectId}/timeline`);
    const now = get();
    if (mine !== loads) return; // a newer load answers for this one
    if (refresh && (now.tl !== before.tl || !isSaved(now.saveState) || r.revision === now.revision)) return;
    lastEdit = null;
    if (!refresh && now.projectId !== projectId && !isSaved(now.saveState)) now.toast('error', 'The last edits to the other project could not be saved.');
    set({
      projectId, revision: r.revision, tl: r.data, saveState: 'idle', saveError: null,
      ...(refresh ? { past: [], future: [] } : {}), // undo would bring back the timeline from before that change
      ...(now.projectId !== projectId ? { past: [], future: [], selected: null, frame: 0, playing: false } : {}),
    });
  },

  apply(fn, mergeKey) {
    const { tl } = get();
    if (!tl) return false;
    try {
      const next = fn(tl);
      if (next === tl) return true;
      const at = Date.now();
      const joins = !!mergeKey && lastEdit?.key === mergeKey && at - lastEdit.at < MERGE_MS;
      lastEdit = mergeKey ? { key: mergeKey, at } : null;
      set((s) => ({ tl: next, past: joins ? s.past : [...s.past.slice(-HISTORY), tl], future: [], saveState: 'dirty' }));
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
    lastEdit = null;
    set({ tl: past[past.length - 1]!, past: past.slice(0, -1), future: [tl, ...future], saveState: 'dirty' });
    scheduleSave();
  },
  redo() {
    const { past, tl, future } = get();
    if (!future.length || !tl) return;
    lastEdit = null;
    set({ tl: future[0]!, future: future.slice(1), past: [...past, tl], saveState: 'dirty' });
    scheduleSave();
  },

  async flush() {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = null;
    // One save at a time: a second one would carry the old revision and look like a change made elsewhere.
    while (saving) await saving;
    const { projectId, tl, revision, saveState } = get();
    if (!projectId || !tl || (saveState !== 'dirty' && saveState !== 'error')) return;
    set({ saveState: 'saving' });
    const save = async () => {
      try {
        const r = await api.put<{ revision: number }>(`/api/projects/${projectId}/timeline`, { baseRevision: revision, data: tl });
        if (get().projectId !== projectId) return;
        // An edit may have happened while saving; keep it dirty if so.
        set((s) => ({ revision: r.revision, saveState: s.tl === tl ? 'saved' : 'dirty', saveError: null }));
        if (get().saveState === 'dirty') scheduleSave();
      } catch (e) {
        if (get().projectId !== projectId) return;
        const conflict = e instanceof ApiError && e.status === 409;
        set({ saveState: conflict ? 'conflict' : 'error', saveError: (e as Error).message });
        if (!conflict) get().toast('error', `Autosave failed: ${(e as Error).message}`);
      } finally {
        saving = null;
      }
    };
    saving = save();
    await saving;
  },

  reset() {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = null;
    lastEdit = null;
    loads++; // an answer still on its way is not for this person
    set({ ...EMPTY, past: [], future: [] });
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

/** Saves pending edits, and stops with a reason when that does not work: what comes next replaces the timeline in memory. */
export async function saveFirst() {
  do await useEditor.getState().flush(); while (useEditor.getState().saveState === 'dirty');
  const s = useEditor.getState().saveState;
  if (s === 'conflict') throw new Error('The timeline was changed elsewhere. Press Reload latest at the top first.');
  if (!isSaved(s)) throw new Error('Your last timeline edits are not saved yet, so nothing was changed. Press Try again at the top first.');
}

// Recovery from interrupted editing: try to save pending edits when the tab is hidden or closed.
if (typeof window !== 'undefined') {
  window.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') void useEditor.getState().flush();
  });
  window.addEventListener('beforeunload', (e) => {
    if (!isSaved(useEditor.getState().saveState)) e.preventDefault();
  });
}

let owner: string | null = null;
/** Someone signed in: edits that were waiting are saved, unless this is another person. True when it is. */
export function signedIn(userId: string) {
  const other = !!owner && owner !== userId;
  owner = userId;
  if (other) useEditor.getState().reset();
  else void useEditor.getState().flush();
  return other;
}

export const toast = (kind: Toast['kind'], text: string) => useEditor.getState().toast(kind, text);
