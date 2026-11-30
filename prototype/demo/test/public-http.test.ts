import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { listenDemoServer } from '../server/http.ts';
import { visitorIpKey } from '../server/public-guard.ts';
import { HttpDemoDriver, HttpDemoError } from '../server/http-driver.ts';
import type { Model } from '../shared/contracts.ts';

const PUBLIC_ORIGIN = 'https://demo.velox26.eu.cc';

async function setup(t: { after(fn: () => Promise<void>): void }, env: NodeJS.ProcessEnv = {}, options: { model?: Model; now?: () => number; quotaFile?: string; maxRuns?: number; runIdleMs?: number } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'shopbot-public-http-'));
  const directory = join(root, 'events');
  mkdirSync(directory);
  const quotaFile = options.quotaFile ?? join(root, 'quota.json');
  let issued = 0;
  const service = await listenDemoServer({
    port: 0, directory,
    model: options.model ?? (async () => ({ model: 'scripted-public-test', message: { role: 'assistant', content: '请提供订单号。' } })),
    publicGuard: {
      env: { SHOPBOT_PUBLIC_MODE: '1', DEMO_PUBLIC_ORIGIN: PUBLIC_ORIGIN, ...env },
      now: options.now ?? (() => 1795900000000),
      randomBytes: size => Buffer.alloc(size, ++issued),
      quotaFile,
      maxRuns: options.maxRuns,
      runIdleMs: options.runIdleMs,
    },
  });
  let closed = false;
  const close = async () => { if (!closed) { closed = true; await service.close(); } };
  t.after(async () => { await close(); rmSync(root, { recursive: true, force: true }); });
  return {
    ...service, close, directory, quotaFile,
    request(path = '/api/health', init: { method?: string; headers?: Record<string, string | undefined>; body?: string } = {}) {
      return new Promise<Response>((resolve, reject) => {
        const request = httpRequest(`${service.baseUrl}${path}`, {
          method: init.method,
          headers: Object.fromEntries(Object.entries({ Host: 'demo.velox26.eu.cc', 'X-ShopBot-Client-IP': '203.0.113.5', ...init.headers }).filter(([, value]) => value !== undefined)),
        }, response => {
          const chunks: Buffer[] = [];
          response.on('data', chunk => chunks.push(Buffer.from(chunk)));
          response.on('error', reject);
          response.on('end', () => resolve(new Response(chunks.length ? Buffer.concat(chunks) : null, {
            status: response.statusCode,
            headers: response.headers as Record<string, string>,
          })));
        });
        request.on('error', reject);
        request.end(init.body);
      });
    },
  };
}

async function openRun(service: Awaited<ReturnType<typeof setup>>, ip = '203.0.113.5') {
  const created = await service.request('/api/runs', { method: 'POST', headers: { 'X-ShopBot-Client-IP': ip }, body: '{}' });
  assert.equal(created.status, 201);
  const { run_id } = await created.json();
  const headers = { Cookie: created.headers.get('set-cookie')!.split(';')[0], 'X-ShopBot-Client-IP': ip };
  return {
    id: run_id as string, headers,
    message() { return service.request(`/api/runs/${run_id}/messages`, { method: 'POST', headers, body: '{"text":"查询订单"}' }); },
  };
}

test('public HTTP rejects an untrusted TCP peer even with a forged visitor IP', async t => {
  const { request } = await setup(t, { SHOPBOT_TRUSTED_PROXY_CIDRS: '192.0.2.0/24' });
  const response = await request();
  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), { error: 'UNTRUSTED_PROXY' });
});

