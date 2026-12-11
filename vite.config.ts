import { defineConfig } from 'vite';
import pkg from './package.json' with { type: 'json' };

// Relative base: the build runs from any folder (a static host, an artifact, a file share).
export default defineConfig({
  base: './',
  // The version (package.json) shows in the top bar, so a screenshot always says which build it is.
  define: { __APP_VERSION__: JSON.stringify(pkg.version) },
  // three's addons import 'three'; point that at the WebGPU build (as three's own WebGPU examples do with an import
  // map) so the bundle holds one renderer, WebGPURenderer, and not WebGLRenderer as well.
  resolve: { alias: [{ find: /^three$/, replacement: 'three/webgpu' }] },
  server: { port: 5179, strictPort: true, host: true, allowedHosts: ['hive1', '.ts.net'] },
  build: { target: 'es2022', chunkSizeWarningLimit: 2000 },
});
