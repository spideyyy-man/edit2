import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useShallow } from 'zustand/react/shallow';
import {
  clipEnd, formatTimecode, isAudioTrack, moveClip, removeClip, snap, snapPoints, splitClip, timelineDuration, trimClip,
  type Clip, type Timeline, type Track,
} from '@cutroom/shared';
import { Eye, EyeOff, Magnet, Minus, Plus, Redo2, Scissors, Trash2, Undo2, Volume2, VolumeX } from 'lucide-react';
import type { Asset } from '../api';
import { useEditor } from '../store';
import { cx, IconButton } from '../ui';
import { Waveform } from './Waveform';

// On a phone the full header took half of the timeline.
const phone = window.matchMedia('(max-width: 639px)');
const usePhone = () => useSyncExternalStore((f) => { phone.addEventListener('change', f); return () => phone.removeEventListener('change', f); }, () => phone.matches);
const RULER_H = 24;
const rowH = (t: Track) => (t.kind === 'caption' || t.kind === 'graphics' ? 30 : 42);
const KIND_COLOR: Record<string, string> = {
  video: 'var(--color-t-video)', broll: 'var(--color-t-broll)', graphics: 'var(--color-t-graphics)', caption: 'var(--color-t-caption)',
  dialogue: 'var(--color-t-dialogue)', music: 'var(--color-t-music)', sfx: 'var(--color-t-sfx)',
};

type Drag = { mode: 'move' | 'trimStart' | 'trimEnd'; clip: Clip; trackId: string; x0: number; frame: number; targetTrack: string; moved: boolean };

export function clipLabel(c: Clip, assets: Map<string, Asset>) {
  return c.label || c.text || (c.assetId ? assets.get(c.assetId)?.name : '') || (c.type === 'shape' ? 'Shape' : 'Clip');
}

