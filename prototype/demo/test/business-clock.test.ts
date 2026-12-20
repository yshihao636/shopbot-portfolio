import assert from 'node:assert/strict';
import fs, { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { BUSINESS_CLOCK_PATH, loadBusinessClock } from '../server/business-clock.ts';
import { DemoRun, type ModelCallSnapshot } from '../server/agent.ts';
import type { Message, Model, ToolCall } from '../shared/contracts.ts';
import { listenDemoServer } from '../server/http.ts';

const canonical = {
  now: '2026-11-10T14:00:00+08:00',
  timezone: 'Asia/Shanghai',
  source: 'docs/eval/mock数据.md',
  source_line: 17,
  source_sha256: 'b8e97cf32759b8a1406a5cd8207204bab7afb7104094e05114111063cae44859',
};

function fixture(t: { after(fn: () => void): void }) {
  const directory = mkdtempSync(join(tmpdir(), 'shopbot-business-clock-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'clock.json');
  return { directory, path, save(value: unknown) { writeFileSync(path, JSON.stringify(value)); } };
}

test('business clock loader rejects missing or invalid clock data', async t => {
  const file = fixture(t);
  for (const [label, value] of [
    ['non-object', null],
    ['missing now', { ...canonical, now: undefined }],
    ['invalid time', { ...canonical, now: 'not-a-date' }],
    ['impossible date', { ...canonical, now: '2026-02-30T14:00:00+08:00' }],
    ['missing offset', { ...canonical, now: '2026-11-10T14:00:00' }],
    ['invalid timezone', { ...canonical, timezone: 'Mars/Olympus' }],
    ['missing provenance', { ...canonical, source: undefined }],
    ['wrong source', { ...canonical, source: 'missing-source.md' }],
    ['wrong source line', { ...canonical, source_line: 0 }],
    ['source line does not identify the clock', { ...canonical, source_line: 16 }],
    ['wrong hash', { ...canonical, source_sha256: '0'.repeat(64) }],
  ] as const) {
    await t.test(label, () => {
      file.save(value);
      assert.throws(() => loadBusinessClock(file.path), /INVALID_BUSINESS_CLOCK/);
    });
  }
  writeFileSync(file.path, '{');
  assert.throws(() => loadBusinessClock(file.path), /INVALID_BUSINESS_CLOCK/);
  assert.throws(() => loadBusinessClock(join(file.directory, 'missing.json')), /INVALID_BUSINESS_CLOCK/);
});

test('one business clock reaches scripted model and mock state at the frozen price-window boundary', async t => {
  for (const now of [canonical.now, '2026-11-14T23:59:59+08:00', '2026-11-15T00:00:00+08:00']) {
    await t.test(now, async t => {
      const file = fixture(t);
      file.save({ ...canonical, now });
      const clock = loadBusinessClock(file.path);
      const requests: Message[][] = [];
      const snapshots: ModelCallSnapshot['mock_state'][] = [];
      const native = (name: string, args: Record<string, unknown>): ToolCall => ({ id: crypto.randomUUID(), type: 'function', function: { name, arguments: JSON.stringify(args) } });
      const model: Model = async messages => {
        requests.push(structuredClone(messages));
        return { model: 'scripted-clock-test', message: requests.length === 1
          ? { role: 'assistant', content: null, tool_calls: [native('T05', { order_id: 'SO-B' }), native('T08', { order_id: 'SO-B', action: 'price_protect_payout' }), native('T03', { sku: 'P-AIR' }), native('T07', { order_id: 'SO-D' })] }
          : { role: 'assistant', content: '查询完成。' } };
      };
      const run = new DemoRun({}, model, file.directory, 60000, (_id, snapshot) => snapshots.push(snapshot.mock_state), now === canonical.now ? undefined : clock);
      const before = Date.now();
      const view = await run.message('查询订单和活动的时间事实。');
      const after = Date.now();
      assert.equal(requests.length, 2);
      for (const messages of requests) {
        const systems = messages.filter(message => message.role === 'system');
        assert.equal(systems.length, 1);
        assert.ok(systems[0].content?.includes(now));
        assert.ok(systems[0].content?.includes('Asia/Shanghai'));
      }
      for (const snapshot of snapshots) assert.deepEqual(snapshot.business_clock, clock);
      const results = requests[1].filter(message => message.role === 'tool').map(message => JSON.parse(message.content!));
      assert.equal(results.length, 4);
      assert.equal(results[0].data.price_protect_until, '11-14');
      const expired = now === '2026-11-15T00:00:00+08:00';
      assert.equal(results[1].data.allowed, !expired);
      assert.equal(results[1].data.rule_id, expired ? 'T08-price-protect-window' : 'T08-price-protect-count');
      assert.equal(results[2].data.activity, '11.11 活动，至 11-12');
      assert.equal(results[3].data.estimated_delivery, '11-12');
      assert.ok(view.events.length > 0);
      for (const event of view.events) assert.ok(Date.parse(event.ts) >= before && Date.parse(event.ts) <= after, 'log timestamps stay on real time');
    });
  }
});

test('demo server refuses startup when the default business clock is missing or malformed', async t => {
  const originalRead = fs.readFileSync;
  let content: string | undefined;
  t.mock.method(fs, 'readFileSync', (path, ...args) => {
    if (String(path) === BUSINESS_CLOCK_PATH) {
      if (content === undefined) throw Object.assign(new Error('missing test clock'), { code: 'ENOENT' });
      return content;
    }
    return Reflect.apply(originalRead, fs, [path, ...args]);
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const model: Model = async () => { throw new Error('model must not run during startup'); };
  for (const [label, invalid] of [['missing', undefined], ['malformed JSON', '{'], ['invalid clock', JSON.stringify({ ...canonical, timezone: 'Mars/Olympus' })]] as const) {
    await t.test(label, async () => {
      content = invalid;
      let close: (() => Promise<void>) | undefined;
      try {
        await assert.rejects(async () => {
          const service = await listenDemoServer({ port: 0, model });
          close = () => service.close();
        }, /INVALID_BUSINESS_CLOCK/);
      } finally {
        await close?.();
      }
    });
  }
});
