// Makes every local tool do its job once, through the server's own code: npx tsx scripts/prove-tools.mts
// one-run.yml runs it on clean Windows, macOS and Linux machines after the launcher has set them up.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { makeClaudeController } from '../apps/server/src/claude/controller';
import { loadConfig } from '../apps/server/src/config';
import { probe } from '../apps/server/src/media/ffmpeg';
import { detectProviders } from '../apps/server/src/providers';
import { selectTtsProvider } from '../apps/server/src/providers/media';
import { renderSceneToVideo } from '../apps/server/src/providers/sceneRender';
import { ytDlpCommand } from '../apps/server/src/providers/sourceVideo';

const cfg = loadConfig();
const dir = path.join(cfg.tmpDir, 'prove-tools');
fs.mkdirSync(dir, { recursive: true });
const signal = AbortSignal.timeout(10 * 60_000);
let failed = false;
let current: Promise<unknown> = Promise.resolve();
const prove = (name: string, fn: () => Promise<string>) => (current = current.then(fn).then(
  (what) => console.log(`[ OK ] ${name}: ${what}`),
  (e) => { failed = true; console.log(`[FAIL] ${name}: ${(e as Error).stack}`); },
));

const speech = path.join(dir, 'speech.mp3');
prove('Voice, and ffmpeg encoding it', async () => {
  const tts = selectTtsProvider(cfg);
  assert(tts, 'no voice was found');
  await tts.synthesize({ text: 'Good morning. We edit every video on this computer.' }, speech, cfg, signal);
  const seconds = Number((await probe(cfg, speech)).format.duration);
  assert(seconds > 1.5 && seconds < 10, `the sentence lasts ${seconds} s`);
  return `${tts.name}, ${seconds.toFixed(1)} s`;
});
prove('Transcription of that sentence', async () => {
  const { transcription } = await detectProviders(cfg);
  assert(transcription, 'no transcription was found');
  const said = (await transcription.transcribe(speech, 'en', signal, dir)).segments.map((s) => s.text).join(' ').toLowerCase().replace(/[^a-z ]/g, '').replace(/ +/g, ' ').trim();
  // The whole sentence and nothing else: a voice program that reads out one of its own arguments ("-q") fails here.
  assert.equal(said, 'good morning we edit every video on this computer');
  return `"${said}"`;
});
prove('yt-dlp', async () => {
  const cmd = await ytDlpCommand(cfg);
  assert(cmd, 'yt-dlp was not found');
  return cmd.join(' ');
});
prove('Sculta', async () => {
  assert(cfg.scultaPath, 'Sculta was not found');
  return execFileSync(cfg.scultaPath, ['--version'], { encoding: 'utf8' }).trim();
});
prove('Browser, rendering a scene to video', async () => {
  const html = '<body style="margin:0;background:#123"><h1 id="t" style="color:#fff"></h1><script>window.__status=()=>({ready:true});window.seek=(t)=>{document.getElementById("t").textContent=t.toFixed(2)}</script>';
  const out = path.join(dir, 'scene.mp4');
  await renderSceneToVideo({ html, width: 320, height: 180, fps: 10, durationSec: 1, outPath: out, cfg, signal });
  const { streams } = await probe(cfg, out);
  assert.equal(streams[0]?.codec_name, 'h264');
  return cfg.chromePath || 'Playwright\'s Chromium';
});
prove('Claude Code', async () => {
  const s = await makeClaudeController(cfg).checkStatus({ probeTask: false });
  assert(s.available && s.version, s.reason);
  return `${s.version} (${s.path})`;
});

await current;
fs.rmSync(dir, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
