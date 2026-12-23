import { useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate, useParams } from 'react-router-dom';
import { Copy, LogOut, Trash2, UserPlus, Users } from 'lucide-react';
import { api, type Workspace } from '../api';
import { useLogout, useMe } from '../App';
import { copyText } from '../hooks';
import { toast } from '../store';
import { Badge, Button, Dialog, Empty, ErrorNote, Field, IconButton, Input, Panel, Select, Spinner } from '../ui';
import { fmtAgo } from '../ui';
import { TopBar } from './Dashboard';

interface Member { id: string; email: string; role: 'owner' | 'editor' | 'viewer' }
interface Invite { id: string; email: string; role: string; created_at: string; expires_at: string }

export function useWorkspaces() {
  return useQuery({ queryKey: ['workspaces'], queryFn: () => api.get<Workspace[]>('/api/workspaces') });
}

const ROLE_HELP = { editor: 'Can edit projects, upload and export', viewer: 'Can open projects and download exports' };

export function TeamPage() {
  const qc = useQueryClient();
  const me = useMe();
  const workspaces = useWorkspaces();
  const [wid, setWid] = useState('');
  useEffect(() => { if (!wid && workspaces.data?.[0]) setWid(workspaces.data[0].id); }, [wid, workspaces.data]);
  const ws = workspaces.data?.find((w) => w.id === wid);
  const team = useQuery({ queryKey: ['team', wid], queryFn: () => api.get<{ members: Member[]; invites: Invite[]; role: string }>(`/api/workspaces/${wid}/members`), enabled: !!wid });
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<'editor' | 'viewer'>('editor');
  const [link, setLink] = useState<{ email: string; url: string } | null>(null);
  const [removing, setRemoving] = useState<Member | null>(null);
  const owner = team.data?.role === 'owner';
  const refresh = () => { void qc.invalidateQueries({ queryKey: ['team', wid] }); void qc.invalidateQueries({ queryKey: ['workspaces'] }); };
  const run = (fn: () => Promise<unknown>, ok?: string) => fn().then(() => { if (ok) toast('ok', ok); refresh(); }).catch((e) => toast('error', (e as Error).message));

  const [inviting, setInviting] = useState(false);
  const invite = async (e: React.FormEvent) => {
    e.preventDefault();
    setInviting(true);
    try {
      const r = await api.post<{ path: string; email: string }>(`/api/workspaces/${wid}/invites`, { email, role });
      setLink({ email: r.email, url: `${location.origin}${r.path}` });
      setEmail('');
      refresh();
    } catch (err) { toast('error', (err as Error).message); } finally { setInviting(false); }
  };

  return (
    <div className="h-full flex flex-col">
      <TopBar />
      <main className="flex-1 overflow-auto">
        <div className="max-w-4xl mx-auto px-4 sm:px-6 py-6 flex flex-col gap-4">
          <div className="flex flex-wrap items-end gap-3">
            <div className="flex-1 min-w-48">
              <h1 className="text-xl font-semibold tracking-tight">Team</h1>
              <p className="text-dim">Invite people to work on the projects in a workspace. Invite links are single-use, expire after 7 days and only work for the invited email address.</p>
            </div>
            {(workspaces.data?.length ?? 0) > 1 && (
              <Field label="Workspace" className="w-64">
                <Select value={wid} onChange={(e) => setWid(e.target.value)}>
                  {workspaces.data!.map((w) => <option key={w.id} value={w.id}>{w.own ? 'My workspace' : `${w.owner_email}'s workspace`} ({w.role})</option>)}
                </Select>
              </Field>
            )}
          </div>
          {workspaces.isError && <ErrorNote error={workspaces.error} onRetry={() => void workspaces.refetch()} />}
          {owner && (
            <Panel title="Invite someone">
              <form onSubmit={invite} className="flex flex-wrap items-end gap-3">
                <Field label="Email" className="flex-1 min-w-56"><Input type="email" required value={email} onChange={(e) => setEmail(e.target.value)} placeholder="name@company.com" /></Field>
                <Field label="Role" hint={ROLE_HELP[role]} className="w-48">
                  <Select value={role} onChange={(e) => setRole(e.target.value as 'editor' | 'viewer')}><option value="editor">Editor</option><option value="viewer">Viewer</option></Select>
                </Field>
                <Button type="submit" variant="primary" className="mb-5" busy={inviting}><UserPlus size={14} />Create invite link</Button>
              </form>
            </Panel>
          )}
          <Panel title={`Members${ws ? ` · ${ws.own ? 'My workspace' : `${ws.owner_email}'s workspace`}` : ''}`} bodyClass="p-0">
            {team.isLoading ? <div className="p-3"><Spinner label="Loading members" /></div> : team.isError ? <div className="p-3"><ErrorNote error={team.error} onRetry={() => void team.refetch()} /></div> : (
              <ul className="divide-y divide-line">
                {team.data?.members.map((m) => (
                  <li key={m.id} className="flex flex-wrap items-center gap-3 px-3 py-2">
                    <span className="flex-1 min-w-40 truncate">{m.email}{m.email === me.data?.email && <span className="text-faint"> (you)</span>}</span>
                    {owner && m.role !== 'owner' ? (
                      <Select aria-label={`Role for ${m.email}`} value={m.role} className="h-7 w-32" onChange={(e) => void run(() => api.patch(`/api/workspaces/${wid}/members/${m.id}`, { role: e.target.value }), 'Role updated')}>
                        <option value="editor">Editor</option><option value="viewer">Viewer</option>
                      </Select>
                    ) : <Badge tone={m.role === 'owner' ? 'accent' : 'neutral'}>{m.role}</Badge>}
                    {owner && m.role !== 'owner' && <IconButton label={`Remove ${m.email}`} onClick={() => setRemoving(m)}><Trash2 size={14} /></IconButton>}
                    {!owner && m.email === me.data?.email && <Button size="sm" variant="ghost" onClick={() => setRemoving(m)}><LogOut size={13} />Leave</Button>}
                  </li>
                ))}
              </ul>
            )}
          </Panel>
          {owner && (
            <Panel title="Pending invites" bodyClass="p-0">
              {!team.data?.invites.length ? <div className="p-3"><Empty icon={<Users size={20} />} title="No pending invites" /></div> : (
                <ul className="divide-y divide-line">
                  {team.data.invites.map((i) => (
                    <li key={i.id} className="flex flex-wrap items-center gap-3 px-3 py-2">
                      <span className="flex-1 min-w-40 truncate">{i.email}</span>
                      <Badge>{i.role}</Badge>
                      <span className="text-[12px] text-faint">sent {fmtAgo(i.created_at)}</span>
                      <Button size="sm" variant="ghost" onClick={() => void run(() => api.del(`/api/workspaces/${wid}/invites/${i.id}`), 'Invite revoked')}>Revoke</Button>
                    </li>
                  ))}
                </ul>
              )}
            </Panel>
          )}
        </div>
      </main>
      <Dialog open={!!link} onClose={() => setLink(null)} title="Invite link created"
        footer={<Button variant="primary" onClick={() => void copyText(link!.url, 'Link')}><Copy size={14} />Copy link</Button>}>
        <p className="mb-2">Send this link to <strong>{link?.email}</strong>. It is shown only once and works only when signed in with that email.</p>
        <Input readOnly value={link?.url ?? ''} onFocus={(e) => e.target.select()} aria-label="Invite link" className="tc text-[12px]" />
      </Dialog>
      <Dialog open={!!removing} onClose={() => setRemoving(null)} title={removing?.email === me.data?.email ? 'Leave workspace?' : 'Remove member?'}
        footer={<><Button onClick={() => setRemoving(null)}>Cancel</Button>
          <Button variant="danger" onClick={() => { const m = removing!; setRemoving(null); void run(() => api.del(`/api/workspaces/${wid}/members/${m.id}`), 'Done').then(() => { if (m.email === me.data?.email) setWid(''); }); }}>
            {removing?.email === me.data?.email ? 'Leave' : 'Remove'}</Button></>}>
        {removing?.email === me.data?.email ? 'You will lose access to every project in this workspace.' : <><strong>{removing?.email}</strong> will immediately lose access to every project in this workspace. Their past work stays.</>}
      </Dialog>
    </div>
  );
}