export function TimelineEditor({ tl, assets, className }: { tl: Timeline; assets: Map<string, Asset>; className?: string }) {
  // Not the playhead: it moves on every drawn frame, and would redraw every clip and waveform with it. Playhead and Ruler follow it.
  const { selected, snapping, past, future } = useEditor(useShallow((s) => ({ selected: s.selected, snapping: s.snapping, past: s.past.length, future: s.future.length })));
  const { apply, select, setFrame, setPlaying, undo, redo, setSnapping } = useEditor.getState();
  const small = usePhone();
  const headerW = small ? 72 : 184;
  const [pps, setPps] = useState(40); // pixels per second
  const [drag, setDrag] = useState<Drag | null>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const fps = tl.fps;
  const duration = timelineDuration(tl);
  const width = Math.max((duration / fps + 10) * pps, 600);
  const f2x = useCallback((f: number) => (f / fps) * pps, [fps, pps]);
  const x2f = useCallback((x: number) => (x / pps) * fps, [fps, pps]);

  const rowTops = useMemo(() => {
    let y = 0;
    return tl.tracks.map((t) => { const top = y; y += rowH(t); return top; });
  }, [tl.tracks]);
  const trackAtY = (y: number) => {
    for (let i = tl.tracks.length - 1; i >= 0; i--) if (y >= rowTops[i]!) return tl.tracks[i]!;
    return tl.tracks[0]!;
  };

  // ----- drag handling -----
  useEffect(() => {
    if (!drag) return;
    const onMove = (e: PointerEvent) => {
      const df = Math.round(x2f(e.clientX - drag.x0));
      const thr = x2f(8);
      const pts = snapping ? snapPoints(tl, drag.clip.id, useEditor.getState().frame) : [];
      let f: number;
      if (drag.mode === 'move') {
        const s = drag.clip.start + df;
        const snappedStart = snap(s, pts, thr);
        const snappedEnd = snap(s + drag.clip.duration, pts, thr) - drag.clip.duration;
        f = snappedStart !== s ? snappedStart : snappedEnd !== s ? snappedEnd : s;
      } else f = snap((drag.mode === 'trimStart' ? drag.clip.start : clipEnd(drag.clip)) + df, pts, thr);
      const rect = scroller.current!.getBoundingClientRect();
      const t = trackAtY(e.clientY - rect.top - RULER_H + scroller.current!.scrollTop);
      const src = tl.tracks.find((x) => x.id === drag.trackId)!;
      const targetTrack = drag.mode === 'move' && isAudioTrack(t.kind) === isAudioTrack(src.kind) ? t.id : drag.trackId;
      setDrag({ ...drag, frame: Math.max(0, f), targetTrack, moved: drag.moved || Math.abs(e.clientX - drag.x0) > 2 });
    };
    const onUp = () => {
      if (drag.moved)
        apply((t) => drag.mode === 'move' ? moveClip(t, drag.clip.id, drag.frame, drag.targetTrack) : trimClip(t, drag.clip.id, drag.mode === 'trimStart' ? 'start' : 'end', drag.frame));
      setDrag(null);
    };
    const onCancel = () => setDrag(null); // the browser took the finger to scroll: nothing was dropped
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp, { once: true });
    window.addEventListener('pointercancel', onCancel);
    return () => { window.removeEventListener('pointermove', onMove); window.removeEventListener('pointerup', onUp); window.removeEventListener('pointercancel', onCancel); };
  }, [drag, tl, snapping, x2f, apply]);

  const startDrag = (e: React.PointerEvent, clip: Clip, track: Track, mode: Drag['mode']) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    select(clip.id);
    setDrag({ mode, clip, trackId: track.id, x0: e.clientX, frame: mode === 'trimEnd' ? clipEnd(clip) : clip.start, targetTrack: track.id, moved: false });
  };

  const split = useCallback(() => {
    const s = useEditor.getState();
    const f = s.frame;
    const target = s.selected && tl.tracks.flatMap((t) => t.clips).find((c) => c.id === s.selected && f > c.start && f < clipEnd(c));
    const clips = target ? [target] : tl.tracks.flatMap((t) => t.clips.filter((c) => f > c.start && f < clipEnd(c)));
    if (!clips.length) return s.toast('info', 'Place the playhead over a clip to split');
    apply((t) => clips.reduce((acc, c) => splitClip(acc, c.id, f).timeline, t));
  }, [tl, apply]);

  const del = useCallback(() => {
    const id = useEditor.getState().selected;
    if (id && apply((t) => removeClip(t, id))) select(null);
  }, [apply, select]);

  // ----- keyboard -----
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.target instanceof Element && e.target.closest('input, textarea, select, [contenteditable], dialog')) return;
      const s = useEditor.getState();
      const mod = e.ctrlKey || e.metaKey;
      if (e.code === 'Space') { if (e.target instanceof Element && e.target.closest('button, a, summary')) return; e.preventDefault(); s.setPlaying(!s.playing); }
      else if (mod && e.key.toLowerCase() === 'z') { e.preventDefault(); (e.shiftKey ? redo : undo)(); }
      else if (mod && e.key.toLowerCase() === 'y') { e.preventDefault(); redo(); }
      else if (e.key === 's' && !mod) split();
      else if (e.key === 'Delete' || e.key === 'Backspace') del();
      else if (e.key === 'ArrowLeft') { s.setPlaying(false); s.setFrame(s.frame - (e.shiftKey ? fps : 1)); }
      else if (e.key === 'ArrowRight') { s.setPlaying(false); s.setFrame(s.frame + (e.shiftKey ? fps : 1)); }
      else if (e.key === 'Home') { e.preventDefault(); s.setPlaying(false); s.setFrame(0); }
      else if (e.key === 'End') { e.preventDefault(); s.setPlaying(false); s.setFrame(duration); }
      else if (e.key === '=' || e.key === '+') setPps((p) => Math.min(400, p * 1.4));
      else if (e.key === '-') setPps((p) => Math.max(4, p / 1.4));
      else if (e.key === 'Escape') s.select(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [split, del, undo, redo, fps, duration]);

  // React listens for the wheel passively, so its preventDefault does not stop the browser from zooming the whole page.
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const zoom = (e: WheelEvent) => { if (e.ctrlKey) { e.preventDefault(); setPps((p) => Math.min(400, Math.max(4, p * (e.deltaY < 0 ? 1.15 : 1 / 1.15)))); } };
    el.addEventListener('wheel', zoom, { passive: false });
    return () => el.removeEventListener('wheel', zoom);
  }, []);

  const scrub = (e: React.PointerEvent) => {
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const go = (cx: number) => setFrame(Math.max(0, x2f(cx - rect.left)));
    setPlaying(false);
    go(e.clientX);
    const mv = (ev: PointerEvent) => go(ev.clientX);
    const end = () => { window.removeEventListener('pointermove', mv); window.removeEventListener('pointerup', end); window.removeEventListener('pointercancel', end); };
    window.addEventListener('pointermove', mv);
    window.addEventListener('pointerup', end);
    window.addEventListener('pointercancel', end);
  };

  const tickSec = pps > 120 ? 1 : pps > 40 ? 2 : pps > 15 ? 5 : pps > 6 ? 10 : 30;
  const ticks = Array.from({ length: Math.ceil(width / pps / tickSec) + 1 }, (_, i) => i * tickSec);
  const totalH = rowTops.length ? rowTops[rowTops.length - 1]! + rowH(tl.tracks[tl.tracks.length - 1]!) : 0;
  const toggle = (trackId: string, key: 'muted' | 'hidden' | 'solo') =>
    apply((t) => ({ ...t, tracks: t.tracks.map((x) => (x.id === trackId ? { ...x, [key]: !x[key] } : x)) }));

  return (
    <div className={cx('flex flex-col bg-panel border border-line rounded-[var(--radius-md)] min-h-0', className)}>
      <div className="flex items-center gap-1 min-h-9 px-2 border-b border-line shrink-0">
        <IconButton label="Undo (Ctrl+Z)" onClick={undo} disabled={!past}><Undo2 size={15} /></IconButton>
        <IconButton label="Redo (Ctrl+Shift+Z)" onClick={redo} disabled={!future}><Redo2 size={15} /></IconButton>
        <span className="w-px h-4 bg-line mx-1" />
        <IconButton label="Split at playhead (S)" onClick={split}><Scissors size={15} /></IconButton>
        <IconButton label="Delete selected (Del)" onClick={del} disabled={!selected}><Trash2 size={15} /></IconButton>
        <IconButton label="Snapping" active={snapping} onClick={() => setSnapping(!snapping)}><Magnet size={15} /></IconButton>
        <span className="flex-1" />
        <span className="tc text-[11px] text-faint mr-2 hidden sm:inline">Duration {formatTimecode(duration, fps)}</span>
        <IconButton label="Zoom out (-)" onClick={() => setPps((p) => Math.max(4, p / 1.4))}><Minus size={15} /></IconButton>
        <input type="range" aria-label="Zoom" min={4} max={400} value={pps} onChange={(e) => setPps(Number(e.target.value))} className="w-24 hidden sm:block accent-[var(--color-accent)]" />
        <IconButton label="Zoom in (+)" onClick={() => setPps((p) => Math.min(400, p * 1.4))}><Plus size={15} /></IconButton>
      </div>
      <div ref={scroller} className="relative overflow-auto min-h-0 flex-1 select-none">
        <div className="relative" style={{ width: width + headerW, height: totalH + RULER_H }}>
          {/* ruler */}
          <div className="sticky top-0 z-20 flex h-6 bg-panel border-b border-line" style={{ width: width + headerW }}>
            <div className="sticky left-0 z-10 bg-panel border-r border-line shrink-0" style={{ width: headerW }} />
            <Ruler onPointerDown={scrub} fps={fps} duration={duration}>
              {ticks.map((s) => (
                <div key={s} className="absolute top-0 h-full border-l border-line-strong" style={{ left: s * pps }}>
                  <span className="tc absolute top-1 left-1 text-[10px] text-faint">{formatTimecode(s * fps, fps).slice(3, 8)}</span>
                </div>
              ))}
            </Ruler>
          </div>
          {/* tracks */}
          {tl.tracks.map((track, i) => (
            <div key={track.id} className="absolute left-0 flex border-b border-line" style={{ top: RULER_H + rowTops[i]!, height: rowH(track), width: width + headerW }}>
              <div className={cx('tight sticky left-0 z-10 flex items-center bg-raised border-r border-line shrink-0', small ? 'gap-0.5 px-1' : 'gap-1 px-2')} style={{ width: headerW }}>
                <span className="w-1 self-stretch my-2 rounded" style={{ background: KIND_COLOR[track.kind] }} />
                <span title={track.name} className={cx('flex-1 truncate', small ? 'text-[10px]' : 'text-[12px]', track.hidden || track.muted ? 'text-faint' : 'text-dim')}>{track.name}</span>
                {!isAudioTrack(track.kind) && !(small && (track.kind === 'video' || track.kind === 'broll')) && (
                  <IconButton label={track.hidden ? `Show ${track.name}` : `Hide ${track.name}`} onClick={() => toggle(track.id, 'hidden')} className="h-6 w-6">
                    {track.hidden ? <EyeOff size={13} /> : <Eye size={13} />}
                  </IconButton>
                )}
                {(isAudioTrack(track.kind) || track.kind === 'video' || track.kind === 'broll') && (
                  <>
                    <IconButton label={track.muted ? `Unmute ${track.name}` : `Mute ${track.name}`} active={track.muted} onClick={() => toggle(track.id, 'muted')} className="h-6 w-6">
                      {track.muted ? <VolumeX size={13} /> : <Volume2 size={13} />}
                    </IconButton>
                    {!small && <button aria-label={`Solo ${track.name}`} aria-pressed={track.solo} onClick={() => toggle(track.id, 'solo')}
                      className={cx('h-6 w-6 rounded-[3px] text-[10px] font-bold', track.solo ? 'bg-accent text-accent-fg' : 'text-faint hover:bg-hover')}>S</button>}
                  </>
                )}
              </div>
              <div className="relative flex-1" onPointerDown={(e) => { if (e.target === e.currentTarget) { select(null); scrub(e); } }}>
                {track.clips.map((c) => {
                  const ghost = drag?.clip.id === c.id && drag.moved;
                  if (ghost && drag.targetTrack !== track.id) return null;
                  let start = c.start, dur = c.duration;
                  if (ghost) {
                    if (drag.mode === 'move') start = drag.frame;
                    else if (drag.mode === 'trimStart') { start = Math.min(drag.frame, clipEnd(c) - 1); dur = clipEnd(c) - start; }
                    else dur = Math.max(1, drag.frame - c.start);
                  }
                  return <ClipBox key={c.id} clip={c} track={track} assets={assets} left={f2x(start)} width={Math.max(3, f2x(dur))} fps={fps}
                    selected={selected === c.id} ghost={ghost} onDown={(e, mode) => startDrag(e, c, track, mode)} />;
                })}
                {drag?.moved && drag.mode === 'move' && drag.targetTrack === track.id && drag.trackId !== track.id && (
                  <ClipBox clip={drag.clip} track={track} assets={assets} left={f2x(drag.frame)} width={f2x(drag.clip.duration)} fps={fps} selected ghost onDown={() => {}} />
                )}
              </div>
            </div>
          ))}
          <Playhead f2x={f2x} headerW={headerW} height={totalH + RULER_H} scroller={scroller} />
        </div>
      </div>
    </div>
  );
}