test('public quota refuses the eleventh message without calling the model', async t => {
  let calls = 0;
  const { request } = await setup(t, {}, { model: async () => {
    calls++;
    return { model: 'scripted-quota-test', message: { role: 'assistant', content: '请提供订单号。' } };
  } });
  const created = await request('/api/runs', { method: 'POST', body: '{}' });
  const cookie = created.headers.get('set-cookie')!.split(';')[0];
  const { run_id } = await created.json();
  for (let i = 0; i < 10; i++) {
    const response = await request(`/api/runs/${run_id}/messages`, { method: 'POST', headers: { Cookie: cookie }, body: '{"text":"查询订单"}' });
    assert.equal(response.status, 200);
  }
  const exhausted = await request(`/api/runs/${run_id}/messages`, { method: 'POST', headers: { Cookie: cookie }, body: '{"text":"查询订单"}' });
  assert.equal(exhausted.status, 429);
  assert.deepEqual(await exhausted.json(), { error: 'QUOTA_EXCEEDED' });
  assert.equal(calls, 10);
  const quota = await request('/api/quota');
  assert.equal(quota.status, 200);
  assert.deepEqual(await quota.json(), { remaining_today: 0, global_open: true });
});

test('public quota follows the visitor IP across sessions and shares an IPv6 /64', async t => {
  const service = await setup(t);
  const a = await openRun(service, '203.0.113.5');
  for (let i = 0; i < 3; i++) assert.equal((await a.message()).status, 200);
  const b = await openRun(service, '198.51.100.4');
  assert.equal((await b.message()).status, 200);
  assert.deepEqual(await (await service.request('/api/quota', { headers: a.headers })).json(), { remaining_today: 7, global_open: true });
  const sameIpNewSession = await openRun(service, '203.0.113.5');
  assert.deepEqual(await (await service.request('/api/quota', { headers: sameIpNewSession.headers })).json(), { remaining_today: 7, global_open: true });
  const ipv6 = await openRun(service, '2001:db8:1:2::1');
  assert.equal((await ipv6.message()).status, 200);
  const samePrefix = await service.request('/api/quota', { headers: { 'X-ShopBot-Client-IP': '2001:0DB8:0001:0002:ffff::abcd' } });
  assert.deepEqual(await samePrefix.json(), { remaining_today: 9, global_open: true });
  const otherPrefix = await service.request('/api/quota', { headers: { 'X-ShopBot-Client-IP': '2001:db8:1:3::1' } });
  assert.deepEqual(await otherPrefix.json(), { remaining_today: 10, global_open: true });
});

test('public quota survives restart and rejects a corrupt counter file at startup', async t => {
  const root = mkdtempSync(join(tmpdir(), 'shopbot-quota-restart-'));
  t.after(async () => { rmSync(root, { recursive: true, force: true }); });
  const quotaFile = join(root, 'quota.json');
  const first = await setup(t, {}, { quotaFile });
  const client = await openRun(first);
  for (let i = 0; i < 3; i++) assert.equal((await client.message()).status, 200);
  await first.close();
  const second = await setup(t, {}, { quotaFile });
  assert.deepEqual(await (await second.request('/api/quota')).json(), { remaining_today: 7, global_open: true });
  await second.close();
  writeFileSync(quotaFile, '{broken');
  await assert.rejects(listenDemoServer({ port: 0, publicGuard: { env: { SHOPBOT_PUBLIC_MODE: '1', DEMO_PUBLIC_ORIGIN: PUBLIC_ORIGIN }, quotaFile } }), /INVALID_QUOTA_FILE/);
  const result = spawnSync(process.execPath, ['server/start.ts'], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    env: { ...process.env, SHOPBOT_PUBLIC_MODE: '1', DEMO_PUBLIC_ORIGIN: PUBLIC_ORIGIN, SHOPBOT_QUOTA_FILE: quotaFile },
    encoding: 'utf8', timeout: 5000,
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /INVALID_QUOTA_FILE/);
});

test('public quota write failure rejects execution without spending allowance', async t => {
  let calls = 0;
  const service = await setup(t, {}, { model: async () => {
    calls++;
    return { model: 'scripted-storage-test', message: { role: 'assistant', content: '请提供订单号。' } };
  } });
  const client = await openRun(service);
  mkdirSync(service.quotaFile);
  const rejected = await client.message();
  assert.equal(rejected.status, 503);
  assert.deepEqual(await rejected.json(), { error: 'QUOTA_STORE_UNAVAILABLE' });
  assert.equal(calls, 0);
  assert.deepEqual(await (await service.request('/api/quota')).json(), { remaining_today: 10, global_open: true });
});

