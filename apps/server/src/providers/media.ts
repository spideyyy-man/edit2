import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { ResultSource } from '@cutroom/shared';
import type { Config } from '../config';
import { ffmpeg, run, SAFE_INPUT } from '../media/ffmpeg';
import type { Providers } from '../providers';
import { stockCapabilities } from './stock';
import { resolveVisualEngine, sceneRenderStatus } from './sceneRender';
import { hyperframesCli } from '../claude/studio';

/**
 * AI Production media provider layer.
 *
 * Claude is the reasoning/orchestration layer — it never generates pixels, audio, speech or music
 * itself. Those are produced by dedicated providers behind a uniform, capability-discoverable
 * interface. The engine asks `capabilities()` what is possible, then calls the best available
 * provider for a kind, and records honestly whether the result was `real` or a `unavailable`
 * fallback. No provider is hard-coded into the engine.
 *
 * Privacy: every provider is tagged `remote` when it sends data off the machine. Remote providers
 * only run when the user opts in (MEDIA_REMOTE_ENABLED / Settings), so a production's creative
 * content never leaves the machine by default. The local image provider needs no network and no
 * fonts, so an idea can still become a real rendered video fully offline.
 */

export type MediaKind = 'stt' | 'tts' | 'image' | 'video' | 'music' | 'sfx' | 'stock';

export interface MediaCapability {
  kind: MediaKind;
  available: boolean;
  provider: string | null;
  /** 'real' = genuine output; 'unavailable' = no provider, engine must fall back or skip. */
  source: ResultSource;
  /** True when using it sends data to an external service. */
  remote: boolean;
  /** Human-readable state or exact setup instructions when unavailable. */
  reason: string;
}

export interface ImageRequest {
  prompt: string;
  width: number;
  height: number;
  /** Scene index — used to vary the local palette deterministically. */
  index: number;
}

export interface ImageProvider {
  name: string;
  source: ResultSource;
  remote: boolean;
  /** Produces an image file at `outPath`. Throws on failure (caller decides fallback). */
  generate(req: ImageRequest, outPath: string, cfg: Config, signal: AbortSignal): Promise<void>;
}

// Nebula tints for local cosmic cards (hex, no '#'): a coloured glow over deep space, not a flat fill.
const PALETTE: [string, string][] = [
  ['27509e', '04070f'], ['6d28d9', '0b0820'], ['0d9488', '04201e'], ['b91c1c', '1a0606'],
  ['c2410c', '1a0a04'], ['0369a1', '03131f'], ['4d7c0f', '0d1505'], ['be123c', '1c0510'],
];

/**
 * Local, offline image provider — a RICH procedural "cosmic" card (not a flat gradient): a radial
 * nebula glow over deep space, a deterministic starfield (a hash-threshold geq) with a soft bloom,
 * vignette and fine grain. It fills the frame like part of an immersive world rather than a plain
 * background, so a scene that falls back to it still reads cinematically. No network, no fonts
 * (on-screen text is added by the renderer as timeline graphics). Deterministic per scene index.
 */
export function localImageProvider(): ImageProvider {
  return {
    name: 'local:cosmic-card',
    source: 'rule',
    remote: false,
    async generate(req, outPath, cfg, signal) {
      const { width: w, height: h, index: i } = req;
      const [c0, c1] = PALETTE[i % PALETTE.length]!;
      const seed = (i * 37.7 + 11.3).toFixed(1);
      // Starfield density via a per-pixel hash threshold; higher threshold = fewer, cleaner stars.
      const star = `gt(mod(abs(sin((X*12.9898+Y*78.233+${seed})))*43758.5453\\,1)\\,0.9965)`;
      const filter = [
        `[1]format=gray,geq=lum=255*${star},boxblur=1:1[st]`,
        `[st]split[s1][s2]`,
        `[s2]boxblur=6:1,eq=brightness=0.05[glow]`,          // soft bloom around brighter stars
        `[0][glow]blend=all_mode=screen[g1]`,                 // nebula + bloom
        `[g1][s1]blend=all_mode=screen,vignette=PI/5,noise=alls=4,format=yuv420p[v]`,
      ].join(';');
      await ffmpeg(
        cfg,
        [
          '-f', 'lavfi', '-i', `gradients=s=${w}x${h}:c0=0x${c0}:c1=0x${c1}:type=radial`,
          '-f', 'lavfi', '-i', `color=c=black:s=${w}x${h}`,
          '-filter_complex', filter, '-map', '[v]', '-frames:v', '1', outPath,
        ],
        { timeoutMs: 60_000, signal },
      );
    },
  };
}

