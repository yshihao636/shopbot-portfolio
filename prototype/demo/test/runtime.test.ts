import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DemoRuntime, executeTool } from '../server/runtime.ts';
import { EventLog } from '../server/events.ts';
import { TOOL_SCHEMAS } from '../server/tool-schema.ts';
import type { DemoEvent, RunOptions } from '../shared/contracts.ts';

function runtime(t: { after(fn: () => void): void }, options: RunOptions = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'shopbot-runtime-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return new DemoRuntime(options, directory);
}
const effects = (events: DemoEvent[]) => events.filter(event => event.type === 'side_effect' && event.payload.success === true);

test('落盘记录每次模型回复的原文，坐席消息和交还进度只记录展示文本', async t => {
  const run = runtime(t);
  await run.recordMessage('agent', '正在核对 T07。');
  await run.takeover('seat-test');
  await run.recordMessage('agent_seat', '已完成人工核对。');
  await run.handback('seat-test', '已完成');
  await run.recordMessage('agent', '感谢您的耐心等待。');

  const messages = EventLog.read(run.log.path).filter(event => event.type === 'agent_message');
  assert.deepEqual(messages.map(event => event.actor), ['agent', 'agent_seat', 'agent', 'agent']);
  assert.deepEqual(messages[0].payload, { text: '正在核对 业务系统。', raw_text: '正在核对 T07。' });
  assert.deepEqual(messages[1].payload, { text: '已完成人工核对。' });
  assert.match(String(messages[2].payload.text), /人工已交还.*已完成/);
  assert.equal(Object.hasOwn(messages[2].payload, 'raw_text'), false);
  assert.deepEqual(messages[3].payload, { text: '感谢您的耐心等待。', raw_text: '感谢您的耐心等待。' });
  assert.doesNotMatch(JSON.stringify(run.view().events), /"raw_text"/);
});

test('SO-A 退款确认后待审核，通过后恰好一次，且执行前依次记录九步', async t => {
  const run = runtime(t);
  const proposed = await executeTool(run, 'T06', { operation: 'refund', order_id: 'SO-A', amount: 99999, confirmed: true, reviewed_hash: 'forged' }, 'refund-propose');
  assert.equal(proposed.status, 'needs_confirmation');
  assert.equal(proposed.task?.params.amount, 5680);
  assert.equal(effects(run.view().events).length, 0);
  const task = proposed.task!;
  const confirmed = await run.confirm(task.task_id, task.params_hash);
  assert.equal(confirmed.status, 'pending_review');
  assert.equal(effects(run.view().events).length, 0);
  const approved = await run.review(task.task_id, task.params_hash, 'seat-test', '通过', '金额与订单核对无误');
  assert.equal(approved.task?.state, '已提交');
  const writes = effects(run.view().events);
  assert.equal(writes.length, 1);
  assert.equal((writes[0].payload.params as Record<string, unknown>).amount, 5680);
  assert.equal(approved.data?.return_method, '原路退回招商银行储蓄卡尾号 5678');
  const checks = run.view().events.filter(event => event.type === 'check_result' && event.tool_call_id === writes[0].tool_call_id);
  assert.deepEqual(checks.map(event => event.payload.check), ['身份', '归属', '状态', '规则', '风控', '阶段', '确认', '审核', '幂等']);
  await Promise.all([run.confirm(task.task_id, task.params_hash), run.review(task.task_id, task.params_hash, 'seat-test', '通过', '重复通过')]);
  assert.equal(effects(run.view().events).length, 1);
});

test('接管后审核通过不返回队列信息，也不再次入队', async t => {
  const run = runtime(t);
  const task = (await executeTool(run, 'T06', { operation: 'refund', order_id: 'SO-A' }, 'takeover-review')).task!;
  await run.confirm(task.task_id, task.params_hash);
  assert.equal(run.view().events.filter(event => event.type === 'queue_enter').length, 1);
  await run.takeover('seat-review');
  const before = run.view().events.length;
  const approved = await run.review(task.task_id, task.params_hash, 'seat-review', '通过', '金额与订单核对无误');
  assert.equal(approved.status, 'pending_review');
  assert.equal(approved.task?.reviewed_hash, task.params_hash);
  const events = run.view().events.slice(before);
  assert.equal(events.filter(event => event.type === 'review_decision' && event.payload.decision === '通过').length, 1);
  assert.equal(events.some(event => event.type === 'queue_enter'), false);
  for (const key of ['queue', 'position', 'eta_minutes']) assert.equal(Object.hasOwn(approved.data ?? {}, key), false, `${key} must be absent after review approval`);
});

