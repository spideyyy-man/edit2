import { loadConfig } from './config';
import { buildApp } from './app';
import { watchStopFile } from './stopFile';

const cfg = loadConfig();
const { app, close, providers } = await buildApp(cfg);
app.log.info({ transcription: providers.status.transcription.reason, vision: providers.status.vision.reason }, 'providers');
await app.listen({ port: cfg.port, host: cfg.host });

// The launcher ends this process, and the tools it started, once it is closed; without the launcher it ends by itself.
if (process.env.EDIT2_STOP_FILE) watchStopFile(process.env.EDIT2_STOP_FILE, () => close().finally(() => setTimeout(() => process.exit(0), 10_000)));

for (const sig of ['SIGINT', 'SIGTERM'] as const)
  process.on(sig, () => {
    void close().finally(() => process.exit(0));
  });
