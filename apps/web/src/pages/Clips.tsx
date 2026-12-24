import { useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { ArrowLeft, Check, Clapperboard, Download, Link2, Pencil, RefreshCw, RotateCcw, Scissors, Trash2, Upload } from 'lucide-react';
import { CLIP_MAX_SEC, CLIP_MIN_SEC, DELIVERY_PROFILES } from '@cutroom/shared';
import { api, fileUrl, sendFile } from '../api';
import { ADD_TOOLS } from '../components/Claude';
import { useLeaveWarning } from '../hooks';
import { toast } from '../store';
import { CloudChoice } from './CloudChoice';
import { TopBar } from './Dashboard';
import { Badge, Button, cx, Dialog, Empty, ErrorNote, Field, fmtDur, Input, LoadFailed, Panel, Progress, Spinner } from '../ui';

// Clips: one long video in, its best moments out as captioned vertical reels (spec 2026-12-19 §2).

type RunStatus = 'waiting' | 'importing' | 'transcribing' | 'finding' | 'ready' | 'failed';
interface Run { id: string; project_id: string; name: string; source_url: string | null; status: RunStatus; method: 'claude' | 'rules' | null; note: string | null; error: string | null; created_at: string }
interface Clip {
  /** Its start, end or words changed after the reel was made. Missing from an older server. */
  reel_stale?: boolean;
  id: string; start_sec: number; end_sec: number; title: string; hook: string; show_hook: boolean; reason: string; score: number; status: 'proposed' | 'approved' | 'dismissed';
  export: { id: string; status: 'queued' | 'rendering' | 'succeeded' | 'failed' | 'cancelled'; error: string | null; size: number | null; progress: number | null } | null;
}
interface RunView { run: Run; asset: { id: string; name: string; status: string; duration: number } | null; clips: Clip[] }
interface Can { available: boolean; reason: string }

const BUSY: RunStatus[] = ['importing', 'transcribing', 'finding'];
const SAYS: Record<RunStatus, string> = {
  waiting: 'Waiting for the video', importing: 'Bringing the video in', transcribing: 'Listening to what is said', finding: 'Choosing the best moments', ready: 'Ready', failed: 'Stopped',
};
const tone = (s: RunStatus) => (s === 'ready' ? 'ok' : s === 'failed' ? 'bad' : s === 'waiting' ? 'warn' : 'accent') as 'ok' | 'bad' | 'warn' | 'accent';
const working = (c: Clip) => c.export?.status === 'queued' || c.export?.status === 'rendering';

/** Uploads the video into the run's project and starts finding clips. */
async function sendVideo(run: Run, file: File, onProgress: (f: number) => void): Promise<RunView> {
  const r = await sendFile(run.project_id, file, onProgress);
  const assetId = r.id ?? r.duplicateOf;
  if (!assetId) throw new Error(r.error ?? 'Upload failed');
  return api.post<RunView>(`/api/clips/${run.id}/find`, { assetId });
}

export function ClipsPage() {
  const nav = useNavigate();
  const qc = useQueryClient();
  const picker = useRef<HTMLInputElement>(null);
  const [url, setUrl] = useState('');
  const [rights, setRights] = useState(false);
  const [sent, setSent] = useState<number | null>(null);
  const list = useQuery({
    queryKey: ['clips'], queryFn: () => api.get<{ runs: (Run & { clips: number; reels: number })[]; can: Record<'youtube' | 'transcribe' | 'claude', Can> }>('/api/clips'),
    refetchInterval: (q) => (q.state.data?.runs.some((r) => BUSY.includes(r.status)) ? 4000 : false),
  });
  const start = useMutation({
    mutationFn: async (file: File | null) => {
      const v = await api.post<RunView>('/api/clips', { rights, ...(file ? { name: file.name.replace(/\.[^.]+$/, '').slice(0, 120) || 'Clips' } : { url: url.trim() }) });
      if (!file) return v;
      setSent(0);
      // The run exists already: if the upload breaks off, its page offers to continue.
      try { return await sendVideo(v.run, file, setSent); } catch (e) { toast('error', (e as Error).message); return v; }
    },
    onSuccess: (v) => { void qc.invalidateQueries({ queryKey: ['clips'] }); nav(`/clips/${v.run.id}`); },
    onError: (e) => toast('error', (e as Error).message),
    onSettled: () => { setSent(null); if (picker.current) picker.current.value = ''; },
  });
  useLeaveWarning(sent !== null);
  const can = list.data?.can;
  const blocked = can && !can.transcribe.available;

  return (
    <div className="h-full flex flex-col">
      <TopBar />
      <main className="flex-1 overflow-auto">
        <div className="max-w-4xl mx-auto px-4 sm:px-6 py-6 flex flex-col gap-5">
          <div>
            <h1 className="text-xl font-semibold tracking-tight">Clips</h1>
            <p className="text-dim">Bring in one long video. EDIT2 finds the moments that stand on their own and turns them into captioned vertical reels.</p>
          </div>
          <Panel title="New clips">
            {list.isError && !list.data ? <ErrorNote error={list.error} onRetry={() => void list.refetch()} /> : blocked ? (
              <p className="text-[13px]">Clips are chosen from what is said, so this needs speech to text, which this computer does not have yet. To add it, {ADD_TOOLS}, then reload this page. <span className="text-faint">{can.transcribe.reason}</span></p>
            ) : (
              <form className="flex flex-col gap-3" onSubmit={(e) => { e.preventDefault(); if (url.trim() && rights) start.mutate(null); }}>
                <Field label="Link to a video" hint={can && !can.youtube.available ? can.youtube.reason : 'A YouTube address, or a direct https link to a video file. Up to 3 hours long.'}>
                  <Input type="url" inputMode="url" value={url} onChange={(e) => setUrl(e.target.value)} maxLength={2000} placeholder="https://www.youtube.com/watch?v=…" disabled={start.isPending} />
                </Field>
                <label className="flex items-start gap-2 cursor-pointer text-[13px]">
                  <input type="checkbox" checked={rights} onChange={(e) => setRights(e.target.checked)} className="mt-0.5 accent-[var(--color-accent)]" />
                  <span>This is my video, or I have permission to use it.</span>
                </label>
                <div className="flex flex-wrap items-center gap-2">
                  <Button type="submit" variant="primary" busy={start.isPending && sent === null} disabled={!url.trim() || !rights || start.isPending}><Link2 size={15} />Find clips</Button>
                  <span className="text-faint text-[12px]">or</span>
                  <Button type="button" disabled={!rights || start.isPending} onClick={() => picker.current?.click()}><Upload size={15} />Upload a video</Button>
                  <input ref={picker} type="file" accept="video/*" className="hidden" aria-label="Video file" onChange={(e) => { const f = e.target.files?.[0]; if (f) start.mutate(f); }} />
                  {!rights && <span className="text-faint text-[12px]">Confirm the line above first.</span>}
                </div>
                {sent !== null && <div role="status" className="flex items-center gap-2 text-[12px] text-dim"><Progress value={sent} className="flex-1" />Uploading {Math.round(sent * 100)}%</div>}
                {can && !can.claude.available && <p className="text-warn text-[12px]">Claude is not connected, so simple rules will choose the moments. <Link to="/settings" className="underline underline-offset-2">Connect Claude</Link></p>}
              </form>
            )}
          </Panel>
          {list.isLoading ? <Spinner label="Loading clips" /> : !list.data?.runs.length ? (
            !list.isError && <Empty icon={<Scissors size={26} />} title="No clips yet">Paste a link or upload a video to make your first reels.</Empty>
          ) : (
            <ul aria-label="Videos" className="flex flex-col border border-line rounded-[var(--radius-md)] divide-y divide-line bg-panel">
              {list.data.runs.map((r) => (
                <li key={r.id}>
                  <Link to={`/clips/${r.id}`} className="flex items-center gap-3 px-3 py-2.5 hover:bg-hover">
                    <span className="flex-1 min-w-0"><span className="block truncate font-medium">{r.name}</span>
                      <span className="block text-[12px] text-faint">{new Date(r.created_at).toLocaleDateString()}{r.clips > 0 && ` · ${r.clips} clip${r.clips === 1 ? '' : 's'}`}{r.reels > 0 && ` · ${r.reels} reel${r.reels === 1 ? '' : 's'} made`}</span></span>
                    <Badge tone={tone(r.status)}>{SAYS[r.status]}</Badge>
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </div>
      </main>
    </div>
  );
}

export function ClipRunPage() {
  const id = useParams<{ id: string }>().id!;
  const nav = useNavigate();
  const qc = useQueryClient();
  const picker = useRef<HTMLInputElement>(null);
  const [sent, setSent] = useState<number | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [away, setAway] = useState(false);
  const [cloud, setCloud] = useState(false);
  const key = ['clip-run', id];
  const q = useQuery({
    queryKey: key, queryFn: () => api.get<RunView>(`/api/clips/${id}`),
    refetchInterval: (x) => (x.state.data && (BUSY.includes(x.state.data.run.status) || x.state.data.clips.some(working)) ? 2000 : false),
  });
  const act = useMutation({
    mutationFn: (fn: () => Promise<RunView>) => fn(),
    onSuccess: (v) => qc.setQueryData(key, v),
    // Making several reels can stop halfway: show the ones that did start.
    onError: (e) => { toast('error', (e as Error).message); void qc.invalidateQueries({ queryKey: key }); },
    onSettled: () => { setSent(null); if (picker.current) picker.current.value = ''; },
  });
  const open = useMutation({
    mutationFn: (c: Clip) => api.post<{ projectId: string }>(`/api/clips/${id}/clips/${c.id}/edit`),
    onSuccess: (r) => nav(`/p/${r.projectId}/timeline`),
    onError: (e) => toast('error', (e as Error).message),
  });
  useLeaveWarning(sent !== null);
  if (q.isLoading) return <div className="h-full grid place-items-center"><Spinner label="Loading clips" /></div>;
  if (!q.data) return <div className="h-full flex flex-col"><TopBar /><LoadFailed error={q.error} onRetry={() => void q.refetch()} back={<Link to="/clips" className="text-accent hover:underline">All clips</Link>} /></div>;
  const { run, asset, clips } = q.data;
  const url = (c: Clip) => `/api/clips/${id}/clips/${c.id}`;
  const patch = (c: Clip, body: object, done?: () => void) => act.mutate(() => api.patch<RunView>(url(c), body), { onSuccess: done });
  const make = (list: Clip[]) => act.mutate(async () => { let v!: RunView; for (const c of list) v = await api.post<RunView>(`${url(c)}/make`, { where: cloud ? 'cloud' : 'local' }); return v; });
  const shown = clips.filter((c) => c.status !== 'dismissed');
  const dismissed = clips.filter((c) => c.status === 'dismissed');
  const toMake = shown.filter((c) => c.status === 'approved' && !working(c) && (c.export?.status !== 'succeeded' || c.reel_stale));
  const edited = clips.find((c) => c.id === editing);

  return (
    <div className="h-full flex flex-col">
      <TopBar />
      <main className="flex-1 overflow-auto">
        <div className="max-w-6xl mx-auto px-4 sm:px-6 py-6 flex flex-col gap-4">
          <Link to="/clips" className="inline-flex items-center gap-1 text-dim hover:text-fg text-[13px] self-start"><ArrowLeft size={14} />All clips</Link>
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="text-xl font-semibold tracking-tight flex-1 min-w-48 break-words">{run.name}</h1>
            <Badge tone={tone(run.status)}>{SAYS[run.status]}</Badge>
            {toMake.length > 0 && <Button variant="primary" busy={act.isPending} onClick={() => make(toMake)}><Clapperboard size={15} />Make {toMake.length} approved reel{toMake.length === 1 ? '' : 's'}</Button>}
            {(run.status === 'ready' || run.status === 'failed') && (asset || run.source_url) && (
              <Button disabled={act.isPending} onClick={() => act.mutate(() => api.post<RunView>(`/api/clips/${id}/find`, {}))}><RefreshCw size={14} />{run.status === 'failed' ? 'Try again' : 'Find again'}</Button>
            )}
          </div>
          {run.status === 'failed' && <ErrorNote error={new Error(run.error ?? 'Finding clips stopped.')} />}
          {BUSY.includes(run.status) && <div role="status" className="border border-line rounded-[var(--radius-md)] bg-panel p-4"><Spinner label={`${SAYS[run.status]}…`} /><p className="text-faint text-[12px] mt-1">A long video takes a while. You can leave this page; the work goes on.</p></div>}
          {run.status === 'waiting' && (
            <div className="border border-line rounded-[var(--radius-md)] bg-panel p-4 flex flex-col gap-2 items-start">
              <p className="text-[13px]">The video has not arrived yet. Choose the same file to continue where the upload stopped.</p>
              <Button busy={act.isPending} onClick={() => picker.current?.click()}><Upload size={15} />Choose the video</Button>
              <input ref={picker} type="file" accept="video/*" className="hidden" aria-label="Video file" onChange={(e) => { const f = e.target.files?.[0]; if (f) { setSent(0); act.mutate(() => sendVideo(run, f, setSent)); } }} />
              {sent !== null && <div className="w-full flex items-center gap-2 text-[12px] text-dim"><Progress value={sent} className="flex-1" />Uploading {Math.round(sent * 100)}%</div>}
            </div>
          )}
          {run.note && run.status === 'ready' && <p className={cx('text-[12px]', run.method === 'rules' ? 'text-warn' : 'text-dim')}>{run.note}</p>}

          {asset && shown.length > 0 && <CloudChoice value={cloud} onChange={setCloud} />}
          {asset && shown.length > 0 && (
            <ul aria-label="Clips" className="grid grid-cols-1 md:grid-cols-2 gap-3">
              {shown.map((c) => <ClipCard key={c.id} clip={c} assetId={asset.id} busy={act.isPending || open.isPending} onPatch={(b) => patch(c, b)} onMake={() => make([c])} onEdit={() => setEditing(c.id)} onOpen={() => open.mutate(c)} />)}
            </ul>
          )}
          {run.status === 'ready' && !shown.length && <p className="text-dim text-[13px]">Every clip was dismissed. Bring one back below, or find again.</p>}
          {dismissed.length > 0 && (
            <div>
              <button aria-expanded={away} onClick={() => setAway(!away)} className="text-dim hover:text-fg text-[12px] underline underline-offset-2">{away ? 'Hide' : 'Show'} {dismissed.length} dismissed</button>
              {away && <ul aria-label="Dismissed clips" className="mt-2 flex flex-col divide-y divide-line border border-line rounded-[var(--radius-sm)]">{dismissed.map((c) => (
                <li key={c.id} className="flex items-center gap-2 px-3 py-2 text-[13px]"><span className="flex-1 min-w-0 truncate">{c.title}</span><span className="text-faint text-[12px]">{fmtDur(c.start_sec)}</span>
                  <Button size="sm" aria-label={`Bring back ${c.title}`} disabled={act.isPending} onClick={() => patch(c, { status: 'proposed' })}><RotateCcw size={13} />Bring back</Button></li>
              ))}</ul>}
            </div>
          )}
        </div>
      </main>
      <Dialog open={!!edited} onClose={() => setEditing(null)} title="Change this clip">
        {edited && asset && <EditClip key={edited.id} clip={edited} asset={asset} busy={act.isPending} onSave={(b) => patch(edited, b, () => setEditing(null))} />}
      </Dialog>
    </div>
  );
}

function ClipCard({ clip: c, assetId, busy, onPatch, onMake, onEdit, onOpen }: {
  clip: Clip; assetId: string; busy: boolean; onPatch: (b: object) => void; onMake: () => void; onEdit: () => void; onOpen: () => void;
}) {
  const made = c.export?.status === 'succeeded', making = working(c), ok = c.status === 'approved';
  return (
    <li className={cx('border rounded-[var(--radius-md)] bg-panel overflow-hidden flex flex-col', ok ? 'border-ok/50' : 'border-line')}>
      {made ? <video key={c.export!.id} controls playsInline preload="metadata" src={`/api/exports/${c.export!.id}/file`} aria-label={`Reel: ${c.title}`} className="w-full max-h-[480px] bg-black object-contain" />
        : <video key={`${c.start_sec}-${c.end_sec}`} controls playsInline preload="metadata" src={`${fileUrl(assetId, 'preview')}#t=${c.start_sec},${c.end_sec}`} aria-label={`Preview: ${c.title}`} className="w-full aspect-video bg-black" />}
      <div className="p-3 flex flex-col gap-2 flex-1">
        <div className="flex items-start gap-2">
          <h2 className="font-medium flex-1 min-w-0 break-words">{c.title}</h2>
          {made && (c.reel_stale ? <Badge tone="warn">Older reel</Badge> : <Badge tone="ok">Reel made</Badge>)}
          <span className="tc text-[12px] text-dim whitespace-nowrap" title="How strongly this moment was rated, out of 100">{c.score}/100</span>
        </div>
        <p className="text-[12px] text-faint">{fmtDur(c.start_sec)} to {fmtDur(c.end_sec)} · {Math.round(c.end_sec - c.start_sec)} s before pauses are cut</p>
        {c.show_hook && c.hook && <p className="text-[13px]">On screen first: “{c.hook}”</p>}
        {c.reason && <p className="text-[13px] text-dim">{c.reason}</p>}
        {made && c.reel_stale && <p className="text-warn text-[12px]">Changed since this reel was made. Press Make again to bring it up to date.</p>}
        {making && <div role="status" className="flex items-center gap-2 text-[12px] text-dim"><Progress value={c.export!.progress ?? 0} className="flex-1" />Making the reel</div>}
        {c.export?.status === 'failed' && <ErrorNote error={new Error(c.export.error ?? 'The reel could not be made.')} />}
        <div className="flex flex-wrap gap-1.5 mt-auto pt-1">
          {made && <a href={`/api/exports/${c.export!.id}/file?download=1`} className="inline-flex items-center gap-1.5 h-7 px-2.5 text-[12px] font-medium rounded-[var(--radius-md)] bg-accent text-accent-fg hover:brightness-110"><Download size={13} />Download</a>}
          {!ok && <Button size="sm" disabled={busy} aria-label={`Approve ${c.title}`} onClick={() => onPatch({ status: 'approved' })}><Check size={13} />Approve</Button>}
          <Button size="sm" variant={ok && (!made || c.reel_stale) ? 'primary' : undefined} disabled={busy || making} aria-label={`${made ? 'Make again' : 'Make reel'}: ${c.title}`} onClick={onMake}><Clapperboard size={13} />{made ? 'Make again' : 'Make reel'}</Button>
          <Button size="sm" disabled={busy || making} aria-label={`Change ${c.title}`} onClick={onEdit}><Pencil size={13} />Change</Button>
          <Button size="sm" disabled={busy} title="Puts this clip on the project's timeline. What is there now stays in its history." onClick={onOpen}>Open in editor</Button>
          <Button size="sm" variant="ghost" disabled={busy || making} aria-label={`Dismiss ${c.title}`} onClick={() => onPatch({ status: 'dismissed' })}><Trash2 size={13} />Dismiss</Button>
        </div>
      </div>
    </li>
  );
}

function EditClip({ clip, asset, busy, onSave }: { clip: Clip; asset: { id: string; duration: number }; busy: boolean; onSave: (b: object) => void }) {
  const video = useRef<HTMLVideoElement>(null);
  const [v, setV] = useState({ title: clip.title, hook: clip.hook, showHook: clip.show_hook, start: String(clip.start_sec), end: String(clip.end_sec) });
  const start = Number(v.start), end = Number(v.end), sec = end - start;
  const max = DELIVERY_PROFILES.reels.maxSec;
  const wrong = !v.start || !v.end || !Number.isFinite(sec) ? 'Give a start and an end, in seconds.' : start < 0 || end > asset.duration + 0.05 ? `The video runs from 0 to ${asset.duration.toFixed(1)} s.`
    : sec < 3 || sec > max ? `A clip is between 3 and ${max} seconds long.` : null;
  const here = (k: 'start' | 'end') => setV({ ...v, [k]: (video.current?.currentTime ?? 0).toFixed(2) });
  return (
    <form className="flex flex-col gap-3" onSubmit={(e) => { e.preventDefault(); if (!wrong && v.title.trim()) onSave({ title: v.title.trim(), hook: v.hook.trim(), showHook: v.showHook, startSec: start, endSec: end }); }}>
      <video ref={video} controls playsInline preload="metadata" src={`${fileUrl(asset.id, 'preview')}#t=${clip.start_sec}`} aria-label="The whole video" className="w-full aspect-video bg-black" />
      <div className="grid grid-cols-2 gap-3">
        {(['start', 'end'] as const).map((k) => (
          <div key={k} className="flex flex-col gap-1.5">
            <Field label={k === 'start' ? 'Start (seconds)' : 'End (seconds)'}><Input type="number" step="0.01" min={0} max={asset.duration} value={v[k]} onChange={(e) => setV({ ...v, [k]: e.target.value })} /></Field>
            <Button type="button" size="sm" onClick={() => here(k)}>{k === 'start' ? 'Start' : 'End'} where the video is now</Button>
          </div>
        ))}
      </div>
      <p className={cx('text-[12px]', wrong ? 'text-bad' : 'text-faint')} role={wrong ? 'alert' : undefined}>{wrong ?? `${sec.toFixed(1)} s. ${sec < CLIP_MIN_SEC || sec > CLIP_MAX_SEC ? `Most reels do best between ${CLIP_MIN_SEC} and ${CLIP_MAX_SEC} s.` : 'Pauses and filler words are cut from this.'}`}</p>
      <Field label="Title"><Input value={v.title} onChange={(e) => setV({ ...v, title: e.target.value })} maxLength={80} /></Field>
      <Field label="Words on screen at the start"><Input value={v.hook} onChange={(e) => setV({ ...v, hook: e.target.value })} maxLength={80} disabled={!v.showHook} /></Field>
      <label className="flex items-center gap-2 cursor-pointer text-[13px]"><input type="checkbox" checked={v.showHook} onChange={(e) => setV({ ...v, showHook: e.target.checked })} className="accent-[var(--color-accent)]" />Show these words for the first seconds</label>
      <div className="flex justify-end"><Button type="submit" variant="primary" busy={busy} disabled={!!wrong || !v.title.trim()}>Save</Button></div>
    </form>
  );
}
