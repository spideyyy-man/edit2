import { useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { create } from 'zustand';
import { ASSET_ROLES } from '@cutroom/shared';
import { AlertTriangle, FileAudio, FileImage, FileText, FileVideo, RotateCcw, Trash2, UploadCloud, X } from 'lucide-react';
import { api, fileUrl, sendFile, type Asset } from '../../api';
import { useAssets, useProjectId } from '../../hooks';
import { toast } from '../../store';
import { Badge, Button, cx, Dialog, Empty, ErrorNote, IconButton, Input, Panel, Progress, Select, Spinner, Thumb } from '../../ui';
import { fmtBytes, fmtDur } from '../../ui';
import { StageHeader } from '../Workspace';

interface QueueItem { key: string; projectId: string; file: File; progress: number; status: 'uploading' | 'done' | 'error'; error?: string; ctrl: AbortController }

// Outside the page: uploads go on while another page is open, and are shown again on return.
const useQueue = create<{ items: QueueItem[] }>(() => ({ items: [] }));
const setQueue = (fn: (q: QueueItem[]) => QueueItem[]) => useQueue.setState((s) => ({ items: fn(s.items) }));
window.addEventListener('beforeunload', (e) => { if (useQueue.getState().items.some((x) => x.status === 'uploading')) e.preventDefault(); });

const KIND_ICON = { video: FileVideo, audio: FileAudio, image: FileImage, subtitle: FileText } as const;

export function AssetPreview({ asset, onClose }: { asset: Asset | null; onClose: () => void }) {
  return (
    <Dialog open={!!asset} onClose={onClose} title={asset?.name ?? ''}>
      {asset?.kind === 'video' && <video src={fileUrl(asset.id, 'preview')} controls className="w-full rounded bg-black" />}
      {asset?.kind === 'audio' && <audio src={fileUrl(asset.id)} controls className="w-full" />}
      {asset?.kind === 'image' && <img src={fileUrl(asset.id)} alt={asset.name} className="max-w-full mx-auto" />}
      {asset?.kind === 'subtitle' && <p className="text-dim">{asset.metadata.cues} subtitle cues. Use it as a transcript in Media analysis or import it in Captions.</p>}
    </Dialog>
  );
}

export default function Import() {
  const projectId = useProjectId();
  const qc = useQueryClient();
  const assets = useAssets(projectId);
  const queue = useQueue((s) => s.items).filter((x) => x.projectId === projectId);
  const [over, setOver] = useState(false);
  const [preview, setPreview] = useState<Asset | null>(null);
  const [removing, setRemoving] = useState<Asset | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const refresh = () => qc.invalidateQueries({ queryKey: ['assets', projectId] });

  const start = (item: QueueItem): Promise<void> => {
    const upd = (patch: Partial<QueueItem>) => setQueue((q) => q.map((x) => (x.key === item.key ? { ...x, ...patch } : x)));
    if (item.ctrl.signal.aborted) { upd({ status: 'error', error: 'Upload cancelled' }); return Promise.resolve(); } // cancelled while it waited its turn
    return sendFile(projectId, item.file, (p) => upd({ progress: p }), item.ctrl.signal)
      .then((r) => {
        if (r.error) upd({ status: 'error', error: r.error });
        else {
          upd({ status: 'done', progress: 1 });
          setTimeout(() => setQueue((q) => q.filter((x) => x.key !== item.key)), 1500);
        }
        void refresh();
        void qc.invalidateQueries({ queryKey: ['jobs', projectId] });
      })
      .catch((e) => upd({ status: 'error', error: (e as Error).message }));
  };
  const add = (files: FileList | File[]) => {
    const items = [...files].map((file) => ({ key: `${file.name}-${file.size}-${Math.random()}`, projectId, file, progress: 0, status: 'uploading' as const, ctrl: new AbortController() }));
    setQueue((q) => [...q, ...items]);
    // Two uploads at a time: keeps progress meaningful and leaves browser connections free for the UI.
    let i = 0;
    const worker = async () => { for (let it = items[i++]; it; it = items[i++]) await start(it); };
    void worker();
    void worker();
  };
  const retry = (it: QueueItem) => {
    const fresh = { ...it, status: 'uploading' as const, progress: 0, error: undefined, ctrl: new AbortController() };
    setQueue((q) => q.map((x) => (x.key === it.key ? fresh : x)));
    void start(fresh);
  };
  const patch = async (a: Asset, body: object) => {
    try { await api.patch(`/api/assets/${a.id}`, body); void refresh(); } catch (e) { toast('error', (e as Error).message); }
  };
  const list = assets.data?.assets ?? [];
  return (
    <>
      <StageHeader title="Media import" description="Footage, clean audio, B-roll, music, logos and subtitle files. Files are checked by content, never by extension; originals are never modified.">
        {assets.data && <span className="text-dim text-[12px]">{list.length} files · {fmtBytes(assets.data.totalBytes)} used</span>}
      </StageHeader>
      <div className="px-4 sm:px-6 pb-8 flex flex-col gap-4">
        <div
          onDragOver={(e) => { e.preventDefault(); setOver(true); }} onDragLeave={() => setOver(false)}
          onDrop={(e) => { e.preventDefault(); setOver(false); if (e.dataTransfer.files.length) add(e.dataTransfer.files); }}
          className={cx('rounded-[var(--radius-md)] border border-dashed px-6 py-8 flex flex-col items-center gap-2 text-center transition-colors', over ? 'border-accent bg-accent/5' : 'border-line-strong bg-panel')}>
          <UploadCloud size={26} className="text-faint" aria-hidden />
          <div className="font-medium">Drop files here</div>
          <div className="text-dim text-[12px]">Video (MP4, MOV, MKV, WebM), audio (WAV, MP3, M4A, FLAC), images (PNG, JPG, WebP), subtitles (SRT, VTT)</div>
          <Button className="mt-2" onClick={() => input.current?.click()}>Choose files</Button>
          <input ref={input} type="file" multiple hidden onChange={(e) => { if (e.target.files) add(e.target.files); e.target.value = ''; }} aria-label="Choose files to upload" />
        </div>

        {!!queue.length && (
          <Panel title="Uploads">
            <ul className="flex flex-col gap-2">
              {queue.map((it) => (
                <li key={it.key} className="flex items-center gap-3">
                  <span className="w-56 truncate">{it.file.name}</span>
                  <span className="text-faint text-[12px] w-20">{fmtBytes(it.file.size)}</span>
                  {it.status === 'error' ? (
                    <span className="flex-1 flex items-center gap-2 text-bad text-[12px]"><AlertTriangle size={13} />{it.error}</span>
                  ) : <Progress value={it.progress} label={`Uploading ${it.file.name}`} className="flex-1" />}
                  {it.status === 'uploading' && <IconButton label="Cancel upload" onClick={() => it.ctrl.abort()}><X size={14} /></IconButton>}
                  {it.status === 'error' && !/Duplicate/.test(it.error ?? '') && <Button size="sm" onClick={() => retry(it)}><RotateCcw size={13} />Retry</Button>}
                  {it.status === 'error' && <IconButton label="Dismiss" onClick={() => setQueue((q) => q.filter((x) => x.key !== it.key))}><X size={14} /></IconButton>}
                </li>
              ))}
            </ul>
          </Panel>
        )}

        <Panel title="Media library" bodyClass="p-0">
          {assets.isLoading ? <div className="p-4"><Spinner label="Loading" /></div> : assets.isError ? <div className="p-3"><ErrorNote error={assets.error} onRetry={() => void assets.refetch()} /></div> : !list.length ? (
            <div className="p-4"><Empty title="No media yet">Start with your main footage and the separately recorded clean audio, then add B-roll, music and logos.</Empty></div>
          ) : (
            <div className="relative overflow-x-auto">{/* relative: keeps sr-only (absolute) labels from widening the page */}
              <table className="w-full text-left">
                <thead className="text-[11px] uppercase tracking-wide text-faint">
                  <tr className="border-b border-line">
                    <th className="font-medium px-3 py-2">File</th><th className="font-medium px-2">Role</th><th className="font-medium px-2">Duration</th>
                    <th className="font-medium px-2">Format</th><th className="font-medium px-2">Size</th><th className="font-medium px-2">Status</th><th className="px-2"><span className="sr-only">Actions</span></th>
                  </tr>
                </thead>
                <tbody>
                  {list.map((a) => {
                    const Icon = KIND_ICON[a.kind];
                    return (
                      <tr key={a.id} className="border-b border-line last:border-0 hover:bg-raised/50">
                        <td className="px-3 py-1.5">
                          <div className="flex items-center gap-2.5">
                            <button className="w-16 aspect-video rounded-[3px] bg-canvas grid place-items-center overflow-hidden shrink-0 border border-line" onClick={() => setPreview(a)} aria-label={`Preview ${a.name}`}>
                              {(a.kind === 'video' || a.kind === 'image') && a.status === 'ready' ? <Thumb assetId={a.id} alt="" className={cx('w-full h-full', a.kind === 'video' ? 'object-cover' : 'object-contain')} /> : <Icon size={16} className="text-faint" />}
                            </button>
                            <Input defaultValue={a.name} aria-label="File name" className="h-7 max-w-56 bg-transparent border-transparent hover:border-line-strong"
                              onBlur={(e) => e.target.value.trim() && e.target.value !== a.name && void patch(a, { name: e.target.value.trim() })} />
                          </div>
                        </td>
                        <td className="px-2">
                          <Select value={a.role} onChange={(e) => void patch(a, { role: e.target.value })} className="h-7 w-32" aria-label="Role">
                            {ASSET_ROLES.map((r) => <option key={r} value={r}>{r === 'aroll' ? 'main footage' : r}</option>)}
                          </Select>
                        </td>
                        <td className="px-2 tc text-dim">{a.kind === 'image' ? '—' : fmtDur(a.metadata.duration)}</td>
                        <td className="px-2 text-dim text-[12px]">
                          {a.metadata.width ? `${a.metadata.width}×${a.metadata.height}` : ''}{a.kind === 'video' && a.metadata.fps ? ` · ${a.metadata.fps} fps` : ''}
                          {a.metadata.audioCodec ? ` · ${a.metadata.audioChannels ?? ''}ch ${a.metadata.audioCodec}` : ''}{a.kind === 'subtitle' ? `${a.metadata.cues} cues` : ''}
                        </td>
                        <td className="px-2 text-dim text-[12px]">{fmtBytes(a.size)}</td>
                        <td className="px-2">
                          {a.status === 'ready' ? <Badge tone="ok">Ready</Badge> : a.status === 'processing' ? <Badge tone="accent"><Spinner />Processing</Badge>
                            : <span className="flex items-center gap-1"><Badge tone="bad" title={a.error ?? ''}>Failed</Badge>
                              <Button size="sm" variant="ghost" onClick={() => void api.post(`/api/assets/${a.id}/retry`).then(refresh).catch((e) => toast('error', (e as Error).message))}>Retry</Button></span>}
                        </td>
                        <td className="px-2 text-right"><IconButton label={`Remove ${a.name}`} onClick={() => setRemoving(a)}><Trash2 size={14} /></IconButton></td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </Panel>
      </div>
      <AssetPreview asset={preview} onClose={() => setPreview(null)} />
      <Dialog open={!!removing} onClose={() => setRemoving(null)} title="Remove file?"
        footer={<><Button onClick={() => setRemoving(null)}>Cancel</Button>
          <Button variant="danger" onClick={() => { const a = removing!; setRemoving(null); void api.del(`/api/assets/${a.id}`).then(refresh).catch((e) => toast('error', e.message)); }}>Remove</Button></>}>
        <strong>{removing?.name}</strong> will be removed from this project. Timeline clips that use it will show as missing media until you replace or delete them.
      </Dialog>
    </>
  );
}