test('public quota resets at Shanghai midnight and retains only today and yesterday', async t => {
  let now = Date.parse('2026-11-29T15:59:59Z');
  const service = await setup(t, {}, { now: () => now });
  let client = await openRun(service);
  assert.equal((await client.message()).status, 200);
  assert.deepEqual(await (await service.request('/api/quota')).json(), { remaining_today: 9, global_open: true });
  now = Date.parse('2026-11-29T16:00:00Z');
  assert.deepEqual(await (await service.request('/api/quota')).json(), { remaining_today: 10, global_open: true });
  assert.equal((await client.message()).status, 200);
  now = Date.parse('2026-11-30T16:00:00Z');
  client = await openRun(service);
  assert.equal((await client.message()).status, 200);
  const saved = JSON.parse(readFileSync(service.quotaFile, 'utf8'));
  assert.deepEqual(Object.keys(saved.days).sort(), ['2026-11-30', '2026-12-01']);
});

test('global quota lets an accepted multi-call round finish then blocks messages and confirmation', async t => {
  let calls = 0;
  const env = { SHOPBOT_GLOBAL_DAILY_MODEL_CALLS: '1', SHOPBOT_IP_DAILY_MESSAGES: '1' };
  const service = await setup(t, env, { model: async () => {
    calls++;
    return { model: 'scripted-global-test', message: calls === 1
      ? { role: 'assistant', content: null, tool_calls: [{ id: 'refund-proposal', type: 'function', function: { name: 'T06', arguments: '{"operation":"refund","order_id":"SO-E"}' } }] }
      : { role: 'assistant', content: '请确认退款 500 元。' } };
  } });
  const client = await openRun(service);
  const accepted = await client.message();
  assert.equal(accepted.status, 200);
  const view = await accepted.json();
  assert.equal(calls, 2);
  const message = await client.message();
  assert.equal(message.status, 429);
  assert.deepEqual(await message.json(), { error: 'GLOBAL_QUOTA_EXCEEDED' });
  const confirm = await service.request(`/api/runs/${client.id}/confirm`, {
    method: 'POST', headers: client.headers,
    body: JSON.stringify({ task_id: view.tasks[0].task_id, params_hash: view.tasks[0].params_hash }),
  });
  assert.equal(confirm.status, 429);
  assert.deepEqual(await confirm.json(), { error: 'GLOBAL_QUOTA_EXCEEDED' });
  for (const [resource, body] of [
    ['cancel', { task_id: view.tasks[0].task_id, params_hash: view.tasks[0].params_hash }],
    ['seat', { action: 'takeover', seat_id: 'seat-test' }],
  ] as const) {
    const blocked = await service.request(`/api/runs/${client.id}/${resource}`, { method: 'POST', headers: client.headers, body: JSON.stringify(body) });
    assert.equal(blocked.status, 429);
    assert.deepEqual(await blocked.json(), { error: 'GLOBAL_QUOTA_EXCEEDED' });
  }
  assert.equal(calls, 2);
  assert.deepEqual(await (await service.request('/api/quota')).json(), { remaining_today: 0, global_open: false });
  await service.close();
  const restarted = await setup(t, env, { quotaFile: service.quotaFile });
  assert.deepEqual(await (await restarted.request('/api/quota')).json(), { remaining_today: 0, global_open: false });
});

test('failed model calls consume both global calls and the accepted message quota', async t => {
  let calls = 0;
  let now = Date.parse('2026-11-29T15:59:59Z');
  const service = await setup(t, { SHOPBOT_GLOBAL_DAILY_MODEL_CALLS: '1' }, { now: () => now, model: async () => {
    calls++;
    throw new Error('MODEL_CALL_FAILED');
  } });
  const client = await openRun(service);
  const failed = await client.message();
  assert.equal(failed.status, 502);
  assert.deepEqual(await failed.json(), { error: 'MODEL_CALL_FAILED' });
  assert.deepEqual(await (await service.request('/api/quota')).json(), { remaining_today: 9, global_open: false });
  const retry = await client.message();
  assert.equal(retry.status, 429);
  assert.deepEqual(await retry.json(), { error: 'GLOBAL_QUOTA_EXCEEDED' });
  assert.equal(calls, 1);
  now = Date.parse('2026-11-29T16:00:00Z');
  assert.deepEqual(await (await service.request('/api/quota')).json(), { remaining_today: 10, global_open: true });
});