/** The time ruler. Arrow keys, Home and End move it (see the editor's shortcuts). */
function Ruler({ onPointerDown, fps, duration, children }: { onPointerDown: (e: React.PointerEvent) => void; fps: number; duration: number; children: React.ReactNode }) {
  const frame = useEditor((s) => Math.round(s.frame));
  return (
    <div className="relative flex-1 cursor-text touch-none" onPointerDown={onPointerDown} role="slider" aria-label="Playhead" tabIndex={0}
      aria-valuemin={0} aria-valuemax={Math.max(duration, frame)} aria-valuenow={frame} aria-valuetext={formatTimecode(frame, fps)}>{children}</div>
  );
}

function Playhead({ f2x, headerW, height, scroller }: { f2x: (f: number) => number; headerW: number; height: number; scroller: React.RefObject<HTMLDivElement> }) {
  const x = f2x(useEditor((s) => s.frame)) + headerW;
  // Keep the playhead in view during playback.
  useEffect(() => {
    const sc = scroller.current;
    if (!sc) return;
    if (x > sc.scrollLeft + sc.clientWidth - 40 || x < sc.scrollLeft + headerW) sc.scrollLeft = Math.max(0, x - headerW - 80);
  }, [x, headerW, scroller]);
  return (
    <div className="absolute top-0 z-30 w-px bg-accent pointer-events-none" style={{ left: x, height }}>
      <div className="absolute -left-[5px] top-0 w-[11px] h-[8px] bg-accent [clip-path:polygon(0_0,100%_0,50%_100%)]" />
    </div>
  );
}

