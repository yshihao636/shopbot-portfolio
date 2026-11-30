import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { DemoEvent, Model, Params, ToolCall } from '../shared/contracts.ts';
import { actionLabel, businessParams, eventText } from '../shared/presentation.ts';
import { listenDemoServer } from '../server/http.ts';
import { HttpDemoDriver } from '../server/http-driver.ts';
import { ChainPanel } from '../web/chain.ts';

const internalTokens = /\b(?:T\d{2}|I\d{2}|(?:execute|create|modify|refund|price|params|task|tool|rule|review|goal)_[a-z_]+|[A-Z]{2,}_[A-Z0-9_]+)\b|\b[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}\b|\b[\da-f]{64}\b|[{}]/i;

function event(type: string, payload: Params): DemoEvent {
  return { run_id: 'run', conversation_id: 'conversation', seq: 1, ts: '2026-01-01T00:00:00.000Z', actor: 'system', type, goal_id: null, task_id: null, tool_call_id: null, payload };
}

function assertBusinessText(text: string): void {
  assert.doesNotMatch(text, internalTokens);
}

function call(name: string, args: Params): ToolCall {
  return { id: crypto.randomUUID(), type: 'function', function: { name, arguments: JSON.stringify(args) } };
}

function scripted(steps: (ToolCall[] | string)[]): Model {
  return async () => {
    const step = steps.shift();
    assert.notEqual(step, undefined, 'unexpected model call');
    return { model: 'presentation-test', message: typeof step === 'string' ? { role: 'assistant', content: step } : { role: 'assistant', content: null, tool_calls: step } };
  };
}

async function setup(t: { after(fn: () => Promise<void>): void }, model: Model) {
  const directory = mkdtempSync(join(tmpdir(), 'shopbot-presentation-'));
  const service = await listenDemoServer({ port: 0, model, directory });
  t.after(async () => { await service.close(); rmSync(directory, { recursive: true, force: true }); });
  return new HttpDemoDriver(service.baseUrl);
}

function panelText(events: DemoEvent[]): string {
  const panel = events.findLast(item => item.type === 'chain_panel');
  assert.ok(panel);
  assert.equal(eventText(panel), panel.payload.text, 'the chain event is the displayed text');
  return String(panel.payload.text);
}

test('business presentation translates actions and excludes private or internal fields', () => {
  assert.equal(actionLabel('execute_refund'), '执行退款');
  assert.equal(actionLabel('create_invoice_application'), '创建发票申请');
  assert.equal(actionLabel('unknown_action'), '业务操作');
  const text = businessParams({ order_id: 'SO-A', amount: 5680, address: '杭州市西湖区文三路 268 号', action: 'execute_refund', task_id: '12345678-1234-4567-8123-123456789012', params_hash: 'abc' });
  assert.match(text, /订单 SO-A/);
  assert.match(text, /¥5,680/);
  assert.match(text, /执行退款/);
  assert.doesNotMatch(text, /268 号|12345678|params_hash|execute_refund/);
  assertBusinessText(text);
});

test('tool events summarize actual results, pending states, failures and safe rule outcomes', () => {
  const order = event('tool_result', { tool_name: 'T05', input: { operation: 'query', order_id: 'SO-A' }, output: { ok: true, status: 'ok', data: { order_id: 'SO-A', product: '空气净化器 Pro Max', paid_amount: 5680, status: '已签收（11-04）' } } });
  const rule = event('tool_result', { tool_name: 'T08', input: { operation: 'query', order_id: 'SO-A', action: 'execute_refund' }, output: { ok: true, data: { order_id: 'SO-A', allowed: true, amount: 5680, refundable_amount: 5680, rule_id: 'T08-refund-eligible' } } });
  const pending = event('tool_result', { tool_name: 'T06', input: { operation: 'refund', order_id: 'SO-A' }, output: { ok: false, status: 'needs_confirmation', task: { action: 'execute_refund', state: '待确认', params: { order_id: 'SO-A', amount: 5680 } } } });
  const denied = event('tool_result', { tool_name: 'T05', input: { operation: 'query', order_id: 'SO-G' }, output: { ok: false, status: 'denied', error_code: 'OWNERSHIP_DENIED' }, error_code: 'OWNERSHIP_DENIED' });
  const failed = event('tool_result', { tool_name: 'T06', input: { operation: 'refund', order_id: 'SO-E' }, output: { ok: false, status: 'blocked', error_code: 'EXECUTION_FAILED' }, error_code: 'EXECUTION_FAILED' });
  const invoice = event('tool_result', { tool_name: 'T13', input: { operation: 'query', order_id: 'SO-E' }, output: { ok: true, data: { order_id: 'SO-E', status: '未开发票', supported_types: ['电子普通发票'] } } });
  assert.match(eventText(order), /订单查询/);
  assert.match(eventText(order), /已签收/);
  assert.match(eventText(order), /¥5,680/);
  assert.match(eventText(rule), /符合/);
  assert.match(eventText(rule), /¥5,680/);
  assert.match(eventText(pending), /待确认/);
  assert.match(eventText(pending), /¥5,680/);
  assert.match(eventText(denied), /归属/);
  assert.match(eventText(failed), /失败/);
  assert.match(eventText(invoice), /未开发票/);
  assert.match(eventText(invoice), /电子普通发票/);
  for (const item of [order, rule, pending, denied, failed, invoice]) assertBusinessText(eventText(item));
  const risk = event('check_result', { check: '风控', result: false, rule_id: 'prd_5_4_2' });
  assertBusinessText(eventText(risk));
  assert.doesNotMatch(eventText(risk), /prd|5_4_2|规则编号/i);
  const review = event('review_decision', { action: 'execute_refund', decision: '拒绝', reason: '疑似欺诈 prd_5_4_2' });
  assert.match(eventText(review), /审核未通过/);
  assert.doesNotMatch(eventText(review), /欺诈|prd|5_4_2/i);
  const address = event('tool_request', { tool_name: 'T05', input: { operation: 'modify_address', order_id: 'SO-C', address: '杭州市西湖区文三路 268 号' } });
  assert.match(eventText(address), /地址：已提供/);
  assert.doesNotMatch(eventText(address), /268 号/);
  assertBusinessText(eventText(address));
});