test('confirmation cancellation and seat actions leave the IP message allowance unchanged', async t => {
  let calls = 0;
  const service = await setup(t, {}, { model: async () => {
    calls++;
    return { model: 'scripted-free-actions', message: calls === 1 || calls === 4
      ? { role: 'assistant', content: null, tool_calls: [{ id: `proposal-${calls}`, type: 'function', function: { name: 'T06', arguments: '{"operation":"refund","order_id":"SO-E"}' } }] }
      : { role: 'assistant', content: '请按当前办理进度操作。' } };
  } });
  const first = await openRun(service);
  const firstView = await (await first.message()).json();
  const confirm = await service.request(`/api/runs/${first.id}/confirm`, {
    method: 'POST', headers: first.headers,
    body: JSON.stringify({ task_id: firstView.tasks[0].task_id, params_hash: firstView.tasks[0].params_hash }),
  });
  assert.equal(confirm.status, 200);
  const second = await openRun(service);
  const secondView = await (await second.message()).json();
  const cancel = await service.request(`/api/runs/${second.id}/cancel`, {
    method: 'POST', headers: second.headers,
    body: JSON.stringify({ task_id: secondView.tasks[0].task_id, params_hash: secondView.tasks[0].params_hash }),
  });
  assert.equal(cancel.status, 200);
  for (const body of [
    { action: 'takeover', seat_id: 'seat-test' },
    { action: 'message', seat_id: 'seat-test', text: '人工跟进中。' },
    { action: 'handback', seat_id: 'seat-test', terminal_state: '已完成' },
  ]) assert.equal((await service.request(`/api/runs/${second.id}/seat`, { method: 'POST', headers: second.headers, body: JSON.stringify(body) })).status, 200);
  assert.deepEqual(await (await service.request('/api/quota')).json(), { remaining_today: 8, global_open: true });
});

test('public concurrent and invalid requests do not spend message quota', async t => {
  const entered = Promise.withResolvers<void>();
  const unblock = Promise.withResolvers<void>();
  let calls = 0;
  const service = await setup(t, { SHOPBOT_MAX_CONCURRENT_STEPS: '1' }, { model: async () => {
    if (++calls === 1) { entered.resolve(); await unblock.promise; }
    return { model: 'scripted-concurrency-test', message: { role: 'assistant', content: '请提供订单号。' } };
  } });
  const a = await openRun(service, '203.0.113.5');
  const b = await openRun(service, '198.51.100.4');
  const pending = a.message();
  try {
    await entered.promise;
    const busy = await b.message();
    assert.equal(busy.status, 429);
    assert.deepEqual(await busy.json(), { error: 'SERVER_BUSY' });
    assert.equal(calls, 1);
    const sameRun = await a.message();
    assert.equal(sameRun.status, 409);
    assert.deepEqual(await sameRun.json(), { error: 'RUN_BUSY' });
    const invalid = await service.request(`/api/runs/${b.id}/messages`, { method: 'POST', headers: b.headers, body: '{"text":" "}' });
    assert.equal(invalid.status, 400);
    assert.deepEqual(await invalid.json(), { error: 'MESSAGE_REQUIRED' });
    assert.deepEqual(await (await service.request('/api/quota', { headers: b.headers })).json(), { remaining_today: 10, global_open: true });
    assert.deepEqual(await (await service.request('/api/quota', { headers: a.headers })).json(), { remaining_today: 9, global_open: true });
  } finally {
    unblock.resolve();
    await pending;
  }
  assert.equal((await b.message()).status, 200);
  assert.deepEqual(await (await service.request('/api/quota', { headers: b.headers })).json(), { remaining_today: 9, global_open: true });
});

