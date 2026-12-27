import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { Archive, ArchiveRestore, ArrowLeft, Briefcase, Plus, Search, Sparkles, Trash2, Upload, X } from 'lucide-react';
import { HEX_COLOR } from '@cutroom/shared';
import { api, clientLogoUrl, removeClientLogo, uploadClientLogo, type Client, type ClientFields } from '../api';
import { toast } from '../store';
import { TopBar } from './Dashboard';
import { useWorkspaces } from './Team';
import { Badge, Button, cx, Dialog, Empty, ErrorNote, Field, IconButton, Input, Panel, Select, Spinner, Textarea } from '../ui';

/** Clients of every workspace the person belongs to. `archived` also returns the archived ones. */
export function useClients(archived = false) {
  return useQuery({ queryKey: ['clients', archived], queryFn: () => api.get<Client[]>(`/api/clients${archived ? '?archived=1' : ''}`) });
}

const LOGO_MAX = 2 * 1024 * 1024;
const MAX_COLORS = 6;
const MAX_FONTS = 4;
const MAX_NOTES = 20;

function Swatches({ colors }: { colors: string[] }) {
  if (!colors.length) return null;
  return (
    <span role="img" aria-label={`Colours: ${colors.join(', ')}`} className="flex flex-wrap gap-1">
      {colors.map((c, i) => <span key={i} title={c} className="h-3.5 w-3.5 rounded-full border border-line-strong" style={{ background: c }} />)}
    </span>
  );
}

/** The client's logo, or its first letter when it has none. */
function Mark({ client, className }: { client: Client; className?: string }) {
  return (
    <span className={cx('shrink-0 grid place-items-center overflow-hidden rounded-[var(--radius-sm)] border border-line bg-canvas text-dim font-semibold', className)} aria-hidden>
      {client.has_logo ? <img src={clientLogoUrl(client)} alt="" className="h-full w-full object-contain" loading="lazy" /> : client.name.trim().charAt(0).toUpperCase() || '?'}
    </span>
  );
}

// ----------------------------------------------------------------------------
// List
// ----------------------------------------------------------------------------

