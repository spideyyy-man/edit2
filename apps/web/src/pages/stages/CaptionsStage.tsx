import { useRef, useState } from 'react';
import { clipEnd, formatTimecode, updateClip, removeClip, ANIMATIONS, type Clip } from '@cutroom/shared';
import { Download, FileUp, Trash2, Wand2 } from 'lucide-react';
import { api } from '../../api';
import { serverEdit, useAssets, useProjectId, useTimeline } from '../../hooks';
import { toast, useEditor } from '../../store';
import { ask, Button, cx, Empty, Field, IconButton, Input, Panel, Select } from '../../ui';
import { Player, useAssetMap } from '../../components/Player';
import { StyleFields, TimeInput } from '../../components/Inspector';
import { StageHeader } from '../Workspace';

export default function CaptionsStage() {
  const projectId = useProjectId();
  const assets = useAssets(projectId);
  const map = useAssetMap(assets.data?.assets);
  const tl = useTimeline(projectId);
  const selected = useEditor((s) => s.selected);
  const { apply, select, setFrame } = useEditor.getState();
  const [busy, setBusy] = useState(false);
  const [maxChars, setMaxChars] = useState(42);
  const file = useRef<HTMLInputElement>(null);
  if (!tl) return null;
  const track = tl.tracks.find((t) => t.kind === 'caption')!;
  const caps = track.clips;
  const fps = tl.fps;

  const mayReplace = async () => !caps.length || ask({
    title: `Replace ${caps.length} caption${caps.length === 1 ? '' : 's'}?`, body: 'Text and timing you changed by hand go with them. The current captions stay in Version history, under Brief & settings.', action: 'Replace captions', keep: 'Keep them',
  });
  const generate = async () => {
    if (!(await mayReplace())) return;
    setBusy(true);
    try {
      const r = await serverEdit(projectId, () => api.post<{ captions: number }>(`/api/projects/${projectId}/captions/generate`, { maxChars }));
      toast('ok', `${r.captions} captions created from the transcript, timed to the current edit`);
    } catch (e) { toast('error', (e as Error).message); } finally { setBusy(false); }
  };
  const importFile = async (f: File) => {
    if (f.size > 2 * 1024 * 1024) return toast('error', 'Subtitle file is larger than 2 MB');
    if (!(await mayReplace())) return;
    try {
      await serverEdit(projectId, async () => api.post(`/api/projects/${projectId}/captions/import`, { subtitles: await f.text() }));
      toast('ok', 'Subtitles imported');
    } catch (e) { toast('error', (e as Error).message); }
  };
  const setAnimation = (animation: Clip['animation']) => apply((t) => ({ ...t, tracks: t.tracks.map((x) => (x.id === track.id ? { ...x, clips: x.clips.map((c) => ({ ...c, animation })) } : x)) }));
  const anim = caps[0]?.animation ?? 'none';

  return (
    <>
      <StageHeader title="Captions & subtitles" description="Generated from the transcript and mapped through your cuts, so they stay in sync with the edit. Every caption is editable. Word-level highlighting needs a word-timed transcript.">
        <Field label="Max characters / line" className="w-36"><Input type="number" min={10} max={80} value={maxChars} onChange={(e) => setMaxChars(Number(e.target.value) || 42)} /></Field>
        <Button variant="primary" busy={busy} onClick={() => void generate()}><Wand2 size={14} />Generate from transcript</Button>
        <Button onClick={() => file.current?.click()}><FileUp size={14} />Import SRT/VTT</Button>
        <input ref={file} type="file" accept=".srt,.vtt,text/vtt" hidden onChange={(e) => { const f = e.target.files?.[0]; if (f) void importFile(f); e.target.value = ''; }} />
        <a href={`/api/projects/${projectId}/captions.srt`} className="inline-flex items-center gap-1 h-8 px-3 rounded-[var(--radius-md)] border border-line-strong bg-raised hover:bg-hover"><Download size={14} />SRT</a>
        <a href={`/api/projects/${projectId}/captions.vtt`} className="inline-flex items-center gap-1 h-8 px-3 rounded-[var(--radius-md)] border border-line-strong bg-raised hover:bg-hover"><Download size={14} />VTT</a>
      </StageHeader>
      <div className="px-4 sm:px-6 pb-8 grid gap-4 xl:grid-cols-[minmax(0,1fr)_400px]">
        <div className="flex flex-col gap-4 min-w-0">
          <Panel title="Preview"><Player tl={tl} assets={map} /></Panel>
          <Panel title={`Captions (${caps.length})`} bodyClass="p-0">
            {!caps.length ? <div className="p-3"><Empty title="No captions">Generate them from a transcript (Media analysis → Transcript) or import an SRT/VTT file.</Empty></div> : (
              <ol className="divide-y divide-line max-h-[50vh] overflow-auto">
                {caps.map((c) => {
                  const cps = (c.text ?? '').length / (c.duration / fps);
                  return (
                    <li key={c.id} className={cx('grid grid-cols-[1fr_1fr_auto] sm:grid-cols-[110px_110px_1fr_auto] gap-2 items-center px-3 py-1.5', selected === c.id && 'bg-raised')} onFocus={() => { select(c.id); setFrame(c.start); }}>
                      <TimeInput label="In" frames={c.start} fps={fps} onChange={(start) => apply((t) => updateClip(t, c.id, { start, duration: Math.max(1, clipEnd(c) - start) }))} />
                      <TimeInput label="Out" frames={clipEnd(c)} fps={fps} onChange={(end) => apply((t) => updateClip(t, c.id, { duration: Math.max(1, end - c.start) }))} />
                      <Field className="order-last col-span-3 sm:order-none sm:col-span-1" label={cps > 20 ? `Text · ${cps.toFixed(0)} chars/s, too fast` : 'Text'}>
                        <Input defaultValue={c.text} key={c.text} className={cps > 20 ? 'border-warn' : ''}
                          onBlur={(e) => e.target.value !== c.text && apply((t) => updateClip(t, c.id, { text: e.target.value, words: undefined }))} />
                      </Field>
                      <IconButton label="Delete caption" className="mt-4" onClick={() => apply((t) => removeClip(t, c.id))}><Trash2 size={13} /></IconButton>
                    </li>
                  );
                })}
              </ol>
            )}
          </Panel>
        </div>
        <Panel title="Caption style">
          <div className="flex flex-col gap-3">
            <Field label="Animation">
              <Select value={anim} onChange={(e) => setAnimation(e.target.value as Clip['animation'])}>
                {ANIMATIONS.map((a) => <option key={a} value={a}>{a === 'wordByWord' ? 'word highlight (karaoke)' : a}</option>)}
              </Select>
            </Field>
            <StyleFields style={tl.captionStyle} onChange={(s) => apply((t) => ({ ...t, captionStyle: { ...t.captionStyle, ...s } }), `captions ${Object.keys(s).join()}`)} />
            <p className="text-[11px] text-faint">Applies to every caption. Individual captions can be restyled on the Timeline.</p>
            <p className="text-[11px] text-faint">Preview at {formatTimecode(useEditor.getState().frame, fps)}.</p>
          </div>
        </Panel>
      </div>
    </>
  );
}