/**
 * Opt-in remote image generation via Pollinations (free, no API key). Sends the scene prompt text
 * to image.pollinations.ai, so it only runs when MEDIA_REMOTE_ENABLED is set. Falls through to the
 * local provider on any failure.
 */
export function pollinationsImageProvider(): ImageProvider {
  return {
    name: 'pollinations:flux',
    source: 'real',
    remote: true,
    async generate(req, outPath, _cfg, signal) {
      const url = `https://image.pollinations.ai/prompt/${encodeURIComponent(req.prompt.slice(0, 500))}` +
        `?width=${req.width}&height=${req.height}&nologo=true&seed=${req.index + 1}`;
      const res = await fetch(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(90_000)]) });
      if (!res.ok) throw new Error(`Pollinations HTTP ${res.status}`);
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length < 1024) throw new Error('Pollinations returned an empty image');
      await fsp.mkdir(path.dirname(outPath), { recursive: true });
      await fsp.writeFile(outPath, buf);
    },
  };
}

function openAiImageSize(model: string, width: number, height: number): string {
  const landscape = width > height * 1.1, portrait = height > width * 1.1;
  if (/gpt-image/.test(model)) return landscape ? '1536x1024' : portrait ? '1024x1536' : '1024x1024';
  return landscape ? '1792x1024' : portrait ? '1024x1792' : '1024x1024'; // dall-e-3
}

/**
 * Real, operational image generation via the OpenAI Images API when an OpenAI key is configured.
 * This is genuine semantic generation (not a gradient fallback) — gated on credentials being present.
 */
