import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Model } from '../demo/shared/contracts.ts';
import { parse, run } from './cli.ts';
import { createControlServer, SimServer } from './server.ts';

test('参数解析：--note 可在任意位置，其余按位置', () => {
  assert.deepEqual(parse(['--url', 'u', '--actor', 'A', '--persona', 'P1', '--run', '2', 'say', '我要', '退款', '--note', '开场']),
    { url: 'u', actor: 'A', persona: 'P1', run: 2, command: 'say', rest: ['我要', '退款'], note: '开场' });
});

test('经由控制接口走完 start → say → end；缺 note 时给出可读提示；有未收尾会话时拒绝关闭', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'shopbot-simcli-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const model: Model = async () => ({ model: 'fake', message: { role: 'assistant', content: '您好，请讲。' } });
  const persona = { id: 'P1', seed: { csds: [{ intent: 'I16', dialogue_id: 1 }], summary: 's' }, design_intent: 'd', run: {},
    goal: '退款', known: ['k'], reveal_on_ask: [], rules: ['r'], max_user_turns: 8, end_when: 'e' };
  const sim = await SimServer.create({ batchDir: dir, personas: { version: 't', sha256: '0', personas: [persona] }, budget: { perRun: 5, perActor: 5 }, model,
    evidenceClock: { now: () => 0, wait: async () => {} } });
  const control = createControlServer(sim);
  await new Promise<void>(done => control.listen(0, '127.0.0.1', done));
  t.after(() => control.close());
  const base = ['--url', `http://127.0.0.1:${(control.address() as AddressInfo).port}`, '--actor', 'A', '--persona', 'P1', '--run', '1'];
  assert.match((await run([...base, 'start'])).text, /新对话开始/);
  const missing = await run([...base, 'say', '你好']);
  assert.equal(missing.code, 1);
  assert.match(missing.text, /缺少 --note/);
  assert.match((await run([...base, 'say', '你好', '--note', '开场'])).text, /客服：您好，请讲。/);
  const refused = await run([...base, 'shutdown']);
  assert.equal(refused.code, 1);
  assert.match(refused.text, /SESSIONS_OPEN/);
  assert.match((await run([...base, 'end', '--note', '结束'])).text, /对话已结束/);
  assert.match((await run([...base, 'start'])).text, /已经开始过/);
  assert.match((await run([...base, 'shutdown'])).text, /已关闭/);
});