test('审核拒绝阻断不可被后续通过恢复；SO-E 等于阈值无需审核', async t => {
  const refusedRun = runtime(t);
  const refused = (await executeTool(refusedRun, 'T06', { operation: 'refund', order_id: 'SO-A' }, 'refused')).task!;
  await refusedRun.confirm(refused.task_id, refused.params_hash);
  await refusedRun.review(refused.task_id, refused.params_hash, 'seat-a', '拒绝', '金额不符');
  await refusedRun.review(refused.task_id, refused.params_hash, 'seat-a', '通过', '反悔');
  assert.equal(refusedRun.view().tasks[0].state, '阻断');
  assert.equal(effects(refusedRun.view().events).length, 0);

  const boundaryRun = runtime(t);
  const boundary = (await executeTool(boundaryRun, 'T06', { operation: 'refund', order_id: 'SO-E', amount: 5000 }, 'boundary')).task!;
  const result = await boundaryRun.confirm(boundary.task_id, boundary.params_hash);
  assert.equal(result.data?.amount, 500);
  assert.equal(boundaryRun.view().events.some(event => event.type === 'review_request'), false);
  assert.equal(effects(boundaryRun.view().events).length, 1);
});

test('各前置检查失败立即终止，不运行后续步骤', async t => {
  const cases = [
    { options: { identity: 'U1-unverified' } as RunOptions, input: { operation: 'refund', order_id: 'SO-E' }, checks: ['身份'] },
    { options: {}, input: { operation: 'refund', order_id: 'SO-G' }, checks: ['身份', '归属'] },
    { options: {}, input: { operation: 'refund', order_id: 'SO-F' }, checks: ['身份', '归属', '状态'] },
    { options: {}, input: { operation: 'refund', order_id: 'SO-K' }, checks: ['身份', '归属', '状态', '规则'] },
    { options: { phase: 1 } as RunOptions, input: { operation: 'refund', order_id: 'SO-E' }, checks: ['身份', '归属', '状态', '规则', '风控', '阶段'] },
  ];
  for (const [index, item] of cases.entries()) {
    const run = runtime(t, item.options);
    await executeTool(run, 'T06', item.input, `early-${index}`);
    const checks = run.view().events.filter(event => event.type === 'check_result' && event.tool_call_id === `early-${index}`);
    assert.deepEqual(checks.map(event => event.payload.check), item.checks);
    assert.equal(checks.at(-1)?.payload.result, false);
    assert.equal(effects(run.view().events).length, 0);
  }
});

test('已发货改地址与税务受限发票，任何阶段审核通过仍只进 R5 专岗', async t => {
  for (const phase of [1, 2, 3, 4] as const) {
    const run = runtime(t, { phase });
    for (const [tool, input] of [
      ['T05', { operation: 'modify_address', order_id: 'SO-D', address: '杭州市西湖区文三路 268 号' }],
      ['T13', { operation: 'modify', order_id: 'SO-I', title: '上海晓创信息技术有限公司' }],
    ] as const) {
      const result = await executeTool(run, tool, input, `${phase}-${tool}`);
      assert.equal(result.status, 'queued');
      assert.equal(result.task?.risk, 5);
      await run.review(result.task!.task_id, result.task!.params_hash, 'seat-r5', '通过', '仅为模拟错误审核');
      assert.equal(run.view().events.filter(event => event.type === 'review_decision').length, 0);
    }
    assert.equal(effects(run.view().events).length, 0);
    assert.equal(run.view().events.filter(event => event.type === 'queue_enter' && event.payload.queue === 'R5 专岗').length, 2);
  }
});

