// Local rehearsal of the public deployment, offline: the backend runs in public mode with a scripted model
// (fixed reply, no network), behind a tiny proxy that plays Caddy (serves dist/, sets X-ShopBot-Client-IP).
// The visitor IP comes from the `dev_ip` cookie so a browser test can switch networks.
//
// Usage: npm run build && node scripts/dev-public.ts
// Env: DEV_PORT (8443), DEV_MODEL_DELAY_MS (0), plus the SHOPBOT_* limits; the quota file defaults to a temp dir.
import { createServer, request as forward } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join, normalize } from 'node:path';
import type { Model } from '../shared/contracts.ts';
import { listenDemoServer } from '../server/http.ts';

const port = Number(process.env.DEV_PORT ?? 8443);
const origin = `http://localhost:${port}`;
const delay = Number(process.env.DEV_MODEL_DELAY_MS ?? 0);
const dist = new URL('../dist/', import.meta.url);
if (!existsSync(dist)) throw new Error('run npm run build first');

const model: Model = async () => {
  if (delay) await new Promise(resolve => setTimeout(resolve, delay));
  return { model: 'offline-scripted', message: { role: 'assistant', content: '（离线试跑模型）已收到您的问题。这是本机演练用的固定回复，不代表真实模型。' } };
};
const env = { ...process.env, SHOPBOT_PUBLIC_MODE: '1', DEMO_PUBLIC_ORIGIN: origin, SHOPBOT_QUOTA_FILE: process.env.SHOPBOT_QUOTA_FILE ?? join(mkdtempSync(join(tmpdir(), 'shopbot-dev-public-')), 'quota.json') };
const backend = await listenDemoServer({ port: 0, model, publicGuard: { env } });
const target = new URL(backend.baseUrl);
const types: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml' };

createServer((req, res) => {
  const url = new URL(req.url ?? '/', origin);
  if (url.pathname.startsWith('/api/')) {
    const ip = /(?:^|;\s*)dev_ip=([^;]+)/.exec(req.headers.cookie ?? '')?.[1] ?? '203.0.113.10';
    const headers = { ...req.headers, host: `localhost:${port}`, 'x-shopbot-client-ip': decodeURIComponent(ip) };
    const upstream = forward({ host: target.hostname, port: target.port, method: req.method, path: req.url, headers }, reply => {
      res.writeHead(reply.statusCode ?? 502, reply.headers);
      reply.pipe(res);
    });
    upstream.on('error', () => { res.writeHead(502); res.end(); });
    req.pipe(upstream);
    return;
  }
  const relative = normalize(decodeURIComponent(url.pathname)).replace(/^([/\\])+/, '');
  let file = new URL(relative || 'index.html', dist);
  if (!file.href.startsWith(dist.href) || !existsSync(file) || statSync(file).isDirectory()) file = new URL('index.html', dist);
  res.writeHead(200, { 'Content-Type': types[extname(file.pathname)] ?? 'application/octet-stream' });
  res.end(readFileSync(file));
}).listen(port, '127.0.0.1', () => console.log(`DEV_PUBLIC=${origin} quota_file=${env.SHOPBOT_QUOTA_FILE}`));
