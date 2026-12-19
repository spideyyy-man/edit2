import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Navigate, Route, Routes } from 'react-router-dom';
import { CheckCircle2, AlertTriangle, Info, X } from 'lucide-react';
import { api, ApiError } from './api';
import { useEditor } from './store';
import { cx, Spinner } from './ui';
import { AuthPage } from './pages/Auth';
import { Dashboard } from './pages/Dashboard';
import { NewProject } from './pages/NewProject';
import { Workspace } from './pages/Workspace';
import { InvitePage, TeamPage } from './pages/Team';
import { SettingsPage } from './pages/Settings';
import { ClientPage, ClientsPage } from './pages/Clients';
import { NewProduction, ProductionsDashboard, ProductionWorkspace } from './pages/Production';
import { ReviewPage } from './pages/Review';
import { ClipRunPage, ClipsPage } from './pages/Clips';

export interface Me { id: string; email: string; brand: string; isAdmin: boolean }

export function useMe() {
  return useQuery({
    queryKey: ['me'],
    queryFn: async () => {
      try {
        return await api.get<Me>('/api/auth/me');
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
    await useEditor.getState().flush();
    await api.post('/api/auth/logout');
    qc.clear();
    qc.setQueryData(['me'], null);
  };
}

function Toasts() {
  const toasts = useEditor((s) => s.toasts);
  const dismiss = useEditor((s) => s.dismiss);
  return (
    // On phones toasts sit under the header: at the bottom they covered the buttons just pressed (e.g. a logo's Replace and Remove).
    <div className="fixed top-14 sm:top-auto sm:bottom-4 right-4 z-50 flex flex-col gap-2 w-[min(380px,calc(100vw-32px))] pointer-events-none" aria-live="polite">
      {toasts.map((t) => (
        <div key={t.id} role={t.kind === 'error' ? 'alert' : 'status'}
          className={cx('pointer-events-auto flex items-start gap-2 rounded-[var(--radius-md)] border bg-raised px-3 py-2 shadow-lg shadow-black/40',
            t.kind === 'error' ? 'border-bad/50' : t.kind === 'ok' ? 'border-ok/40' : 'border-line-strong')}>
          {t.kind === 'error' ? <AlertTriangle size={15} className="text-bad mt-0.5 shrink-0" /> : t.kind === 'ok' ? <CheckCircle2 size={15} className="text-ok mt-0.5 shrink-0" /> : <Info size={15} className="text-info mt-0.5 shrink-0" />}
          <span className="flex-1">{t.text}</span>
          <button onClick={() => dismiss(t.id)} aria-label="Dismiss" className="text-faint hover:text-fg"><X size={14} /></button>
        </div>
      ))}
    </div>
  );
}

export function App() {
  const me = useMe();
  if (me.isLoading) return <div className="h-full grid place-items-center"><Spinner label="Loading" /></div>;
  if (me.isError) return <div className="h-full grid place-items-center text-bad">Cannot reach the server: {(me.error as Error).message}</div>;
  return (
    <>
      <Routes>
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
      </Routes>
      <Toasts />
    </>
  );
}