export function InvitePage() {
  const { token } = useParams<{ token: string }>();
  const nav = useNavigate();
  const qc = useQueryClient();
  const inv = useQuery({ queryKey: ['invite', token], queryFn: () => api.get<{ workspace: string; inviter: string; role: string; email: string; state: string }>(`/api/invites/${token}`), retry: false });
  const logout = useLogout();
  const [busy, setBusy] = useState(false);
  const accept = async () => {
    setBusy(true);
    try {
      await api.post(`/api/invites/${token}/accept`);
      toast('ok', 'You joined the workspace');
      void qc.invalidateQueries({ queryKey: ['projects'] });
      void qc.invalidateQueries({ queryKey: ['workspaces'] });
      nav('/');
    } catch (e) { toast('error', (e as Error).message); setBusy(false); }
  };
  const msg: Record<string, string> = {
    revoked: 'This invite was revoked.', accepted: 'This invite has already been used.', expired: 'This invite has expired. Ask for a new one.',
    wrong_account: `This invite is for ${inv.data?.email}. Sign out and sign in with that account.`,
  };
  return (
    <div className="h-full flex flex-col">
      <TopBar />
      <main className="flex-1 grid place-items-center p-6">
        <div className="w-full max-w-md">
          {inv.isLoading ? <Spinner label="Checking invite" /> : inv.isError ? <Empty title="Invite not found" action={<Button onClick={() => nav('/')}>Go to your projects</Button>}>The link may be incomplete or no longer valid.</Empty> : (
            <Panel title="Workspace invite">
              <p><strong>{inv.data!.inviter}</strong> invited you to their workspace as <strong>{inv.data!.role}</strong>.</p>
              {inv.data!.state === 'valid'
                ? <div className="flex gap-2 mt-4"><Button variant="primary" busy={busy} onClick={() => void accept()}>Accept invite</Button><Button onClick={() => nav('/')}>Not now</Button></div>
                : (
                  <>
                    <p className="text-warn mt-3">{msg[inv.data!.state]}</p>
                    <div className="flex gap-2 mt-4">
                      {inv.data!.state === 'wrong_account' && <Button variant="primary" onClick={() => void logout().catch((e) => toast('error', (e as Error).message))}>Switch account</Button>}
                      <Button onClick={() => nav('/')}>Go to your projects</Button>
                    </div>
                  </>
                )}
            </Panel>
          )}
        </div>
      </main>
    </div>
  );
}
