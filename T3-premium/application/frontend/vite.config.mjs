import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { resolve } from 'node:path';

// E5 integration build. Output goes to implementation/public/ecosystem so the
// existing Node server (src/server.js → PUBLIC_DIR) serves it same-origin with
// the real API. No proxy, no mock server: the app talks to /api/* directly.
export default defineConfig({
  root: import.meta.dirname,
  base: '/ecosystem/',
  publicDir: false,
  plugins: [react()],
  build: {
    outDir: resolve(import.meta.dirname, '../public/ecosystem'),
    emptyOutDir: false,
    sourcemap: false,
    rollupOptions: {
      input: { app: resolve(import.meta.dirname, 'index.html') },
      output: {
        entryFileNames: 'app/[name]-[hash].js',
        chunkFileNames: 'app/[name]-[hash].js',
        assetFileNames: 'app/[name]-[hash][extname]'
      }
    }
  }
});