export function openAiImageProvider(cfg: Config): ImageProvider {
  return {
    name: `openai:${cfg.openaiImageModel}`,
    source: 'real',
    remote: true,
    async generate(req, outPath, c, signal) {
      const size = openAiImageSize(c.openaiImageModel, req.width, req.height);
      const res = await fetch('https://api.openai.com/v1/images/generations', {
        method: 'POST',
        headers: { Authorization: `Bearer ${c.openaiApiKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: c.openaiImageModel, prompt: req.prompt.slice(0, 1000), size, n: 1, response_format: 'b64_json' }),
        signal: AbortSignal.any([signal, AbortSignal.timeout(120_000)]),
      });
      if (!res.ok) throw new Error(`OpenAI Images failed: HTTP ${res.status} ${(await res.text().catch(() => '')).slice(0, 200)}`);
      const j = (await res.json()) as { data?: { b64_json?: string; url?: string }[] };
      const d = j.data?.[0];
      let buf: Buffer;
      if (d?.b64_json) buf = Buffer.from(d.b64_json, 'base64');
      else if (d?.url) buf = Buffer.from(await (await fetch(d.url, { signal })).arrayBuffer());
      else throw new Error('OpenAI Images returned no image');
      if (buf.length < 1024) throw new Error('OpenAI Images returned an empty image');
      await fsp.mkdir(path.dirname(outPath), { recursive: true });
      await fsp.writeFile(outPath, buf);
    },
  };
}

/**
 * Keyless, offline ambient MUSIC BED: a soft evolving minor-chord drone (detuned sine partials with
 * slow tremolo, low-pass warmth, a little echo for space, and in/out fades) synthesised with ffmpeg.
 * It is honest, genuinely-generated audio — NOT a licensed track and not a placeholder — used to fill
 * the silence of an otherwise-mute generated video. Deterministic per `seed`. Returns the out path.
 */
export async function renderAmbientBed(cfg: Config, outPath: string, seconds: number, signal?: AbortSignal, seed = 0): Promise<string> {
  const d = Math.max(4, Math.min(600, Math.round(seconds)));
  // A minor chord (A2–C3–E3–A3), nudged slightly by the seed so successive videos aren't identical.
  const base = 110 * Math.pow(2, ((seed % 3) - 1) / 24); // ±~a quarter-tone
  const freqs = [base, base * 1.1892, base * 1.4983, base * 2]; // A, C, E, A (minor-ish)
  const inputs = freqs.flatMap((f) => ['-f', 'lavfi', '-i', `sine=frequency=${f.toFixed(2)}:duration=${d}`]);
  const mix = `${freqs.map((_, i) => `[${i}]`).join('')}amix=inputs=${freqs.length}:normalize=1,`
    + `tremolo=f=0.18:d=0.35,lowpass=f=900,aecho=0.8:0.9:900|1400:0.3|0.2,`
    + `volume=1.6,afade=t=in:d=2.5,afade=t=out:st=${d - 2.5}:d=2.5[a]`;
  await ffmpeg(cfg, [...inputs, '-filter_complex', mix, '-map', '[a]', '-c:a', 'aac', '-b:a', '160k', outPath], { timeoutMs: 120_000, signal });
  return outPath;
}

export type ImageChoice = 'openai' | 'pollinations' | 'local';

/**
 * Resolves which image generator to use from config and available credentials. Providing an OpenAI
 * key is itself opt-in to OpenAI (same key already used for STT/vision); the keyless, anonymous
 * Pollinations provider stays behind MEDIA_REMOTE_ENABLED. 'local' is always the safe fallback.
 */
export function resolveImageChoice(cfg: Config): ImageChoice {
  const p = cfg.imageProvider;
  if (p === 'openai') return cfg.openaiApiKey ? 'openai' : 'local';
  if (p === 'pollinations') return cfg.mediaRemoteEnabled ? 'pollinations' : 'local';
  if (p === 'local') return 'local';
  // auto
  if (cfg.openaiApiKey) return 'openai';
  if (cfg.mediaRemoteEnabled) return 'pollinations';
  return 'local';
}

/** The image provider the engine should use for this config. */
export function selectImageProvider(cfg: Config): ImageProvider {
  switch (resolveImageChoice(cfg)) {
    case 'openai': return openAiImageProvider(cfg);
    case 'pollinations': return pollinationsImageProvider();
    default: return localImageProvider();
  }
}

// ---------------------------------------------------------------------------
// Text-to-speech.
// ---------------------------------------------------------------------------

export const TTS_VOICES = ['alloy', 'echo', 'fable', 'onyx', 'nova', 'shimmer'] as const;
/** The voices `hyperframes tts --list` names, by id. */
const KOKORO_VOICES = ['af_heart', 'af_nova', 'af_sky', 'am_adam', 'am_michael', 'bf_emma', 'bf_isabella', 'bm_george', 'ef_dora', 'ff_siwis', 'jf_alpha', 'zf_xiaobei'];
const piperVoiceId = (file: string) => path.basename(file).replace(/\.onnx$/i, '');

export interface TtsRequest { text: string; voice?: string }

export interface TtsProvider {
  name: string;
  source: ResultSource;
  remote: boolean;
  /** Writes synthesized speech (mp3) to `outPath`. Throws on failure. */
  synthesize(req: TtsRequest, outPath: string, cfg: Config, signal: AbortSignal): Promise<void>;
}

/**
 * Real, operational TTS when an OpenAI key is configured (reuses the same OPENAI_API_KEY already used
 * for Whisper). This is a genuine integration — not a stub — gated on credentials being present.
 */
export function openAiTtsProvider(): TtsProvider {
  return {
    name: 'openai:tts-1',
    source: 'real',
    remote: true,
    async synthesize(req, outPath, cfg, signal) {
      const res = await fetch('https://api.openai.com/v1/audio/speech', {
        method: 'POST',
        headers: { Authorization: `Bearer ${cfg.openaiApiKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'tts-1', voice: req.voice || 'alloy', input: req.text.slice(0, 4000), response_format: 'mp3' }),
        signal: AbortSignal.any([signal, AbortSignal.timeout(120_000)]),
      });
      if (!res.ok) throw new Error(`OpenAI TTS failed: HTTP ${res.status}`);
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length < 256) throw new Error('OpenAI TTS returned an empty clip');
      await fsp.mkdir(path.dirname(outPath), { recursive: true });
      await fsp.writeFile(outPath, buf);
    },
  };
}