function ClipBox({ clip, track, assets, left, width, fps, selected, ghost, onDown }: {
  clip: Clip; track: Track; assets: Map<string, Asset>; left: number; width: number; fps: number; selected: boolean; ghost: boolean;
  onDown: (e: React.PointerEvent, mode: Drag['mode']) => void;
}) {
  const asset = clip.assetId ? assets.get(clip.assetId) : undefined;
  const missing = clip.type === 'media' && (!asset || asset.status === 'failed');
  const audio = isAudioTrack(track.kind) && asset?.metadata.hasAudio;
  return (
    <div
      role="button" tabIndex={0} aria-label={`${clipLabel(clip, assets)}, ${formatTimecode(clip.start, fps)}`} aria-pressed={selected}
      onPointerDown={(e) => onDown(e, 'move')}
      onKeyDown={(e) => { if (e.key === 'Enter') useEditor.getState().select(clip.id); }}
      className={cx('absolute top-[3px] bottom-[3px] rounded-[3px] overflow-hidden cursor-grab active:cursor-grabbing border text-[11px]',
        selected ? 'touch-none border-accent ring-1 ring-accent' : 'border-black/40', ghost && 'opacity-80', missing && 'bg-[repeating-linear-gradient(45deg,#4a1f1f,#4a1f1f_6px,#3a1818_6px,#3a1818_12px)]')}
      style={{ left, width, background: missing ? undefined : KIND_COLOR[track.kind] }}
    >
      {audio && asset && width > 20 && (
        <Waveform assetId={asset.id} from={clip.sourceIn / fps} to={(clip.sourceIn + clip.duration) / fps} color="rgba(255,255,255,0.35)" className="absolute inset-0" height={36} />
      )}
      <div className="relative px-1.5 pt-0.5 truncate text-white/90">{missing ? 'Missing media' : clipLabel(clip, assets)}</div>
      {clip.origin !== 'manual' && width > 60 && <span className="absolute right-1 bottom-0.5 text-[9px] text-white/50">{clip.origin === 'ai' ? 'AI' : 'auto'}</span>}
      <div className={cx('absolute left-0 top-0 bottom-0 w-1.5 touch-none cursor-ew-resize hover:bg-white/30', selected && '[@media(pointer:coarse)]:w-4')} onPointerDown={(e) => onDown(e, 'trimStart')} aria-hidden />
      <div className={cx('absolute right-0 top-0 bottom-0 w-1.5 touch-none cursor-ew-resize hover:bg-white/30', selected && '[@media(pointer:coarse)]:w-4')} onPointerDown={(e) => onDown(e, 'trimEnd')} aria-hidden />
    </div>
  );
}
