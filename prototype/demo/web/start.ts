import { createServer, type ViteDevServer } from 'vite';
import { fileURLToPath } from 'node:url';
import { getRuntimeConfig } from '../server/config.ts';
import { listenDemoServer } from '../server/http.ts';

if (!getRuntimeConfig().hasModelCredentials) {
  console.error('MISSING_MODEL_CREDENTIALS');
  process.exitCode = 1;
} else {
  let backend: { close(): Promise<void> } | undefined;
  let frontend: ViteDevServer | undefined;
  const close = async () => { await frontend?.close(); await backend?.close(); };
  try {
    backend = await listenDemoServer();
    frontend = await createServer({ configFile: fileURLToPath(new URL('./vite.config.ts', import.meta.url)) });
    await frontend.listen();
    console.log('ShopBot demo: http://127.0.0.1:5173');
    process.once('SIGINT', () => { void close(); });
    process.once('SIGTERM', () => { void close(); });
  } catch {
    console.error('DEMO_START_FAILED: check local ports 4173 / 5173 and model configuration');
    await close();
    process.exitCode = 1;
  }
}
