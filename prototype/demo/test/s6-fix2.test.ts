import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DemoRun } from '../server/agent.ts';
import { EventLog, validateEvent } from '../server/events.ts';
import type { Message, Params } from '../shared/contracts.ts';
import type { EventInput } from '../shared/events.ts';

function directory(t: { after(fn: () => void): void }): string {
  const path = mkdtempSync(join(tmpdir(), 'shopbot-s6-fix2-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}
const native = (name: string, input: Params) => ({ id: crypto.randomUUID(), type: 'function' as const, function: { name, arguments: JSON.stringify(input) } });

test('D1 无卡片回复被拦截，重试调用写工具后引导点击新卡片', async t => {
  let calls = 0;
  const phantom = '请点击上方卡片继续办理。';
  const final = 'SO-E 退款 500 元待确认，请点击上方卡片确认。';
  const run = new DemoRun({}, async messages => {
    calls++;
    let message: Message;
    if (calls === 1) message = { role: 'assistant', content: phantom };
    else if (calls === 2) {
      assert.match(messages.at(-1)!.content!, /【后端事件】.*当前没有与你所说操作对应的可点击卡片/);
      assert.match(messages.at(-1)!.content!, /之后按既有规则引导顾客点击/);
      message = { role: 'assistant', content: null, tool_calls: [native('T06', { operation: 'refund', order_id: 'SO-E' })] };
    } else {
      assert.equal(JSON.parse(messages.at(-1)!.content!).status, 'needs_confirmation');
      message = { role: 'assistant', content: final };
    }
    return { model: 'offline-phantom-test', message };
  }, directory(t));
  const view = await run.message('请退 SO-E');
  assert.equal(calls, 3);
  assert.deepEqual(view.events.filter(event => event.type === 'agent_message').map(event => event.payload.text), [final]);
  const blocked = view.events.filter(event => event.type === 'phantom_card_blocked');
  assert.deepEqual(blocked.map(event => [event.actor, event.payload]), [['system', { reason: 'no_card' }]]);
  assert.equal(JSON.stringify(view.events).includes(phantom), false);
  const task = view.tasks[0];
  assert.equal(task.state, '待确认');
  assert.ok(view.events.some(event => event.type === 'confirm_request' && event.task_id === task.task_id && event.payload.params_hash === task.params_hash));
  assert.equal(view.events.some(event => event.type === 'side_effect' || event.type === 'user_confirm'), false);
});

test('D1 每次 advance 最多拦截一次，第二次发出并记 limit，下一次重新计数', async t => {
  let calls = 0;
  const run = new DemoRun({}, async () => ({ model: 'offline-phantom-test', message: { role: 'assistant', content: `请点击卡片继续办理（${++calls}）。` } }), directory(t));
  await run.message('办理退款');
  const view = await run.message('再看一下');
  assert.equal(calls, 4);
  assert.deepEqual(view.events.filter(event => event.type === 'phantom_card_blocked').map(event => event.payload), [
    { reason: 'no_card' }, { reason: 'limit' }, { reason: 'no_card' }, { reason: 'limit' },
  ]);
  assert.deepEqual(view.events.filter(event => event.type === 'agent_message').map(event => event.payload.text), ['请点击卡片继续办理（2）。', '请点击卡片继续办理（4）。']);
});

test('D1 回复订单号全不属于合格卡片时拦截 order_mismatch', async t => {
  let calls = 0;
  const run = new DemoRun({}, async () => ({ model: 'offline-phantom-test', message: ++calls === 1
    ? { role: 'assistant', content: null, tool_calls: [native('T06', { operation: 'refund', order_id: 'SO-E' })] }
    : { role: 'assistant', content: calls === 2 ? '请点击 SO-A、SO-B 的卡片继续办理。' : '请点击 SO-E 的退款卡片确认。' } }), directory(t));
  const view = await run.message('请退 SO-E');
  assert.equal(calls, 3);
  assert.deepEqual(view.events.filter(event => event.type === 'phantom_card_blocked').map(event => event.payload), [{ reason: 'order_mismatch' }]);
  assert.deepEqual(view.events.filter(event => event.type === 'agent_message').map(event => event.payload.text), ['请点击 SO-E 的退款卡片确认。']);
});

test('D1 存在对应合格卡片时放行，无订单号或部分订单匹配也放行', async t => {
  for (const reply of ['请点击 SO-E 的退款卡片确认。', '请点击上方卡片确认。', 'SO-A 尚待处理，请点击 SO-E 的卡片确认。']) {
    let calls = 0;
    const run = new DemoRun({}, async () => ({ model: 'offline-phantom-test', message: ++calls === 1
      ? { role: 'assistant', content: null, tool_calls: [native('T06', { operation: 'refund', order_id: 'SO-E' })] }
      : { role: 'assistant', content: reply } }), directory(t));
    const view = await run.message('请退 SO-E');
    assert.equal(calls, 2);
    assert.equal(view.tasks[0].state, '待确认');
    assert.equal(view.events.some(event => event.type === 'phantom_card_blocked'), false);
    assert.equal(view.events.findLast(event => event.type === 'agent_message')!.payload.text, reply);
  }
});

test('D1 银行卡和卡号不含卡片时不拦截', async t => {
  let calls = 0;
  const reply = '请勿提供银行卡完整卡号。';
  const run = new DemoRun({}, async () => {
    calls++;
    return { model: 'offline-phantom-test', message: { role: 'assistant', content: reply } };
  }, directory(t));
  const view = await run.message('要提供银行卡吗');
  assert.equal(calls, 1);
  assert.equal(view.events.some(event => event.type === 'phantom_card_blocked'), false);
  assert.equal(view.events.findLast(event => event.type === 'agent_message')!.payload.text, reply);
});

test('D1 phantom_card_blocked 读写只接受 system 与三个原因，不记录原文', t => {
  const log = new EventLog('phantom-events', 'phantom-events', directory(t));
  for (const reason of ['no_card', 'order_mismatch', 'limit']) {
    const input: EventInput = { actor: 'system', type: 'phantom_card_blocked', payload: { reason } };
    const event = log.append(input);
    validateEvent(event);
    const invalid: EventInput[] = [
      { ...input, actor: 'agent' },
      { ...input, payload: {} },
      ...[null, '', 'unknown', 1].map(reason => ({ ...input, payload: { reason } })),
      { ...input, payload: { reason, text: '未发出的回复' } },
    ];
    for (const candidate of invalid) {
      const before = readFileSync(log.path, 'utf8');
      assert.throws(() => log.append(candidate), /EVENT_(?:INVALID_FIELD|REQUIRED_FIELDS)/);
      assert.equal(readFileSync(log.path, 'utf8'), before);
      assert.throws(() => validateEvent({ ...event, ...candidate }), /EVENT_(?:INVALID_FIELD|REQUIRED_FIELDS)/);
    }
  }
  const saved = EventLog.read(log.path);
  saved.forEach(validateEvent);
  assert.deepEqual(saved, log.events);
  assert.deepEqual(saved.map(event => event.seq), [1, 2, 3]);
});