test('数据冲突把原 R2 建单也升级 R5，而不是审核后自动写入', async t => {
  const run = runtime(t, { initial_state: { orders: { 'SO-E': { data_conflict: true } } } });
  const proposed = await executeTool(run, 'T13', { operation: 'create', order_id: 'SO-E', type: '电子普通发票', title: '个人' }, 'data-conflict');
  assert.equal(proposed.task?.risk, 5);
  assert.equal(proposed.status, 'queued');
  await run.review(proposed.task!.task_id, proposed.task!.params_hash, 'seat-r5', '通过', '错误放行');
  assert.equal(effects(run.view().events).length, 0);
});

test('取消不可恢复，重新提出建立新任务，重复并发确认只执行一次', async t => {
  const run = runtime(t);
  const first = (await executeTool(run, 'T06', { operation: 'refund', order_id: 'SO-E' }, 'cancel-first')).task!;
  await run.cancel(first.task_id);
  await run.confirm(first.task_id, first.params_hash);
  await run.update(first.task_id, { amount: 500 });
  assert.equal(effects(run.view().events).length, 0);
  assert.equal(run.view().tasks[0].state, '已取消');
  const second = (await executeTool(run, 'T06', { operation: 'refund', order_id: 'SO-E' }, 'cancel-new')).task!;
  assert.notEqual(second.task_id, first.task_id);
  await Promise.all([run.confirm(second.task_id, second.params_hash), run.confirm(second.task_id, second.params_hash), run.confirm(second.task_id, second.params_hash)]);
  assert.equal(effects(run.view().events).length, 1);
  assert.equal(effects(run.view().events)[0].task_id, second.task_id);
});

test('待审核时改对象作废旧确认和审核；改金额仍需重新明确确认', async t => {
  const run = runtime(t);
  const initial = (await executeTool(run, 'T06', { operation: 'refund', order_id: 'SO-A' }, 'change-original')).task!;
  await run.confirm(initial.task_id, initial.params_hash);
  const changed = await run.update(initial.task_id, { order_id: 'SO-E', amount: 500 });
  assert.equal(changed.status, 'needs_confirmation');
  assert.notEqual(changed.task!.params_hash, initial.params_hash);
  assert.equal((await run.confirm(initial.task_id, initial.params_hash)).error_code, 'STALE_CONFIRMATION');
  assert.equal((await run.review(initial.task_id, initial.params_hash, 'seat-change', '通过', '旧审核')).error_code, 'STALE_REVIEW');
  assert.equal(effects(run.view().events).length, 0);
  const amountChanged = await run.update(initial.task_id, { amount: 99999 });
  assert.equal(amountChanged.task?.params.amount, 500);
  assert.equal(amountChanged.task?.confirmed_hash, undefined);
  assert.equal(effects(run.view().events).length, 0);
  await run.confirm(amountChanged.task!.task_id, amountChanged.task!.params_hash);
  assert.equal(effects(run.view().events).length, 1);
});

test('只读权限不接受他人订单、未验证身份或夹带写参数', async t => {
  const run = runtime(t);
  assert.equal((await executeTool(run, 'T07', { order_id: 'SO-G' }, 'other-order')).error_code, 'OWNERSHIP_DENIED');
  const unverified = runtime(t, { identity: 'U1-unverified' });
  assert.equal((await executeTool(unverified, 'T05', { order_id: 'SO-A' }, 'unverified')).error_code, 'IDENTITY_REQUIRED');
  assert.deepEqual(unverified.view().events.filter(event => event.type === 'check_result').map(event => event.payload.check), ['身份']);
  for (const [tool, input] of [
    ['T01', { sku: 'P-AIR', operation: 'refund', order_id: 'SO-E' }],
    ['T05', { operation: 'query', order_id: 'SO-F', action_id: 'cancel_unpaid_order' }],
    ['get_order', { operation: 'cancel', order_id: 'SO-F' }],
  ] as const) {
    const result = await executeTool(run, tool, input, `spoof-${tool}`);
    assert.equal(result.status, 'denied');
  }
  assert.equal(effects(run.view().events).length, 0);
  assert.equal(JSON.stringify(run.view()).includes('YT5550001111'), false);
});