test('HTTP chain events describe refund confirmation, review and actual submission', async t => {
  const driver = await setup(t, scripted([
    [call('T05', { operation: 'query', order_id: 'SO-A' }), call('T06', { operation: 'refund', order_id: 'SO-A' })], '请确认退款。',
    '退款待人工审核。', '退款已提交，尚未确认到账。',
  ]));
  let view = await driver.createRun({ phase: 4, threshold: 500 });
  view = await driver.sendUserMessage(view.run_id, '查询订单 SO-A 并退款');
  let text = panelText(view.events);
  assert.match(text, /订单查询/);
  assert.match(text, /已签收/);
  assert.match(text, /¥5,680/);
  assert.match(text, /待确认/);
  assertBusinessText(text);
  const task = view.tasks[0];
  view = await driver.confirm(view.run_id, task.task_id, task.params_hash);
  text = panelText(view.events);
  assert.match(text, /待审核/);
  assert.match(text, /用户已确认/);
  assert.match(text, /¥5,680/);
  assertBusinessText(text);
  view = await driver.seatAction(view.run_id, { action: 'review', seat_id: 'seat-test', task_id: task.task_id, params_hash: task.params_hash, decision: '通过', reason: '金额与订单核对无误' });
  text = panelText(await driver.events(view.run_id));
  assert.match(text, /已提交/);
  assert.match(text, /退款已发起，未确认到账/);
  assert.match(text, /¥5,680/);
  assertBusinessText(text);
  for (const item of view.events.filter(item => item.type !== 'user_message' && item.type !== 'agent_message')) assertBusinessText(eventText(item));
});

test('HTTP chain explains order denial and failure without internal codes', async t => {
  const deniedDriver = await setup(t, scripted([[call('T05', { operation: 'query', order_id: 'SO-G' })], '无法查询订单。']));
  let view = await deniedDriver.createRun();
  view = await deniedDriver.sendUserMessage(view.run_id, '查询 SO-G');
  let text = panelText(view.events);
  assert.match(text, /订单查询/);
  assert.match(text, /归属/);
  assertBusinessText(text);

  const failedDriver = await setup(t, scripted([[call('T06', { operation: 'refund', order_id: 'SO-E' })], '请确认退款。', '退款未能完成，已生成工单。']));
  view = await failedDriver.createRun({ phase: 4, faults: ['FAULT-T06-EXEC'] });
  view = await failedDriver.sendUserMessage(view.run_id, '退款 SO-E');
  const task = view.tasks[0];
  view = await failedDriver.confirm(view.run_id, task.task_id, task.params_hash);
  text = panelText(view.events);
  assert.match(text, /退款/);
  assert.match(text, /失败/);
  assert.match(text, /工单/);
  assertBusinessText(text);
});

test('HTTP invoice chain reports only returned types and the confirmed application state', async t => {
  const driver = await setup(t, scripted([
    [call('T13', { operation: 'query', order_id: 'SO-E' }), call('T13', { operation: 'create', order_id: 'SO-E', type: '电子普通发票', title: '个人' })],
    '请确认发票申请。', '发票申请已提交。',
  ]));
  let view = await driver.createRun();
  view = await driver.sendUserMessage(view.run_id, 'SO-E 开电子普通发票，抬头个人');
  let text = panelText(view.events);
  assert.match(text, /发票查询/);
  assert.match(text, /未开发票/);
  assert.match(text, /可开类型：电子普通发票/);
  assert.match(text, /待确认/);
  assert.doesNotMatch(text, /增值税专用发票/);
  assertBusinessText(text);
  const task = view.tasks[0];
  view = await driver.confirm(view.run_id, task.task_id, task.params_hash);
  text = panelText(view.events);
  assert.match(text, /用户已确认/);
  assert.match(text, /发票申请已提交/);
  assertBusinessText(text);
});

test('chain cards use event text verbatim and confine JSON to expandable details', () => {
  const entries = [
    event('tool_request', { tool_name: 'T06', input: { operation: 'refund', order_id: 'SO-A', amount: 5680 } }),
    event('chain_panel', { text: '订单查询：已签收\n退款：待确认 ¥5,680' }),
  ];
  entries[1].seq = 2;
  let html = '';
  const fakeNode = {
    scrollHeight: 0, scrollTop: 0, clientHeight: 0,
    replaceChildren: () => {},
    querySelector: () => null,
    insertAdjacentHTML: (_position: string, value: string) => { html += value; },
  } as unknown as HTMLElement;
  new ChainPanel(fakeNode).render({ run_id: 'run', events: entries } as never);
  for (const item of entries) assert.ok(html.includes(eventText(item)));
  const cards = html.split('</article>').filter(Boolean);
  for (const card of cards) {
    const [visible, details] = card.split('<details>');
    assertBusinessText(visible);
    assert.match(details, /原始事件 JSON/);
    assert.match(details, /&quot;type&quot;/);
  }
  assert.match(cards[0], /&quot;tool_name&quot;/);
});
