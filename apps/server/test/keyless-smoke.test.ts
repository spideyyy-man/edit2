import { describe, expect, it } from 'vitest';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/config';
import { detectProviders } from '../src/providers';
import { piperTtsProvider } from '../src/providers/media';

// Keyless end-to-end proof: NO API keys anywhere. Local Piper TTS → local faster-whisper STT round-trip,
// and vision auto-selecting the Claude Code subscription CLI. Each part is skipped if its local model
// isn't installed, so CI without them stays green; all run on this machine where they are.

const base = loadConfig({ openaiApiKey: '', anthropicApiKey: '' });

describe.skipIf(!base.piperPath || !base.whisperPython)('keyless STT round-trip (local TTS → local Whisper)', () => {
  it('spoken Piper audio transcribes back to recognizable words — no API key', async () => {
    const providers = await detectProviders(base); // claudeEnabled=false in test env → no CLI spawn here
    expect(providers.transcription, providers.status.transcription.reason).toBeTruthy();
    expect(providers.transcription!.name).toMatch(/faster-whisper/); // local, not openai

    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'keyless-'));
    try {
      const mp3 = path.join(dir, 'speech.mp3');
      await piperTtsProvider(base).synthesize(
        { text: 'The quick brown fox jumps over the lazy dog.' }, mp3, base, AbortSignal.timeout(120_000),
      );
      const res = await providers.transcription!.transcribe(mp3, 'en', AbortSignal.timeout(180_000), dir);
      const text = res.segments.map((s) => s.text).join(' ').toLowerCase();
      // Base Whisper on clean synthetic speech should recover most of the sentence.
      expect(text).toMatch(/quick|brown|fox|jump|lazy|dog/);
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });
});

describe('keyless vision auto-connect (Claude subscription CLI)', () => {
  it('selects the local Claude Code CLI for vision with no API key, when the CLI is available', async () => {
    const cfg = loadConfig({ claudeEnabled: true, openaiApiKey: '', anthropicApiKey: '' });
    const providers = await detectProviders(cfg); // checkStatus probes the executable only (no paid task)
    if (!providers.status.claude.available) {
      // CLI not signed in / not found in this environment — nothing to assert, don't fail CI.
      expect(providers.status.vision.available === false || !!providers.vision).toBe(true);
      return;
    }
    expect(providers.vision, providers.status.vision.reason).toBeTruthy();
    expect(providers.vision!.name).toMatch(/^claude-code:/); // subscription path, not anthropic API key
    expect(providers.status.vision.reason).toMatch(/subscription/i);
  });
});
