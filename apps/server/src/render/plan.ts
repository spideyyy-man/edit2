import { clipEnd, isAudioTrack, pictureOf, resolveTextStyle, type Clip, type Timeline, type Track } from '@cutroom/shared';

// Timeline document -> ffmpeg invocation. Pure: no I/O, so it is unit-testable and the export is a
// deterministic function of the timeline snapshot it was given.

export interface RenderAsset {
  id: string;
  /** Path relative to the ffmpeg working directory (storage root): [a-z0-9/_.-] only. */
  path: string;
  kind: 'video' | 'audio' | 'image' | 'subtitle';
  hasVideo: boolean;
  hasAudio: boolean;
  duration: number;
}

export interface RenderOptions {
  width: number;
  height: number;
  fps: number;
  preset: string;
  crf: number;
  audioKbps: number;
  burnCaptions: boolean;
  /** Relative path of the ASS file the plan's `ass` text must be written to. */
  assPath: string;
  /** Absolute folder of .ttf brand fonts for libass; installed system fonts still resolve. */
  fontsDir?: string;
  output: string;
  /** Finishing grade filter chain (see grade.ts), applied to the picture before captions. */
  grade?: string | null;
}

export interface RenderPlan {
  inputs: string[];
  filter: string;
  outputArgs: string[];
  ass: string;
  duration: number;
  warnings: string[];
}

const n = (x: number) => Number(x.toFixed(4)).toString();

/**
 * The libass burn-in filter. `fontsDir` (TrueType files; libass cannot read woff2) is quoted, uses forward
 * slashes and escapes the drive colon, so a Windows path with spaces survives the filter-graph parser.
 */
export function subtitlesFilter(assPath: string, fontsDir?: string): string {
  if (!fontsDir) return `subtitles=filename=${assPath}`;
  const dir = fontsDir.replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, `'\\''`);
  return `subtitles=filename=${assPath}:fontsdir='${dir}'`;
}

/** Tracks that actually sound: solo wins over everything, mute silences. */
function audible(tl: Timeline): Set<string> {
  const anySolo = tl.tracks.some((t) => t.solo);
  return new Set(tl.tracks.filter((t) => (anySolo ? t.solo : !t.muted)).map((t) => t.id));
}