test('public runs expire after thirty idle minutes and evict the least recently used beyond one hundred', async t => {
  let now = 1795900000000;
  const service = await setup(t, {}, { now: () => now });
  const expired = await openRun(service);
  now += 30 * 60 * 1000 + 1;
  const gone = await service.request(`/api/runs/${expired.id}`, { headers: expired.headers });
  assert.equal(gone.status, 404);
  assert.deepEqual(await gone.json(), { error: 'RUN_NOT_FOUND' });
  const clients = [];
  for (let i = 0; i < 100; i++) { now++; clients.push(await openRun(service)); }
  now++;
  assert.equal((await service.request(`/api/runs/${clients[0].id}`, { headers: clients[0].headers })).status, 200);
  now++;
  const newest = await openRun(service);
  assert.equal((await service.request(`/api/runs/${clients[0].id}`, { headers: clients[0].headers })).status, 200);
  const evicted = await service.request(`/api/runs/${clients[1].id}`, { headers: clients[1].headers });
  assert.equal(evicted.status, 404);
  assert.deepEqual(await evicted.json(), { error: 'RUN_NOT_FOUND' });
  assert.equal((await service.request(`/api/runs/${newest.id}`, { headers: newest.headers })).status, 200);
});

test('public running steps resist idle eviction and full running capacity rejects new runs', async t => {
  let now = 1795900000000;
  const entered = Promise.withResolvers<void>();
  const unblock = Promise.withResolvers<void>();
  const service = await setup(t, {}, { maxRuns: 1, now: () => now, model: async () => {
    entered.resolve();
    await unblock.promise;
    return { model: 'scripted-running-test', message: { role: 'assistant', content: '请提供订单号。' } };
  } });
  const client = await openRun(service);
  const pending = client.message();
  try {
    await entered.promise;
    now += 31 * 60 * 1000;
    const view = await service.request(`/api/runs/${client.id}`, { headers: client.headers });
    assert.equal(view.status, 200);
    assert.equal((await view.json()).busy, true);
    const rejected = await service.request('/api/runs', { method: 'POST', body: '{}' });
    assert.equal(rejected.status, 429);
    assert.deepEqual(await rejected.json(), { error: 'SERVER_BUSY' });
  } finally {
    unblock.resolve();
    await pending;
  }
  now++;
  assert.equal((await service.request('/api/runs', { method: 'POST', body: '{}' })).status, 201);
});

test('public events remain readable in memory and only local mode writes event files', async t => {
  const service = await setup(t);
  const client = await openRun(service);
  assert.equal((await client.message()).status, 200);
  const response = await service.request(`/api/runs/${client.id}/events`, { headers: client.headers });
  assert.equal(response.status, 200);
  const events = await response.json();
  assert.ok(events.some((event: { type: string }) => event.type === 'user_message'));
  assert.ok(events.some((event: { type: string }) => event.type === 'agent_message'));
  assert.deepEqual(readdirSync(service.directory), []);

  const local = await setup(t, { SHOPBOT_PUBLIC_MODE: '0' });
  const created = await local.request('/api/runs', { method: 'POST', headers: { Host: 'localhost' }, body: '{}' });
  assert.equal(created.status, 201);
  const { run_id } = await created.json();
  assert.deepEqual(readdirSync(local.directory), [`${run_id}.jsonl`]);
});

test('public HTTP requires one valid visitor IP from its trusted proxy', async t => {
  const { request } = await setup(t);
  const missing = await request('/api/health', {
    headers: { 'X-ShopBot-Client-IP': undefined, 'X-Forwarded-For': '203.0.113.5', 'CF-Connecting-IP': '203.0.113.5' },
  });
  assert.equal(missing.status, 403);
  assert.deepEqual(await missing.json(), { error: 'UNTRUSTED_PROXY' });
  for (const ip of ['invalid', '203.0.113.5, 198.51.100.4', 'fe80::1%lo0']) {
    const response = await request('/api/health', { headers: { 'X-ShopBot-Client-IP': ip } });
    assert.equal(response.status, 403);
    assert.deepEqual(await response.json(), { error: 'UNTRUSTED_PROXY' });
  }
  assert.equal((await request()).status, 200);
  assert.equal((await request('/api/health', { headers: { 'X-ShopBot-Client-IP': '2001:db8:1:2::3' } })).status, 200);
});

