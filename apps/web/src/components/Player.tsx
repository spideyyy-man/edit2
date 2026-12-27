import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { clipEnd, isAudioTrack, pictureOf, resolveTextStyle, timelineDuration, formatTimecode, type Clip, type Timeline, type Track } from '@cutroom/shared';
import { Pause, Play, SkipBack, SkipForward } from 'lucide-react';
import { fileUrl, type Asset } from '../api';
import { useEditor } from '../store';
import { IconButton } from '../ui';

// Live preview: composes the timeline in the browser with <video>/<audio> elements and HTML text.
// It is an approximation for editing; the exact output is the server render (Preview render in QC/Export).

const LOOKAHEAD = 1.5; // seconds: mount upcoming clips early so they are buffered at the cut

function audibleTracks(tl: Timeline) {
  const solo = tl.tracks.some((t) => t.solo);
  return new Set(tl.tracks.filter((t) => (solo ? t.solo : !t.muted)).map((t) => t.id));
}

/** `clip` sounds; `end` is the frame its picture leaves, later than the clip's own end under a dissolve. */
function MediaEl({ clip, end, track, asset, fps, frame, playing, audible, visual, style }: {
  clip: Clip; end: number; track: Track; asset: Asset; fps: number; frame: number; playing: boolean; audible: boolean; visual: boolean; style?: CSSProperties;
}) {
  const ref = useRef<HTMLVideoElement & HTMLAudioElement>(null);
  const active = frame >= clip.start && frame < end;
  const local = Math.max(0, frame - clip.start);
  // Past the end of the footage (a dissolve from a full-length clip) the last frame holds, as in the render.
  const lastFrame = Math.max(0, (Number(asset.metadata?.duration) || Infinity) - 1 / fps);
  const held = (clip.sourceIn + local) / fps >= lastFrame;
  const target = held ? lastFrame : (clip.sourceIn + local) / fps;
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    // Fades approximate the render: linear gain ramps.
    let gain = local < clip.duration ? clip.volume * track.volume : 0;
    if (clip.fadeIn && local < clip.fadeIn) gain *= local / clip.fadeIn;
    if (clip.fadeOut && clip.duration - local < clip.fadeOut) gain *= (clip.duration - local) / clip.fadeOut;
    el.volume = Math.max(0, Math.min(1, gain)); // shortcut: browser preview caps gain at 100%; the render applies the full value.
    el.muted = !audible || gain === 0;
    if (!active) {
      if (!el.paused) el.pause();
      if (Math.abs(el.currentTime - clip.sourceIn / fps) > 0.05) el.currentTime = clip.sourceIn / fps;
      return;
    }
    const run = playing && !held; // playing an ended video would start it over
    if (Math.abs(el.currentTime - target) > (run ? 0.2 : 0.001)) el.currentTime = target;
    if (run && el.paused) void el.play().catch(() => {});
    if (!run && !el.paused) el.pause();
  }, [active, playing, held, target, audible, clip, track.volume, local, fps]);
  const src = fileUrl(asset.id, asset.kind === 'video' ? 'preview' : 'original');
  if (asset.kind === 'audio') return <audio ref={ref} src={src} preload="auto" />;
  return (
    <video ref={ref} src={src} preload="auto" playsInline
      className="absolute pointer-events-none" style={{ ...style, visibility: active && visual ? 'visible' : 'hidden' }} />
  );
}

function boxStyle(clip: Clip, W: number, H: number, frame: number): CSSProperties {
  const t = clip.transform;
  const local = frame - clip.start;
  let opacity = t.opacity;
  if (clip.fadeIn && local < clip.fadeIn) opacity *= local / clip.fadeIn;
  if (clip.fadeOut && clip.duration - local < clip.fadeOut) opacity *= (clip.duration - local) / clip.fadeOut;
  if (clip.focus) { // filled and cropped at the focus, zoomed about it: the same framing the render makes
    const at = `${clip.focus.x * 100}% ${clip.focus.y * 100}%`;
    return { left: 0, top: 0, width: '100%', height: '100%', objectFit: 'cover', objectPosition: at, transform: `scale(${Math.max(1, t.scale)})`, transformOrigin: at, opacity };
  }
  return {
    left: `${t.x * 100}%`, top: `${t.y * 100}%`, width: `${t.scale * 100}%`, height: `${t.scale * 100}%`,
    transform: 'translate(-50%,-50%)', objectFit: 'contain', opacity, aspectRatio: `${W}/${H}`,
  };
}