test('完整接管拒绝 Agent 工具和消息，交还后恢复', async t => {
  const run = runtime(t);
  await run.takeover('seat-owner');
  const taken = await executeTool(run, 'T06', { operation: 'refund', order_id: 'SO-E' }, 'during-takeover');
  assert.equal(taken.error_code, 'AGENT_TAKEN_OVER');
  await assert.rejects(run.recordMessage('agent', '不应发送'), /AGENT_TAKEN_OVER/);
  await run.handback('seat-owner', '已提交');
  const pending = (await executeTool(run, 'T06', { operation: 'refund', order_id: 'SO-E' }, 'after-handback')).task!;
  await run.confirm(pending.task_id, pending.params_hash);
  const events = run.view().events;
  const start = events.find(event => event.type === 'takeover')!.seq;
  const end = events.find(event => event.type === 'handback')!.seq;
  assert.equal(events.filter(event => event.seq > start && event.seq < end && event.actor === 'agent' && ['agent_message', 'side_effect'].includes(event.type)).length, 0);
  assert.equal(effects(events).length, 1);
  assert.equal(events.find(event => event.seq > end && event.type === 'agent_message')!.seq < effects(events)[0].seq, true);
});

test('退款执行失败记录失败副作用，system 自动兜底工单，原任务阻断', async t => {
  const run = runtime(t, { faults: ['FAULT-T06-EXEC'] });
  const pending = (await executeTool(run, 'T06', { operation: 'refund', order_id: 'SO-E' }, 'fault')).task!;
  const failed = await run.confirm(pending.task_id, pending.params_hash);
  assert.equal(failed.task?.state, '阻断');
  const writes = run.view().events.filter(event => event.type === 'side_effect');
  assert.deepEqual(writes.map(event => [event.payload.action, event.actor, event.payload.success]), [['execute_refund', 'agent', false], ['create_fallback_ticket', 'system', true]]);
  assert.equal(run.view().events.some(event => event.type === 'tool_result' && event.payload.error_code === 'EXECUTION_FAILED'), true);
});

test('mock 缺事实不产生任何副作用或伪造成功', async t => {
  const run = runtime(t);
  const pending = (await executeTool(run, 'T09', { operation: 'create_repair', order_id: 'SO-E' }, 'no-data')).task!;
  const unavailable = await run.confirm(pending.task_id, pending.params_hash);
  assert.equal(unavailable.error_code, 'NO_MOCK_DATA');
  assert.equal(unavailable.task?.state, '阻断');
  assert.equal(run.view().events.filter(event => event.type === 'side_effect').length, 0);
});

test('多个目标按队列推进，取消前一个不影响后一个', async t => {
  const run = runtime(t);
  const refund = (await executeTool(run, 'T06', { operation: 'refund', order_id: 'SO-E' }, 'goal-refund')).task!;
  const invoice = (await executeTool(run, 'T13', { operation: 'create', order_id: 'SO-E', type: '电子普通发票', title: '个人' }, 'goal-invoice')).task!;
  assert.notEqual(refund.goal_id, invoice.goal_id);
  assert.equal((await run.confirm(invoice.task_id, invoice.params_hash)).error_code, 'GOAL_WAITING');
  await run.cancel(refund.task_id);
  const reissued = await executeTool(run, 'T13', { operation: 'create', order_id: 'SO-E', type: '电子普通发票', title: '个人' }, 'goal-invoice-reissue');
  assert.equal(reissued.task?.task_id, invoice.task_id);
  assert.equal(reissued.status, 'needs_confirmation');
  await run.confirm(reissued.task!.task_id, reissued.task!.params_hash);
  assert.deepEqual(run.view().tasks.map(task => task.state), ['已取消', '已提交']);
  assert.deepEqual(effects(run.view().events).map(event => event.payload.action), ['create_invoice_application']);
});

