import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { DELIVERY_PROFILES, ExportSettingsSchema, frameSize, LOUDNESS_TARGETS, timelineDuration, type DeliveryProfile, type ExportSettings, type LoudnessTargetKey } from '@cutroom/shared';
import { Download, Film } from 'lucide-react';
import { api, type ExportRow } from '../../api';
import { useProject, useProjectId, useTimeline } from '../../hooks';
import { toast, useEditor } from '../../store';
import { Badge, Button, CANCELLED, Empty, ErrorNote, Field, Panel, Progress, Select, Spinner } from '../../ui';
import { fmtAgo, fmtBytes, fmtDur } from '../../ui';
import { CloudChoice } from '../CloudChoice';
import { StageHeader } from '../Workspace';

export default function Export() {
  const projectId = useProjectId();
  const qc = useQueryClient();
  const project = useProject(projectId);
  const tl = useTimeline(projectId);
  const [s, setS] = useState<ExportSettings>(ExportSettingsSchema.parse({}));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const exports = useQuery({
    queryKey: ['exports', projectId], queryFn: () => api.get<ExportRow[]>(`/api/projects/${projectId}/exports`),
    refetchInterval: (q) => ((q.state.data ?? []).some((e) => e.status === 'queued' || e.status === 'rendering') ? 1500 : false),
  });
  const projectAspect = project.data?.settings.aspect ?? '16:9';
  const profile = DELIVERY_PROFILES[s.profile];
  const aspect = profile.aspect ?? projectAspect;
  const size = frameSize({ aspect, resolution: s.resolution });
  const dur = tl ? timelineDuration(tl) / tl.fps : 0;
  // Rough H.264 size estimate from CRF; shown as a range because content dominates.
  const mbps = { draft: 2, standard: 6, high: 10 }[s.quality] * ((size.width * size.height) / (1920 * 1080));
  const start = async () => {
    setBusy(true);
    setError(null);
    try {
      await useEditor.getState().flush();
      await api.post(`/api/projects/${projectId}/exports`, { ...s, preview: false });
      void qc.invalidateQueries({ queryKey: ['exports', projectId] });
      void qc.invalidateQueries({ queryKey: ['jobs', projectId] });
      toast('ok', `Export started. It renders ${s.where === 'cloud' ? 'in the cloud' : 'in the background'}; you can keep working.`);
    } catch (e) { setError(e); } finally { setBusy(false); }
  };
  const finals = (exports.data ?? []).filter((e) => !e.settings.preview);
  return (
    <>
      <StageHeader title="Export & delivery" description="Renders an H.264/AAC MP4 from the current saved timeline. Each export records the timeline revision it was made from and is checked after rendering." />
      <div className="px-4 sm:px-6 pb-8 grid gap-4 xl:grid-cols-[380px_minmax(0,1fr)]">
        <Panel title="Settings">
          <div className="flex flex-col gap-3">
            <Field label="Delivery" hint={[aspect !== projectAspect && `The ${projectAspect} edit is reframed to ${aspect}, cropped around the speaker.`, profile.maxSec && `Up to ${profile.maxSec / 60} min there.`].filter(Boolean).join(' ') || undefined}>
              <Select value={s.profile} onChange={(e) => {
                const k = e.target.value as DeliveryProfile, p = DELIVERY_PROFILES[k];
                setS({ ...s, profile: k, ...(p.burnCaptions === null ? {} : { burnCaptions: p.burnCaptions }), ...(p.fps === null ? {} : { fps: p.fps }) });
              }}>{(Object.keys(DELIVERY_PROFILES) as DeliveryProfile[]).map((k) => <option key={k} value={k}>{DELIVERY_PROFILES[k].label}</option>)}</Select>
            </Field>
            <Field label="Resolution" hint={`${size.width}×${size.height} (${aspect})`}>
              <Select value={s.resolution} onChange={(e) => setS({ ...s, resolution: e.target.value as ExportSettings['resolution'] })}>{['720p', '1080p', '1440p', '2160p'].map((r) => <option key={r}>{r}</option>)}</Select>
            </Field>
            <Field label="Frame rate"><Select value={s.fps ?? ''} onChange={(e) => setS({ ...s, fps: e.target.value ? (Number(e.target.value) as ExportSettings['fps']) : undefined })}>
              <option value="">Project ({tl?.fps ?? '—'} fps)</option>{[24, 25, 30, 50, 60].map((f) => <option key={f} value={f}>{f} fps</option>)}</Select></Field>
            <Field label="Quality" hint="Draft is fast for review; High is slower with fewer artefacts.">
              <Select value={s.quality} onChange={(e) => setS({ ...s, quality: e.target.value as ExportSettings['quality'] })}><option value="draft">Draft (CRF 28)</option><option value="standard">Standard (CRF 20)</option><option value="high">High (CRF 17)</option></Select>
            </Field>
            <Field label="Audio"><Select value={s.audioBitrateKbps} onChange={(e) => setS({ ...s, audioBitrateKbps: Number(e.target.value) as ExportSettings['audioBitrateKbps'] })}>{[128, 192, 256, 320].map((b) => <option key={b} value={b}>AAC {b} kbps, 48 kHz stereo</option>)}</Select></Field>
            <Field label="Loudness" hint="The finished mix is measured and mastered to this target, true peak at most -1 dBTP.">
              <Select value={s.loudness} onChange={(e) => setS({ ...s, loudness: e.target.value as LoudnessTargetKey })}>{(Object.keys(LOUDNESS_TARGETS) as LoudnessTargetKey[]).map((k) => <option key={k} value={k}>{LOUDNESS_TARGETS[k].label}</option>)}</Select>
            </Field>
            <label className="flex items-center gap-2"><input type="checkbox" checked={s.burnCaptions} onChange={(e) => setS({ ...s, burnCaptions: e.target.checked })} />Burn captions into the picture</label>
            {!s.burnCaptions && <p className="text-[11px] text-faint">Download SRT/VTT from Captions to upload them separately.</p>}
            <CloudChoice value={s.where === 'cloud'} onChange={(c) => setS({ ...s, where: c ? 'cloud' : 'local' })} />
            <div className="text-[12px] text-dim border-t border-line pt-3">Duration {fmtDur(dur)} · about {fmtBytes(Math.round(((mbps * 0.6 * 1e6) / 8) * dur))}–{fmtBytes(Math.round(((mbps * 1.4 * 1e6) / 8) * dur))}</div>
            <ErrorNote error={error} />
            <Button variant="primary" busy={busy} onClick={() => void start()} disabled={!dur}><Film size={14} />Export MP4</Button>
          </div>
        </Panel>
        <Panel title="Export history" bodyClass="p-0">
          {!exports.data ? <div className="p-3">{exports.isError ? <ErrorNote error={exports.error} onRetry={() => void exports.refetch()} /> : <Spinner label="Loading exports" />}</div>
            : !finals.length ? <div className="p-3"><Empty title="No exports yet">Run Preview & QC first, then export.</Empty></div> : (
            <ul className="divide-y divide-line">
              {finals.map((e) => (
                <li key={e.id} className="p-3 flex flex-col gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium">{e.settings.profile && e.settings.profile !== 'project' ? `${DELIVERY_PROFILES[e.settings.profile as DeliveryProfile]?.label ?? e.settings.profile} · ` : ''}{e.settings.resolution} · {e.settings.quality}</span>
                    {e.error === CANCELLED ? <Badge>cancelled</Badge> : <Badge tone={e.status === 'succeeded' ? 'ok' : e.status === 'failed' ? 'bad' : 'accent'}>{e.status}</Badge>}
                    <span className="text-[12px] text-faint">{e.settings.where === 'cloud' && 'in the cloud · '}revision {e.timeline_revision} · {fmtAgo(e.created_at)}</span>
                    <span className="flex-1" />
                    {e.status === 'succeeded' && <a href={`/api/exports/${e.id}/file?download=1`} className="inline-flex items-center gap-1 h-7 px-2.5 rounded-[var(--radius-md)] bg-accent text-accent-fg font-medium"><Download size={13} />Download {e.size ? fmtBytes(e.size) : ''}</a>}
                    {e.status === 'failed' && e.job_id && <Button size="sm" onClick={() => void api.post(`/api/jobs/${e.job_id}/retry`).then(() => qc.invalidateQueries({ queryKey: ['exports', projectId] })).catch((er) => toast('error', er.message))}>Retry</Button>}
                  </div>
                  {(e.status === 'queued' || e.status === 'rendering') && <Progress value={e.progress ?? 0} />}
                  {e.error && e.error !== CANCELLED && <ErrorNote error={new Error(e.error)} />}
                  {e.probe && <div className="text-[12px] text-dim">{e.probe.width}×{e.probe.height} · {e.probe.fps} fps · {fmtDur(e.probe.duration)} · {e.probe.videoCodec}/{e.probe.audioCodec}</div>}
                  {e.qc && <div className="flex flex-wrap gap-1.5">{e.qc.checks.map((c) => <Badge key={c.id} tone={c.ok ? (c.warn ? 'warn' : 'ok') : 'bad'} title={c.detail}>{c.id.replace('_', ' ')}: {c.ok ? (c.warn ? 'check' : 'ok') : 'fail'}</Badge>)}</div>}
                </li>
              ))}
            </ul>
          )}
        </Panel>
      </div>
    </>
  );
}
