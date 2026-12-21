import fsp from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type { Config } from './config';
import { ffmpeg, run, SAFE_INPUT } from './media/ffmpeg';
import { PermanentError } from './jobs';
import { ClaudeController, makeClaudeController, type ClaudeStatus } from './claude/controller';
import { selectTtsProvider } from './providers/media';
import type { RunnerDeps } from './ai/crew/runner';

// Provider-independent contracts. Each adapter reports availability; nothing here fabricates output.

export interface TranscriptSegment {
  start: number;
  end: number;
  text: string;
  words?: { text: string; start: number; end: number }[];
}
export interface TranscriptResult {
  provider: string;
  language: string | null;
  segments: TranscriptSegment[];
}

export interface TranscriptionProvider {
  name: string;
  transcribe(file: string, language: string, signal: AbortSignal, tmpDir: string): Promise<TranscriptResult>;
}

export interface VisionProvider {
  name: string;
  describe(images: { jpeg: Buffer; time: number }[], signal: AbortSignal): Promise<{ summary: string; tags: string[]; shots: { time: number; description: string }[] }>;
}

export interface ProviderStatus {
  transcription: { name: string | null; available: boolean; reason: string };
  vision: { name: string | null; available: boolean; reason: string };
  tts: { name: string | null; available: boolean; reason: string };
  claude: ClaudeStatus | { available: false; authenticated: false; reason: string };
}

const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../scripts/transcribe.py');

async function extractSpeechAudio(cfg: Config, file: string, out: string, signal: AbortSignal) {
  // 16 kHz mono, 32 kbps mp3: ~14 MB/hour (OpenAI limit is 25 MB per request).
  await ffmpeg(cfg, [...SAFE_INPUT, '-i', file, '-vn', '-ac', '1', '-ar', '16000', '-b:a', '32k', out], { signal, timeoutMs: cfg.jobTimeoutMs });
}

function openaiTranscriber(cfg: Config): TranscriptionProvider {
  return {
    name: 'openai:whisper-1',
    async transcribe(file, language, signal, tmpDir) {
      const mp3 = path.join(tmpDir, 'speech.mp3');
      await extractSpeechAudio(cfg, file, mp3, signal);
      const buf = await fsp.readFile(mp3);
      if (buf.length > 24 * 1024 * 1024) throw new PermanentError('Audio longer than ~1.6 h exceeds the OpenAI upload limit');
      const form = new FormData();
      form.append('file', new Blob([buf], { type: 'audio/mpeg' }), 'speech.mp3');
      form.append('model', 'whisper-1');
      form.append('response_format', 'verbose_json');
      form.append('timestamp_granularities[]', 'word');
      form.append('timestamp_granularities[]', 'segment');
      if (language) form.append('language', language.slice(0, 2));
      const res = await fetch('https://api.openai.com/v1/audio/transcriptions', {
        method: 'POST', headers: { Authorization: `Bearer ${cfg.openaiApiKey}` }, body: form, signal: AbortSignal.any([signal, AbortSignal.timeout(15 * 60_000)]),
      });
      if (!res.ok) {
        const msg = `OpenAI transcription failed: HTTP ${res.status}`;
        throw res.status === 401 || res.status === 400 ? new PermanentError(msg) : new Error(msg);
      }
      const j = (await res.json()) as {
        language?: string;
        segments?: { start: number; end: number; text: string }[];
        words?: { word: string; start: number; end: number }[];
      };
      const words = (j.words ?? []).map((w) => ({ text: w.word, start: w.start, end: w.end }));
      const segments = (j.segments ?? []).map((s) => ({
        start: s.start, end: s.end, text: s.text.trim(),
        words: words.filter((w) => w.start >= s.start - 0.01 && w.start < s.end),
      }));
      return { provider: this.name, language: j.language ?? null, segments };
    },
  };
}

function localWhisper(cfg: Config): TranscriptionProvider {
  return {
    name: `faster-whisper:${cfg.whisperModel}`,
    async transcribe(file, language, signal, tmpDir) {
      const wav = path.join(tmpDir, 'speech.wav');
      await ffmpeg(cfg, [...SAFE_INPUT, '-i', file, '-vn', '-ac', '1', '-ar', '16000', wav], { signal, timeoutMs: cfg.jobTimeoutMs });
      const r = await run(cfg.whisperPython, ['-I', SCRIPT, wav, cfg.whisperModel, language || '', cfg.captionScript || 'auto'], { signal, timeoutMs: cfg.jobTimeoutMs, maxStdoutBytes: 50_000_000 });
      if (r.code !== 0) throw new Error(`Local transcription failed: ${r.stderr.trim().split('\n').slice(-3).join(' | ')}`);
      const j = JSON.parse(r.stdout) as TranscriptResult;
      return { ...j, provider: this.name };
    },
  };
}

