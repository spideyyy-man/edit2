import { Component, lazy, Suspense, useEffect, useRef, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Navigate, Route, Routes } from 'react-router-dom';
import { CheckCircle2, AlertTriangle, Info, X } from 'lucide-react';
import { api, ApiError } from './api';
import { saveFirst, signedIn, useEditor } from './store';
import { ask, Button, ClaudeFix, ConfirmHost, cx, Spinner } from './ui';
import { AuthPage } from './pages/Auth';
import { Dashboard } from './pages/Dashboard';
import { Workspace } from './pages/Workspace';

// Signing in and the project list need none of these, so each comes with its own page.
const NewProject = lazy(() => import('./pages/NewProject').then((m) => ({ default: m.NewProject })));
const InvitePage = lazy(() => import('./pages/Team').then((m) => ({ default: m.InvitePage })));
const TeamPage = lazy(() => import('./pages/Team').then((m) => ({ default: m.TeamPage })));
const SettingsPage = lazy(() => import('./pages/Settings').then((m) => ({ default: m.SettingsPage })));
const ClientPage = lazy(() => import('./pages/Clients').then((m) => ({ default: m.ClientPage })));
const ClientsPage = lazy(() => import('./pages/Clients').then((m) => ({ default: m.ClientsPage })));
const NewProduction = lazy(() => import('./pages/Production').then((m) => ({ default: m.NewProduction })));
const ProductionsDashboard = lazy(() => import('./pages/Production').then((m) => ({ default: m.ProductionsDashboard })));
const ProductionWorkspace = lazy(() => import('./pages/Production').then((m) => ({ default: m.ProductionWorkspace })));
const ReviewPage = lazy(() => import('./pages/Review').then((m) => ({ default: m.ReviewPage })));
const ClipRunPage = lazy(() => import('./pages/Clips').then((m) => ({ default: m.ClipRunPage })));
const ClipsPage = lazy(() => import('./pages/Clips').then((m) => ({ default: m.ClipsPage })));

export interface Me { id: string; email: string; brand: string; isAdmin: boolean }

export function useMe() {
  const qc = useQueryClient();
  return useQuery({
    queryKey: ['me'],
    queryFn: async () => {
      try {
        const me = await api.get<Me>('/api/auth/me');
        if (signedIn(me.id)) qc.removeQueries({ predicate: (q) => q.queryKey[0] !== 'me' });
        return me;
      } catch (e) {
        if (e instanceof ApiError && e.status === 401) return null;
        throw e;
      }
    },
    staleTime: Infinity,
  });
}

export function useLogout() {
  const qc = useQueryClient();
  return async () => {
    const saved = await saveFirst().then(() => true, () => false);
    if (!saved && !(await ask({ title: 'Sign out without saving?', body: 'Your last timeline edits could not be saved. If you sign out now they are lost.', action: 'Sign out anyway', keep: 'Stay signed in', danger: true }))) return;
    await api.post('/api/auth/logout');
    useEditor.getState().reset();
    qc.clear();
    qc.setQueryData(['me'], null);
  };
}

/** A page that did not load (often after an update replaced its file) or broke while drawing: say so instead of leaving a blank window. */
class PageErrors extends Component<{ children: ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null };
  static getDerivedStateFromError(error: Error) { return { error }; }
  render() {
    if (!this.state.error) return this.props.children;
    return (
      <main className="h-full grid place-items-center p-6 text-center">
        <div className="max-w-md flex flex-col items-center gap-2" role="alert">
          <AlertTriangle size={24} className="text-bad" aria-hidden />
          <h1 className="text-lg font-semibold">This page stopped working</h1>
          <p className="text-dim">Work that was already saved is kept. Reload the page to carry on.</p>
          <Button variant="primary" className="mt-2" onClick={() => location.reload()}>Reload</Button>
          <p className="text-faint text-[12px] break-words">{this.state.error.message}</p>
        </div>
      </main>
    );
  }
}

