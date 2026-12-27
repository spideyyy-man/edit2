import { useQueries } from '@tanstack/react-query';
import { addClip, formatTimecode, isAudioTrack, makeClip, secondsToFrames, updateClip, type Track } from '@cutroom/shared';
import { Plus } from 'lucide-react';
import { api, type AssetDetail } from '../../api';
import { useAssets, useProjectId, useTimeline } from '../../hooks';
import { toast, useEditor } from '../../store';
import { Badge, Button, cx, Field, Panel, Select } from '../../ui';
import { Player, useAssetMap } from '../../components/Player';
import { AudioFields, TimeInput } from '../../components/Inspector';
import { Waveform } from '../../components/Waveform';
import { StageHeader } from '../Workspace';
import { freeStart } from './Graphics';

export default function Sound() {
  const projectId = useProjectId();
  const assets = useAssets(projectId);
  const map = useAssetMap(assets.data?.assets);
  const tl = useTimeline(projectId);

  const selected = useEditor((s) => s.selected);
  const { apply, select } = useEditor.getState();
  const audioAssets = (assets.data?.assets ?? []).filter((a) => a.metadata.hasAudio && a.status === 'ready');
  const used = [...new Set((tl?.tracks ?? []).flatMap((t) => t.clips.map((c) => c.assetId)).filter(Boolean))] as string[];
  const details = useQueries({ queries: used.map((id) => ({ queryKey: ['asset', id], queryFn: () => api.get<AssetDetail>(`/api/assets/${id}`) })) });
  if (!tl) return null;
  const fps = tl.fps;
  const levels = details.map((d) => d.data).filter(Boolean).map((d) => ({ asset: d!, loud: d!.analysis.find((r) => r.kind === 'loudness')?.data as { maxDb: number; meanDb: number; clipping: boolean } | undefined }));
  const setTrack = (id: string, patch: Partial<Track>) => apply((t) => ({ ...t, tracks: t.tracks.map((x) => (x.id === id ? { ...x, ...patch } : x)) }), `${id} ${Object.keys(patch).join()}`);
  const addTo = (track: Track, assetId: string) => {
    const a = map.get(assetId);
    if (!a) return;
    const dur = secondsToFrames(a.metadata.duration ?? 1, fps);
    const clip = makeClip({ type: 'media', assetId, start: freeStart(track, useEditor.getState().frame, dur), duration: dur, label: a.name, fadeIn: track.kind === 'music' ? fps : 0, fadeOut: track.kind === 'music' ? fps * 2 : 0 });
    if (apply((t) => addClip(t, track.id, clip))) toast('ok', `Added ${a.name} to ${track.name}`);
  };
  const audioTracks = tl.tracks.filter((t) => isAudioTrack(t.kind) || t.kind === 'video');
  const sel = audioTracks.flatMap((t) => t.clips.map((c) => ({ t, c }))).find((x) => x.c.id === selected);

  return (
    <>
      <StageHeader title="Sound design" description="Dialogue, music and effects are mixed in the render. Music on a ducking track drops automatically under dialogue. Source files are never altered." />
      <div className="px-4 sm:px-6 pb-8 grid gap-4 xl:grid-cols-[minmax(0,1fr)_380px]">
        <div className="flex flex-col gap-4 min-w-0">
          <Panel title="Preview mix"><Player tl={tl} assets={map} compact /></Panel>
          <Panel title="Mixer" bodyClass="p-0">
            <ul className="divide-y divide-line">
              {audioTracks.map((track) => {
                const db = track.volume > 0 ? 20 * Math.log10(track.volume) : -Infinity;
                return (
                  <li key={track.id} className="p-3 flex flex-col gap-2">
                    <div className="flex flex-wrap items-center gap-3">
                      <span className="font-medium w-full sm:w-32">{track.name}{track.kind === 'video' && <span className="block text-[11px] text-faint font-normal">camera audio</span>}</span>
                      <label className="flex items-center gap-2 text-[12px] text-dim w-full sm:w-auto">Volume
                        <input type="range" min={0} max={2} step={0.01} value={track.volume} onChange={(e) => setTrack(track.id, { volume: Number(e.target.value) })} className="flex-1 min-w-0 sm:flex-none sm:w-32 accent-[var(--color-accent)]" aria-label={`${track.name} volume`} />
                        <span className="tc w-14">{Number.isFinite(db) ? `${db >= 0 ? '+' : ''}${db.toFixed(1)} dB` : '−∞'}</span>
                      </label>
                      <Button size="sm" variant={track.muted ? 'primary' : 'default'} onClick={() => setTrack(track.id, { muted: !track.muted })} aria-pressed={track.muted}>Mute</Button>
                      <Button size="sm" variant={track.solo ? 'primary' : 'default'} onClick={() => setTrack(track.id, { solo: !track.solo })} aria-pressed={track.solo}>Solo</Button>
                      {(track.kind === 'music' || track.kind === 'sfx') && (
                        <label className="flex items-center gap-1.5 text-[12px]"><input type="checkbox" checked={track.duck} onChange={(e) => setTrack(track.id, { duck: e.target.checked })} />Duck under dialogue</label>
                      )}
                      {isAudioTrack(track.kind) && (
                        <Select value="" onChange={(e) => e.target.value && addTo(track, e.target.value)} className="h-7 w-44 ml-auto" aria-label={`Add audio to ${track.name}`}>
                          <option value="">+ Add at playhead…</option>{audioAssets.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
                        </Select>
                      )}
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {track.clips.map((c) => (
                        <button key={c.id} onClick={() => select(c.id)} className={cx('relative w-36 h-10 rounded-[3px] border overflow-hidden text-left', selected === c.id ? 'border-accent' : 'border-line-strong')}>
                          {c.assetId && map.get(c.assetId)?.metadata.hasAudio && <Waveform assetId={c.assetId} from={c.sourceIn / fps} to={(c.sourceIn + c.duration) / fps} color="rgba(159,214,216,0.45)" height={40} className="absolute inset-0" />}
                          <span className="relative px-1.5 text-[11px] block truncate">{formatTimecode(c.start, fps).slice(3)} {c.label || map.get(c.assetId ?? '')?.name}</span>
                          {c.volume === 0 && <span className="relative px-1.5 text-[10px] text-faint">muted</span>}
                        </button>
                      ))}
                      {!track.clips.length && <span className="text-faint text-[12px]">Empty</span>}
                    </div>
                  </li>
                );
              })}
            </ul>
          </Panel>
          <Panel title="Source levels">
            {!levels.length ? <p className="text-dim">Levels appear for files used on the timeline once they are analysed.</p> : (
              <ul className="flex flex-col gap-1.5">
                {levels.map(({ asset, loud }) => (
                  <li key={asset.id} className="flex items-center gap-3 text-[12px]">
                    <span className="w-40 truncate">{asset.name}</span>
                    {loud ? <>
                      <div className="flex-1 h-2 bg-line rounded relative" aria-label={`Peak ${loud.maxDb} dB`}>
                        <div className="absolute inset-y-0 left-0 rounded bg-ok/60" style={{ width: `${Math.max(0, Math.min(100, ((loud.meanDb + 60) / 60) * 100))}%` }} />
                        <div className={cx('absolute inset-y-0 w-0.5', loud.clipping ? 'bg-bad' : 'bg-fg')} style={{ left: `${Math.max(0, Math.min(100, ((loud.maxDb + 60) / 60) * 100))}%` }} />
                      </div>
                      <span className="tc w-36 text-dim">peak {loud.maxDb} · mean {loud.meanDb} dB</span>
                      {loud.clipping ? <Badge tone="bad">Clipping</Badge> : <Badge tone="ok">OK</Badge>}
                    </> : <span className="text-faint">not analysed</span>}
                  </li>
                ))}
              </ul>
            )}
          </Panel>
        </div>
        <Panel title="Clip">
          {!sel ? <p className="text-dim text-[12px]">Select an audio clip in the mixer.</p> : (
            <div className="flex flex-col gap-3">
              <div className="font-medium truncate">{sel.c.label || map.get(sel.c.assetId ?? '')?.name}</div>
              <div className="grid grid-cols-2 gap-3">
                <TimeInput label="Fade in" frames={sel.c.fadeIn} fps={fps} onChange={(fadeIn) => apply((t) => updateClip(t, sel.c.id, { fadeIn }))} />
                <TimeInput label="Fade out" frames={sel.c.fadeOut} fps={fps} onChange={(fadeOut) => apply((t) => updateClip(t, sel.c.id, { fadeOut }))} />
              </div>
              <AudioFields clip={sel.c} set={(p, what = Object.keys(p).join()) => apply((t) => updateClip(t, sel.c.id, p), `${sel.c.id} ${what}`)} />
              <Field label="Note"><span className="text-[11px] text-faint">Preview plays gain up to 100% and skips EQ and denoise; the render applies all of them.</span></Field>
            </div>
          )}
        </Panel>
      </div>
    </>
  );
}
