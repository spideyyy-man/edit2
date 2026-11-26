import { loadConfig } from './config';
import { buildApp } from './app';

const cfg = loadConfig();
const { app, close, providers } = await buildApp(cfg);
app.log.info({ transcription: providers.status.transcription.reason, vision: providers.status.vision.reason }, 'providers');
await app.listen({ port: cfg.port, host: cfg.host });

for (const sig of ['SIGINT', 'SIGTERM'] as const)
  process.on(sig, () => {
    void close().finally(() => process.exit(0));
  });
