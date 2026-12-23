import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { addClip, makeClip, removeClip, secondsToFrames, formatTimecode } from '@cutroom/shared';
import { Plus, Sparkles, Trash2 } from 'lucide-react';
import { api, fileUrl, type Suggestion } from '../../api';
import { serverEdit, useAssets, useProjectId, useTimeline } from '../../hooks';
import { toast, useEditor } from '../../store';
import { Badge, Button, cx, Empty, Field, IconButton, Input, Panel, Select, Spinner } from '../../ui';
import { fmtDur } from '../../ui';
import { Player, useAssetMap } from '../../components/Player';
import { StageHeader } from '../Workspace';

/** On its own, so that playing redraws only this text and not the whole page. */
function PlayheadTime({ fps }: { fps: number }) {
  return <>{formatTimecode(useEditor((s) => s.frame), fps)}</>;
}

export default function Broll() {
  const projectId = useProjectId();
  const assets = useAssets(projectId);
  const map = useAssetMap(assets.data?.assets);
  const tl = useTimeline(projectId);

  const apply = useEditor((s) => s.apply);
  const pool = (assets.data?.assets ?? []).filter((a) => (a.kind === 'video' || a.kind === 'image') && a.status === 'ready' && a.role !== 'aroll');
  const sugg = useQuery({ queryKey: ['suggestions', projectId, 'broll'], queryFn: () => api.get<Suggestion[]>(`/api/projects/${projectId}/suggestions?kind=broll`) });
  const [busy, setBusy] = useState<string | null>(null);
  const [manual, setManual] = useState({ assetId: '', seconds: 3 });
  const track = tl?.tracks.find((t) => t.kind === 'broll');

  const run = async (what: string, fn: () => Promise<void>) => {
    setBusy(what);
    try { await fn(); } catch (e) { toast('error', (e as Error).message); } finally { setBusy(null); }
  };
  const set = (s: Suggestion, body: object) => run(s.id, async () => { await api.patch(`/api/suggestions/${s.id}`, body); await sugg.refetch(); });
  const insertManual = () => {
    if (!tl || !track) return;
    const a = map.get(manual.assetId || pool[0]?.id || '');
    if (!a) return;
    const want = a.kind === 'image' ? manual.seconds : Math.min(manual.seconds, a.metadata.duration ?? manual.seconds);
    const { frame } = useEditor.getState();
    const ok = apply((t) => addClip(t, track.id, makeClip({ type: 'media', assetId: a.id, start: frame, duration: secondsToFrames(want, t.fps), volume: 0, label: a.name, fadeIn: 6, fadeOut: 6 })));
    if (ok) toast('ok', `Inserted ${a.name} at ${formatTimecode(frame, tl.fps)}`);
  };

  return (
    <>
      <StageHeader title="B-roll" description="Matches what is said on the timeline against your B-roll's names, descriptions and tags (and AI shot descriptions when configured). Each suggestion says why. Only your own footage is used.">
        <Button onClick={() => void run('propose', async () => { const r = await api.post<{ count: number; method: string }>(`/api/projects/${projectId}/broll/propose`); toast('ok', `${r.count} placements suggested (${r.method})`); await sugg.refetch(); })} busy={busy === 'propose'}>
          <Sparkles size={14} />Suggest placements
        </Button>
        <Button variant="primary" busy={busy === 'apply'} disabled={!sugg.data?.some((s) => s.status === 'accepted')}
          onClick={() => void run('apply', async () => { const r = await serverEdit(projectId, () => api.post<{ placed: number; skipped: number }>(`/api/projects/${projectId}/broll/apply`)); toast('ok', `Placed ${r.placed} clip(s)${r.skipped ? `, ${r.skipped} skipped (overlap)` : ''}`); await sugg.refetch(); })}>
          Insert accepted
        </Button>
      </StageHeader>
      <div className="px-4 sm:px-6 pb-8 grid gap-4 xl:grid-cols-[minmax(0,1fr)_400px]">
        <div className="flex flex-col gap-4 min-w-0">
          {tl && <Panel title="Preview"><Player tl={tl} assets={map} compact /></Panel>}
          <Panel title="Suggestions" bodyClass="p-0">
            {sugg.isLoading ? <div className="p-3"><Spinner /></div> : !sugg.data?.length ? (
              <div className="p-3"><Empty title="No suggestions yet">Mark footage as B-roll in Media import, describe it (or enable a vision provider), create a rough cut with a transcript, then choose Suggest placements.</Empty></div>
            ) : (
              <ul className="divide-y divide-line">
                {sugg.data.map((s) => {
                  const a = map.get(s.payload.assetId);
                  return (
                    <li key={s.id} className={cx('flex gap-3 p-3', s.status === 'rejected' && 'opacity-50')}>
                      <div className="w-28 aspect-video bg-canvas rounded overflow-hidden shrink-0">{a && <img src={a.kind === 'image' ? fileUrl(a.id) : fileUrl(a.id, 'thumb')} alt="" className="w-full h-full object-cover" />}</div>
                      <div className="flex-1 min-w-0 flex flex-col gap-1">
                        <div className="flex items-center gap-2"><span className="tc text-[12px] text-dim">{fmtDur(s.payload.start)}</span><span className="truncate">{s.payload.text ? `“${s.payload.text}”` : 'Long shot'}</span></div>
                        <div className="text-[12px] text-dim">{s.reason} <span className="text-faint">· {s.method}</span></div>
                        <div className="flex flex-wrap items-center gap-2 mt-1">
                          <Select value={s.payload.assetId} onChange={(e) => void set(s, { assetId: e.target.value })} className="h-7 w-48" aria-label="Clip for this moment">
                            {(s.payload.candidates as { assetId: string; matched: string[] }[]).map((c) => <option key={c.assetId} value={c.assetId}>{map.get(c.assetId)?.name ?? c.assetId}{c.matched.length ? ` (${c.matched.join(', ')})` : ''}</option>)}
                            {pool.filter((p) => !(s.payload.candidates as { assetId: string }[]).some((c) => c.assetId === p.id)).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                          </Select>
                          {s.status === 'applied' ? <Badge tone="ok">On timeline</Badge> : (
                            <>
                              <Button size="sm" variant={s.status === 'accepted' ? 'primary' : 'default'} onClick={() => void set(s, { status: s.status === 'accepted' ? 'pending' : 'accepted' })}>{s.status === 'accepted' ? 'Accepted' : 'Accept'}</Button>
                              <Button size="sm" variant="ghost" onClick={() => void set(s, { status: 'rejected' })}>Reject</Button>
                            </>
                          )}
                        </div>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </Panel>
        </div>
        <div className="flex flex-col gap-4">
          <Panel title="Insert manually">
            {!pool.length ? <p className="text-dim">No B-roll in the library yet.</p> : (
              <div className="flex flex-col gap-3">
                <Field label="Clip"><Select value={manual.assetId || pool[0]!.id} onChange={(e) => setManual({ ...manual, assetId: e.target.value })}>{pool.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</Select></Field>
                <Field label="Length (s)"><Input type="number" min={0.5} max={60} step={0.5} value={manual.seconds} onChange={(e) => setManual({ ...manual, seconds: Number(e.target.value) || 1 })} /></Field>
                <Button onClick={insertManual}><Plus size={14} />Insert at playhead {tl && <PlayheadTime fps={tl.fps} />}</Button>
              </div>
            )}
          </Panel>
          <Panel title="On the B-roll track" bodyClass="p-0">
            {!track?.clips.length ? <p className="p-3 text-dim">Nothing placed yet.</p> : (
              <ul className="divide-y divide-line">
                {track.clips.map((c) => (
                  <li key={c.id} className="flex items-center gap-2 px-3 py-1.5">
                    <button className="tc text-[12px] text-dim hover:text-fg" onClick={() => useEditor.getState().setFrame(c.start)}>{formatTimecode(c.start, tl!.fps)}</button>
                    <span className="flex-1 truncate">{c.label || map.get(c.assetId ?? '')?.name}</span>
                    {c.origin !== 'manual' && <Badge>suggested</Badge>}
                    <IconButton label="Remove from timeline" onClick={() => apply((t) => removeClip(t, c.id))}><Trash2 size={13} /></IconButton>
                  </li>
                ))}
              </ul>
            )}
          </Panel>
        </div>
      </div>
    </>
  );
}