export function buildRenderPlan(tl: Timeline, assets: Map<string, RenderAsset>, o: RenderOptions): RenderPlan {
  const fps = tl.fps;
  const sec = (f: number) => f / fps;
  const duration = Math.max(...tl.tracks.flatMap((t) => t.clips.map(clipEnd)), 0) / fps;
  if (duration <= 0) throw new Error('Timeline is empty');
  const inputs: string[] = [];
  const filters: string[] = [];
  const warnings: string[] = [];
  const W = o.width, H = o.height;
  const sounding = audible(tl);
  const audioGroups: Record<'dialogue' | 'music' | 'sfx', string[]> = { dialogue: [], music: [], sfx: [] };
  const duckMusic = tl.tracks.some((t) => t.kind === 'music' && t.duck && sounding.has(t.id));

  const addInput = (a: RenderAsset, c: Clip) => {
    const idx = inputs.filter((x) => x === '-i').length;
    if (a.kind === 'image') inputs.push('-loop', '1', '-framerate', n(o.fps), '-t', n(sec(c.duration)), '-i', a.path);
    else inputs.push('-ss', n(sec(c.sourceIn)), '-t', n(sec(c.duration)), '-i', a.path);
    return idx;
  };

  filters.push(`color=c=black:s=${W}x${H}:r=${n(o.fps)}:d=${n(duration)}[base]`);
  let chain = 'base';
  let k = 0;

  const audioFrom = (idx: number, c: Clip, track: Track, group: keyof typeof audioGroups) => {
    const vol = c.volume * track.volume;
    if (vol <= 0) return;
    const d = sec(c.duration);
    const f = [`[${idx}:a]aresample=48000`, 'aformat=sample_fmts=fltp:channel_layouts=stereo', 'asetpts=PTS-STARTPTS', `atrim=0:${n(d)}`, `volume=${n(vol)}`];
    if (c.fadeIn) f.push(`afade=t=in:st=0:d=${n(sec(c.fadeIn))}`);
    if (c.fadeOut) f.push(`afade=t=out:st=${n(d - sec(c.fadeOut))}:d=${n(sec(c.fadeOut))}`);
    if (c.eq) {
      if (c.eq.low) f.push(`bass=g=${n(c.eq.low)}:f=120`);
      if (c.eq.mid) f.push(`equalizer=f=1000:t=q:w=1:g=${n(c.eq.mid)}`);
      if (c.eq.high) f.push(`treble=g=${n(c.eq.high)}:f=6000`);
    }
    // Voice cleanup for recorded speech: rumble off, adaptive noise reduction, softer sibilants, a gentle level.
    if (c.denoise) f.push('highpass=f=80', 'afftdn=nr=12:tn=1', 'deesser=i=0.4', 'acompressor=threshold=0.1:ratio=3:attack=5:release=120');
    const ms = Math.round(sec(c.start) * 1000);
    f.push(`adelay=delays=${ms}:all=1`);
    const label = `a${k++}`;
    filters.push(`${f.join(',')}[${label}]`);
    audioGroups[group].push(label);
  };

  // Visual compositing: track order is bottom -> top. Captions and text are drawn last via ASS.
  for (const track of tl.tracks) {
    if (isAudioTrack(track.kind)) continue;
    // In time order, so a clip dissolving in is drawn over the one it replaces.
    for (const own of [...track.clips].sort((a, b) => a.start - b.start)) {
      // shortcut: a picture that does not fill the frame shows the clip under it until the dissolve ends; fade that one out too if people dissolve small pictures.
      const c = pictureOf(track, own);
      if (c.type === 'shape' && c.shape && !track.hidden) {
        const col = c.shape.color.slice(1);
        const x = `iw*${n(c.transform.x)}-iw*${n(c.shape.w)}/2`, y = `ih*${n(c.transform.y)}-ih*${n(c.shape.h)}/2`;
        const out = `s${k++}`;
        filters.push(`[${chain}]drawbox=x=${x}:y=${y}:w=iw*${n(c.shape.w)}:h=ih*${n(c.shape.h)}:color=0x${col}@${n(c.transform.opacity)}:t=fill:enable='between(t,${n(sec(c.start))},${n(sec(clipEnd(c)))})'[${out}]`);
        chain = out;
        continue;
      }
      if (c.type !== 'media' || !c.assetId) continue;
      const a = assets.get(c.assetId);
      if (!a) {
        warnings.push(`Clip ${c.label || c.id} references a missing asset; rendered as black.`);
        continue;
      }
      const wantsVideo = a.hasVideo && !track.hidden;
      const wantsAudio = a.hasAudio && sounding.has(track.id) && c.volume > 0;
      if (!wantsVideo && !wantsAudio) continue;
      // A VIDEO clip whose timeline slot outlasts its source would fall to black for the remainder
      // (eof_action=pass draws nothing over the black canvas). That is a real, common defect in
      // generated videos: compose stretches the LAST scene to cover the whole audio spine, so a short
      // generated scene clip under a longer narration would end on seconds of black. Hold the clip's
      // last frame (tpad clone) to fill the slot so a shot never cuts to black mid-scene. Images already
      // fill their slot (they are looped on input), so this applies to video only.
      const availSec = a.duration > 0 ? a.duration - sec(c.sourceIn) : 0;
      const holdDeficit = sec(c.duration) - availSec;
      const holdFill = a.kind !== 'image' && availSec > 0 && holdDeficit > 1 / o.fps + 0.02;
      if (a.kind !== 'image' && !holdFill && sec(c.sourceIn + c.duration) > a.duration + 0.05)
        warnings.push(`Clip ${c.label || c.id} runs past the end of its source; the remainder is black/silent.`);
      const idx = addInput(a, c);
      if (wantsVideo) {
        const d = sec(c.duration);
        const hold = holdFill ? `tpad=stop_mode=clone:stop_duration=${n(holdDeficit)}` : null;
        const sw = Math.max(2, Math.round(W * c.transform.scale)), sh = Math.max(2, Math.round(H * c.transform.scale));
        // A full-frame video clip whose aspect differs from the frame (e.g. a vertical reel in a 16:9
        // project) would otherwise letterbox against the black canvas — plain bars. For such clips we
        // paint a BLURRED COVER-FILL of the same footage behind the sharp, aspect-preserved clip, so the
        // frame is always filled (the signature "reel" look) instead of showing a solid background. When
        // the clip already matches the frame aspect the fill is simply hidden behind it.
        const fillFrame = a.kind === 'video' && c.transform.scale >= 0.99
          && Math.abs(c.transform.x - 0.5) < 0.02 && Math.abs(c.transform.y - 0.5) < 0.02;
        const post: string[] = [];
        if (c.fadeIn) post.push(`fade=t=in:st=0:d=${n(sec(c.fadeIn))}:alpha=1`);
        if (c.fadeOut) post.push(`fade=t=out:st=${n(d - sec(c.fadeOut))}:d=${n(sec(c.fadeOut))}:alpha=1`);
        if (c.transform.opacity < 1) post.push(`colorchannelmixer=aa=${n(c.transform.opacity)}`);
        const v = `v${k++}`, out = `o${k++}`;
        if (c.focus && a.kind === 'video') {
          // Fill the frame (cover, zoomed by scale) and crop at the focus, read as CSS object-position like the editor's preview.
          const z = Math.max(1, c.transform.scale), even = (x: number) => Math.max(2, Math.round(x / 2) * 2);
          const f = [`[${idx}:v]setpts=PTS-STARTPTS`, `fps=${n(o.fps)}`, ...(hold ? [hold] : []),
            `scale=w=${even(W * z)}:h=${even(H * z)}:force_original_aspect_ratio=increase:force_divisible_by=2`,
            `crop=${W}:${H}:x='(iw-ow)*${n(c.focus.x)}':y='(ih-oh)*${n(c.focus.y)}'`, 'setsar=1', 'format=yuva420p', ...post, `setpts=PTS+${n(sec(c.start))}/TB`];
          filters.push(`${f.join(',')}[${v}]`);
          filters.push(`[${chain}][${v}]overlay=x=0:y=0:eof_action=pass:enable='between(t,${n(sec(c.start))},${n(sec(clipEnd(c)))})'[${out}]`);
        } else if (fillFrame) {
          const s0 = `fs${k++}`, s1 = `fs${k++}`, bg = `fb${k++}`, fg = `fg${k++}`;
          filters.push(`[${idx}:v]setpts=PTS-STARTPTS,fps=${n(o.fps)}${hold ? ',' + hold : ''},split=2[${s0}][${s1}]`);
          // Cover-fill + gaussian blur + a touch darker/saturated so the subject stays dominant.
          filters.push(`[${s0}]scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H},gblur=sigma=22,eq=brightness=-0.07:saturation=1.12,setsar=1[${bg}]`);
          filters.push(`[${s1}]scale=w=${sw}:h=${sh}:force_original_aspect_ratio=decrease:force_divisible_by=2,setsar=1[${fg}]`);
          filters.push(`[${bg}][${fg}]overlay=x=(main_w-overlay_w)/2:y=(main_h-overlay_h)/2,format=yuva420p${post.length ? ',' + post.join(',') : ''},setpts=PTS+${n(sec(c.start))}/TB[${v}]`);
          filters.push(`[${chain}][${v}]overlay=x=0:y=0:eof_action=pass:enable='between(t,${n(sec(c.start))},${n(sec(clipEnd(c)))})'[${out}]`);
        } else {
          const f = [`[${idx}:v]setpts=PTS-STARTPTS`, `fps=${n(o.fps)}`, ...(hold ? [hold] : []), `scale=w=${sw}:h=${sh}:force_original_aspect_ratio=decrease:force_divisible_by=2`, 'format=yuva420p', ...post, `setpts=PTS+${n(sec(c.start))}/TB`];
          filters.push(`${f.join(',')}[${v}]`);
          filters.push(`[${chain}][${v}]overlay=x=main_w*${n(c.transform.x)}-overlay_w/2:y=main_h*${n(c.transform.y)}-overlay_h/2:eof_action=pass:enable='between(t,${n(sec(c.start))},${n(sec(clipEnd(c)))})'[${out}]`);
        }
        chain = out;
      }
      if (wantsAudio) audioFrom(idx, own, track, 'dialogue');
    }
  }

  for (const track of tl.tracks) {
    if (!isAudioTrack(track.kind) || !sounding.has(track.id)) continue;
    for (const c of track.clips) {
      if (c.type !== 'media' || !c.assetId) continue;
      const a = assets.get(c.assetId);
      if (!a) {
        warnings.push(`Audio clip ${c.label || c.id} references a missing asset; skipped.`);
        continue;
      }
      if (!a.hasAudio) continue;
      audioFrom(addInput(a, c), c, track, track.kind as 'dialogue' | 'music' | 'sfx');
    }
  }

  const ass = buildAss(tl, o.burnCaptions);
  const hasText = ass.includes('\nDialogue:');
  filters.push(`[${chain}]${o.grade ? `${o.grade},` : ''}${hasText ? `${subtitlesFilter(o.assPath, o.fontsDir)},` : ''}format=yuv420p[vout]`);

  // Audio mix: dialogue bus, music (optionally ducked under dialogue), sfx.
  const mix = (labels: string[], out: string) =>
    filters.push(labels.length === 1 ? `[${labels[0]}]anull[${out}]` : `${labels.map((l) => `[${l}]`).join('')}amix=inputs=${labels.length}:normalize=0:duration=longest[${out}]`);
  const buses: string[] = [];
  if (audioGroups.dialogue.length) mix(audioGroups.dialogue, 'dlg');
  if (audioGroups.music.length) {
    mix(audioGroups.music, 'mus');
    if (duckMusic && audioGroups.dialogue.length) {
      filters.push('[dlg]asplit=2[dlgmain][dlgsc]');
      filters.push('[mus][dlgsc]sidechaincompress=threshold=0.03:ratio=6:attack=20:release=400[musd]');
      buses.push('dlgmain', 'musd');
    } else buses.push(...(audioGroups.dialogue.length ? ['dlg'] : []), 'mus');
  } else if (audioGroups.dialogue.length) buses.push('dlg');
  if (audioGroups.sfx.length) {
    mix(audioGroups.sfx, 'sfx');
    buses.push('sfx');
  }
  if (buses.length) {
    filters.push(`${buses.map((b) => `[${b}]`).join('')}amix=inputs=${buses.length}:normalize=0:duration=longest,alimiter=limit=0.95:level=disabled,apad[aout]`);
  } else filters.push(`anullsrc=r=48000:cl=stereo[aout]`);

  const outputArgs = [
    '-map', '[vout]', '-map', '[aout]',
    '-c:v', 'libx264', '-preset', o.preset, '-crf', String(o.crf), '-pix_fmt', 'yuv420p', '-r', n(o.fps),
    '-c:a', 'aac', '-b:a', `${o.audioKbps}k`, '-ar', '48000',
    '-t', n(duration), '-movflags', '+faststart', o.output,
  ];
  return { inputs, filter: filters.join(';\n'), outputArgs, ass, duration, warnings };
}

