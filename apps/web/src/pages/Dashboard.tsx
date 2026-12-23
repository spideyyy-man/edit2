import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { Archive, ArchiveRestore, Briefcase, Copy, Film, LogOut, MoreHorizontal, Pencil, Plus, RotateCcw, Scissors, Search, Settings, Sparkles, Trash2, Users } from 'lucide-react';
import { api, fileUrl, type Project } from '../api';
import { useLogout, useMe } from '../App';
import { toast } from '../store';
import { Badge, Button, cx, Dialog, Empty, ErrorNote, Field, Input, Spinner } from '../ui';
import { fmtAgo } from '../ui';
import { FirstFilm } from '../components/Claude';
import { STAGES } from './Workspace';

export function TopBar({ children }: { children?: React.ReactNode }) {
  const me = useMe();
  const logout = useLogout();
  return (
    <header className="h-12 flex items-center gap-2 sm:gap-3 px-3 sm:px-4 border-b border-line bg-panel shrink-0">
      <Link to="/" className="font-semibold tracking-tight flex items-center gap-2" aria-label={me.data?.brand ?? 'Home'}>
        <span className="grid gap-[2px]" aria-hidden><span className="block w-3.5 h-[3px] bg-accent" /><span className="block w-2 h-[3px] bg-fg" /></span>
        <span className="hidden sm:inline">{me.data?.brand ?? 'Cutroom'}</span>
      </Link>
      <SectionNav />
      <div className="flex-1 flex items-center gap-3 min-w-0">{children}</div>
      <Link to="/team" className="inline-flex items-center gap-1.5 h-7 px-2.5 rounded-[var(--radius-md)] text-dim hover:text-fg hover:bg-hover font-medium text-[12px]" aria-label="Team"><Users size={14} /><span className="hidden lg:inline">Team</span></Link>
      <Link to="/settings" className="inline-flex items-center gap-1.5 h-7 px-2.5 rounded-[var(--radius-md)] text-dim hover:text-fg hover:bg-hover font-medium text-[12px]" aria-label="Settings"><Settings size={14} /><span className="hidden lg:inline">Settings</span></Link>
      <span className="text-faint text-[12px] hidden 2xl:block truncate max-w-48">{me.data?.email}</span>
      <Button variant="ghost" size="sm" aria-label="Sign out" onClick={() => void logout()}><LogOut size={14} /><span className="hidden lg:inline">Sign out</span></Button>
    </header>
  );
}

/** Top-level sections. Productions (AI-led) and Projects (manual editor) share one shell. */
const SECTIONS = [
  { to: '/ai', label: 'Productions', icon: Sparkles, match: (p: string) => p.startsWith('/ai') },
  { to: '/clips', label: 'Clips', icon: Scissors, match: (p: string) => p.startsWith('/clips') },
  { to: '/clients', label: 'Clients', icon: Briefcase, match: (p: string) => p.startsWith('/clients') },
  { to: '/', label: 'Projects', icon: Film, match: (p: string) => p === '/' || p === '/new' || p.startsWith('/p/') },
];

function SectionNav() {
  const { pathname } = useLocation();
  return (
    <nav aria-label="Sections" className="flex items-center gap-0.5">
      {SECTIONS.map(({ to, label, icon: Icon, match }) => {
        const active = match(pathname);
        return (
          <Link key={to} to={to} aria-current={active ? 'page' : undefined} aria-label={label} title={label}
            className={cx('inline-flex items-center gap-1.5 h-7 px-1.5 sm:px-2.5 rounded-[var(--radius-md)] font-medium text-[12px]',
              active ? 'bg-raised text-fg' : 'text-dim hover:text-fg hover:bg-hover')}>
            <Icon size={14} /><span className="hidden xl:inline">{label}</span>
          </Link>
        );
      })}
    </nav>
  );
}

function stageInfo(stage: string) {
  const i = STAGES.findIndex((s) => s.id === stage);
  return { label: STAGES[i]?.label ?? stage, progress: (Math.max(0, i) + 1) / STAGES.length };
}