/**
 * Vision via the LOCAL Claude Code CLI (no API key). Frames are written to a scoped temp dir and
 * the agent reads them with the Read tool (the only tool it is granted). Output is strict JSON.
 */
function claudeCodeVision(cfg: Config, ctl: ClaudeController): VisionProvider {
  return {
    name: `claude-code:${cfg.claudeModel || 'default'}`,
    async describe(images, signal) {
      const dir = path.join(cfg.tmpDir, `vision-${randomUUID()}`);
      await fsp.mkdir(dir, { recursive: true });
      try {
        const manifest: string[] = [];
        for (const [i, img] of images.entries()) {
          const f = path.join(dir, `f${i}.jpg`);
          await fsp.writeFile(f, img.jpeg);
          manifest.push(`- ${f}  (frame at ${img.time.toFixed(1)}s)`);
        }
        const prompt =
          'You are a precise video shot analyst. Read each of these JPEG frames extracted from ONE video clip ' +
          'and describe only what is visibly present — no speculation about audio, intent or off-frame content.\n\n' +
          `Frames:\n${manifest.join('\n')}\n\n` +
          'Reply with ONLY a JSON object, no markdown fences, of exactly this shape:\n' +
          '{"summary": "<one sentence>", "tags": ["<up to 10 lowercase nouns>"], ' +
          '"shots": [{"time": <seconds number>, "description": "<what this frame shows>"}]}';
        const { data, result } = await ctl.runJson<{ summary?: unknown; tags?: unknown; shots?: unknown }>(prompt, {
          allowReadFiles: true,
          addDirs: [dir],
          cwd: dir,
          model: cfg.claudeModel || 'claude-sonnet-5-5',
          timeoutMs: Math.min(cfg.jobTimeoutMs, 5 * 60_000),
          signal,
        });
        if (!data) throw new Error(result.error || 'Claude Code vision returned no parseable JSON');
        return {
          summary: String(data.summary ?? '').slice(0, 500),
          tags: Array.isArray(data.tags) ? data.tags.map(String).slice(0, 10) : [],
          shots: Array.isArray(data.shots)
            ? data.shots.slice(0, 20).map((s: { time?: unknown; description?: unknown }) => ({ time: Number(s.time) || 0, description: String(s.description ?? '').slice(0, 300) }))
            : [],
        };
      } finally {
        await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
      }
    },
  };
}

function anthropicVision(cfg: Config): VisionProvider {
  return {
    name: `anthropic:${cfg.anthropicModel}`,
    async describe(images, signal) {
      const content = [
        ...images.flatMap((img) => [
          { type: 'text', text: `Frame at ${img.time.toFixed(1)}s:` },
          { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: img.jpeg.toString('base64') } },
        ]),
        {
          type: 'text',
          text: 'These are frames from one video clip. Describe only what is visible. Reply with JSON only: ' +
            '{"summary": string (one sentence), "tags": string[] (max 10 lowercase nouns), "shots": [{"time": number, "description": string}]}',
        },
      ];
      const res = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: { 'x-api-key': cfg.anthropicApiKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
        body: JSON.stringify({ model: cfg.anthropicModel, max_tokens: 1024, messages: [{ role: 'user', content }] }),
        signal: AbortSignal.any([signal, AbortSignal.timeout(120_000)]),
      });
      if (!res.ok) throw new Error(`Vision request failed: HTTP ${res.status}`);
      const j = (await res.json()) as { content: { type: string; text?: string }[] };
      const text = j.content.find((c) => c.type === 'text')?.text ?? '';
      const json = /\{[\s\S]*\}/.exec(text)?.[0];
      if (!json) throw new Error('Vision response was not JSON');
      const parsed = JSON.parse(json) as { summary?: unknown; tags?: unknown; shots?: unknown };
      return {
        summary: String(parsed.summary ?? '').slice(0, 500),
        tags: Array.isArray(parsed.tags) ? parsed.tags.map(String).slice(0, 10) : [],
        shots: Array.isArray(parsed.shots)
          ? parsed.shots.slice(0, 20).map((s: { time?: unknown; description?: unknown }) => ({ time: Number(s.time) || 0, description: String(s.description ?? '').slice(0, 300) }))
          : [],
      };
    },
  };
}