function Toasts() {
  const toasts = useEditor((s) => s.toasts);
  const dismiss = useEditor((s) => s.dismiss);
  const box = useRef<HTMLDivElement>(null);
  // An open dialog covers everything but later popovers, so each new message is raised above it.
  useEffect(() => {
    const el = box.current;
    if (!el?.showPopover) return;
    if (el.matches(':popover-open')) el.hidePopover();
    if (toasts.length) el.showPopover();
  }, [toasts]);
  return (
    // On phones toasts sit under the header: at the bottom they covered the buttons just pressed (e.g. a logo's Replace and Remove).
    <div ref={box} {...{ popover: 'manual' }} className="fixed top-14 bottom-auto left-auto sm:top-auto sm:bottom-4 right-4 z-50 flex flex-col gap-2 w-[min(380px,calc(100vw-32px))] overflow-visible bg-transparent text-fg pointer-events-none" aria-live="polite">
      {toasts.map((t) => (
        <div key={t.id} role={t.kind === 'error' ? 'alert' : 'status'}
          className={cx('pointer-events-auto flex items-start gap-2 rounded-[var(--radius-md)] border bg-raised px-3 py-2 shadow-lg shadow-black/40',
            t.kind === 'error' ? 'border-bad/50' : t.kind === 'ok' ? 'border-ok/40' : 'border-line-strong')}>
          {t.kind === 'error' ? <AlertTriangle size={15} className="text-bad mt-0.5 shrink-0" /> : t.kind === 'ok' ? <CheckCircle2 size={15} className="text-ok mt-0.5 shrink-0" /> : <Info size={15} className="text-info mt-0.5 shrink-0" />}
          <span className="flex-1">{t.text} <ClaudeFix text={t.text} /></span>
          <button onClick={() => dismiss(t.id)} aria-label="Dismiss" className="text-faint hover:text-fg"><X size={14} /></button>
        </div>
      ))}
    </div>
  );
}

export function App() {
  const me = useMe();
  if (me.isLoading) return <div className="h-full grid place-items-center"><Spinner label="Loading" /></div>;
  if (me.isError) return (
    <main className="h-full grid place-items-center p-6 text-center">
      <div className="max-w-md flex flex-col items-center gap-2" role="alert">
        <AlertTriangle size={24} className="text-bad" aria-hidden />
        <h1 className="text-lg font-semibold">EDIT2 is not answering</h1>
        <p className="text-dim">Check that EDIT2 is still running on its computer. If you closed it, start it again, then try here.</p>
        <Button variant="primary" className="mt-2" busy={me.isFetching} onClick={() => void me.refetch()}>Try again</Button>
        <p className="text-faint text-[12px]">{(me.error as Error).message}</p>
      </div>
    </main>
  );
  return (
    <>
      <PageErrors><Suspense fallback={<div className="h-full grid place-items-center"><Spinner label="Loading" /></div>}><Routes>
        <Route path="/review/:token" element={<ReviewPage />} />
        {!me.data ? (
          <Route path="*" element={<AuthPage />} />
        ) : (
          <>
            <Route path="/" element={<Dashboard />} />
            <Route path="/new" element={<NewProject />} />
            <Route path="/ai" element={<ProductionsDashboard />} />
            <Route path="/ai/new" element={<NewProduction />} />
            <Route path="/ai/:pid" element={<ProductionWorkspace />} />
            <Route path="/clips" element={<ClipsPage />} />
            <Route path="/clips/:id" element={<ClipRunPage />} />
            <Route path="/clients" element={<ClientsPage />} />
            <Route path="/clients/:id" element={<ClientPage />} />
            <Route path="/team" element={<TeamPage />} />
            <Route path="/settings" element={<SettingsPage />} />
            <Route path="/invite/:token" element={<InvitePage />} />
            <Route path="/p/:projectId/*" element={<Workspace />} />
            <Route path="*" element={<Navigate to="/" replace />} />
          </>
        )}
      </Routes></Suspense></PageErrors>
      <ConfirmHost />
      <Toasts />
    </>
  );
}
