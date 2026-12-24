import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['packages/*/src/**/*.test.ts', 'apps/web/src/**/*.test.ts', 'apps/server/test/**/*.test.ts'],
    exclude: ['e2e/**', 'node_modules/**'],
    testTimeout: 60_000,
    hookTimeout: 60_000,
    // Real-render tests are memory-heavy on the 16 GB dev machine (ffmpeg children, PGlite WASM,
    // decoded PCM/ArrayBuffers, Chromium for scene render). fileParallelism:false serialises files
    // so only one heavy file's process is live at a time (bounds peak RSS). singleFork:false (the
    // default, pinned here on purpose) keeps the forks pool spawning a FRESH child process per test
    // file and tearing it down after — verified: consecutive files get distinct PIDs, so each file's
    // native/WASM memory is reclaimed on process exit instead of accumulating. Do NOT set
    // singleFork:true (it reuses one process across all files and the RSS climbs until the OS OOMs).
    // For a full run under memory pressure, prefer the sharded scripts (test:shard1..3), which split
    // the suite across separate node invocations so a memory kill loses only one shard, not the run.
    fileParallelism: false,
    poolOptions: { forks: { singleFork: false } },
  },
});
