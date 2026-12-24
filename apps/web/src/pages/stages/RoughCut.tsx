import { useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Scissors } from 'lucide-react';
import { api, type Suggestion } from '../../api';
import { serverEdit, useAssets, useProjectId, useTimeline } from '../../hooks';
import { toast } from '../../store';
import { Badge, Button, cx, Empty, Field, Input, Panel, Select, Spinner } from '../../ui';
import { fmtDur } from '../../ui';
import { Player, useAssetMap } from '../../components/Player';
import { StageHeader } from '../Workspace';
import { VersionHistory } from './Brief';

/** Seconds the accepted cuts take between two times, counting where they overlap once. */
function secondsCut(cuts: Suggestion[], from: number, to: number): number {
  let at = from, lost = 0;
  for (const { payload: c } of cuts.filter((x) => x.status === 'accepted').sort((a, b) => a.payload.start - b.payload.start)) {
    const end = Math.min(c.end, to);
    lost += Math.max(0, end - Math.max(c.start, at));
    at = Math.max(at, end);
  }
  return lost;
}

interface SpokenWord { text: string; start: number; end: number }

/** The footage as text: pick words and cut them, like deleting from a document. What the accepted cuts remove is struck through. */
function TranscriptCuts({ projectId, videoId, cuts, onChanged }: { projectId: string; videoId: string; cuts: Suggestion[]; onChanged: () => Promise<unknown> }) {
  const said = useQuery({ queryKey: ['roughcut-words', projectId, videoId], enabled: !!videoId, queryFn: () => api.get<{ words: SpokenWord[] }>(`/api/projects/${projectId}/roughcut/words?videoAssetId=${videoId}`) });
  const [sel, setSel] = useState<[number, number] | null>(null); // the first word picked and the last
  const [busy, setBusy] = useState(false);
  useEffect(() => setSel(null), [videoId]);
  const words = said.data?.words ?? [];
  if (said.isError) return <Panel title="Edit by transcript"><p className="text-bad">{(said.error as Error).message}</p></Panel>;
  if (!words.length) return <Panel title="Edit by transcript">{said.isLoading ? <Spinner /> : <p className="text-dim">Cutting by words needs a transcript. Transcribe this footage (or its synced clean audio) in Media analysis.</p>}</Panel>;
  const [from, to] = sel ? [Math.min(...sel), Math.max(...sel)] : [-1, -1];
  const on = cuts.filter((c) => c.status === 'accepted');
  const cutBy = (w: SpokenWord) => on.filter((c) => c.payload.start < w.end && c.payload.end > w.start);
  // Gone when the cuts take most of it: a pause trimmed inside a line that is only timed as a whole leaves the line in.
  const isGone = (w: SpokenWord) => secondsCut(on, w.start, w.end) >= 0.8 * (w.end - w.start);
  const picked = sel ? words.slice(from, to + 1) : [];
  const taking = [...new Set(picked.filter(isGone).flatMap(cutBy))], byHand = taking.filter((c) => c.payload.kind === 'words');
  const undo = byHand.length ? byHand : taking; // the person's own cut goes first; the pauses inside it stay trimmed
  const run = async (work: () => Promise<unknown>) => {
    setBusy(true);
    try { await work(); setSel(null); } catch (e) { toast('error', (e as Error).message); } finally { await onChanged(); setBusy(false); }
  };
  return (
    <Panel title="Edit by transcript" actions={<>
      <Button size="sm" busy={busy} disabled={!picked.some((w) => !isGone(w))} onClick={() => void run(() => api.post(`/api/projects/${projectId}/roughcut/cut`, { videoAssetId: videoId, start: words[from]!.start, end: words[to]!.end }))}><Scissors size={13} />Cut words</Button>
      <Button size="sm" variant="ghost" disabled={busy || !undo.length} onClick={() => void run(() => Promise.all(undo.map((c) => api.patch(`/api/suggestions/${c.id}`, { status: 'rejected' }))))}>Put back</Button>
    </>}>
      <p className="text-dim text-[12px] mb-2">Click a word, then another to pick everything between them. Nothing changes in the sequence until you build the rough cut.</p>
      <div className="max-h-72 overflow-auto leading-7" role="group" aria-label="Words in the footage">
        {words.map((w, i) => {
          const gone = isGone(w), inside = i >= from && i <= to;
          return (
            <button key={i} aria-pressed={inside} aria-label={`${w.text.trim()}${gone ? ', cut' : ''}`} title={fmtDur(w.start)}
              onClick={() => setSel(sel && sel[0] === sel[1] && sel[0] !== i ? [sel[0], i] : [i, i])}
              className={cx('px-[3px] text-left rounded-[3px] hover:bg-hover', gone && 'line-through text-faint', inside && 'bg-accent/25')}>{w.text.trim()}</button>
          );
        })}
      </div>
    </Panel>
  );
}

