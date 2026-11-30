import { defineConfig } from 'vite';
import { fileURLToPath } from 'node:url';

export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  envDir: fileURLToPath(new URL('.', import.meta.url)),
  server: {
    host: '127.0.0.1', port: 5173, strictPort: true,
    fs: { allow: [fileURLToPath(new URL('.', import.meta.url)), fileURLToPath(new URL('../shared', import.meta.url)), fileURLToPath(new URL('../server/http-driver.ts', import.meta.url))] },
    proxy: { '/api': { target: 'http://127.0.0.1:4173', changeOrigin: true } },
  },
  build: { outDir: '../dist', emptyOutDir: true },
});