export function Dashboard() {
  const qc = useQueryClient();
  const nav = useNavigate();
  const [search, setSearch] = useState('');
  const [tab, setTab] = useState<'active' | 'archived' | 'trash'>('active');
  const [renaming, setRenaming] = useState<Project | null>(null);
  const [deleting, setDeleting] = useState<Project | null>(null);
  const [name, setName] = useState('');
  const projects = useQuery({
    queryKey: ['projects', tab, search],
    queryFn: () => tab === 'trash'
      ? api.get<Project[]>('/api/projects-trash')
      : api.get<Project[]>(`/api/projects?status=${tab}&search=${encodeURIComponent(search)}`),
    // While typing a search, the last list stays instead of blinking out at every letter.
    placeholderData: (before, q) => (q?.queryKey[1] === tab ? before : undefined),
  });
  // An open card menu closes on a click elsewhere or Escape.
  useEffect(() => {
    const close = (e: Event) => {
      const escape = e instanceof KeyboardEvent && e.key === 'Escape';
      if (e instanceof KeyboardEvent && !escape) return;
      document.querySelectorAll<HTMLDetailsElement>('details[data-menu][open]').forEach((d) => {
        if (!escape && d.contains(e.target as Node)) return;
        d.open = false;
        if (escape) d.querySelector('summary')?.focus();
      });
    };
    document.addEventListener('pointerdown', close);
    document.addEventListener('keydown', close);
    return () => { document.removeEventListener('pointerdown', close); document.removeEventListener('keydown', close); };
  }, []);
  const refresh = () => qc.invalidateQueries({ queryKey: ['projects'] });
  const mutate = useMutation({
    mutationFn: (fn: () => Promise<unknown>) => fn(),
    onSuccess: () => void refresh(),
    onError: (e) => toast('error', (e as Error).message),
  });

  return (
    <div className="h-full flex flex-col">
      <TopBar />
      <main className="flex-1 overflow-auto">
        <div className="max-w-6xl mx-auto px-4 sm:px-6 py-6">
          <div className="flex flex-wrap items-end gap-3 mb-5">
            <div className="flex-1 min-w-48">
              <h1 className="text-xl font-semibold tracking-tight">Projects</h1>
              <p className="text-dim">Pick up where you left off, or start a new edit.</p>
            </div>
            <Button variant="primary" onClick={() => nav('/new')}><Plus size={15} />New project</Button>
          </div>
          <div className="flex flex-wrap items-center gap-2 mb-4">
            <div className="flex rounded-[var(--radius-md)] border border-line p-0.5" role="group" aria-label="Which projects">
              {(['active', 'archived', 'trash'] as const).map((t) => (
                <button key={t} aria-pressed={tab === t} onClick={() => setTab(t)}
                  className={cx('h-7 px-3 rounded-[3px] capitalize', tab === t ? 'bg-raised text-fg' : 'text-dim hover:text-fg')}>{t === 'trash' ? 'Recently deleted' : t}</button>
              ))}
            </div>
            {tab !== 'trash' && (
              <div className="relative flex-1 min-w-48 max-w-sm">
                <Search size={14} className="absolute left-2 top-2 text-faint" aria-hidden />
                <Input placeholder="Search projects" value={search} onChange={(e) => setSearch(e.target.value)} className="pl-7" aria-label="Search projects" />
              </div>
            )}
          </div>
          {projects.isLoading ? (
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">{[0, 1, 2].map((i) => <div key={i} className="h-56 rounded-[var(--radius-md)] bg-panel border border-line animate-pulse" />)}</div>
          ) : projects.isError ? <ErrorNote error={projects.error} onRetry={() => void projects.refetch()} />
            : !projects.data?.length ? (
              <>
              {tab === 'active' && !search && <FirstFilm />}
              <Empty icon={<Film size={28} />} title={tab === 'active' ? (search ? 'No matching projects' : 'No projects yet') : tab === 'archived' ? 'Nothing archived' : 'Nothing deleted recently'}
                action={tab === 'active' && !search && <Button variant="primary" onClick={() => nav('/new')}><Plus size={15} />Create your first project</Button>}>
                {tab === 'active' && !search && 'Prefer to edit by hand? A project holds your footage, audio and timeline, and works without Claude.'}
                {tab === 'trash' && 'Deleted projects stay here for 30 days before their media is purged.'}
              </Empty>
              </>
            ) : tab === 'trash' ? (
              <ul className="divide-y divide-line border border-line rounded-[var(--radius-md)] bg-panel">
                {projects.data.map((p) => (
                  <li key={p.id} className="flex items-center gap-3 px-3 py-2">
                    <span className="flex-1">{p.name}</span>
                    <span className="text-faint text-[12px]">deleted {fmtAgo((p as unknown as { deleted_at: string }).deleted_at)}</span>
                    <Button size="sm" onClick={() => mutate.mutate(() => api.post(`/api/projects/${p.id}/restore`))}><RotateCcw size={13} />Restore</Button>
                  </li>
                ))}
              </ul>
            ) : (
              <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                {projects.data.map((p) => {
                  const st = stageInfo(p.stage);
                  return (
                    <li key={p.id} className="group relative bg-panel border border-line rounded-[var(--radius-md)] overflow-hidden hover:border-line-strong">
                      <Link to={`/p/${p.id}/${p.stage}`} className="block" aria-label={`Open ${p.name}`}>
                        <div className="aspect-video bg-canvas grid place-items-center overflow-hidden">
                          {p.thumbnail_asset_id ? <img src={fileUrl(p.thumbnail_asset_id, 'thumb')} alt="" className="w-full h-full object-cover" loading="lazy" /> : <Film size={26} className="text-faint" />}
                        </div>
                        <div className="p-3">
                          <div className="font-medium truncate pr-8">{p.name}</div>
                          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 mt-1 text-[12px] text-dim whitespace-nowrap">
                            <span>{st.label}</span><span aria-hidden>·</span><span>{p.asset_count ?? 0} files</span><span aria-hidden>·</span><span>{fmtAgo(p.updated_at)}</span>
                            {!!p.active_jobs && <Badge tone="accent">{p.active_jobs} running</Badge>}
                            {p.production_id && <Badge tone="accent"><Sparkles size={11} />AI production</Badge>}
                            {p.shared_by && <Badge tone="info" title={`Shared by ${p.shared_by} · you are ${p.role}`}>Shared{p.role === 'viewer' ? ' · view only' : ''}</Badge>}
                          </div>
                          <div className="h-0.5 bg-line mt-2.5 rounded" aria-label={`Progress: ${st.label}`}><div className="h-full bg-accent/70 rounded" style={{ width: `${st.progress * 100}%` }} /></div>
                        </div>
                      </Link>
                      <details data-menu className="absolute top-2 right-2">
                        <summary className="list-none cursor-pointer h-7 w-7 grid place-items-center rounded bg-black/60 text-fg hover:bg-black/80" aria-label={`Actions for ${p.name}`}><MoreHorizontal size={15} /></summary>
                        <div className="absolute right-0 mt-1 w-44 bg-raised border border-line-strong rounded-[var(--radius-md)] py-1 z-10 shadow-lg shadow-black/40">
                          <MenuItem icon={<Pencil size={13} />} onClick={() => { setRenaming(p); setName(p.name); }}>Rename</MenuItem>
                          <MenuItem icon={<Copy size={13} />} onClick={() => mutate.mutate(() => api.post(`/api/projects/${p.id}/duplicate`))}>Duplicate</MenuItem>
                          <MenuItem icon={tab === 'archived' ? <ArchiveRestore size={13} /> : <Archive size={13} />} onClick={() => mutate.mutate(() => api.patch(`/api/projects/${p.id}`, { archived: tab !== 'archived' }))}>{tab === 'archived' ? 'Unarchive' : 'Archive'}</MenuItem>
                          <MenuItem icon={<Trash2 size={13} />} danger onClick={() => setDeleting(p)}>Delete…</MenuItem>
                        </div>
                      </details>
                    </li>
                  );
                })}
              </ul>
            )}
          {mutate.isPending && <div className="mt-3"><Spinner label="Working" /></div>}
        </div>
      </main>
      <Dialog open={!!renaming} onClose={() => setRenaming(null)} title="Rename project"
        footer={<><Button onClick={() => setRenaming(null)}>Cancel</Button><Button variant="primary" disabled={!name.trim()} onClick={() => { mutate.mutate(() => api.patch(`/api/projects/${renaming!.id}`, { name })); setRenaming(null); }}>Save</Button></>}>
        <Field label="Name"><Input value={name} onChange={(e) => setName(e.target.value)} autoFocus maxLength={120} /></Field>
      </Dialog>
      <Dialog open={!!deleting} onClose={() => setDeleting(null)} title="Delete project?"
        footer={<><Button onClick={() => setDeleting(null)}>Cancel</Button><Button variant="danger" onClick={() => { mutate.mutate(() => api.del(`/api/projects/${deleting!.id}`)); setDeleting(null); }}>Delete project</Button></>}>
        <p><strong>{deleting?.name}</strong> moves to Recently deleted. You can restore it for 30 days; after that its media and exports are permanently removed.</p>
      </Dialog>
    </div>
  );
}

function MenuItem({ icon, children, onClick, danger }: { icon: React.ReactNode; children: React.ReactNode; onClick: () => void; danger?: boolean }) {
  return (
    <button onClick={(e) => { (e.currentTarget.closest('details') as HTMLDetailsElement).open = false; onClick(); }}
      className={cx('w-full flex items-center gap-2 px-3 h-8 text-left hover:bg-hover', danger ? 'text-bad' : 'text-fg')}>{icon}{children}</button>
  );
}