export interface Providers {
  transcription: TranscriptionProvider | null;
  vision: VisionProvider | null;
  /** Local Claude Code controller (reasoning engine for AI Production). Null when disabled/absent. */
  claude: ClaudeController | null;
  /** Test seam for the film crew's runner (fake worker, fixtures). Unset in production, so the crew runs on local Claude Code. */
  crewDeps?: RunnerDeps;
  status: ProviderStatus;
  /** Swaps in one person's own Claude (claude/connections.ts). Call it through providersFor, where work starts. */
  forUser?: (base: Providers, userId: string | null) => Promise<Providers>;
  /** Set when this person must connect a Claude first, with the text that says so; `claude` is then null. */
  connect?: string;
}

/** The providers to run this person's work with. */
export async function providersFor(p: Providers, userId: string | null): Promise<Providers> {
  return p.forUser ? p.forUser(p, userId) : p;
}

/** Vision: prefer the CLI (no key needed); fall back to an Anthropic key only if one is set. */
export function visionFor(cfg: Config, claude: ClaudeController | null): VisionProvider | null {
  return claude ? claudeCodeVision(cfg, claude) : cfg.anthropicApiKey ? anthropicVision(cfg) : null;
}

export async function detectProviders(cfg: Config): Promise<Providers> {
  let transcription: TranscriptionProvider | null = null;
  let tReason = 'No transcription provider configured. Add an OpenAI key or a local Whisper in Settings → AI providers. You can still import SRT/VTT transcripts.';
  if (cfg.openaiApiKey) {
    transcription = openaiTranscriber(cfg);
    tReason = 'OpenAI Whisper API (key configured; use Test in Settings to verify it)';
  } else if (cfg.whisperPython) {
    const r = await run(cfg.whisperPython, ['-I', '-c', 'import faster_whisper'], { timeoutMs: 60_000 }).catch(() => null);
    if (r?.code === 0) {
      transcription = localWhisper(cfg);
      tReason = `Local faster-whisper (${cfg.whisperModel}) on CPU`;
    } else tReason = 'Local Whisper is set, but faster-whisper could not be imported from that Python. Check Settings → AI providers.';
  }

  // Local Claude Code: detect the executable only (a paid probe task runs on demand, not every boot).
  let claude: ClaudeController | null = null;
  let claudeStatus: ProviderStatus['claude'] = { available: false, authenticated: false, reason: 'Claude Code integration disabled (CLAUDE_ENABLED=false).' };
  if (cfg.claudeEnabled) {
    claude = makeClaudeController({ claudeCliPath: cfg.claudeCliPath, claudeModel: cfg.claudeModel || null });
    claudeStatus = await claude.checkStatus({ probeTask: false });
    if (!claudeStatus.available) claude = null;
  }

  const vision = visionFor(cfg, claude);
  let vReason: string;
  if (claude) {
    vReason = 'Local Claude Code (subscription auth; no API key). Shot descriptions run on demand.';
  } else if (cfg.anthropicApiKey) {
    vReason = 'Anthropic vision (API key configured; use Test in Settings to verify it)';
  } else {
    vReason = 'No vision provider. Install/sign in to Claude Code, or add an Anthropic key in Settings. Add descriptions and tags manually meanwhile.';
  }

  // Narration (TTS): local keyless Piper when a voice is present, else an OpenAI key, else none.
  const tts = selectTtsProvider(cfg);
  const ttsReason = tts
    ? (tts.remote
      ? `Narration via ${tts.name} (uses your OpenAI key; audio is synthesized remotely).`
      : `Narration via ${tts.name} (local Piper voice; offline, no API key).`)
    : 'No voiceover provider. Add a local Piper voice under .piper/ (keyless), set an OpenAI key, or upload a voiceover. Until then narration stays a written script.';

  return {
    transcription,
    vision,
    claude,
    status: {
      transcription: { name: transcription?.name ?? null, available: !!transcription, reason: tReason },
      vision: { name: vision?.name ?? null, available: !!vision, reason: vReason },
      tts: { name: tts?.name ?? null, available: !!tts, reason: ttsReason },
      claude: claudeStatus,
    },
  };
}
