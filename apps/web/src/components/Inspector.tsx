import { ANIMATIONS, clipEnd, findClip, formatTimecode, GRAPHIC_TEMPLATES, isAudioTrack, parseTimecode, resolveTextStyle, updateClip, type Clip, type TextStyle, type Timeline } from '@cutroom/shared';
import { useEffect, useId, useState } from 'react';
import type { Asset } from '../api';
import { useEditor } from '../store';
import { Field, Input, Select, Textarea } from '../ui';
import { clipLabel } from './TimelineEditor';

export const FONTS = ['Arial', 'Helvetica', 'Segoe UI', 'Verdana', 'Georgia', 'Times New Roman', 'Impact', 'Trebuchet MS', 'Courier New'];

/** Timecode input that commits on blur/Enter and rejects invalid values. */
export function TimeInput({ frames, fps, onChange, label }: { frames: number; fps: number; onChange: (f: number) => void; label: string }) {
  const [v, setV] = useState(formatTimecode(frames, fps));
  const [bad, setBad] = useState(false);
  const why = useId();
  useEffect(() => { setV(formatTimecode(frames, fps)); setBad(false); }, [frames, fps]);
  const commit = () => {
    const f = parseTimecode(v, fps);
    if (f === null) return setBad(true);
    setBad(false);
    if (f !== frames) onChange(f);
  };
  return (
    <Field label={label}>
      <Input className={`tc ${bad ? 'border-bad' : ''}`} value={v} onChange={(e) => setV(e.target.value)} onBlur={commit}
        onKeyDown={(e) => e.key === 'Enter' && commit()} aria-invalid={bad} aria-describedby={bad ? why : undefined} />
      {bad && <span id={why} role="alert" className="text-[11px] text-bad">Use hh:mm:ss:ff, for example 00:00:12:00</span>}
    </Field>
  );
}

function Num({ label, value, onChange, min, max, step = 1, suffix }: { label: string; value: number; onChange: (n: number) => void; min: number; max: number; step?: number; suffix?: string }) {
  return (
    <Field label={`${label}${suffix ? ` (${suffix})` : ''}`}>
      <div className="flex items-center gap-2">
        <input type="range" min={min} max={max} step={step} value={value} onChange={(e) => onChange(Number(e.target.value))} className="flex-1 accent-[var(--color-accent)]" aria-label={label} />
        <span className="tc w-12 text-right text-[12px] text-dim">{Number.isInteger(step) ? value : value.toFixed(2)}</span>
      </div>
    </Field>
  );
}

export function StyleFields({ style, onChange }: { style: TextStyle; onChange: (s: Partial<TextStyle>) => void }) {
  return (
    <div className="grid grid-cols-2 gap-3">
      <Field label="Font"><Select value={style.font} onChange={(e) => onChange({ font: e.target.value })}>{FONTS.map((f) => <option key={f}>{f}</option>)}</Select></Field>
      <Num label="Size" value={style.size} min={12} max={200} onChange={(size) => onChange({ size })} suffix="px" />
      <Field label="Text colour"><Input type="color" value={style.color.toLowerCase()} onChange={(e) => onChange({ color: e.target.value.toUpperCase() })} className="p-0.5" /></Field>
      <Field label="Highlight colour"><Input type="color" value={style.accent.toLowerCase()} onChange={(e) => onChange({ accent: e.target.value.toUpperCase() })} className="p-0.5" /></Field>
      <Field label="Background">
        <div className="flex gap-2 items-center">
          <input type="checkbox" checked={!!style.background} onChange={(e) => onChange({ background: e.target.checked ? '#111111' : null })} aria-label="Use background box" />
          <Input type="color" disabled={!style.background} value={(style.background ?? '#111111').toLowerCase()} onChange={(e) => onChange({ background: e.target.value.toUpperCase() })} className="p-0.5" />
        </div>
      </Field>
      <Num label="Box opacity" value={style.backgroundOpacity} min={0} max={1} step={0.05} onChange={(backgroundOpacity) => onChange({ backgroundOpacity })} />
      <Num label="Outline" value={style.outline} min={0} max={10} onChange={(outline) => onChange({ outline })} suffix="px" />
      <Field label="Weight"><Select value={style.bold ? 'bold' : 'regular'} onChange={(e) => onChange({ bold: e.target.value === 'bold' })}><option value="bold">Bold</option><option value="regular">Regular</option></Select></Field>
      <Num label="Horizontal" value={style.x} min={0} max={1} step={0.01} onChange={(x) => onChange({ x })} />
      <Num label="Vertical" value={style.y} min={0} max={1} step={0.01} onChange={(y) => onChange({ y })} />
      <Field label="Align"><Select value={style.align} onChange={(e) => onChange({ align: e.target.value as TextStyle['align'] })}><option value="left">Left</option><option value="center">Center</option><option value="right">Right</option></Select></Field>
    </div>
  );
}