/**
 * Local, keyless TTS via a bundled Piper voice model. Reads text on stdin, writes a WAV, then transcodes
 * to the mp3 the caller expects. Fully offline — no API key, nothing leaves the machine.
 */
export function piperTtsProvider(cfg: Config, deps: { run?: typeof run } = {}): TtsProvider {
  const exec = deps.run ?? run;
  const voiceName = piperVoiceId(cfg.piperVoice) || 'voice';
  return {
    name: `piper:${voiceName}`,
    source: 'real',
    remote: false,
    async synthesize(req, outPath, cfg, signal) {
      await fsp.mkdir(path.dirname(outPath), { recursive: true });
      const wav = `${outPath.replace(/\.[^.]+$/, '')}.piper.wav`;
      const args = ['-m', cfg.piperVoice, '-f', wav]; // no -q: the piper-tts Python package has none and would speak it
      const espeak = path.join(path.dirname(cfg.piperPath), 'espeak-ng-data');
      if (await fsp.access(espeak).then(() => true, () => false)) args.push('--espeak_data', espeak);
      const text = req.text.replace(/\s+/g, ' ').trim().slice(0, 8000);
      try {
        const r = await exec(cfg.piperPath, args, {
          env: { PYTHONUTF8: '1' }, // the Python package reads the text as UTF-8 on Windows too
          input: text, cwd: path.dirname(cfg.piperPath), signal, timeoutMs: Math.min(cfg.jobTimeoutMs, 10 * 60_000),
        });
        if (r.code !== 0) throw new Error(`Piper TTS failed: ${r.stderr.trim().split('\n').slice(-2).join(' | ') || `exit ${r.code}`}`);
        // Match the other provider's output: a real mp3 at outPath.
        await ffmpeg(cfg, [...SAFE_INPUT, '-i', wav, '-codec:a', 'libmp3lame', '-q:a', '4', outPath], { signal, timeoutMs: cfg.jobTimeoutMs });
      } finally {
        await fsp.rm(wav, { force: true }).catch(() => {});
      }
    },
  };
}

/**
 * Local, keyless TTS via Kokoro-82M through `hyperframes tts` (the CLI's local engine; it never routes to
 * a hosted voice). Its first run downloads the model (~340 MB) into the HyperFrames cache, so the timeout
 * is generous. The text goes in a file, the wav comes back and is transcoded to the mp3 callers expect.
 */
export function kokoroTtsProvider(cfg: Config, deps: { run?: typeof run } = {}): TtsProvider {
  const exec = deps.run ?? run;
  return {
    name: `kokoro:${cfg.kokoroVoice}`,
    source: 'real',
    remote: false,
    async synthesize(req, outPath, cfg, signal) {
      await fsp.mkdir(path.dirname(outPath), { recursive: true });
      const base = outPath.replace(/\.[^.]+$/, '');
      const txt = `${base}.kokoro.txt`;
      const wav = `${base}.kokoro.wav`;
      try {
        await fsp.writeFile(txt, req.text.replace(/\s+/g, ' ').trim().slice(0, 8000));
        const r = await exec(process.execPath, [hyperframesCli(), 'tts', txt, '-o', wav, '-v', cfg.kokoroVoice, '--json'], {
          env: { HYPERFRAMES_PYTHON: cfg.kokoroPython, HYPERFRAMES_NO_TELEMETRY: '1', HYPERFRAMES_NO_UPDATE_CHECK: '1' },
          signal, timeoutMs: 10 * 60_000,
        });
        if (r.code !== 0) {
          let why = '';
          try { why = JSON.parse(r.stdout.trim().split('\n').at(-1) ?? '').error?.message ?? ''; } catch { /* not the CLI's JSON */ }
          throw new Error(`Kokoro TTS failed: ${why || r.stderr.trim().split('\n').slice(-2).join(' | ') || `exit ${r.code}`}`);
        }
        await ffmpeg(cfg, [...SAFE_INPUT, '-i', wav, '-codec:a', 'libmp3lame', '-q:a', '4', outPath], { signal, timeoutMs: cfg.jobTimeoutMs });
      } finally {
        await Promise.all([txt, wav].map((f) => fsp.rm(f, { force: true }).catch(() => {})));
      }
    },
  };
}

