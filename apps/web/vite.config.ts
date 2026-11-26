import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    port: 5273,
    proxy: {
      // changeOrigin rewrites Host to the target (127.0.0.1:8799); we rewrite the Origin header to
      // match so the server's same-origin CSRF check (Origin host === Host) passes in dev. The server
      // keeps full CSRF enforcement — this only keeps the dev proxy internally consistent. In
      // production the server serves the built frontend directly (same origin), so no proxy is involved.
      '/api': {
        target: 'http://127.0.0.1:8799',
        changeOrigin: true,
        headers: { origin: 'http://127.0.0.1:8799' },
      },
    },
  },
  build: { sourcemap: false },
});
