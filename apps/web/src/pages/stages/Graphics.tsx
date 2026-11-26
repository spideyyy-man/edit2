import { useState } from 'react';
import { addClip, clipEnd, makeClip, secondsToFrames, formatTimecode, resolveTextStyle, type Clip, type ClipInput, type TextStyle, type Track } from '@cutroom/shared';
import { MessageSquare, Square, Type, Zap, Highlighter, PanelBottom } from 'lucide-react';
import { useAssets, useProjectId, useTimeline } from '../../hooks';
import { toast, useEditor } from '../../store';
import { Button, cx, Empty, Input, Panel, Select } from '../../ui';
import { Player, useAssetMap } from '../../components/Player';
import { Inspector } from '../../components/Inspector';
import { StageHeader } from '../Workspace';

/** First start >= `from` where a clip of `dur` frames fits on the track. */
export function freeStart(track: Track, from: number, dur: number): number {
  let s = from;
  for (const c of [...track.clips].sort((a, b) => a.start - b.start)) if (s < clipEnd(c) && c.start < s + dur) s = clipEnd(c);
  return s;
}

type Preset = { name: string; style: Partial<TextStyle>; template: Clip['template']; animation: Clip['animation'] };
const PRESET_KEY = 'cutroom.graphicPresets';
const loadPresets = (): Preset[] => { try { return JSON.parse(localStorage.getItem(PRESET_KEY) ?? '[]'); } catch { return []; } };

const TEMPLATES: { id: string; label: string; icon: typeof Type; make: () => Omit<ClipInput, 'start' | 'duration' | 'id'>; seconds: number }[] = [
  { id: 'title', label: 'Title', icon: Type, seconds: 3, make: () => ({ type: 'text', template: 'title', text: 'Your title', animation: 'fade' }) },
  { id: 'lower', label: 'Lower third', icon: PanelBottom, seconds: 4, make: () => ({ type: 'text', template: 'lowerThird', text: 'Name Surname — Role', animation: 'slideUp' }) },
  { id: 'callout', label: 'Callout', icon: MessageSquare, seconds: 3, make: () => ({ type: 'text', template: 'callout', text: 'Key point', animation: 'pop' }) },
  { id: 'kinetic', label: 'Kinetic text', icon: Zap, seconds: 3, make: () => ({ type: 'text', template: 'kinetic', text: 'Words appear one by one', animation: 'typewriter' }) },
  { id: 'highlight', label: 'Highlighted words', icon: Highlighter, seconds: 3, make: () => ({ type: 'text', template: 'highlight', text: 'Make every word count', animation: 'typewriter' }) },
  { id: 'shape', label: 'Shape', icon: Square, seconds: 3, make: () => ({ type: 'shape', shape: { color: '#F2B33D', w: 0.3, h: 0.008 }, transform: { x: 0.5, y: 0.9, scale: 1, opacity: 1 }, label: 'Bar' }) },
];

export default function Graphics() {
  const projectId = useProjectId();
  const assets = useAssets(projectId);
  const map = useAssetMap(assets.data?.assets);
  const tl = useTimeline(projectId);
  const frame = useEditor((s) => s.frame);
  const selected = useEditor((s) => s.selected);
  const { apply, select, setFrame } = useEditor.getState();
  const [presets, setPresets] = useState<Preset[]>(loadPresets);
  const [presetName, setPresetName] = useState('');
  const images = (assets.data?.assets ?? []).filter((a) => a.kind === 'image' && a.status === 'ready');
  if (!tl) return null;
  const track = tl.tracks.find((t) => t.kind === 'graphics')!;
  const sel = track.clips.find((c) => c.id === selected);

  const add = (input: Omit<ClipInput, 'start' | 'duration' | 'id'>, seconds: number) => {
    const dur = secondsToFrames(seconds, tl.fps);
    const start = freeStart(track, frame, dur);
    const clip = makeClip({ ...input, start, duration: dur });
    if (apply((t) => addClip(t, track.id, clip))) { select(clip.id); setFrame(start); }
  };
  const savePreset = () => {
    if (!sel || sel.type !== 'text') return;
    const next = [...presets.filter((p) => p.name !== presetName), { name: presetName, style: resolveTextStyle(tl, sel), template: sel.template, animation: sel.animation }];
    try { localStorage.setItem(PRESET_KEY, JSON.stringify(next)); } catch { /* storage unavailable: preset lasts this session */ }
    setPresets(next);
    setPresetName('');
    toast('ok', 'Preset saved in this browser');
  };

  return (
    <>
      <StageHeader title="Motion graphics" description="Titles, lower thirds, callouts and animated text stay editable on the Graphics track and are rendered by the same engine as captions. Added at the playhead." />
      <div className="px-4 sm:px-6 pb-8 grid gap-4 xl:grid-cols-[minmax(0,1fr)_380px]">
        <div className="flex flex-col gap-4 min-w-0">
          <Panel title="Add">
            <div className="flex flex-wrap gap-2">
              {TEMPLATES.map((t) => <Button key={t.id} onClick={() => add(t.make(), t.seconds)}><t.icon size={14} />{t.label}</Button>)}
              {images.length > 0 && (
                <Select aria-label="Add logo or image" value="" onChange={(e) => e.target.value && add({ type: 'media', assetId: e.target.value, label: map.get(e.target.value)?.name, transform: { x: 0.9, y: 0.1, scale: 0.15, opacity: 1 }, fadeIn: 6, fadeOut: 6 }, 4)} className="w-44">
                  <option value="">+ Logo / image…</option>{images.map((i) => <option key={i.id} value={i.id}>{i.name}</option>)}
                </Select>
              )}
              {presets.map((p) => <Button key={p.name} variant="ghost" onClick={() => add({ type: 'text', template: p.template, animation: p.animation, style: p.style, text: p.name }, 3)}>{p.name}</Button>)}
            </div>
          </Panel>
          <Panel title="Preview"><Player tl={tl} assets={map} /></Panel>
          <Panel title="Graphics on the timeline" bodyClass="p-0">
            {!track.clips.length ? <div className="p-3"><Empty title="No graphics yet">Move the playhead to where a graphic should appear and choose a template above.</Empty></div> : (
              <ul className="divide-y divide-line">
                {track.clips.map((c) => (
                  <li key={c.id}>
                    <button onClick={() => { select(c.id); setFrame(c.start); }} className={cx('w-full flex items-center gap-3 px-3 py-1.5 text-left', selected === c.id ? 'bg-raised' : 'hover:bg-hover')}>
                      <span className="tc text-[12px] text-dim">{formatTimecode(c.start, tl.fps)}</span>
                      <span className="flex-1 truncate">{c.text ?? c.label ?? map.get(c.assetId ?? '')?.name}</span>
                      <span className="text-[11px] text-faint">{c.template ?? c.type} · {(c.duration / tl.fps).toFixed(1)} s</span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </Panel>
        </div>
        <Panel title="Properties">
          <Inspector tl={tl} assets={map} />
          {sel?.type === 'text' && (
            <form className="flex gap-2 mt-4 pt-3 border-t border-line" onSubmit={(e) => { e.preventDefault(); savePreset(); }}>
              <Input placeholder="Preset name" value={presetName} onChange={(e) => setPresetName(e.target.value)} aria-label="Preset name" maxLength={40} />
              <Button type="submit" disabled={!presetName.trim()}>Save preset</Button>
            </form>
          )}
        </Panel>
      </div>
    </>
  );
}