test('visitor IP keys canonicalize IPv4 and group only the same IPv6 /64', () => {
  assert.equal(visitorIpKey('203.0.113.5'), '203.0.113.5');
  assert.equal(visitorIpKey('::ffff:203.0.113.5'), '203.0.113.5');
  assert.equal(visitorIpKey('2001:0DB8:0001:0002:0:0:0:1'), '2001:db8:1:2::/64');
  assert.equal(visitorIpKey('2001:db8:1:2:ffff::abcd'), '2001:db8:1:2::/64');
  assert.equal(visitorIpKey('2001:db8:1:3::1'), '2001:db8:1:3::/64');
});

test('public HTTP accepts only the configured Host and Origin and returns minimal health', async t => {
  const { request } = await setup(t);
  const wrongHost = await request('/api/health', { headers: { Host: 'localhost' } });
  assert.equal(wrongHost.status, 403);
  assert.deepEqual(await wrongHost.json(), { error: 'HOST_NOT_ALLOWED' });
  const wrongOrigin = await request('/api/health', { headers: { Origin: 'https://other.example' } });
  assert.equal(wrongOrigin.status, 403);
  assert.deepEqual(await wrongOrigin.json(), { error: 'ORIGIN_NOT_ALLOWED' });
  const trailingSlash = await request('/api/health', { headers: { Origin: `${PUBLIC_ORIGIN}/` } });
  assert.equal(trailingSlash.status, 403);
  const allowed = await request('/api/health', { headers: { Origin: PUBLIC_ORIGIN } });
  assert.equal(allowed.status, 200);
  assert.equal(allowed.headers.get('access-control-allow-origin'), PUBLIC_ORIGIN);
  assert.deepEqual(await allowed.json(), { ok: true, api_version: 'm3-v1' });
});

test('public backend startup fails clearly when DEMO_PUBLIC_ORIGIN is missing', () => {
  const result = spawnSync(process.execPath, ['server/start.ts'], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    env: { ...process.env, SHOPBOT_PUBLIC_MODE: '1', DEMO_PUBLIC_ORIGIN: '' },
    encoding: 'utf8', timeout: 5000,
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /DEMO_PUBLIC_ORIGIN_REQUIRED/);
});

test('public HTTP issues secure anonymous sessions and hides all other sessions runs', async t => {
  const { request } = await setup(t);
  const created = await request('/api/runs', { method: 'POST', body: '{}' });
  assert.equal(created.status, 201);
  const setCookie = created.headers.get('set-cookie');
  assert.ok(setCookie);
  for (const attribute of ['HttpOnly', 'Secure', 'SameSite=Lax', 'Path=/']) assert.ok(setCookie.includes(attribute));
  const cookieA = setCookie.split(';')[0];
  const { run_id } = await created.json();
  const firstB = await request();
  const cookieB = firstB.headers.get('set-cookie')!.split(';')[0];
  assert.notEqual(cookieA, cookieB);

  for (const resource of ['', '/events', '/reviews']) {
    const own = await request(`/api/runs/${run_id}${resource}`, { headers: { Cookie: cookieA } });
    assert.equal(own.status, 200);
    assert.equal(own.headers.get('set-cookie'), null);
    const other = await request(`/api/runs/${run_id}${resource}`, { headers: { Cookie: cookieB } });
    assert.equal(other.status, 404);
    assert.deepEqual(await other.json(), { error: 'RUN_NOT_FOUND' });
  }
  for (const resource of ['messages', 'confirm', 'cancel', 'seat']) {
    const other = await request(`/api/runs/${run_id}/${resource}`, { method: 'POST', headers: { Cookie: cookieB }, body: '{}' });
    assert.equal(other.status, 404);
    assert.deepEqual(await other.json(), { error: 'RUN_NOT_FOUND' });
  }
  const ownMessage = await request(`/api/runs/${run_id}/messages`, {
    method: 'POST', headers: { Cookie: cookieA }, body: JSON.stringify({ text: '订单咨询' }),
  });
  assert.equal(ownMessage.status, 200);
  assert.equal((await ownMessage.json()).run_id, run_id);

  const missing = await request('/api/runs/does-not-exist', { headers: { Cookie: cookieB } });
  assert.equal(missing.status, 404);
  assert.deepEqual(await missing.json(), { error: 'RUN_NOT_FOUND' });
  const forged = await request(`/api/runs/${run_id}`, { headers: { Cookie: '__Host-shopbot-session=' + '0'.repeat(64) } });
  assert.equal(forged.status, 404);
  assert.deepEqual(await forged.json(), { error: 'RUN_NOT_FOUND' });
  assert.equal(forged.headers.get('set-cookie'), null);
  const malformed = await request('/api/health', { headers: { Cookie: '__Host-shopbot-session=invalid' } });
  assert.ok(malformed.headers.get('set-cookie'));
});