function TextLayer({ tl, clip, frame, scale }: { tl: Timeline; clip: Clip; frame: number; scale: number }) {
  const st = resolveTextStyle(tl, clip);
  const local = frame - clip.start;
  const fps = tl.fps;
  const fade = Math.min(0.3 * fps, clip.duration / 3);
  let opacity = 1;
  let dy = 0;
  let s = 1;
  if (clip.animation === 'fade' || clip.animation === 'slideUp') opacity = Math.min(1, local / fade, (clip.duration - local) / fade);
  if (clip.animation === 'slideUp') dy = Math.max(0, 1 - local / fade) * tl.height * 0.05;
  if (clip.animation === 'pop') s = local < 0.12 * fps ? 0.7 + (local / (0.12 * fps)) * 0.4 : local < 0.22 * fps ? 1.1 - ((local - 0.12 * fps) / (0.1 * fps)) * 0.1 : 1;
  let content: React.ReactNode = clip.text;
  if (clip.words?.length && (clip.animation === 'wordByWord' || clip.template === 'highlight' || clip.template === 'kinetic'))
    content = clip.words.map((w, i) => <span key={i} style={{ color: local >= w.start ? st.accent : st.color }}>{w.text} </span>);
  else if (clip.animation === 'typewriter' || clip.animation === 'wordByWord') {
    const parts = (clip.text ?? '').split(/\s+/);
    content = parts.slice(0, Math.min(parts.length, Math.floor((local / clip.duration) * parts.length) + 1)).join(' ');
  }
  const anchorX = st.align === 'left' ? '0%' : st.align === 'right' ? '-100%' : '-50%';
  const bg = st.background ? `${st.background}${Math.round(st.backgroundOpacity * 255).toString(16).padStart(2, '0')}` : 'transparent';
  return (
    <div className="absolute whitespace-pre-wrap pointer-events-none" style={{
      left: `${st.x * 100}%`, top: `${st.y * 100}%`, transform: `translate(${anchorX}, calc(-100% + ${dy * scale}px)) scale(${s})`,
      fontFamily: st.font, fontSize: st.size * scale, fontWeight: st.bold ? 700 : 400, color: st.color, opacity, textAlign: st.align,
      background: bg, padding: st.background ? `${st.size * 0.2 * scale}px ${st.size * 0.3 * scale}px` : 0, maxWidth: '90%', lineHeight: 1.15,
      WebkitTextStroke: !st.background && st.outline ? `${st.outline * scale * 0.5}px #000` : undefined, paintOrder: 'stroke fill',
    }}>{content}</div>
  );
}

