import os from 'node:os';
import path from 'node:path';
import { defineConfig } from '@playwright/test';

// Runs the built app (npm run build first) on a fresh embedded database in a temp dir.
const PORT = Number(process.env.E2E_PORT ?? 8799);
const dataDir = process.env.E2E_DATA_DIR ?? path.join(os.tmpdir(), `cutroom-e2e-${Date.now()}`);

export default defineConfig({
  testDir: 'e2e',
  timeout: 15 * 60_000,
  expect: { timeout: 60_000 },
  fullyParallel: false,
  workers: 1,
  reporter: [['list']],
  outputDir: 'test-results/e2e',
  use: {
    baseURL: `http://127.0.0.1:${PORT}`,
    // Uses an installed browser (Edge ships with Windows); set E2E_CHANNEL=chromium after `npx playwright install chromium`.
    channel: process.env.E2E_CHANNEL ?? 'msedge',
    viewport: { width: 1440, height: 900 },
    actionTimeout: 60_000, // a control that never appears fails in a minute, not after the whole test's 15
    acceptDownloads: true,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  webServer: {
    command: 'node --import tsx apps/server/src/main.ts',
    url: `http://127.0.0.1:${PORT}/api/health`,
    timeout: 180_000,
    reuseExistingServer: false,
    env: { NODE_ENV: 'test', PORT: String(PORT), DATA_DIR: dataDir, OPENAI_API_KEY: '', ANTHROPIC_API_KEY: '', WHISPER_PYTHON: '' },
  },
});
