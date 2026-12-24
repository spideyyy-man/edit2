import { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Search } from 'lucide-react';
import { Link } from 'react-router-dom';
import { api, fileUrl, type AssetDetail } from '../../api';
import { useAssets, useJobs, useProjectId, useProviders } from '../../hooks';
import { toast } from '../../store';
import { Badge, Button, cx, Empty, ErrorNote, Field, Input, Panel, Select, SourceBadge, Spinner, Textarea } from '../../ui';
import { fmtDur } from '../../ui';
import { StageHeader } from '../Workspace';

function TranscriptPanel({ detail, projectId }: { detail: AssetDetail; projectId: string }) {
  const qc = useQueryClient();
  const providers = useProviders();
  const assets = useAssets(projectId);
  const jobs = useJobs(projectId);
  const subs = (assets.data?.assets ?? []).filter((a) => a.kind === 'subtitle');
  const [subId, setSubId] = useState('');
  const [editing, setEditing] = useState<number | null>(null);
  const [text, setText] = useState('');
  const running = (jobs.data ?? []).find((j) => j.type === 'transcribe' && j.asset_id === detail.id && (j.status === 'queued' || j.status === 'running'));
  const lastFail = (jobs.data ?? []).find((j) => j.type === 'transcribe' && j.asset_id === detail.id);
  const refresh = () => qc.invalidateQueries({ queryKey: ['asset', detail.id] });
  const t = detail.transcript;
  const tp = providers.data?.transcription;
  return (
    <Panel title="Transcript" actions={t && <SourceBadge source={t.source} provider={t.provider} />}>
      <div className="flex flex-wrap items-end gap-2 mb-3">
        <Button disabled={!tp?.available || !!running} busy={!!running} title={tp?.reason}
          onClick={() => void api.post(`/api/assets/${detail.id}/transcribe`).then(() => qc.invalidateQueries({ queryKey: ['jobs', projectId] })).catch((e) => toast('error', e.message))}>
          {t ? 'Re-transcribe' : 'Transcribe'}
        </Button>
        {subs.length > 0 && (
          <>
            <Select value={subId} onChange={(e) => setSubId(e.target.value)} className="w-48" aria-label="Subtitle file"><option value="">Use subtitle file…</option>{subs.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</Select>
            <Button disabled={!subId} onClick={() => void api.put(`/api/assets/${detail.id}/transcript`, { subtitleAssetId: subId }).then(() => { toast('ok', 'Transcript imported'); void refresh(); }).catch((e) => toast('error', e.message))}>Import</Button>
          </>
        )}
      </div>
      {!tp?.available && <p className="text-[12px] text-warn mb-3">{tp?.reason} <Link to="/settings" className="text-accent hover:underline">Open Settings</Link></p>}
      {lastFail?.status === 'failed' && !t && <ErrorNote error={new Error(lastFail.error ?? 'Transcription failed')} />}
      {!t ? <p className="text-dim">No transcript yet. Captions and transcript-based editing need one.</p> : (
        <ol className="flex flex-col gap-1 max-h-96 overflow-auto">
          {t.segments.map((s, i) => (
            <li key={i} className="grid grid-cols-[64px_1fr] gap-2 items-start">
              <span className="tc text-[11px] text-faint pt-1">{fmtDur(s.start)}</span>
              {editing === i ? (
                <form onSubmit={(e) => { e.preventDefault(); void api.patch(`/api/assets/${detail.id}/transcript`, { index: i, text }).then(() => { setEditing(null); void refresh(); }).catch((er) => toast('error', er.message)); }} className="flex gap-2">
                  <Textarea value={text} onChange={(e) => setText(e.target.value)} rows={2} autoFocus aria-label="Segment text" /><Button type="submit" size="sm">Save</Button>
                </form>
              ) : <button className="text-left hover:bg-hover rounded px-1 py-0.5" onClick={() => { setEditing(i); setText(s.text); }}>{s.text}{s.words?.length ? '' : <span className="text-faint text-[11px]"> (no word timing)</span>}</button>}
            </li>
          ))}
        </ol>
      )}
    </Panel>
  );
}

export default function Analysis() {
  const projectId = useProjectId();
  const qc = useQueryClient();
  const assets = useAssets(projectId);
  const jobs = useJobs(projectId);
  const media = (assets.data?.assets ?? []).filter((a) => a.kind === 'video' || a.kind === 'audio');
  const [sel, setSel] = useState<string | null>(null);
  const [q, setQ] = useState('');
  const [threshold, setThreshold] = useState(0.3);
  const [noise, setNoise] = useState<number | null>(null);
  const id = sel ?? media[0]?.id ?? null;
  useEffect(() => { if (!sel && media[0]) setSel(media[0].id); }, [sel, media]);
  const detail = useQuery({ queryKey: ['asset', id], queryFn: () => api.get<AssetDetail>(`/api/assets/${id}`), enabled: !!id });
  const search = useQuery({ queryKey: ['search', projectId, q], queryFn: () => api.get<{ id: string; name: string; matched: string }[]>(`/api/projects/${projectId}/search?q=${encodeURIComponent(q)}`), enabled: q.trim().length > 1 });
  const analyzing = (jobs.data ?? []).some((j) => j.type === 'analyze' && j.asset_id === id && (j.status === 'queued' || j.status === 'running'));
  const [desc, setDesc] = useState('');
  const [tags, setTags] = useState('');
  // Fresh data refills a field only when another file is shown or the field was not touched.
  const filled = useRef({ id: '', desc: '', tags: '' });
  useEffect(() => {
    const a = detail.data;
    if (!a) return;
    const was = filled.current, next = { id: a.id, desc: a.description, tags: a.tags.join(', ') };
    filled.current = next;
    setDesc((v) => (was.id !== next.id || v === was.desc ? next.desc : v));
    setTags((v) => (was.id !== next.id || v === was.tags ? next.tags : v));
  }, [detail.data]);
  const d = detail.data;
  const res = (k: string) => d?.analysis.find((r) => r.kind === k);

  return (
    <>
      <StageHeader title="Media analysis" description="Measured with ffmpeg: shots, pauses, black and frozen frames, loudness. Visual descriptions appear only when a vision provider is configured.">
        <div className="relative">
          <Search size={14} className="absolute left-2 top-2 text-faint" aria-hidden />
          <Input placeholder="Search footage" value={q} onChange={(e) => setQ(e.target.value)} className="pl-7 w-56" aria-label="Search footage" />
          {q.trim().length > 1 && (
            <div className="absolute right-0 mt-1 w-72 bg-raised border border-line-strong rounded-[var(--radius-md)] z-10 shadow-lg shadow-black/40 max-h-72 overflow-auto">
              {search.isLoading ? <div className="p-2"><Spinner /></div> : !search.data?.length ? <div className="p-2 text-dim">No matches</div> :
                search.data.map((r) => <button key={r.id} onClick={() => { setSel(r.id); setQ(''); }} className="w-full text-left px-3 py-1.5 hover:bg-hover"><div>{r.name}</div><div className="text-[11px] text-faint">matched {r.matched}</div></button>)}
            </div>
          )}
        </div>
      </StageHeader>
      <div className="px-4 sm:px-6 pb-8 grid gap-4 lg:grid-cols-[240px_1fr]">
        <Panel title="Footage" bodyClass="p-1">
          {!media.length ? <p className="p-2 text-dim">Upload video or audio first.</p> : (
            <ul>{media.map((a) => (
              <li key={a.id}><button onClick={() => setSel(a.id)} className={cx('w-full text-left px-2 py-1.5 rounded-[3px] flex items-center gap-2', id === a.id ? 'bg-raised' : 'hover:bg-hover')}>
                <span className="flex-1 truncate">{a.name}</span>{a.status !== 'ready' ? <Spinner /> : <span className="text-[11px] text-faint">{a.analysis_count ?? 0}</span>}
              </button></li>
            ))}</ul>
          )}
        </Panel>
        {!d ? (detail.isLoading ? <Spinner label="Loading" /> : detail.isError ? <div><ErrorNote error={detail.error} onRetry={() => void detail.refetch()} /></div> : <Empty title="Select footage">Pick a file to see its analysis.</Empty>) : (
          <div className="flex flex-col gap-4 min-w-0">
            <Panel title={d.name} actions={
              <div className="flex items-center gap-2">
                <label className="text-[11px] text-faint">Scene sensitivity<input type="range" min={0.1} max={0.6} step={0.05} value={threshold} onChange={(e) => setThreshold(Number(e.target.value))} className="ml-1 w-20 align-middle accent-[var(--color-accent)]" /></label>
                <label className="text-[11px] text-faint">Silence below<select value={noise ?? ''} onChange={(e) => setNoise(e.target.value === '' ? null : Number(e.target.value))} className="ml-1 bg-canvas border border-line-strong rounded h-6"><option value="">Auto</option>{[-25, -30, -35, -40, -45, -50].map((n) => <option key={n} value={n}>{n} dB</option>)}</select></label>
                <Button size="sm" busy={analyzing} onClick={() => void api.post(`/api/assets/${d.id}/analyze`, { sceneThreshold: threshold, noiseDb: noise }).then(() => qc.invalidateQueries({ queryKey: ['jobs', projectId] })).catch((e) => toast('error', e.message))}>{d.analysis.length ? 'Re-analyse' : 'Analyse'}</Button>
              </div>}>
              <div className="grid gap-4 md:grid-cols-[minmax(0,320px)_1fr]">
                {d.kind === 'video' ? <video src={fileUrl(d.id, 'preview')} controls className="w-full rounded bg-black" /> : <audio src={fileUrl(d.id)} controls className="w-full" />}
                <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-[12px] content-start">
                  {([['Duration', fmtDur(d.metadata.duration)], ['Resolution', d.metadata.width ? `${d.metadata.width}×${d.metadata.height}` : '—'], ['Frame rate', d.metadata.fps ? `${d.metadata.fps} fps` : '—'],
                    ['Video codec', d.metadata.videoCodec ?? '—'], ['Audio', d.metadata.hasAudio ? `${d.metadata.audioCodec}, ${d.metadata.audioChannels} ch, ${d.metadata.sampleRate} Hz` : 'No audio track'],
                    ['Container', d.metadata.container ?? '—']] as const).map(([k, v]) => <div key={k} className="contents"><dt className="text-faint">{k}</dt><dd>{v}</dd></div>)}
                </dl>
              </div>
            </Panel>
            <div className="grid gap-4 xl:grid-cols-2">
              {d.metadata.hasVideo && (
                <Panel title="Shots" actions={res('scenes') && <SourceBadge source={res('scenes')!.source} provider={res('scenes')!.provider} />}>
                  {!res('scenes') ? <p className="text-dim">{analyzing ? 'Analysing…' : 'Not analysed yet.'}</p> : (
                    <>
                      <p className="text-[11px] text-faint mb-2">{res('scenes')!.method}</p>
                      <ol className="flex flex-col gap-0.5 max-h-60 overflow-auto tc text-[12px]">
                        {(res('scenes')!.data.shots as { start: number; end: number }[]).map((s, i) => <li key={i} className="flex gap-3"><span className="text-faint w-6">{i + 1}</span><span>{fmtDur(s.start)} – {fmtDur(s.end)}</span><span className="text-faint">{(s.end - s.start).toFixed(1)} s</span></li>)}
                      </ol>
                    </>
                  )}
                </Panel>
              )}
              {d.metadata.hasAudio && (
                <Panel title="Speech & levels" actions={res('silence') && <SourceBadge source="real" provider="ffmpeg" />}>
                  {!res('silence') ? <p className="text-dim">{analyzing ? 'Analysing…' : 'Not analysed yet.'}</p> : (
                    <div className="flex flex-col gap-2 text-[12px]">
                      <div>{res('silence')!.data.silences.length} pauses detected below {res('silence')!.data.effectiveNoiseDb ?? res('silence')!.data.noiseDb} dB{res('silence')!.data.auto ? ' (auto)' : ''}, total {(res('silence')!.data.silences as { start: number; end: number }[]).reduce((s, x) => s + x.end - x.start, 0).toFixed(1)} s</div>
                      {res('loudness') && <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                        {res('loudness')!.data.lufs != null && <span>{res('loudness')!.data.lufs} LUFS</span>}
                        {res('loudness')!.data.truePeakDb != null && <span>· true peak {res('loudness')!.data.truePeakDb} dBTP</span>}
                        <span>· peak {res('loudness')!.data.maxDb} dB · mean {res('loudness')!.data.meanDb} dB</span>
                        {res('loudness')!.data.clipping && <Badge tone="bad">Clipping</Badge>}
                      </div>}
                    </div>
                  )}
                </Panel>
              )}
              {d.metadata.hasVideo && (
                <Panel title="Picture quality">
                  {!res('quality') ? <p className="text-dim">Not analysed yet.</p> : (
                    <div className="text-[12px] flex flex-col gap-1">
                      <div>{res('quality')!.data.black.length ? `Black frames: ${(res('quality')!.data.black as { start: number; end: number }[]).map((b) => `${fmtDur(b.start)}–${fmtDur(b.end)}`).join(', ')}` : 'No black segments'}</div>
                      <div>{res('quality')!.data.frozen.length ? `Static/frozen: ${(res('quality')!.data.frozen as { start: number; end: number }[]).map((b) => `${fmtDur(b.start)}–${fmtDur(b.end)}`).join(', ')}` : 'No frozen segments'}</div>
                    </div>
                  )}
                </Panel>
              )}
              {d.kind === 'video' && (
                <Panel title="Visual description" actions={res('vision') && <SourceBadge source={res('vision')!.source} provider={res('vision')!.provider} />}>
                  {res('vision')?.source === 'real' ? (
                    <div className="text-[12px] flex flex-col gap-2"><p>{res('vision')!.data.summary}</p><div className="flex flex-wrap gap-1">{(res('vision')!.data.tags as string[]).map((t) => <Badge key={t}>{t}</Badge>)}</div></div>
                  ) : <p className="text-[12px] text-warn mb-2">{res('vision')?.error ?? res('vision')?.data.reason ?? 'Not analysed yet.'}</p>}
                  <div className="flex flex-col gap-2 mt-3">
                    <Field label="Your description (used for B-roll matching)"><Textarea rows={2} value={desc} onChange={(e) => setDesc(e.target.value)} maxLength={2000} /></Field>
                    <Field label="Tags" hint="Comma separated"><Input value={tags} onChange={(e) => setTags(e.target.value)} /></Field>
                    <Button size="sm" className="self-start" onClick={() => void api.patch(`/api/assets/${d.id}`, { description: desc, tags: tags.split(',').map((t) => t.trim()).filter(Boolean).slice(0, 30) }).then(() => { toast('ok', 'Saved'); void detail.refetch(); }).catch((e) => toast('error', e.message))}>Save description</Button>
                  </div>
                </Panel>
              )}
            </div>
            {d.metadata.hasAudio && <TranscriptPanel detail={d} projectId={projectId} />}
          </div>
        )}
      </div>
    </>
  );
}