export function Inspector({ tl, assets }: { tl: Timeline; assets: Map<string, Asset> }) {
  const selected = useEditor((s) => s.selected);
  const apply = useEditor((s) => s.apply);
  const found = selected ? findClip(tl, selected) : null;
  if (!found) return <p className="text-dim text-[12px]">Select a clip on the timeline to edit its properties. Shortcuts: Space play, S split, Del delete, Ctrl+Z undo, arrows step frames.</p>;
  const { clip, track } = found;
  const fps = tl.fps;
  const set = (patch: Partial<Clip>, what = Object.keys(patch).join()) => apply((t) => updateClip(t, clip.id, patch), `${clip.id} ${what}`);
  const audio = isAudioTrack(track.kind);
  const asset = clip.assetId ? assets.get(clip.assetId) : undefined;
  return (
    <div className="flex flex-col gap-3">
      <div>
        <div className="font-medium truncate">{clipLabel(clip, assets)}</div>
        <div className="text-[11px] text-faint">{track.name} · {clip.type}{clip.origin !== 'manual' ? ` · created by ${clip.origin === 'ai' ? 'AI' : 'rule'}` : ''}</div>
      </div>
      <div className="grid grid-cols-2 gap-3">
        <TimeInput label="Start" frames={clip.start} fps={fps} onChange={(start) => set({ start })} />
        <TimeInput label="Duration" frames={clip.duration} fps={fps} onChange={(duration) => set({ duration: Math.max(1, duration) })} />
        {clip.type === 'media' && asset?.kind !== 'image' && <TimeInput label="Source in" frames={clip.sourceIn} fps={fps} onChange={(sourceIn) => set({ sourceIn })} />}
        <TimeInput label="Fade in" frames={clip.fadeIn} fps={fps} onChange={(fadeIn) => set({ fadeIn })} />
        {!audio && clip.type === 'media' && track.clips.some((c) => c.type === 'media' && clipEnd(c) === clip.start) &&
          <TimeInput label="Dissolve from previous clip" frames={clip.dissolve} fps={fps} onChange={(dissolve) => set({ dissolve })} />}
        <TimeInput label="Fade out" frames={clip.fadeOut} fps={fps} onChange={(fadeOut) => set({ fadeOut })} />
      </div>
      {clip.type === 'text' && (
        <>
          <Field label="Text"><Textarea value={clip.text ?? ''} onChange={(e) => set({ text: e.target.value, words: undefined })} rows={2} /></Field>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Template"><Select value={clip.template ?? 'plain'} onChange={(e) => set({ template: e.target.value as Clip['template'] })}>{GRAPHIC_TEMPLATES.map((t) => <option key={t}>{t}</option>)}</Select></Field>
            <Field label="Animation"><Select value={clip.animation} onChange={(e) => set({ animation: e.target.value as Clip['animation'] })}>{ANIMATIONS.map((a) => <option key={a}>{a}</option>)}</Select></Field>
          </div>
          <StyleFields style={resolveTextStyle(tl, clip)} onChange={(s) => set({ style: { ...(clip.style ?? {}), ...s } }, Object.keys(s).join())} />
        </>
      )}
      {clip.type === 'shape' && clip.shape && (
        <div className="grid grid-cols-2 gap-3">
          <Field label="Colour"><Input type="color" value={clip.shape.color.toLowerCase()} onChange={(e) => set({ shape: { ...clip.shape!, color: e.target.value.toUpperCase() } })} className="p-0.5" /></Field>
          <Num label="Width" value={clip.shape.w} min={0.01} max={1} step={0.01} onChange={(w) => set({ shape: { ...clip.shape!, w } }, 'w')} />
          <Num label="Height" value={clip.shape.h} min={0.01} max={1} step={0.01} onChange={(h) => set({ shape: { ...clip.shape!, h } }, 'h')} />
        </div>
      )}
      {(clip.type === 'media' || clip.type === 'shape') && !audio && (
        <div className="grid grid-cols-2 gap-3">
          <Num label="Position X" value={clip.transform.x} min={-0.5} max={1.5} step={0.01} onChange={(x) => set({ transform: { ...clip.transform, x } }, 'x')} />
          <Num label="Position Y" value={clip.transform.y} min={-0.5} max={1.5} step={0.01} onChange={(y) => set({ transform: { ...clip.transform, y } }, 'y')} />
          {clip.type === 'media' && <Num label="Scale" value={clip.transform.scale} min={0.05} max={3} step={0.01} onChange={(scale) => set({ transform: { ...clip.transform, scale } }, 'scale')} />}
          <Num label="Opacity" value={clip.transform.opacity} min={0} max={1} step={0.01} onChange={(opacity) => set({ transform: { ...clip.transform, opacity } }, 'opacity')} />
        </div>
      )}
      {clip.type === 'media' && (audio || asset?.metadata.hasAudio) && <AudioFields clip={clip} set={set} />}
    </div>
  );
}

export function AudioFields({ clip, set }: { clip: Clip; set: (p: Partial<Clip>, what?: string) => void }) {
  const eq = clip.eq ?? { low: 0, mid: 0, high: 0 };
  const db = clip.volume > 0 ? 20 * Math.log10(clip.volume) : -Infinity;
  return (
    <div className="grid grid-cols-2 gap-3">
      <Field label={`Gain (${Number.isFinite(db) ? `${db >= 0 ? '+' : ''}${db.toFixed(1)} dB` : 'muted'})`}>
        <input type="range" min={0} max={4} step={0.01} value={clip.volume} onChange={(e) => set({ volume: Number(e.target.value) })} aria-label="Clip gain" className="accent-[var(--color-accent)]" />
      </Field>
      <Field label="Noise reduction">
        <label className="flex items-center gap-2 h-8"><input type="checkbox" checked={clip.denoise} onChange={(e) => set({ denoise: e.target.checked })} />Voice cleanup (render)</label>
      </Field>
      {(['low', 'mid', 'high'] as const).map((b) => (
        <Field key={b} label={`EQ ${b} (${eq[b] > 0 ? '+' : ''}${eq[b]} dB)`}>
          <input type="range" min={-12} max={12} step={1} value={eq[b]} onChange={(e) => set({ eq: { ...eq, [b]: Number(e.target.value) } }, `eq ${b}`)} aria-label={`EQ ${b}`} className="accent-[var(--color-accent)]" />
        </Field>
      ))}
    </div>
  );
}