export function ClientsPage() {
  const nav = useNavigate();
  const qc = useQueryClient();
  const [params, setParams] = useSearchParams();
  const [search, setSearch] = useState('');
  const [archived, setArchived] = useState(false);
  const [name, setName] = useState('');
  const creating = params.get('new') === '1';
  const closeCreate = () => { setName(''); setParams({}, { replace: true }); };
  const clients = useClients(archived);
  const everyone = useClients(true); // tells "none yet" from "all archived"
  const onlyArchived = !archived && (everyone.data ?? []).some((c) => c.archived_at);
  const workspaces = useWorkspaces();
  const canWrite = !!workspaces.data?.some((w) => w.role !== 'viewer');
  const create = useMutation({
    mutationFn: () => api.post<Client>('/api/clients', { name: name.trim() }),
    onSuccess: (c) => { void qc.invalidateQueries({ queryKey: ['clients'] }); nav(`/clients/${c.id}`); },
    onError: (e) => toast('error', (e as Error).message),
  });
  const q = search.trim().toLowerCase();
  const shown = (clients.data ?? []).filter((c) => !q || c.name.toLowerCase().includes(q) || c.tone.toLowerCase().includes(q));

  return (
    <div className="h-full flex flex-col">
      <TopBar />
      <main className="flex-1 overflow-auto">
        <div className="max-w-6xl mx-auto px-4 sm:px-6 py-6">
          <div className="flex flex-wrap items-end gap-3 mb-5">
            <div className="flex-1 min-w-full sm:min-w-48">
              <h1 className="text-xl font-semibold tracking-tight">Clients</h1>
              <p className="text-dim">Save each client's look and feel once. Pick the client when you start a production and the film follows their brand.</p>
            </div>
            {canWrite && <Button variant="primary" onClick={() => setParams({ new: '1' }, { replace: true })}><Plus size={15} />New client</Button>}
          </div>
          <div className="flex flex-wrap items-center gap-3 mb-4">
            <div className="relative flex-1 min-w-48 max-w-sm">
              <Search size={14} className="absolute left-2 top-2 text-faint" aria-hidden />
              <Input placeholder="Search clients" value={search} onChange={(e) => setSearch(e.target.value)} className="pl-7" aria-label="Search clients" />
            </div>
            <label className="inline-flex items-center gap-2 text-dim cursor-pointer">
              <input type="checkbox" checked={archived} onChange={(e) => setArchived(e.target.checked)} className="accent-[var(--color-accent)]" />
              Show archived
            </label>
          </div>
          {clients.isLoading ? <Spinner label="Loading" />
            : clients.isError ? <ErrorNote error={clients.error} />
            : !shown.length ? (
              <Empty icon={<Briefcase size={28} />} title={search ? 'No matching clients' : onlyArchived ? 'No active clients' : 'No clients yet'}
                action={canWrite && !search && !onlyArchived && <Button variant="primary" onClick={() => setParams({ new: '1' }, { replace: true })}><Plus size={15} />Add your first client</Button>}>
                {!search && (onlyArchived ? 'Every client is archived. Tick Show archived to see them.' : 'A client holds a name, tone, colours, fonts and the feedback they have given, so you do not retype it for every film.')}
              </Empty>
            ) : (
              <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                {shown.map((c) => (
                  <li key={c.id}>
                    <Link to={`/clients/${c.id}`} className={cx('flex gap-3 h-full bg-panel border border-line rounded-[var(--radius-md)] p-3 hover:border-line-strong', c.archived_at && 'opacity-70')}>
                      <Mark client={c} className="h-12 w-12 text-lg" />
                      <span className="min-w-0 flex-1 flex flex-col gap-1">
                        <span className="flex items-center gap-2">
                          <span className="font-medium truncate flex-1">{c.name}</span>
                          {c.archived_at && <Badge>Archived</Badge>}
                        </span>
                        <span className="text-dim text-[12px] line-clamp-2 break-words">{c.tone || 'No tone written yet'}</span>
                        <Swatches colors={c.colors} />
                      </span>
                    </Link>
                  </li>
                ))}
              </ul>
            )}
        </div>
      </main>
      <Dialog open={creating} onClose={() => creating && closeCreate()} title="New client"
        footer={<><Button onClick={closeCreate}>Cancel</Button><Button variant="primary" busy={create.isPending} disabled={!name.trim()} onClick={() => create.mutate()}>Create client</Button></>}>
        <Field label="Name" hint="You can add the tone, colours, fonts and logo on the next page.">
          <Input value={name} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && name.trim() && !create.isPending) create.mutate(); }} autoFocus maxLength={80} placeholder="e.g. Northwind Coffee" />
        </Field>
      </Dialog>
    </div>
  );
}

// ----------------------------------------------------------------------------
// Detail / edit
// ----------------------------------------------------------------------------

export function ClientPage() {
  const id = useParams<{ id: string }>().id!;
  const q = useQuery({ queryKey: ['client', id], queryFn: () => api.get<Client>(`/api/clients/${id}`) });
  return (
    <div className="h-full flex flex-col">
      <TopBar />
      <main className="flex-1 overflow-auto">
        <div className="max-w-3xl mx-auto px-4 sm:px-6 py-6">
          <Link to="/clients" className="text-dim hover:text-fg text-[12px] inline-flex items-center gap-1 mb-4"><ArrowLeft size={13} />All clients</Link>
          {q.isLoading ? <Spinner label="Loading client" /> : q.isError ? <ErrorNote error={q.error} /> : <ClientEditor key={id} client={q.data!} />}
        </div>
      </main>
    </div>
  );
}

const fieldsOf = (c: Client): ClientFields => ({ name: c.name, tone: c.tone, colors: c.colors, fonts: c.fonts, references: c.references, notes: c.notes, liked: c.liked, disliked: c.disliked });

