import { defineConfig } from 'vite';

// Relative base: the build runs from any folder (a static host, an artifact, a file share).
export default defineConfig({
  base: './',
  server: { port: 5179, strictPort: true, host: true },
  build: { target: 'es2022', chunkSizeWarningLimit: 2000 },
});