export function Player({ tl, assets, className, compact }: { tl: Timeline; assets: Map<string, Asset>; className?: string; compact?: boolean }) {
  const frame = useEditor((s) => s.frame);
  const playing = useEditor((s) => s.playing);
  const setFrame = useEditor((s) => s.setFrame);
  const setPlaying = useEditor((s) => s.setPlaying);
  const duration = timelineDuration(tl);
  const boxRef = useRef<HTMLDivElement>(null);
  const [scale, setScale] = useState(0.3);

  useEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setScale(el.clientWidth / tl.width));
    ro.observe(el);
    return () => ro.disconnect();
  }, [tl.width]);

  // Master clock: wall time drives the playhead; media elements follow it.
  useEffect(() => {
    if (!playing) return;
    let raf = 0;
    let t0 = performance.now();
    let last = useEditor.getState().frame;
    let f0 = last >= duration ? 0 : last;
    const tick = (now: number) => {
      // Someone moved the playhead (Go to start, a caption in the list): carry on from there.
      const at = useEditor.getState().frame;
      if (at !== last) { f0 = at; t0 = now; }
      const f = f0 + ((now - t0) / 1000) * tl.fps;
      if (f >= duration) {
        setFrame(duration);
        setPlaying(false);
        return;
      }
      setFrame(f);
      last = useEditor.getState().frame;
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [playing, duration, tl.fps, setFrame, setPlaying]);
  useEffect(() => () => setPlaying(false), [setPlaying]);

  const sounding = useMemo(() => audibleTracks(tl), [tl]);
  const look = LOOKAHEAD * tl.fps;
  const media: React.ReactNode[] = [];
  const overlays: React.ReactNode[] = [];
  tl.tracks.forEach((track, ti) => {
    for (const clip of track.clips) {
      const pic = pictureOf(track, clip);
      const near = frame >= clip.start - look && frame < clipEnd(pic);
      const active = frame >= clip.start && frame < clipEnd(pic);
      const z = 2 * ti + (frame < clip.start + pic.fadeIn ? 1 : 0); // over the clip it dissolves from
      if (clip.type === 'media' && clip.assetId && near) {
        const a = assets.get(clip.assetId);
        if (!a || a.status !== 'ready') continue;
        if (a.kind === 'image') {
          if (active && !track.hidden)
            overlays.push(<img key={clip.id} src={fileUrl(a.id)} alt="" className="absolute pointer-events-none" style={{ ...boxStyle(pic, tl.width, tl.height, frame), zIndex: z }} />);
          continue;
        }
        const audible = sounding.has(track.id) && (!!a.metadata.hasAudio);
        media.push(<MediaEl key={clip.id} clip={clip} end={clipEnd(pic)} track={track} asset={a} fps={tl.fps} frame={frame} playing={playing} audible={audible}
          visual={!isAudioTrack(track.kind) && !track.hidden} style={{ ...boxStyle(pic, tl.width, tl.height, frame), zIndex: z }} />);
      } else if (active && !track.hidden && clip.type === 'text') {
        overlays.push(<div key={clip.id} className="absolute inset-0" style={{ zIndex: 100 + ti }}><TextLayer tl={tl} clip={clip} frame={frame} scale={scale} /></div>);
      } else if (active && !track.hidden && clip.type === 'shape' && clip.shape) {
        overlays.push(<div key={clip.id} className="absolute pointer-events-none" style={{
          left: `${clip.transform.x * 100}%`, top: `${clip.transform.y * 100}%`, width: `${clip.shape.w * 100}%`, height: `${clip.shape.h * 100}%`,
          transform: 'translate(-50%,-50%)', background: clip.shape.color, opacity: clip.transform.opacity, zIndex: 2 * ti,
        }} />);
      }
    }
  });

  return (
    <div className={className}>
      <div className="relative w-full bg-black overflow-hidden rounded-[var(--radius-sm)] border border-line" style={{ aspectRatio: `${tl.width}/${tl.height}`, maxWidth: compact ? `${Math.round((360 * tl.width) / tl.height)}px` : undefined, marginInline: 'auto' }} ref={boxRef}>
        {media}
        {overlays}
        {duration === 0 && <div className="absolute inset-0 grid place-items-center text-faint text-[12px]">Timeline is empty</div>}
      </div>
      <div className="flex flex-wrap items-center gap-1 mt-1.5">
        <IconButton label="Go to start" onClick={() => setFrame(0)}><SkipBack size={14} /></IconButton>
        <IconButton label={playing ? 'Pause (Space)' : 'Play (Space)'} onClick={() => setPlaying(!playing)} disabled={duration === 0}>
          {playing ? <Pause size={15} /> : <Play size={15} />}
        </IconButton>
        <IconButton label="Go to end" onClick={() => setFrame(duration)}><SkipForward size={14} /></IconButton>
        <span className="tc text-[12px] ml-2">{formatTimecode(frame, tl.fps)}</span>
        <span className="tc text-[12px] text-faint whitespace-nowrap">/ {formatTimecode(duration, tl.fps)}</span>
        <input type="range" aria-label="Scrub" className="grow basis-full min-w-0 sm:basis-24 sm:ml-3 accent-[var(--color-accent)]" min={0} max={Math.max(1, duration)} value={Math.min(frame, duration)}
          onChange={(e) => { setPlaying(false); setFrame(Number(e.target.value)); }} />
      </div>
    </div>
  );
}

export function useAssetMap(assets: Asset[] | undefined) {
  return useMemo(() => new Map((assets ?? []).map((a) => [a.id, a])), [assets]);
}