/** The voices the text-to-speech in use can speak with, and the one it uses when none is picked. */
export function ttsVoices(cfg: Config): { voices: string[]; selected: string } {
  const engine = selectTtsProvider(cfg)?.name.split(':')[0];
  if (engine === 'openai') return { voices: [...TTS_VOICES], selected: cfg.ttsVoice };
  if (engine === 'kokoro') return { voices: [...new Set([cfg.kokoroVoice, ...KOKORO_VOICES])], selected: cfg.kokoroVoice };
  if (engine !== 'piper') return { voices: [], selected: '' };
  const selected = piperVoiceId(cfg.piperVoice);
  let files: string[] = [];
  try { files = fs.readdirSync(path.dirname(cfg.piperVoice)).filter((f) => /\.onnx$/i.test(f)); } catch { /* only the configured voice */ }
  return { voices: [...new Set([selected, ...files.map(piperVoiceId)])], selected };
}

/** The config that speaks with `voice`. A voice the text-to-speech in use does not have leaves its default. */
export function withVoice(cfg: Config, voice: string): Config {
  if (!voice || !ttsVoices(cfg).voices.includes(voice)) return cfg;
  const engine = selectTtsProvider(cfg)!.name.split(':')[0];
  if (engine === 'openai') return { ...cfg, ttsVoice: voice };
  if (engine === 'kokoro') return { ...cfg, kokoroVoice: voice };
  return voice === piperVoiceId(cfg.piperVoice) ? cfg : { ...cfg, piperVoice: path.join(path.dirname(cfg.piperVoice), `${voice}.onnx`) };
}

/** The TTS provider to use, or null when none is configured (narration stays a written script). */
export function selectTtsProvider(cfg: Config): TtsProvider | null {
  if (cfg.openaiApiKey) return openAiTtsProvider();
  if (cfg.kokoroPython) return kokoroTtsProvider(cfg);
  if (cfg.piperPath && cfg.piperVoice) return piperTtsProvider(cfg);
  return null;
}

/**
 * Reports what the media layer can currently do, with exact setup instructions for what it cannot.
 * `providers` carries the already-detected STT (and the Claude controller) so STT capability is
 * reported from the real transcription provider rather than duplicated here.
 */