test('public stateless cookies preserve run ownership without requiring prior session registration', async t => {
  const { request } = await setup(t);
  const cookie = '__Host-shopbot-session=' + 'a'.repeat(64);
  const created = await request('/api/runs', { method: 'POST', headers: { Cookie: cookie }, body: '{}' });
  assert.equal(created.status, 201);
  assert.equal(created.headers.get('set-cookie'), null);
  const { run_id } = await created.json();
  assert.equal((await request(`/api/runs/${run_id}`, { headers: { Cookie: cookie } })).status, 200);
  const other = await request(`/api/runs/${run_id}`, { headers: { Cookie: '__Host-shopbot-session=' + 'b'.repeat(64) } });
  assert.equal(other.status, 404);
  assert.deepEqual(await other.json(), { error: 'RUN_NOT_FOUND' });
});

test('HTTP driver accepts page-same-origin HTTPS and retains local HTTP validation', t => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'location');
  Object.defineProperty(globalThis, 'location', { configurable: true, value: new URL(PUBLIC_ORIGIN) });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'location', previous);
    else Reflect.deleteProperty(globalThis, 'location');
  });
  assert.equal(new HttpDemoDriver(PUBLIC_ORIGIN).baseUrl, PUBLIC_ORIGIN);
  assert.equal(new HttpDemoDriver('http://localhost:4173').baseUrl, 'http://localhost:4173');
  assert.equal(new HttpDemoDriver('http://127.0.0.1:4173').baseUrl, 'http://127.0.0.1:4173');
  for (const url of ['https://other.example', `${PUBLIC_ORIGIN}:444`, 'http://demo.velox26.eu.cc', 'ftp://demo.velox26.eu.cc', 'javascript:alert(1)', `${PUBLIC_ORIGIN}/api`, 'https://user:pass@demo.velox26.eu.cc']) {
    assert.throws(() => new HttpDemoDriver(url), error => error instanceof HttpDemoError && error.code === 'INVALID_BASE_URL');
  }
});

test('disabled public mode preserves local HTTP responses and does not issue sessions', async t => {
  const { request } = await setup(t, { SHOPBOT_PUBLIC_MODE: 'true', DEMO_PUBLIC_ORIGIN: '', SHOPBOT_TRUSTED_PROXY_CIDRS: 'invalid' });
  const health = await request('/api/health', { headers: { Host: 'localhost', 'X-ShopBot-Client-IP': undefined } });
  assert.equal(health.status, 200);
  const body = await health.json();
  assert.equal(body.ok, true);
  assert.equal(body.api_version, 'm3-v1');
  assert.equal(typeof body.model, 'string');
  assert.equal(health.headers.get('set-cookie'), null);
  const remoteHost = await request();
  assert.equal(remoteHost.status, 403);
  assert.deepEqual(await remoteHost.json(), { error: 'HOST_NOT_ALLOWED' });
});