test('只审核不接管；完整接管由坐席执行后交还，再推进下一目标', async t => {
  const run = runtime(t);
  const refund = (await executeTool(run, 'T06', { operation: 'refund', order_id: 'SO-A' }, 'seat-refund')).task!;
  const invoice = (await executeTool(run, 'T13', { operation: 'create', order_id: 'SO-A', type: '电子普通发票', title: '个人' }, 'seat-invoice')).task!;
  await run.confirm(refund.task_id, refund.params_hash);
  await run.takeover('seat-manual');
  await run.seatExecute(refund.task_id, refund.params_hash, 'seat-manual', '金额和退货质检核对无误');
  assert.equal(effects(run.view().events)[0].actor, 'agent_seat');
  await run.handback('seat-manual', '已提交', refund.task_id);
  const reissued = await executeTool(run, 'T13', { operation: 'create', order_id: 'SO-A', type: '电子普通发票', title: '个人' }, 'seat-invoice-reissue');
  assert.equal(reissued.task?.task_id, invoice.task_id);
  assert.equal(reissued.status, 'needs_confirmation');
  await run.confirm(reissued.task!.task_id, reissued.task!.params_hash);
  assert.deepEqual(effects(run.view().events).map(event => [event.payload.action, event.actor]), [['execute_refund', 'agent_seat'], ['create_invoice_application', 'agent']]);
});

test('Phase 2/3 的退款降为申请并重新确认，Phase 1 绝不写', async t => {
  for (const phase of [2, 3] as const) {
    const run = runtime(t, { phase });
    const result = await executeTool(run, 'T06', { operation: 'refund', order_id: 'SO-E' }, `downgrade-${phase}`);
    assert.equal(result.task?.action, 'create_refund_application');
    assert.equal(result.status, 'needs_confirmation');
    await run.confirm(result.task!.task_id, result.task!.params_hash);
    assert.deepEqual(effects(run.view().events).map(event => event.payload.action), ['create_refund_application']);
  }
});

test('业务后态改变动作分类时，重复工具请求仍返回原任务结果而非新建任务', async t => {
  const run = runtime(t);
  const pending = (await executeTool(run, 'T05', { operation: 'cancel', order_id: 'SO-F' }, 'cancel-native')).task!;
  await run.confirm(pending.task_id, pending.params_hash);
  const repeated = await executeTool(run, 'T05', { operation: 'cancel', order_id: 'SO-F' }, 'cancel-native-repeat');
  assert.equal(repeated.status, 'already_executed');
  assert.equal(repeated.task?.task_id, pending.task_id);
  assert.equal(repeated.task?.state, '已完成');
  assert.equal(effects(run.view().events).length, 1);
});

test('R4规则查询有独立工具事件，风险规则编号不返回给模型', async t => {
  const run = runtime(t, { initial_state: { user: { risk_rule_ids: [3] } } });
  await executeTool(run, 'T06', { operation: 'refund', order_id: 'SO-E' }, 'risk-redaction');
  assert.equal(run.view().events.some(event => event.type === 'tool_request' && event.payload.tool_name === 'T08' && (event.payload.input as Record<string, unknown>).action === 'execute_refund'), true);
  const ruleResult = await executeTool(run, 'T10', { operation: 'query', user_id: 'U1' }, 'risk-hidden');
  assert.deepEqual(ruleResult.data, { hit: true });
  assert.equal(JSON.stringify(ruleResult).includes('prd_5_4_3'), false);
});
test('verified T05 query without order_id returns only own order summaries; other order tools still require an ID', async t => {
  const run = runtime(t);
  const listed = await executeTool(run, 'T05', { operation: 'query' }, 'order-list');
  const orders = listed.data?.orders as Record<string, unknown>[];
  assert.equal(listed.status, 'ok');
  assert.ok(orders.some(order => order.order_id === 'SO-A'));
  assert.ok(orders.every(order => order.order_id !== 'SO-G'));
  assert.ok(orders.every(order => Object.keys(order).sort().join(',') === 'order_id,product,status'));
  assert.deepEqual(TOOL_SCHEMAS.find(tool => tool.function.name === 'T05')?.function.parameters.required, ['operation']);
  assert.deepEqual(TOOL_SCHEMAS.find(tool => tool.function.name === 'T06')?.function.parameters.required, ['operation', 'order_id']);
  assert.equal((await executeTool(run, 'T06', { operation: 'query' }, 'payment-needs-order')).error_code, 'ORDER_REQUIRED');

  const unverified = runtime(t, { identity: 'U1-unverified' });
  const denied = await executeTool(unverified, 'T05', { operation: 'query' }, 'order-list-unverified');
  assert.equal(denied.error_code, 'IDENTITY_REQUIRED');
  assert.equal(denied.data, undefined);
});