export default function RoughCut() {
  const projectId = useProjectId();
  const qc = useQueryClient();
  const assets = useAssets(projectId);
  const map = useAssetMap(assets.data?.assets);
  const tl = useTimeline(projectId);
  const videos = (assets.data?.assets ?? []).filter((a) => a.kind === 'video' && a.status === 'ready');
  const [videoId, setVideoId] = useState('');
  useEffect(() => { if (!videoId && videos[0]) setVideoId((videos.find((v) => v.role === 'aroll') ?? videos[0]).id); }, [videos, videoId]);
  const [opts, setOpts] = useState<{ minSilence: number; padding: number; noiseDb: number | null; removeFillers: boolean; maxHold: number }>({ minSilence: 0.7, padding: 0.15, noiseDb: null, removeFillers: true, maxHold: 0.6 });
  const [busy, setBusy] = useState<'propose' | 'apply' | null>(null);
  const sugg = useQuery({ queryKey: ['suggestions', projectId, 'cut'], queryFn: () => api.get<Suggestion[]>(`/api/projects/${projectId}/suggestions?kind=cut`) });
  const list = (sugg.data ?? []).filter((s) => s.payload.videoAssetId === videoId);
  const video = map.get(videoId);
  const dur = video?.metadata.duration ?? 0;
  const removed = secondsCut(list, 0, dur);

  const propose = async () => {
    setBusy('propose');
    try {
      const r = await api.post<{ count: number; usedCleanAudio: boolean }>(`/api/projects/${projectId}/roughcut/propose`, { videoAssetId: videoId, ...opts });
      toast('ok', `${r.count} cut suggestions${r.usedCleanAudio ? ' (analysed on synced clean audio)' : ''}`);
      void sugg.refetch();
    } catch (e) {
      toast('error', (e as Error).message);
      void qc.invalidateQueries({ queryKey: ['jobs', projectId] });
    } finally { setBusy(null); }
  };
  const toggle = async (s: Suggestion) => {
    await api.patch(`/api/suggestions/${s.id}`, { status: s.status === 'accepted' ? 'rejected' : 'accepted' }).catch((e) => toast('error', e.message));
    void sugg.refetch();
  };
  const apply = async () => {
    setBusy('apply');
    try {
      const r = await serverEdit(projectId, () => api.post<{ segments: number; cleanAudio: boolean }>(`/api/projects/${projectId}/roughcut/apply`, { videoAssetId: videoId }));
      toast('ok', `Rough cut built: ${r.segments} segments${r.cleanAudio ? ', dialogue from clean audio' : ''}. The previous timeline was saved as a version.`);
      void qc.invalidateQueries({ queryKey: ['versions', projectId] });
    } catch (e) { toast('error', (e as Error).message); } finally { setBusy(null); }
  };

  return (
    <>
      <StageHeader title="Rough cut" description="Proposes cuts for long pauses, dead air and filler words (when a word-timed transcript exists). Review each one, or cut words yourself in the transcript, then build the sequence. It replaces the main video and dialogue tracks only.">
        <Button onClick={() => void propose()} busy={busy === 'propose'} disabled={!videoId}><Scissors size={14} />Suggest cuts</Button>
        <Button variant="primary" onClick={() => void apply()} busy={busy === 'apply'} disabled={!videoId}>Build rough cut</Button>
      </StageHeader>
      <div className="px-4 sm:px-6 pb-8 grid gap-4 xl:grid-cols-[minmax(0,1fr)_420px]">
        <div className="flex flex-col gap-4 min-w-0">
          <Panel title="Settings">
            <div className="grid gap-3 sm:grid-cols-6 items-end">
              <Field label="Footage" className="sm:col-span-2"><Select value={videoId} onChange={(e) => setVideoId(e.target.value)}>{videos.map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}</Select></Field>
              <Field label="Cut pauses over (s)"><Input type="number" step={0.1} min={0.2} max={10} value={opts.minSilence} onChange={(e) => setOpts({ ...opts, minSilence: Number(e.target.value) })} /></Field>
              <Field label="Keep padding (s)"><Input type="number" step={0.05} min={0} max={2} value={opts.padding} onChange={(e) => setOpts({ ...opts, padding: Number(e.target.value) })} /></Field>
              <Field label="Silence level"><Select value={opts.noiseDb ?? ''} onChange={(e) => setOpts({ ...opts, noiseDb: e.target.value === '' ? null : Number(e.target.value) })}><option value="">Auto</option>{[-25, -30, -35, -40, -45, -50].map((n) => <option key={n} value={n}>{n} dB</option>)}</Select></Field>
              <Field label="Pacing"><Select value={opts.maxHold} onChange={(e) => setOpts({ ...opts, maxHold: Number(e.target.value) })}>{([['Off', 0], ['Subtle', 0.4], ['Natural', 0.6], ['Relaxed', 0.9]] as const).map(([l, v]) => <option key={l} value={v}>{l}</option>)}</Select></Field>
              <label className="flex items-center gap-2 sm:col-span-6"><input type="checkbox" checked={opts.removeFillers} onChange={(e) => setOpts({ ...opts, removeFillers: e.target.checked })} />Remove filler words (um, uh…) when the transcript has word timing</label>
            </div>
          </Panel>
          {dur > 0 && list.length > 0 && (
            <Panel title="Source overview" actions={<span className="text-[12px] text-dim">{fmtDur(dur)} → {fmtDur(dur - removed)} ({Math.round((removed / dur) * 100)}% removed)</span>}>
              <div className="relative h-6 bg-t-video/60 rounded-[3px] overflow-hidden" aria-label="Kept and removed regions">
                {list.map((s) => (
                  <button key={s.id} title={s.reason} onClick={() => void toggle(s)} className={cx('absolute top-0 bottom-0', s.status === 'accepted' ? 'bg-bad/80' : 'bg-bad/20 outline outline-1 outline-bad/40')}
                    style={{ left: `${(s.payload.start / dur) * 100}%`, width: `${Math.max(0.3, ((s.payload.end - s.payload.start) / dur) * 100)}%` }} aria-label={s.reason} />
                ))}
              </div>
              <div className="flex gap-3 mt-1.5 text-[11px] text-faint"><span><span className="inline-block w-2 h-2 bg-t-video mr-1" />kept</span><span><span className="inline-block w-2 h-2 bg-bad/80 mr-1" />cut</span><span><span className="inline-block w-2 h-2 bg-bad/20 mr-1" />rejected suggestion</span></div>
            </Panel>
          )}
          {videoId && <TranscriptCuts projectId={projectId} videoId={videoId} cuts={list} onChanged={() => sugg.refetch()} />}
          {tl && <Panel title="Current sequence"><Player tl={tl} assets={map} compact /></Panel>}
        </div>
        <div className="flex flex-col gap-4">
          <Panel title={`Suggestions${list.length ? ` (${list.filter((s) => s.status === 'accepted').length}/${list.length} accepted)` : ''}`} bodyClass="p-0"
            actions={list.length > 0 && <><Button size="sm" variant="ghost" onClick={() => void Promise.all(list.map((s) => api.patch(`/api/suggestions/${s.id}`, { status: 'accepted' }))).catch((e) => toast('error', e.message)).then(() => sugg.refetch())} aria-label={`Accept all: ${list.length}`}>All</Button>
              <Button size="sm" variant="ghost" onClick={() => void Promise.all(list.map((s) => api.patch(`/api/suggestions/${s.id}`, { status: 'rejected' }))).catch((e) => toast('error', e.message)).then(() => sugg.refetch())} aria-label={`Accept none of ${list.length}`}>None</Button></>}>
            {sugg.isLoading ? <div className="p-3"><Spinner /></div> : !list.length ? <div className="p-3"><Empty title="No suggestions yet">Run media analysis on this footage (and sync clean audio if you have it), then choose Suggest cuts.</Empty></div> : (
              <ul className="divide-y divide-line max-h-[60vh] overflow-auto">
                {list.map((s) => (
                  <li key={s.id} className="flex items-start gap-2 px-3 py-2">
                    <input type="checkbox" className="mt-1" checked={s.status === 'accepted'} onChange={() => void toggle(s)} aria-label={`Accept: ${s.reason}`} />
                    <div className="flex-1 min-w-0">
                      <div>{s.reason}</div>
                      <div className="text-[11px] text-faint tc">{fmtDur(s.payload.start)} – {fmtDur(s.payload.end)} · {s.method}</div>
                    </div>
                    <Badge tone={s.payload.kind === 'filler' ? 'info' : 'neutral'}>{s.payload.kind}</Badge>
                  </li>
                ))}
              </ul>
            )}
          </Panel>
          <VersionHistory projectId={projectId} />
        </div>
      </div>
    </>
  );
}
