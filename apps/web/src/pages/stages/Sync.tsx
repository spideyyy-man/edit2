import { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { CheckCircle2, Pause, Play } from 'lucide-react';
import { api, fileUrl, type SyncRecord } from '../../api';
import { useAssets, useJobs, useProject, useProjectId } from '../../hooks';
import { toast } from '../../store';
import { ask, Badge, Button, Empty, ErrorNote, Field, Input, Panel, Select, Spinner } from '../../ui';
import { Waveform } from '../../components/Waveform';
import { StageHeader } from '../Workspace';

export default function Sync() {
  const projectId = useProjectId();
  const qc = useQueryClient();
  const project = useProject(projectId);
  const assets = useAssets(projectId);
  const jobs = useJobs(projectId);
  const all = (assets.data?.assets ?? []).filter((a) => a.status === 'ready');
  const videos = all.filter((a) => a.kind === 'video');
  const audios = all.filter((a) => a.metadata.hasAudio && a.kind === 'audio');
  const records = useQuery({ queryKey: ['sync', projectId], queryFn: () => api.get<SyncRecord[]>(`/api/projects/${projectId}/sync`) });
  const [videoId, setVideoId] = useState('');
  const [audioId, setAudioId] = useState('');
  useEffect(() => {
    if (!videoId && videos[0]) setVideoId((videos.find((v) => v.role === 'aroll') ?? videos[0]).id);
    if (!audioId && audios[0]) setAudioId((audios.find((a) => a.role === 'voiceover') ?? audios[0]).id);
  }, [videos, audios, videoId, audioId]);
  const rec = records.data?.find((r) => r.video_asset_id === videoId && r.audio_asset_id === audioId);
  const [offset, setOffset] = useState(0); // ms
  // Another pair starts from its own stored offset, or from 0: never from the pair shown before.
  useEffect(() => setOffset(rec?.offset_ms ?? 0), [videoId, audioId, rec?.offset_ms, rec?.id]);
  const running = (jobs.data ?? []).find((j) => j.type === 'sync' && (j.status === 'queued' || j.status === 'running'));
  const lastSync = (jobs.data ?? []).find((j) => j.type === 'sync');
  const video = videos.find((v) => v.id === videoId);
  const audio = audios.find((a) => a.id === audioId);
  const fps = project.data?.settings.fps ?? 30;
  const frameMs = 1000 / fps;
  const refresh = () => qc.invalidateQueries({ queryKey: ['sync', projectId] });
  const span = Math.min(30, video?.metadata.duration ?? 30);
  const [winStart, setWinStart] = useState(0);

  // Preview: muted video + clean audio, kept within 80 ms of the chosen offset.
  const vRef = useRef<HTMLVideoElement>(null);
  const aRef = useRef<HTMLAudioElement>(null);
  const [playing, setPlaying] = useState(false);
  useEffect(() => {
    const v = vRef.current, a = aRef.current;
    if (!v || !a) return;
    const syncA = () => {
      const want = v.currentTime + offset / 1000;
      if (want < 0) { a.pause(); return; }
      if (Math.abs(a.currentTime - want) > 0.08) a.currentTime = want;
      if (!v.paused && a.paused) void a.play().catch(() => {});
    };
    const onPause = () => { a.pause(); setPlaying(false); };
    const onPlay = () => { syncA(); setPlaying(true); };
    v.addEventListener('timeupdate', syncA);
    v.addEventListener('seeked', syncA);
    v.addEventListener('pause', onPause);
    v.addEventListener('play', onPlay);
    return () => { v.removeEventListener('timeupdate', syncA); v.removeEventListener('seeked', syncA); v.removeEventListener('pause', onPause); v.removeEventListener('play', onPlay); };
  }, [offset, videoId, audioId]);

  const save = async (approved: boolean) => {
    if (approved && rec && rec.detail.usable === false && rec.method !== 'manual' && Math.round(offset) === rec.offset_ms
      && !(await ask({ title: 'Approve without a reliable match?', body: 'Automatic sync found no reliable match for these two files. Check lip sync in the preview first.', action: 'Approve anyway', keep: 'Keep checking' }))) return;
    try {
      if (rec) await api.put(`/api/projects/${projectId}/sync/${rec.id}`, { offsetMs: Math.round(offset), approved });
      else {
        const r = await api.post<SyncRecord>(`/api/projects/${projectId}/sync/manual`, { videoAssetId: videoId, audioAssetId: audioId, offsetMs: Math.round(offset) });
        if (approved) await api.put(`/api/projects/${projectId}/sync/${r.id}`, { offsetMs: Math.round(offset), approved });
      }
      toast('ok', approved ? 'Sync approved. Rough cut and export will use this alignment.' : 'Offset saved');
      void refresh();
    } catch (e) { toast('error', (e as Error).message); }
  };

  if (assets.isLoading) return <><StageHeader title="Audio sync" /><div className="px-6"><Spinner label="Loading media" /></div></>;
  if (!videos.length || !audios.length)
    return (<><StageHeader title="Audio sync" /><div className="px-6"><Empty title="Need a video and a separate audio file">Upload the camera footage and the separately recorded clean audio or voiceover in Media import. If your video already has good audio, you can skip this stage.</Empty></div></>);

  const conf = rec?.confidence;
  const changed = rec ? Math.round(offset) !== rec.offset_ms : true;
  return (
    <>
      <StageHeader title="Audio sync" description="Aligns clean audio to the camera's scratch audio by matching sound onsets. Works when both recordings captured the same sounds (speech, a clap or slate). Always check by ear.">
        <Button variant="primary" busy={!!running} disabled={!video?.metadata.hasAudio}
          title={video?.metadata.hasAudio ? '' : 'This video has no audio track to sync against'}
          onClick={() => void api.post(`/api/projects/${projectId}/sync`, { videoAssetId: videoId, audioAssetId: audioId, maxOffsetSec: 60 }).then(() => qc.invalidateQueries({ queryKey: ['jobs', projectId] })).catch((e) => toast('error', e.message))}>
          Auto-sync
        </Button>
      </StageHeader>
      <div className="px-4 sm:px-6 pb-8 flex flex-col gap-4">
        <div className="grid gap-3 sm:grid-cols-2 max-w-3xl">
          <Field label="Video (scratch audio)"><Select value={videoId} onChange={(e) => setVideoId(e.target.value)}>{videos.map((v) => <option key={v.id} value={v.id}>{v.name}{v.metadata.hasAudio ? '' : ' (no audio)'}</option>)}</Select></Field>
          <Field label="Clean audio"><Select value={audioId} onChange={(e) => setAudioId(e.target.value)}>{audios.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}</Select></Field>
        </div>
        {!video?.metadata.hasAudio && <p className="text-warn">This video has no audio, so there's no reference to sync against automatically. Line it up by ear with the preview and the offset controls.</p>}
        {lastSync?.status === 'failed' && <ErrorNote error={new Error(lastSync.error ?? 'Sync failed')} />}
        {rec && (
          <Panel title="Result">
            <div className="flex flex-wrap items-center gap-3">
              <span className="tc text-lg">{rec.offset_ms >= 0 ? '+' : ''}{rec.offset_ms} ms</span>
              <Badge>{rec.method}</Badge>
              {conf != null && <Badge tone={conf > 0.6 ? 'ok' : conf > 0.3 ? 'warn' : 'bad'}>{Math.round(conf * 100)}% confidence</Badge>}
              {rec.approved ? <Badge tone="ok"><CheckCircle2 size={12} />Approved</Badge> : <Badge tone="warn">Not approved</Badge>}
              {rec.detail.usable === false && rec.method !== 'manual' && <Badge tone="bad">No reliable match</Badge>}
            </div>
            {rec.detail.reason && <p className="text-dim mt-2 text-[12px]">{rec.detail.reason}</p>}
          </Panel>
        )}
        <Panel title="Waveforms" actions={<span className="text-[11px] text-faint">audio time = video time {offset >= 0 ? '+' : '−'} {Math.abs(offset / 1000).toFixed(3)} s</span>}>
          <div className="flex flex-col gap-1">
            <div className="text-[11px] text-faint">Video scratch audio</div>
            {video?.metadata.hasAudio ? <Waveform assetId={videoId} from={winStart} to={winStart + span} color="#7fa7d9" height={56} className="bg-canvas rounded" /> : <div className="h-14 bg-canvas rounded grid place-items-center text-faint text-[12px]">No audio</div>}
            <div className="text-[11px] text-faint mt-2">Clean audio (shifted by offset)</div>
            <Waveform assetId={audioId} from={winStart + offset / 1000} to={winStart + span + offset / 1000} color="#9fd6d8" height={56} className="bg-canvas rounded" />
            <input type="range" min={0} max={Math.max(0, (video?.metadata.duration ?? 0) - span)} step={0.5} value={winStart} onChange={(e) => setWinStart(Number(e.target.value))} aria-label="Waveform window" className="mt-2 accent-[var(--color-accent)]" />
          </div>
        </Panel>
        <div className="grid gap-4 lg:grid-cols-[minmax(0,520px)_1fr]">
          <Panel title="Preview">
            <video ref={vRef} src={fileUrl(videoId, 'preview')} muted controls className="w-full rounded bg-black" />
            <audio ref={aRef} src={audio ? fileUrl(audio.id) : undefined} preload="auto" />
            <Button size="sm" className="mt-2" onClick={() => { const v = vRef.current!; v.paused ? void v.play() : v.pause(); }}>{playing ? <Pause size={13} /> : <Play size={13} />}{playing ? 'Pause' : 'Play synced'}</Button>
          </Panel>
          <Panel title="Manual adjustment">
            <div className="flex flex-col gap-3">
              <Field label="Offset (ms)" hint={`One frame = ${frameMs.toFixed(1)} ms. Positive means the clean audio started recording before the camera.`}>
                <Input type="number" className="tc w-40" value={Math.round(offset)} onChange={(e) => setOffset(Number(e.target.value) || 0)} />
              </Field>
              <div className="flex flex-wrap gap-1">
                {[[-frameMs * 5, '−5 fr'], [-frameMs, '−1 fr'], [-10, '−10 ms'], [10, '+10 ms'], [frameMs, '+1 fr'], [frameMs * 5, '+5 fr']].map(([d, l]) => (
                  <Button key={l} size="sm" onClick={() => setOffset((o) => Math.round(o + (d as number)))}>{l}</Button>
                ))}
              </div>
              <div className="flex gap-2">
                <Button onClick={() => void save(false)} disabled={!changed}>Save offset</Button>
                <Button variant="primary" onClick={() => void save(true)}>Approve sync</Button>
              </div>
            </div>
          </Panel>
        </div>
      </div>
    </>
  );
}