function ClientEditor({ client }: { client: Client }) {
  const qc = useQueryClient();
  const nav = useNavigate();
  const canEdit = client.role !== 'viewer';
  const [draft, setDraft] = useState<ClientFields>(() => fieldsOf(client));
  const [deleting, setDeleting] = useState(false);
  const [logoError, setLogoError] = useState<string | null>(null);
  const logoInput = useRef<HTMLInputElement>(null);
  const fonts = useQuery({ queryKey: ['client-fonts'], queryFn: () => api.get<{ fonts: string[] }>('/api/clients/fonts'), staleTime: Infinity });
  const set = <K extends keyof ClientFields>(k: K, v: ClientFields[K]) => setDraft((d) => ({ ...d, [k]: v }));

  const dirty = JSON.stringify(draft) !== JSON.stringify(fieldsOf(client));
  const badColor = draft.colors.some((c) => !HEX_COLOR.test(c));
  // Warn before leaving with unsaved edits (tab close / reload).
  useEffect(() => {
    if (!dirty) return;
    const h = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', h);
    return () => window.removeEventListener('beforeunload', h);
  }, [dirty]);

  const stored = (c: Client) => { qc.setQueryData(['client', c.id], c); void qc.invalidateQueries({ queryKey: ['clients'] }); };
  const save = useMutation({
    mutationFn: () => api.patch<Client>(`/api/clients/${client.id}`, { ...draft, name: draft.name.trim() }),
    onSuccess: (c) => { stored(c); setDraft(fieldsOf(c)); toast('ok', 'Client saved'); },
    onError: (e) => toast('error', (e as Error).message),
  });
  const archive = useMutation({
    mutationFn: () => api.post<Client>(`/api/clients/${client.id}/${client.archived_at ? 'unarchive' : 'archive'}`),
    onSuccess: (c) => { stored(c); toast('ok', c.archived_at ? 'Client archived. It is hidden from the picker; its productions stay.' : 'Client restored'); },
    onError: (e) => toast('error', (e as Error).message),
  });
  const remove = useMutation({
    mutationFn: () => api.del(`/api/clients/${client.id}`),
    onSuccess: () => { qc.removeQueries({ queryKey: ['client', client.id] }); void qc.invalidateQueries({ queryKey: ['clients'] }); void qc.invalidateQueries({ queryKey: ['productions'] }); toast('ok', 'Client deleted'); nav('/clients'); },
    onError: (e) => toast('error', (e as Error).message),
  });
  const logo = useMutation({
    mutationFn: (f: File) => uploadClientLogo(client.id, f),
    onSuccess: (c) => { setLogoError(null); stored(c); toast('ok', 'Logo updated'); },
    onError: (e) => setLogoError((e as Error).message),
  });
  const removeLogo = useMutation({
    mutationFn: () => removeClientLogo(client.id),
    onSuccess: (c) => { setLogoError(null); stored(c); toast('ok', 'Logo removed'); },
    onError: (e) => setLogoError((e as Error).message),
  });
  const onLogo = (f: File | undefined) => {
    if (logoInput.current) logoInput.current.value = '';
    if (!f) return;
    if (f.size > LOGO_MAX) return setLogoError('The logo must be 2 MB or smaller.');
    if (f.type !== 'image/png' && f.type !== 'image/jpeg') return setLogoError('The logo must be a PNG or JPEG image.');
    setLogoError(null);
    logo.mutate(f);
  };

  const fontChoices = (fonts.data?.fonts ?? []).filter((f) => !draft.fonts.includes(f));

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-3">
        <Mark client={client} className="h-12 w-12 text-lg" />
        <div className="flex-1 min-w-48">
          <h1 className="text-xl font-semibold tracking-tight break-words">{client.name}</h1>
          <div className="flex flex-wrap items-center gap-2 text-dim text-[12px]">
            {client.archived_at && <Badge tone="warn">Archived</Badge>}
            {!canEdit && <Badge tone="info">View only</Badge>}
            <Link to={`/ai?client=${client.id}`} className="text-accent hover:underline inline-flex items-center gap-1"><Sparkles size={12} />Productions for this client</Link>
          </div>
        </div>
        {canEdit && (
          <Button busy={archive.isPending} onClick={() => archive.mutate()}>
            {client.archived_at ? <><ArchiveRestore size={14} />Unarchive</> : <><Archive size={14} />Archive</>}
          </Button>
        )}
        {client.role === 'owner' && <Button variant="danger" onClick={() => setDeleting(true)}><Trash2 size={14} />Delete…</Button>}
      </div>

      <Panel title="Brand" bodyClass="flex flex-col gap-4">
        <Field label="Name"><Input value={draft.name} onChange={(e) => set('name', e.target.value)} maxLength={80} disabled={!canEdit} /></Field>
        <Field label="Tone" hint="How should this client sound and feel? Plain words are fine.">
          <Textarea value={draft.tone} onChange={(e) => set('tone', e.target.value)} rows={3} maxLength={500} disabled={!canEdit} placeholder="e.g. Warm, a little playful, never pushy." />
        </Field>

        <fieldset className="flex flex-col gap-2 min-w-0">
          <legend className="text-[11px] font-medium uppercase tracking-wide text-faint mb-1">Colours</legend>
          {!draft.colors.length && <p className="text-faint text-[12px]">No colours yet. Films use the style's own palette.</p>}
          <ul className="flex flex-col gap-2">
            {draft.colors.map((c, i) => {
              const ok = HEX_COLOR.test(c);
              return (
                <li key={i} className="flex items-center gap-2">
                  <input type="color" value={ok ? c.toLowerCase() : '#000000'} disabled={!canEdit} aria-label={`Colour ${i + 1} picker`}
                    onChange={(e) => set('colors', draft.colors.map((x, j) => (j === i ? e.target.value : x)))}
                    className="h-8 w-10 shrink-0 cursor-pointer rounded-[var(--radius-sm)] border border-line-strong bg-canvas p-0.5 disabled:cursor-not-allowed" />
                  <Input value={c} disabled={!canEdit} aria-label={`Colour ${i + 1} hex`} aria-invalid={!ok} maxLength={7} spellCheck={false}
                    onChange={(e) => set('colors', draft.colors.map((x, j) => (j === i ? e.target.value : x)))}
                    className={cx('w-32 font-mono', !ok && 'border-bad')} />
                  {!ok && <span className="text-bad text-[12px]">Use #rrggbb</span>}
                  {canEdit && <IconButton label={`Remove colour ${i + 1}`} onClick={() => set('colors', draft.colors.filter((_, j) => j !== i))}><X size={14} /></IconButton>}
                </li>
              );
            })}
          </ul>
          {canEdit && draft.colors.length < MAX_COLORS && (
            <div><Button size="sm" onClick={() => set('colors', [...draft.colors, '#f2b33d'])}><Plus size={13} />Add colour</Button> <span className="text-faint text-[11px] ml-1">Up to {MAX_COLORS}. The first is the main one.</span></div>
          )}
        </fieldset>

        <fieldset className="flex flex-col gap-2 min-w-0">
          <legend className="text-[11px] font-medium uppercase tracking-wide text-faint mb-1">Fonts</legend>
          {!draft.fonts.length && <p className="text-faint text-[12px]">No fonts chosen. Films use the style's own fonts.</p>}
          <ul className="flex flex-wrap gap-1.5">
            {draft.fonts.map((f) => (
              <li key={f} className="inline-flex items-center gap-1 h-7 pl-2.5 pr-1 rounded-[var(--radius-sm)] border border-line-strong bg-raised">
                {f}
                {canEdit && <IconButton label={`Remove ${f}`} className="h-5 w-5" onClick={() => set('fonts', draft.fonts.filter((x) => x !== f))}><X size={12} /></IconButton>}
              </li>
            ))}
          </ul>
          {canEdit && draft.fonts.length < MAX_FONTS && (
            <Select aria-label="Add a font" value="" onChange={(e) => e.target.value && set('fonts', [...draft.fonts, e.target.value])} className="max-w-64" disabled={fonts.isLoading}>
              <option value="">{fonts.isLoading ? 'Loading fonts' : 'Add a font'}</option>
              {fontChoices.map((f) => <option key={f} value={f}>{f}</option>)}
            </Select>
          )}
          {fonts.isError && <ErrorNote error={fonts.error} />}
          <span className="text-[11px] text-faint">Up to {MAX_FONTS}. The first one is used for titles and captions.</span>
        </fieldset>

        <Field label="References" hint="Links or films this client likes the look of.">
          <Textarea value={draft.references} onChange={(e) => set('references', e.target.value)} rows={3} maxLength={2000} disabled={!canEdit} />
        </Field>
        <Field label="Notes" hint="Anything else the team should know.">
          <Textarea value={draft.notes} onChange={(e) => set('notes', e.target.value)} rows={3} maxLength={2000} disabled={!canEdit} />
        </Field>
      </Panel>

      <Panel title="What they have told us" bodyClass="grid gap-5 sm:grid-cols-2">
        <NoteList label="Liked" empty="Nothing yet. Tick “Remember this” when you approve something." items={draft.liked} onChange={(v) => set('liked', v)} readOnly={!canEdit} />
        <NoteList label="Rejected" empty="Nothing yet. Tick “Remember this” when you ask for changes." items={draft.disliked} onChange={(v) => set('disliked', v)} readOnly={!canEdit} />
      </Panel>

      {canEdit && (
        <div className="sticky bottom-0 -mx-1 px-1 py-2 bg-canvas/90 backdrop-blur flex flex-wrap items-center justify-end gap-2">
          {dirty && <span className="text-warn text-[12px] mr-auto">Unsaved changes</span>}
          <Button disabled={!dirty} onClick={() => setDraft(fieldsOf(client))}>Discard</Button>
          <Button variant="primary" busy={save.isPending} disabled={!dirty || !draft.name.trim() || badColor} onClick={() => save.mutate()}>Save changes</Button>
        </div>
      )}

      <Panel title="Logo" bodyClass="flex flex-wrap items-center gap-4">
        <span className="h-24 w-40 grid place-items-center overflow-hidden rounded-[var(--radius-sm)] border border-line bg-canvas">
          {client.has_logo ? <img src={clientLogoUrl(client)} alt={`${client.name} logo`} className="max-h-full max-w-full object-contain" /> : <span className="text-faint text-[12px]">No logo yet</span>}
        </span>
        <div className="flex-1 min-w-48 flex flex-col gap-2">
          <p className="text-dim text-[12px]">PNG or JPEG, up to 2 MB. It is kept with the client; placing it on the film comes with delivery profiles.</p>
          {canEdit && (
            <div>
              <Button busy={logo.isPending} onClick={() => logoInput.current?.click()}><Upload size={14} />{client.has_logo ? 'Replace logo' : 'Upload logo'}</Button>
              {client.has_logo && <Button className="ml-2" busy={removeLogo.isPending} onClick={() => removeLogo.mutate()}>Remove logo</Button>}
              <input ref={logoInput} type="file" accept="image/png,image/jpeg" className="hidden" aria-label="Logo file" onChange={(e) => onLogo(e.target.files?.[0])} />
            </div>
          )}
          {logoError && <ErrorNote error={new Error(logoError)} />}
        </div>
      </Panel>

      <Dialog open={deleting} onClose={() => setDeleting(false)} title="Delete client?"
        footer={<><Button onClick={() => setDeleting(false)}>Cancel</Button><Button variant="danger" busy={remove.isPending} onClick={() => remove.mutate()}>Delete client</Button></>}>
        <p><strong>{client.name}</strong> and its logo and saved feedback are removed for good. Productions made for this client keep going, but without a client. To hide it instead, archive it.</p>
      </Dialog>
    </div>
  );
}

/** An editable list of short notes (the client's liked / rejected memory). */
function NoteList({ label, empty, items, onChange, readOnly }: { label: string; empty: string; items: string[]; onChange: (v: string[]) => void; readOnly: boolean }) {
  const [text, setText] = useState('');
  const add = () => {
    const t = text.trim();
    if (!t || items.length >= MAX_NOTES) return;
    onChange([...items, t]);
    setText('');
  };
  return (
    <div className="flex flex-col gap-2 min-w-0">
      <h3 className="text-[11px] font-medium uppercase tracking-wide text-faint">{label}</h3>
      {!items.length ? <p className="text-faint text-[12px]">{empty}</p> : (
        <ul className="flex flex-col divide-y divide-line border border-line rounded-[var(--radius-sm)]">
          {items.map((n, i) => (
            <li key={i} className="flex items-start gap-2 px-2.5 py-1.5">
              <span className="flex-1 min-w-0 break-words">{n}</span>
              {!readOnly && <IconButton label={`Remove: ${n.slice(0, 40)}`} className="shrink-0" onClick={() => onChange(items.filter((_, j) => j !== i))}><X size={14} /></IconButton>}
            </li>
          ))}
        </ul>
      )}
      {!readOnly && (items.length < MAX_NOTES ? (
        <div className="flex gap-2">
          <Input value={text} onChange={(e) => setText(e.target.value)} maxLength={500} aria-label={`Add to ${label.toLowerCase()}`} placeholder="Add a note"
            onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); add(); } }} />
          <Button disabled={!text.trim()} onClick={add}>Add</Button>
        </div>
      ) : <p className="text-faint text-[11px]">Full ({MAX_NOTES}). Remove one to add another.</p>)}
    </div>
  );
}