export async function mediaCapabilities(cfg: Config, providers: Providers): Promise<MediaCapability[]> {
  const img = selectImageProvider(cfg);
  const stock = stockCapabilities(cfg);
  const render = await sceneRenderStatus(cfg);
  const claudeAvailable = !!providers.claude;
  const renderEngine = resolveVisualEngine(cfg, { claudeAvailable, browserAvailable: render.available }) === 'render';
  const remoteNote = cfg.mediaRemoteEnabled
    ? 'Remote media providers are enabled (prompts are sent to the configured service).'
    : 'Remote providers are off (set MEDIA_REMOTE_ENABLED=true to allow sending prompts to Pollinations/stock).';
  return [
    {
      kind: 'stt',
      available: !!providers.transcription,
      provider: providers.transcription?.name ?? null,
      source: providers.transcription ? 'real' : 'unavailable',
      remote: /openai/.test(providers.transcription?.name ?? ''),
      reason: providers.status.transcription.reason,
    },
    (() => {
      const choice = resolveImageChoice(cfg);
      const wantedGenerative = cfg.imageProvider === 'openai' || cfg.imageProvider === 'pollinations'
        || (cfg.imageProvider === 'auto' && (cfg.openaiApiKey || cfg.mediaRemoteEnabled));
      const isFallback = choice === 'local';
      const reason = choice === 'openai'
        ? `Semantic image generation via OpenAI (${cfg.openaiImageModel}); scene prompts are sent to OpenAI.`
        : choice === 'pollinations'
          ? 'Semantic image generation via Pollinations (free, keyless); scene prompts are sent to image.pollinations.ai.'
          : wantedGenerative
            ? `Requested image generator is unavailable — using LOCAL gradient cards (fallback, not AI). ${remoteNote} Set OPENAI_API_KEY for real generation.`
            : `Local gradient background cards (offline fallback, not AI). Set IMAGE_PROVIDER=openai with an OpenAI key, or MEDIA_REMOTE_ENABLED=true, for semantic generation.`;
      return {
        kind: 'image' as const,
        available: true,
        provider: img.name,
        // Honest: 'real' only for genuine generation; 'rule' marks the local gradient fallback.
        source: isFallback ? 'rule' as const : 'real' as const,
        remote: img.remote,
        reason,
      };
    })(),
    (() => {
      const tts = selectTtsProvider(cfg);
      return {
        kind: 'tts' as const,
        available: !!tts,
        provider: tts?.name ?? null,
        source: tts ? 'real' as const : 'unavailable' as const,
        remote: !!tts?.remote,
        reason: tts
          ? (tts.remote
            ? `Text-to-speech via ${tts.name} (uses your OpenAI key; audio is synthesized remotely).`
            : `Text-to-speech via ${tts.name} (local ${tts.name.startsWith('kokoro:') ? 'Kokoro' : 'Piper'} voice; offline, no API key).`)
          : 'No text-to-speech provider configured. Add a local Piper voice under .piper/ (keyless), or set ' +
            'OPENAI_API_KEY, or upload a voiceover. Until then narration stays a written script, not audio.',
      };
    })(),
    (() => {
      const music = stock.find((s) => s.kind === 'music')!;
      return {
        kind: 'music' as const,
        available: music.available,
        provider: music.providers[0] ?? null,
        source: music.available ? 'real' as const : 'unavailable' as const,
        remote: true,
        reason: music.available ? music.reason : `${music.reason} Generation is not wired; uploaded music is always used when present.`,
      };
    })(),
    {
      kind: 'sfx',
      available: false,
      provider: null,
      source: 'unavailable',
      remote: false,
      reason: 'No sound-effects provider wired. Upload SFX assets to use them in the mix.',
    },
    (() => {
      // "video" here = generated moving scene visuals. The local render engine has Claude author an
      // animated Three.js scene per shot, rendered offline to a clip — genuine motion graphics (not
      // live-action footage), keyless, nothing leaves the machine.
      const why = !claudeAvailable
        ? 'Local Claude Code is required to author scenes (it is unavailable).'
        : !render.available ? render.reason : '';
      return {
        kind: 'video' as const,
        available: renderEngine,
        provider: renderEngine ? 'claude-render:three' : null,
        source: renderEngine ? 'real' as const : 'unavailable' as const,
        remote: false,
        reason: renderEngine
          ? 'Local Claude-rendered animated scenes (Three.js, rendered offline — motion graphics, not live-action footage). No API key; nothing leaves the machine.'
          : cfg.visualEngine === 'image'
            ? 'Scene rendering disabled (VISUAL_ENGINE=image) — scenes use still images instead. No generative live-action footage.'
            : `Local scene rendering unavailable — ${why} Falling back to still images. (No generative live-action footage; use uploaded footage or stock clips for that.)`,
      };
    })(),
    (() => {
      const img = stock.find((s) => s.kind === 'image')!;
      const vid = stock.find((s) => s.kind === 'video')!;
      const available = img.available || vid.available;
      return {
        kind: 'stock' as const,
        available,
        provider: [...new Set([...img.providers, ...vid.providers])][0] ?? null,
        source: available ? 'real' as const : 'unavailable' as const,
        remote: true,
        reason: available
          ? `Stock photo/video search & retrieval via ${[...new Set([...img.providers, ...vid.providers])].join(', ')}; downloads record author + licence.`
          : 'Stock retrieval is off — set PEXELS_API_KEY to search licensed photos/clips, or upload your own B-roll.',
      };
    })(),
  ];
}