// ---------- ASS (libass) for captions and text graphics ----------

/** Override-tag colour &HBBGGRR& (alpha is set separately with \3a). */
const assColor = (hex: string) => `&H${hex.slice(5, 7)}${hex.slice(3, 5)}${hex.slice(1, 3)}&`.toUpperCase();
const assTime = (s: number) => {
  const cs = Math.max(0, Math.round(s * 100));
  return `${Math.floor(cs / 360000)}:${String(Math.floor(cs / 6000) % 60).padStart(2, '0')}:${String(Math.floor(cs / 100) % 60).padStart(2, '0')}.${String(cs % 100).padStart(2, '0')}`;
};
// Neutralise ASS control characters in user text.
export const assText = (s: string) => s.replace(/\\/g, '⧵').replace(/\{/g, '(').replace(/\}/g, ')').replace(/\r?\n/g, '\\N');

export const resolveStyle = resolveTextStyle;

export function buildAss(tl: Timeline, includeCaptions: boolean): string {
  const W = tl.width, H = tl.height, fps = tl.fps;
  const lines = [
    '[Script Info]', 'ScriptType: v4.00+', `PlayResX: ${W}`, `PlayResY: ${H}`, 'WrapStyle: 0', 'ScaledBorderAndShadow: yes', '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    'Style: Plain,Arial,64,&H00FFFFFF,&H00FFFFFF,&H00000000,&H80000000,0,0,0,0,100,100,0,0,1,2,0,2,20,20,20,1',
    'Style: Boxed,Arial,64,&H00FFFFFF,&H00FFFFFF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,3,12,0,2,20,20,20,1',
    '', '[Events]', 'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
  ];
  tl.tracks.forEach((track, layer) => {
    if (track.hidden || isAudioTrack(track.kind)) return;
    if (track.kind === 'caption' && !includeCaptions) return;
    for (const c of track.clips) {
      if (c.type !== 'text' || !c.text?.trim()) continue;
      const st = resolveStyle(tl, c);
      const start = c.start / fps, end = clipEnd(c) / fps, dur = end - start;
      const an = st.align === 'left' ? 1 : st.align === 'right' ? 3 : 2;
      const x = Math.round(st.x * W), y = Math.round(st.y * H);
      const boxed = !!st.background;
      const tags = [`\\an${an}`, `\\fn${st.font}`, `\\fs${Math.round(st.size)}`, `\\b${st.bold ? 1 : 0}`, `\\c${assColor(st.color)}`, `\\bord${n(boxed ? Math.max(8, st.size * 0.2) : st.outline)}`,
        `\\3c${boxed ? assColor(st.background!) : '&H000000&'}`, `\\3a&H${boxed ? Math.round((1 - st.backgroundOpacity) * 255).toString(16).padStart(2, '0') : '00'}&`];
      const ms = (s: number) => Math.round(s * 1000);
      const fadeMs = Math.min(300, ms(dur / 3));
      switch (c.animation) {
        case 'fade': tags.push(`\\fad(${fadeMs},${fadeMs})`); tags.push(`\\pos(${x},${y})`); break;
        case 'slideUp': tags.push(`\\move(${x},${y + Math.round(H * 0.05)},${x},${y},0,${fadeMs})`, `\\fad(${fadeMs},${fadeMs})`); break;
        case 'pop': tags.push(`\\pos(${x},${y})`, '\\fscx70\\fscy70', `\\t(0,120,\\fscx110\\fscy110)`, `\\t(120,220,\\fscx100\\fscy100)`, `\\fad(80,${fadeMs})`); break;
        default: tags.push(`\\pos(${x},${y})`);
      }
      const style = boxed ? 'Boxed' : 'Plain';
      const head = (s: number, e: number, extra = '') => `Dialogue: ${layer},${assTime(s)},${assTime(e)},${style},,0,0,0,,{${tags.join('')}${extra}}`;
      const words = c.words?.length ? c.words : null;
      if ((c.animation === 'wordByWord' || c.template === 'highlight' || c.template === 'kinetic') && words) {
        // Karaoke: each word switches from base colour to accent as it is spoken.
        const k = words.map((w, i) => {
          const next = words[i + 1]?.start ?? c.duration;
          const cs = Math.max(1, Math.round(((Math.max(next, w.end) - (i ? w.start : 0)) / fps) * 100));
          return `{\\kf${cs}}${assText(w.text)} `;
        });
        lines.push(`${head(start, end, `\\1c${assColor(st.accent)}\\2c${assColor(st.color)}`)}${k.join('').trim()}`);
      } else if (c.animation === 'typewriter' || (c.animation === 'wordByWord' && !words)) {
        const parts = c.text.split(/\s+/);
        const step = dur / parts.length;
        parts.forEach((_, i) => lines.push(`${head(start + i * step, i === parts.length - 1 ? end : start + (i + 1) * step)}${assText(parts.slice(0, i + 1).join(' '))}`));
      } else lines.push(`${head(start, end)}${assText(c.text)}`);
    }
  });
  return lines.join('\n') + '\n';
}

export const QUALITY = {
  draft: { preset: 'veryfast', crf: 28 },
  standard: { preset: 'medium', crf: 20 },
  high: { preset: 'slow', crf: 17 },
} as const;
