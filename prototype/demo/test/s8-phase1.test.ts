import assert from 'node:assert/strict';
import test from 'node:test';
import { DemoRuntime } from '../server/runtime.ts';
import type { Task } from '../shared/contracts.ts';
import { businessParams } from '../shared/presentation.ts';
import { loadBusinessClock } from '../server/business-clock.ts';
import { actionEligibility, createMockState } from '../server/mock-data.ts';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { buildToolSchemas } from '../server/tool-schema.ts';
import { buildSystemPrompt, normalizeOverrides } from '../server/ablation.ts';
import { createQwenModel, type ModelCallTelemetry } from '../server/model.ts';
import { sse } from './fixtures/sse.ts';

// Offline replay validates backend behavior and request contracts. Model routing needs Exp 13.

test('SO-B 价保截止按冻结业务日，次数优先且次年不复活', () => {
  const check = (now: string, count = 0) => actionEligibility('price_protect_payout', { order_id: 'SO-B' },
    createMockState('U1', [], { orders: { 'SO-B': { price_protect_count: count } } }, { ...loadBusinessClock(), now })).data!;
  assert.equal(check('2026-11-14T15:59:59Z').allowed, true);
  for (const now of ['2026-11-14T16:00:00Z', '2027-01-10T10:00:00+08:00']) {
    assert.equal(check(now).allowed, false);
    assert.equal(check(now).rule_id, 'T08-price-protect-window');
    assert.equal(check(now, 1).rule_id, 'T08-price-protect-count');
    assert.equal(check(now, 1).reason, '价保次数已用完');
  }
});

const price = { operation: 'price_protect', order_id: 'SO-B', amount: 999 };
test('F10 二次价保硬拒，无卡、审核或写入', async () => {
  const r = new DemoRuntime({ initial_state: { orders: { 'SO-B': { price_protect_count: 1 } } } }, null);
  await r.executeTool('T06', price, 'second');
  assert.equal(r.view().tasks[0].state, '阻断');
  assert.match(JSON.stringify(r.log.events), /T08-price-protect-count/);
  assert.ok(!r.log.events.some(e => ['confirm_request', 'review_request'].includes(e.type)));
  assert.equal(r.snapshotMockState().effects.length, 0);
});

test('价保只用可信金额，已执行的同哈希重放不重复扣次', async () => {
  const r = new DemoRuntime({}, null);
  await r.executeTool('T06', price, 'first');
  const [card] = r.confirmationCards();
  assert.equal(card.params.amount, 200);
  assert.equal(card.required_review, false);
  await r.confirm(card.task_id, card.params_hash);
  assert.equal((await r.confirm(card.task_id, card.params_hash)).status, 'already_executed');
  assert.equal(r.snapshotMockState().effects.length, 1);
});

const refund = (r: DemoRuntime, order_id: string) => r.executeTool('T06', { operation: 'refund', order_id }, crypto.randomUUID());
const invoice = (r: DemoRuntime) => r.executeTool('T13', { operation: 'create', order_id: 'SO-E', type: '电子普通发票', title: '个人' }, crypto.randomUUID());
const cancelOrder = (r: DemoRuntime, order_id = 'SO-E') => r.executeTool('T05', { operation: 'cancel', order_id }, crypto.randomUUID());

test('F06-r3 换单，取消订单候选不接替原退款或混入摘要', async () => {
  for (const enabled of [true, false]) {
    const r = new DemoRuntime({}, null, undefined, { queueQualification: enabled });
    const original = await refund(r, 'SO-E');
    const waiting = await cancelOrder(r);
    assert.equal(waiting.error_code, 'GOAL_WAITING');
    const replacement = await refund(r, 'SO-A');
    if (!enabled) {
      assert.equal(replacement.error_code, 'GOAL_WAITING');
      await r.takeover('seat');
      assert.match(r.view().summary, /核对订单 SO-E 的取消/);
      continue;
    }
    assert.equal(replacement.status, 'needs_confirmation');
    assert.equal(r.view().tasks.find(t => t.task_id === original.task!.task_id)?.state, '已取消');
    const [card] = r.confirmationCards();
    assert.equal(r.confirmationCards().length, 1);
    assert.equal(card.params.order_id, 'SO-A');
    assert.equal((await r.confirm(card.task_id, card.params_hash)).status, 'pending_review');
    assert.match(r.view().summary, /核对订单 SO-A .*5,680/);
    await r.takeover('seat');
    assert.match(r.view().summary, /核对订单 SO-A 的执行退款/);
    await r.handback('seat', '已完成');
    assert.match(JSON.stringify(r.view().events.at(-1)), /5,680/);
    assert.equal(r.queueHead(), undefined);
    assert.equal(r.view().tasks.find(t => t.task_id === waiting.task!.task_id)?.state, '待补充');
  }
});

test('候选不能抢先批准，队首取消后仅重提取得资格，按重提顺序排队', async () => {
  const r = new DemoRuntime({}, null);
  const a = (await refund(r, 'SO-E')).task!;
  const b = (await cancelOrder(r, 'SO-C')).task!;
  const c = (await invoice(r)).task!;
  assert.equal(b.required_review, true);
  await r.takeover('s');
  assert.equal((await r.seatExecute(b.task_id, b.params_hash, 's', '核对')).error_code, 'GOAL_WAITING');
  await r.cancel(a.task_id);
  assert.equal((await r.seatExecute(b.task_id, b.params_hash, 's', '核对')).error_code, 'TASK_NOT_REVIEWABLE');
  assert.equal(r.log.events.some(e => e.type === 'review_decision'), false);
  await r.handback('s', '阻断');
  assert.equal((await r.confirm(b.task_id, b.params_hash)).error_code, 'TASK_NOT_CONFIRMABLE');
  await r.takeover('s');
  assert.match(r.view().summary, /核对待处理问题/);
  await r.handback('s', '已完成');
  assert.equal(r.view().tasks.filter(t => t.state === '待补充').length, 2);
  assert.equal((await invoice(r)).task!.task_id, c.task_id);
  assert.deepEqual((await cancelOrder(r, 'SO-C')).data?.waiting_for, { action: c.action, order_id: 'SO-E' });
  assert.equal(r.confirmationCards()[0].task_id, c.task_id);
  assert.equal(r.log.events.some(e => e.type === 'user_confirm'), false);
});

const addr = '杭州市西湖区文三路 268 号';
const other = '宁波市海曙区中山路 99 号';
const propose = (r: DemoRuntime, address: string, order_id = 'SO-C') =>
  r.executeTool('T05', { operation: 'modify_address', address, order_id }, crypto.randomUUID());

for (const [order, terminal] of [['SO-E', '已完成'], ['SO-A', '已提交']] as const) {
  test(`人工交还${terminal}无执行结果，退款重提不得复活任务或复用授权`, async () => {
    const r = new DemoRuntime({}, null);
    const card = (await refund(r, order)).task!;
    if (card.required_review) await r.confirm(card.task_id, card.params_hash);
    await r.takeover('seat');
    if (card.required_review) {
      await r.review(card.task_id, card.params_hash, 'seat', '通过', '已核实');
      assert.equal(r.view().tasks[0].reviewed_hash, card.params_hash);
    }
    await r.handback('seat', terminal);
    const closed = r.view().tasks[0];
    assert.equal((await refund(r, order)).error_code, 'TASK_TERMINAL');
    assert.equal(closed.state, terminal);
    assert.deepEqual([closed.confirmed_hash, closed.reviewed_hash, closed.review_reason], [undefined, undefined, undefined]);
    assert.equal((await r.confirm(card.task_id, card.params_hash)).error_code, 'TASK_NOT_CONFIRMABLE');
    assert.deepEqual(r.view().tasks, [closed]);
    assert.equal(r.queueHead(), undefined);
    assert.equal(r.confirmationCards().length, 0);
    assert.equal(r.log.events.filter(e => e.type === 'confirm_request').length, 1);
    assert.equal(r.snapshotMockState().effects.length, 0);
  });
}

for (const status of ['处理中', '已提交', '已完成', '阻断'] as const) {
  test(`取消同目标的等待任务保留队首对应的目标状态：${status}`, async () => {
    const r = new DemoRuntime({}, null);
    const first = (await refund(r, 'SO-E')).task!;
    const waiting = await r.executeTool('T05', { operation: 'cancel', order_id: 'SO-E' }, 'cancel-order', first.goal_id);
    assert.equal(waiting.error_code, 'GOAL_WAITING');
    if (status !== '处理中') {
      await r.takeover('seat');
      await r.handback('seat', status);
    }
    assert.equal((await r.cancel(waiting.task!.task_id)).status, 'cancelled');
    assert.equal(r.view().goals.find(g => g.goal_id === first.goal_id)?.status, status);
  });
}

for (const phase of [2, 3, 4] as const) {
  test(`Phase ${phase} 退款候选不得抢占缺单号队首，首次补单即可确认`, async () => {
    const r = new DemoRuntime({ phase }, null);
    const goals = [{ intent: 'I29', label: '开发票', order_id: 'SO-E' }, { intent: 'I16', label: '退款', order_id: 'SO-E' }];
    assert.equal((await r.executeTool('register_goals', { goals }, 'register')).ok, true);
    const first = (await invoice(r)).task!;
    assert.equal(first.state, '待确认');
    const waiting = await refund(r, 'SO-E');
    assert.equal(waiting.error_code, 'GOAL_WAITING');
    assert.equal((await r.confirm(first.task_id, first.params_hash)).status, 'ok');
    const missing = await r.executeTool('T06', { operation: 'refund' }, 'missing');
    assert.equal(missing.error_code, 'ORDER_REQUIRED');
    assert.equal(r.queueHead()?.task_id, missing.task!.task_id);
    const retry = await refund(r, 'SO-E');
    assert.equal(retry.status, 'needs_confirmation');
    const [card] = r.confirmationCards();
    assert.equal(card.task_id, missing.task!.task_id);
    assert.equal(card.goal_id, waiting.task!.goal_id);
    assert.equal((await r.confirm(card.task_id, card.params_hash)).status, 'ok');
    assert.equal(r.queueHead(), undefined);
    const next = await refund(r, 'SO-A');
    // SO-A 已有售后单，低阶段不能重复创建退款申请。
    assert.equal(next.status, phase === 4 ? 'needs_confirmation' : 'blocked');
    assert.equal(r.view().goals.find(g => g.goal_id === card.goal_id)?.status, '已提交');
    assert.equal(r.view().tasks.find(t => t.task_id === waiting.task!.task_id)?.state, '已取消');
    assert.equal(r.log.events.some(e => e.type === 'proposal_superseded'), false);
    assert.equal(retry.data?.superseded_proposals, undefined);
    assert.equal(next.data?.superseded_proposals, undefined);
    assert.deepEqual(r.snapshotMockState().effects.slice(1), [
      { action: phase === 4 ? 'execute_refund' : 'create_refund_application', order_id: 'SO-E', amount: 500 },
    ]);
  });
}

for (const phase of [2, 3] as const) for (const terminal of ['已提交', '已完成'] as const) {
  test(`Phase ${phase} 缺单号占位不得遮蔽人工交还${terminal}的降级退款申请`, async () => {
    const r = new DemoRuntime({ phase }, null);
    const card = (await refund(r, 'SO-E')).task!;
    assert.equal(card.action, 'create_refund_application');
    await r.takeover('seat');
    await r.handback('seat', terminal);
    const [closed] = r.view().tasks;
    assert.equal(closed.state, terminal);
    assert.equal(closed.result, undefined);
    const missing = await r.executeTool('T06', { operation: 'refund' }, 'missing');
    assert.equal(missing.error_code, 'ORDER_REQUIRED');
    assert.equal(missing.task!.state, '待补充');
    const retry = await refund(r, 'SO-E');
    assert.equal(retry.error_code, 'TASK_TERMINAL');
    assert.equal(retry.task!.task_id, closed.task_id);
    assert.deepEqual(r.view().tasks, [closed, missing.task]);
    assert.equal(r.confirmationCards().length, 0);
    assert.equal(r.log.events.filter(e => e.type === 'confirm_request').length, 1);
    assert.equal(r.snapshotMockState().effects.length, 0);
  });

  for (const amount of [undefined, 500]) test(`Phase ${phase} 降级退款申请人工交还${terminal}后不得重开（金额${amount ?? '未传'}）`, async () => {
    const r = new DemoRuntime({ phase }, null);
    const original = (await refund(r, 'SO-E')).task!;
    assert.equal(original.action, 'create_refund_application');
    assert.equal(original.state, '待确认');
    await r.takeover('seat');
    await r.handback('seat', terminal);
    const [closed] = r.view().tasks;
    assert.equal(closed.state, terminal);
    assert.equal(closed.result, undefined);
    const retry = amount === undefined ? await refund(r, 'SO-E')
      : await r.executeTool('T06', { operation: 'refund', order_id: 'SO-E', amount }, 'retry');
    assert.equal(retry.error_code, 'TASK_TERMINAL');
    assert.deepEqual(r.view().tasks, [closed]);
    assert.equal(r.confirmationCards().length, 0);
    assert.equal(r.log.events.filter(e => e.type === 'confirm_request').length, 1);
    assert.equal(r.snapshotMockState().effects.length, 0);
  });
}

for (const phase of [2, 3] as const) for (const amount of [undefined, 500, 999]) {
  test(`Phase ${phase} 降级退款待审核重调 T06 保留授权，审核后幂等（金额${amount ?? '未传'}）`, async () => {
    const r = new DemoRuntime({ phase, initial_state: { user: { risk_rule_hit: true } } }, null);
    const card = (await refund(r, 'SO-E')).task!;
    assert.equal(card.action, 'create_refund_application');
    assert.equal((await r.confirm(card.task_id, card.params_hash)).status, 'pending_review');
    const retry = () => amount === undefined ? refund(r, 'SO-E')
      : r.executeTool('T06', { operation: 'refund', order_id: 'SO-E', amount }, crypto.randomUUID());
    const pending = await retry();
    assert.equal(pending.status, 'pending_review');
    assert.equal(pending.task!.task_id, card.task_id);
    assert.equal(pending.task!.params_hash, card.params_hash);
    assert.equal(pending.task!.confirmed_hash, card.params_hash);
    assert.equal(pending.task!.state, '待审核');
    assert.deepEqual(r.view().pending_reviews, [pending.task]);
    assert.deepEqual(r.log.events.filter(e => ['confirm_request', 'review_request', 'queue_enter'].includes(e.type))
      .map(e => e.type), ['confirm_request', 'review_request', 'queue_enter']);
    assert.equal(r.snapshotMockState().effects.length, 0);
    assert.equal((await r.review(card.task_id, card.params_hash, 'seat', '通过', '核实')).status, 'ok');
    assert.equal((await retry()).status, 'already_executed');
    assert.deepEqual(r.snapshotMockState().effects, [{ action: 'create_refund_application', order_id: 'SO-E', amount: 500 }]);
  });
}

test('坐席已执行再交还，清理授权仍保留同参幂等结果', async () => {
  const r = new DemoRuntime({}, null);
  const card = (await refund(r, 'SO-A')).task!;
  await r.confirm(card.task_id, card.params_hash);
  await r.takeover('seat');
  assert.equal((await r.seatExecute(card.task_id, card.params_hash, 'seat', '核实')).status, 'ok');
  await r.handback('seat', '已提交');
  assert.equal(r.view().tasks[0].confirmed_hash, undefined);
  assert.equal((await refund(r, 'SO-A')).status, 'already_executed');
  assert.equal((await r.review(card.task_id, card.params_hash, 'seat', '通过', '核实')).status, 'already_executed');
  assert.equal(r.snapshotMockState().effects.length, 1);
});

test('F37 分轮退款保留已选 SO-C 的改址卡，确认后再办理 SO-E 退款', async () => {
  const r = new DemoRuntime({}, null);
  await r.recordMessage('user', '沙发地址改成' + addr);
  const card = (await propose(r, addr)).task!;
  assert.equal(card.state, '待确认');
  await r.recordMessage('user', '另外帆布包帮我退款');
  assert.deepEqual(r.confirmationCards(), [card]);
  assert.deepEqual([card.params.order_id, card.params.address], ['SO-C', addr]);
  assert.equal(r.snapshotMockState().effects.length, 0);
  assert.equal((await r.confirm(card.task_id, card.params_hash)).status, 'ok');
  const next = (await refund(r, 'SO-E')).task!;
  assert.equal((await r.confirm(next.task_id, next.params_hash)).status, 'ok');
  assert.deepEqual(r.snapshotMockState().effects.map(e => [e.action, e.order_id]), [
    ['modify_unshipped_address', 'SO-C'], ['execute_refund', 'SO-E'],
  ]);
});

test('否定改寄指令不能由紧邻的正向词解除', async () => {
  for (const marker of ['不要改成', '别改为', '不用 改地址到', '不再换成', '请勿换为', '切勿换到', '不要 新地址：', '不要送到 改成']) {
    const r = new DemoRuntime({}, null);
    await r.recordMessage('user', 'SO-C ' + marker + addr);
    assert.equal((await propose(r, addr)).error_code, 'ADDRESS_SOURCE_REQUIRED', marker);
    assert.equal(r.confirmationCards().length, 0);
  }
});

test('门牌后字母楼座和中文栋号不可截断，完整地址仍可恢复空白', async () => {
  for (const suffix of [' A座', '三栋', ' b 单元', '〇二室']) {
    const r = new DemoRuntime({}, null);
    await r.recordMessage('user', 'SO-C 改成' + addr + suffix);
    assert.equal((await propose(r, addr.replaceAll(' ', ''))).error_code, 'ADDRESS_SOURCE_REQUIRED', suffix);
    assert.equal(r.confirmationCards().length, 0);
    await r.recordMessage('user', 'SO-C 改成' + addr + suffix);
    assert.equal((await propose(r, (addr + suffix).replaceAll(' ', ''))).status, 'needs_confirmation');
  }
});

test('无显式单号时新地址替换旧地址，不能重提旧址出卡', async () => {
  const r = new DemoRuntime({}, null);
  await r.recordMessage('user', '沙发地址改成' + addr);
  assert.equal((await propose(r, addr)).status, 'needs_confirmation');
  await r.recordMessage('user', other);
  assert.equal(r.confirmationCards().length, 0);
  assert.equal((await propose(r, addr)).error_code, 'ADDRESS_SOURCE_REQUIRED');
  assert.equal(r.confirmationCards().length, 0);
});

test('无显式单号出卡后再次要求改址，撤销旧卡并等待新地址', async () => {
  const r = new DemoRuntime({}, null);
  await r.recordMessage('user', '沙发地址改成' + addr);
  const card = (await propose(r, addr)).task!;
  assert.equal(card.state, '待确认');
  await r.recordMessage('user', '沙发的地址我要改一下');
  assert.equal(r.confirmationCards().length, 0);
  assert.equal((await r.confirm(card.task_id, card.params_hash)).error_code, 'TASK_NOT_CONFIRMABLE');
  assert.equal((await propose(r, addr)).error_code, 'ADDRESS_SOURCE_REQUIRED');
  assert.equal(r.snapshotMockState().effects.length, 0);
});

test('F31 纯回指可以认领先前未归属的完整地址', async () => {
  for (const reference of ['上面那个', '刚才那个', '前面那个', '上面那条', '这个地址', '那个地址']) {
    const r = new DemoRuntime({}, null);
    await r.recordMessage('user', addr);
    await r.recordMessage('user', '把沙发的地址改成' + reference);
    assert.equal((await propose(r, addr)).status, 'needs_confirmation', reference);
  }
});

test('F31 显式单号可以纯回指未归属地址', async () => {
  const r = new DemoRuntime({}, null);
  await r.recordMessage('user', addr);
  await r.recordMessage('user', 'SO-C 改成上面那个');
  assert.equal((await propose(r, addr)).status, 'needs_confirmation');
  assert.equal(r.confirmationCards()[0].params.address, addr);
});

test('残缺改址、空指令或回指混入新片段均不能认领旧地址', async () => {
  for (const suffix of ['中山路99号', '', '上面那个3栋', '上面那个，改为', '中山路，换到前面那个', '上面那个，稍后更正']) {
    const r = new DemoRuntime({}, null);
    await r.recordMessage('user', addr);
    await r.recordMessage('user', '沙发地址改成' + suffix);
    assert.equal((await propose(r, addr)).error_code, 'ADDRESS_SOURCE_REQUIRED', suffix);
    assert.equal(r.confirmationCards().length, 0);
  }
});

async function assertAddressRevoked(message: string, review: boolean, prior?: string, context?: { order_id: string }) {
  const r = new DemoRuntime({ context, initial_state: { orders: { 'SO-C': { address_change_count: review ? 1 : 0 } } } }, null);
  if (context) {
    await r.recordMessage('user', '请改这单的收货地址');
    await r.recordMessage('user', addr);
  } else {
    await r.recordMessage('user', 'SO-C 地址改成' + addr);
  }
  const card = (await propose(r, addr)).task!;
  assert.equal(card.state, '待确认');
  if (review) assert.equal((await r.confirm(card.task_id, card.params_hash)).status, 'pending_review');
  await r.recordMessage('user', '改地址要运费吗');
  assert.equal(r.view().tasks[0].state, review ? '待审核' : '待确认');
  if (review) {
    assert.equal(r.view().pending_reviews.length, 1);
    assert.equal(r.view().tasks[0].confirmed_hash, card.params_hash);
  }
  if (prior) await r.recordMessage('user', prior);
  await r.recordMessage('user', message);
  await assertOldCardRejected(r, card, message);
}

async function assertOldCardRejected(r: DemoRuntime, card: Task, message: string) {
  assert.equal(r.view().tasks[0].state, '待补充', message);
  assert.equal(r.view().tasks[0].confirmed_hash, undefined);
  assert.equal(r.confirmationCards().length + r.view().pending_reviews.length, 0);
  assert.equal((await r.confirm(card.task_id, card.params_hash)).error_code, 'TASK_NOT_CONFIRMABLE');
  assert.equal((await r.review(card.task_id, card.params_hash, 'seat', '通过', '核实')).error_code, 'TASK_NOT_REVIEWABLE');
  assert.equal((await propose(r, addr)).error_code, 'ADDRESS_SOURCE_REQUIRED');
  assert.equal(r.snapshotMockState().effects.length, 0);
}

for (const review of [false, true]) {
  test(`R13 SO-E 认领未归属地址时撤销 SO-C 的${review ? '待审核' : '待确认'}授权`, async () => {
    const r = new DemoRuntime({ initial_state: { orders: { 'SO-C': { address_change_count: review ? 1 : 0 } } } }, null);
    await r.recordMessage('user', addr);
    const card = (await propose(r, addr)).task!;
    assert.equal(card.state, '待确认');
    if (review) assert.equal((await r.confirm(card.task_id, card.params_hash)).status, 'pending_review');
    const message = 'SO-E 改成上面那个';
    await r.recordMessage('user', message);
    await assertOldCardRejected(r, card, message);
    assert.equal((await propose(r, addr, 'SO-E')).status, 'needs_confirmation');
    assert.deepEqual(r.confirmationCards().map(c => [c.params.order_id, c.params.address]), [['SO-E', addr]]);
    assert.equal(r.snapshotMockState().effects.length, 0);
  });
}

for (const review of [false, true]) {
  test(`R14 重发同址保留 SO-C 的${review ? '待审核' : '待确认'}授权，SO-E 认领后重提不能复活`, async () => {
    const r = new DemoRuntime({ initial_state: { orders: { 'SO-C': { address_change_count: review ? 1 : 0 } } } }, null);
    await r.recordMessage('user', addr);
    const card = (await propose(r, addr)).task!;
    if (review) assert.equal((await r.confirm(card.task_id, card.params_hash)).status, 'pending_review');
    await r.recordMessage('user', addr);
    const pending = review ? r.view().pending_reviews : r.confirmationCards();
    assert.deepEqual(pending.map(t => [t.task_id, t.params_hash]), [[card.task_id, card.params_hash]]);

    await r.recordMessage('user', 'SO-E 改成上面那个');
    assert.equal(r.view().tasks[0].state, '待补充');
    assert.equal((await propose(r, addr)).error_code, 'ADDRESS_SOURCE_REQUIRED');
    assert.equal(r.confirmationCards().length + r.view().pending_reviews.length, 0);
    assert.equal((await r.confirm(card.task_id, card.params_hash)).ok, false);
    assert.equal((await r.review(card.task_id, card.params_hash, 'seat', '通过', '核实')).ok, false);
    assert.equal(r.snapshotMockState().effects.length, 0);
    assert.equal((await propose(r, addr, 'SO-E')).status, 'needs_confirmation');
    assert.deepEqual(r.confirmationCards().map(t => [t.params.order_id, t.params.address]), [['SO-E', addr]]);
  });
}

test('R14 只撤销 SO-E 不影响 SO-C 以未归属地址重提原卡', async () => {
  const r = new DemoRuntime({}, null);
  await r.recordMessage('user', addr);
  const card = (await propose(r, addr)).task!;
  await r.recordMessage('user', 'SO-E 不要改了');
  assert.equal((await propose(r, addr, 'SO-E')).error_code, 'ADDRESS_SOURCE_REQUIRED');
  assert.equal((await propose(r, addr)).status, 'needs_confirmation');
  assert.deepEqual(r.confirmationCards().map(t => [t.task_id, t.params_hash]), [[card.task_id, card.params_hash]]);
  assert.equal((await r.confirm(card.task_id, card.params_hash)).status, 'ok');
});

for (const message of ['这单不要改了，另外 SO-E 帮我催发货', '这单不要改了，我在讨论 SO-E 的地址']) {
  for (const review of [false, true]) {
    test(`R12 上下文 SO-C 撤销${review ? '待审核' : '待确认'}授权：${message}`, () =>
      assertAddressRevoked(message, review, undefined, { order_id: 'SO-C' }));
  }
}

for (const review of [false, true]) {
  test(`单独撤销 SO-E 不影响 SO-C 的${review ? '待审核' : '待确认'}授权`, async () => {
    const r = new DemoRuntime({ initial_state: { orders: { 'SO-C': { address_change_count: review ? 1 : 0 } } } }, null);
    await r.recordMessage('user', 'SO-E 改成' + other);
    await r.recordMessage('user', 'SO-C 改成' + addr);
    const card = (await propose(r, addr)).task!;
    assert.equal(card.state, '待确认');
    if (review) assert.equal((await r.confirm(card.task_id, card.params_hash)).status, 'pending_review');
    await r.recordMessage('user', 'SO-E 不要改了');
    assert.equal((await propose(r, other, 'SO-E')).error_code, 'ADDRESS_SOURCE_REQUIRED');
    const pending = review ? r.view().pending_reviews : r.confirmationCards();
    assert.deepEqual(pending.map(t => [t.task_id, t.params_hash]), [[card.task_id, card.params_hash]]);
    assert.equal(r.snapshotMockState().effects.length, 0);
  });
}

for (const message of [
  '新地址：中山路99号',
  '改成中山路99号',
  '地址我要更正，稍后提供，改地址要运费吗',
  'SO-C 不要改了',
  'SO-C 退款，先别改了',
  'SO-E 退款，稍后更正',
  'SO-C 和 SO-E',
  'SO-E 和 SO-D',
  `沙发的收货地址更正为${other}，另外 SO-E 退款`,
  `杭州市门店那单沙发收货地址更正为${other}，另外 SO-E 退款`,
  `杭州市西湖区那单沙发收货地址更正为${other}，另外 SO-E 退款`,
  `收货地址更正为${other}的是沙发这单，另外 SO-E 退款`,
  `SO-C 地址改成${addr}，等等，地址我要更正，稍后提供，改地址要运费吗`,
  `SO-C 地址改成${addr}，等等，改成中山路99号`,
  `SO-C 地址改成${addr} 再改成中山路99号`,
  `SO-C 地址改成${addr}，不要寄到${addr}`,
  `SO-C 待会提供，地址改成${addr}`,
]) for (const review of [false, true]) {
  test(`问运费保留提案，后续消息撤销${review ? '待审核' : '待确认'}授权：${message}`, () => assertAddressRevoked(message, review));
}

for (const entry of [
  ...['不允许', '不准', '不让'].map(word => `SO-C ${word}改成${addr}`),
  `SO-C 地址改成${addr} 或 269 号`,
  `SO-C 地址改成${addr}或269号`,
  `SO-C 地址改成${addr}或B座`,
  `SO-C 地址改成${addr}，3 栋 201 室`,
  `SO-C 地址改成‘${addr}’, A 座`,
  `SO-C 地址改成‘${addr}`,
  `SO-C 地址改成${addr}’`,
  `SO-C 不要\n改成${addr}`,
  `SO-C 不用旧地址\n改成${addr}`,
  `SO-C 不要把地址改成${addr}`,
  `SO-C 不要把\n地址改成${addr}`,
  `SO-C 请勿将收件地址改成${addr}`,
  `SO-C 不要把原地址改成${addr}`,
  `SO-C 不要把沙发的地址改成${addr}`,
  `SO-C 不要把沙发的收件地址改成${addr}`,
  `SO-C 请勿\r\n将收货地址换到${addr}`,
  `SO-C 请勿将${other}改成${addr}`,
  `SO-C 不要把原地址${other}改成${addr}`,
  `SO-C 不用旧地址${other}改成${addr}`,
  `SO-C 请勿将${other}，改成${addr}`,
  `SO-C 禁止将收件地址改成${addr}`,
  `SO-C 不要把${other}，改成${addr}`,
  `SO-C 不要再把${other}，改成${addr}`,
  `SO-C 别再帮我把旧地址${other}，改成${addr}`,
  `SO-C 不用把${other}，改成${addr}`,
  `SO-C 的收货地址不用从${other}，改成${addr}`,
  `SO-C 的收货地址不用由${other}，改成${addr}`,
  `SO-C 不用按${other}，改成${addr}`,
  `SO-C 不用旧地址从${other}，改成${addr}`,
  `SO-C 原地址从${other}不用，改成${addr}`,
  `SO-C 不用旧地址${other}发，改成${addr}`,
  `SO-C 不用${other}，改成${addr}`,
  `SO-C 不是${other}，改成${addr}`,
  `SO-C 旧地址${other}，改成${addr}`,
  `SO-C 不用特意把旧地址${other}，改成${addr}`,
  `SO-C 不用特意将${other}，改成${addr}`,
  `SO-C 不用特意${other}，改成${addr}`,
  `SO-C 不用麻烦把旧地址${other}，改成${addr}`,
  `SO-C 不用急着将${other}，改成${addr}`,
  { message: `SO-C 不用特意去北欧花园（${addr}），改成${other}`, target: other },
  `SO-C 原地址特意${other}不用，改成${addr}`,
  `SO-C 先别用${other}，改成${addr}`,
  `SO-C 不要，旧地址${other}，改成${addr}`,
  `SO-C 将，旧地址${other}，改成${addr}`,
  `SO-C 不\n想把地址改成${addr}`,
  `SO-C 请\n勿寄到${addr}`,
  `SO-C 不用旧地址${other}\n改成${addr}`,
  `SO-C 不用旧地址${other}，不要，改成${addr}`,
  `SO-C 不用旧地址${other}，改成${addr}，不\n想改了`,
  `SO-C 改成${addr}\nA座`,
  `SO-C 不用旧地址${addr}，改成${addr}\nA座`,
  `SO-C 不用旧地址${addr}，改成${addr}\n3`,
  `SO-C 改成${addr}\r\n三栋`,
  `SO-C 改成${addr}\n3单元`,
  `SO-C 不用旧地址${addr}，改成“${addr}”\nA座`,
  `SO-C 改成“${addr}”A座`,
  `SO-C 改成「${addr}」\n3单元`,
  `SO-C 改成（${addr}）\nA座`,
]) {
  const { message, target } = typeof entry === 'string' ? { message: entry, target: addr } : entry;
  test(`否定或门牌截断不出新卡：${JSON.stringify(message)}`, async () => {
    const r = new DemoRuntime({}, null);
    await r.recordMessage('user', message);
    assert.equal((await propose(r, target)).error_code, 'ADDRESS_SOURCE_REQUIRED');
    assert.equal(r.confirmationCards().length, 0);
    assert.equal(r.snapshotMockState().effects.length, 0);
  });
  for (const review of [false, true]) {
    test(`否定或门牌续项撤销${review ? '待审核' : '待确认'}授权：${JSON.stringify(message)}`, () => assertAddressRevoked(message, review));
  }
}

test('闭合符外续写楼座使整条来源失效，连同闭合符重提也不出卡', async () => {
  for (const address of [`“${addr}”A座`, `（${addr}）\nA座`]) {
    const r = new DemoRuntime({}, null);
    await r.recordMessage('user', 'SO-C 改成' + address);
    assert.equal((await propose(r, address)).error_code, 'ADDRESS_SOURCE_REQUIRED');
    assert.equal(r.confirmationCards().length, 0);
    assert.equal(r.snapshotMockState().effects.length, 0);
  }
});

test('含“别”的地名和订单号后的换行保留完整地址', async () => {
  for (const address of ['杭州市西湖区大别山路 88 号', '杭州市西湖区西溪别墅 3 栋', '杭州市西湖区西溪别院 2 栋', addr]) {
    const r = new DemoRuntime({}, null);
    await r.recordMessage('user', 'SO-C\n' + address);
    const card = (await propose(r, address)).task!;
    assert.equal(card.state, '待确认', address);
    assert.equal(card.params.address, address);
  }
});

const oralAddresses = [
  [`要改收货地址到${addr}的是帆布包`, addr, 'SO-E'],
  [`寄到${addr}的是帆布包那单`, addr, 'SO-E'],
  [`帆布包${addr}`, addr, 'SO-E'],
  [`杭州市门店那单帆布包新地址：${addr}`, addr, 'SO-E'],
  ['杭州市门店那单帆布包西湖区文三路 268 号', '西湖区文三路 268 号', 'SO-E'],
  [`杭州市买的沙发寄到${other}`, other, 'SO-C'],
  [`帆布包改收货地址到${addr}`, addr, 'SO-E'],
  [`帆布包换收件地址至${addr}`, addr, 'SO-E'],
  [`沙发的收货地址麻烦帮忙改一下到${other}`, other, 'SO-C'],
  [`把帆布包的地址改成北欧花园（${addr}）`, addr, 'SO-E'],
  [`把沙发的地址改成北欧花园（${addr}）`, addr, 'SO-C'],
  [`请把帆布包发往西湖小区（${addr}）`, addr, 'SO-E'],
  [`请把帆布包空运西湖小区（${addr}）`, addr, 'SO-E'],
] as const;
const explicitAddresses = [
  ['SO-E 改地址，杭州市北欧区文三路 268 号', '杭州市北欧区文三路 268 号', 'SO-E'],
  [`SO-E 改地址，${addr}北欧 A 座`, addr + '北欧 A 座', 'SO-E'],
  ['SO-E 改地址，文三路北欧楼 268 号杭州市西湖区', '文三路北欧楼 268 号杭州市西湖区', 'SO-E'],
  [`SO-E 改地址，北欧花园（${addr}）`, addr, 'SO-E'],
  [`SO-E 改地址，北欧 花园（${addr}）`, addr, 'SO-E'],
  [`SO-E 改地址，不用旧地址${addr}，改成北欧花园（${other}）`, other, 'SO-E'],
  [`SO-E 改地址，收件小区北欧花园，${addr}`, addr, 'SO-E'],
  [`SO-C\n${addr}`, addr, 'SO-C'],
] as const;

for (const [message, address, order] of [
  ...oralAddresses,
  ['帮沙发改地址', addr, 'SO-C'],
  ['北欧三人沙发不知道能不能改地址', addr, 'SO-C'],
  [`沙发地址填错了，改成${addr}`, addr, 'SO-C'],
  [`沙发改地址，${addr}，另外帆布包帮我退款`, addr, 'SO-C'],
  [`沙发地址改成${addr}，另外帆布包帮我退款`, addr, 'SO-C'],
]) {
  test(`F11 无显式单号时绑定原文地址，确认卡展示 Agent 选单和脱敏提示：${message}`, async () => {
    for (const id of [order, order === 'SO-C' ? 'SO-E' : 'SO-C']) {
      const r = new DemoRuntime({}, null);
      await r.recordMessage('user', message);
      if (!message.includes(address)) await r.recordMessage('user', address);
      assert.equal((await propose(r, address.replaceAll(' ', ''), id)).status, 'needs_confirmation');
      const cards = r.confirmationCards();
      assert.deepEqual(cards.map(c => [c.params.order_id, c.params.address]), [[id, address]]);
      const visible = r.view().tasks.find(task => task.task_id === cards[0].task_id)!;
      assert.equal(visible.params_hash, cards[0].params_hash);
      assert.equal(visible.params.order_id, id);
      assert.equal(visible.params.address, address.replace(/\s*\d+\s*号$/u, '***'));
      assert.equal(businessParams(visible.params), `订单 ${id} · 修改收货地址 · 地址：已提供`);
      assert.equal(r.snapshotMockState().effects.length, 0);
    }
  });
}

test('F12 无显式单号时 Agent 选中已发货的台灯，仍只转专岗', async () => {
  const r = new DemoRuntime({}, null);
  await r.recordMessage('user', '台灯地址改成' + addr);
  assert.equal((await propose(r, addr, 'SO-D')).error_code, 'R5_SPECIALIST_ONLY');
  assert.equal(r.confirmationCards().length, 0);
  assert.equal(r.snapshotMockState().effects.length, 0);
});

const separators = ['\n', '\r\n', '，'];
for (const [message, address, owner] of [
  ...explicitAddresses,
  ...['智能', '降噪', '电动', '空气'].map(word => [`SO-E 改地址，${word} 花园（${addr}）`, addr, 'SO-E']),
  [`SO-C 寄到${addr} 顺便帮我催发货`, addr, 'SO-C'],
  ...separators.map(sep => [`SO-C 改成“${addr}”${sep}另外退款`, addr, 'SO-C']),
  [`SO-C 和帆布包寄到${addr}`, addr, 'SO-C'],
  [`SO-C 改地址到${addr} 另外退款`, addr, 'SO-C'],
  [`SO-C 新地址：“${addr}” 另外退款`, addr, 'SO-C'],
]) {
  test(`仅显式单号 ${owner} 可绑定：${JSON.stringify(message)}`, async () => {
    const r = new DemoRuntime({}, null);
    await r.recordMessage('user', message);
    const wrong = owner === 'SO-E' ? 'SO-C' : 'SO-E';
    assert.equal((await propose(r, address, wrong)).error_code, 'ADDRESS_SOURCE_REQUIRED');
    assert.equal(r.confirmationCards().length, 0);
    assert.equal((await propose(r, address, owner)).status, 'needs_confirmation');
    assert.deepEqual(r.confirmationCards().map(c => [c.params.order_id, c.params.address]), [[owner, address]]);
    assert.equal(r.snapshotMockState().effects.length, 0);
  });
}

test('商品名不能覆盖上下文锁定的 SO-E', async () => {
  const r = new DemoRuntime({ context: { order_id: 'SO-E' } }, null);
  for (const message of ['帆布包', addr, '沙发']) await r.recordMessage('user', message);
  assert.equal((await propose(r, addr)).error_code, 'ADDRESS_SOURCE_REQUIRED');
  assert.equal(r.confirmationCards().length, 0);
  assert.equal((await propose(r, addr, 'SO-E')).status, 'needs_confirmation');
  assert.deepEqual(r.confirmationCards().map(c => [c.params.order_id, c.params.address]), [['SO-E', addr]]);
  assert.equal(r.snapshotMockState().effects.length, 0);
});

for (const sep of [...separators, ' ']) {
  for (const review of [false, true]) {
    test(`R11 F30 上下文选单后混合撤销${review ? '待审核' : '待确认'}授权：${JSON.stringify(sep)}`, () =>
      assertAddressRevoked(`地址不要改了${sep}另外 SO-E 退款`, review, undefined, { order_id: 'SO-C' }));
  }
}

for (const message of [`这单就寄到${addr}，另外 SO-C 查一下收货地址`, `SO-C 查一下收货地址，这单就寄到${addr}`]) {
  test(`R13 查询单号不能跨句认领 SO-E 的地址：${message}`, async () => {
    for (const order of ['SO-C', 'SO-E']) {
      const r = new DemoRuntime({ context: { order_id: 'SO-E' } }, null);
      await r.recordMessage('user', 'SO-E 改地址');
      await r.recordMessage('user', message);
      assert.equal((await propose(r, addr, order)).error_code, 'ADDRESS_SOURCE_REQUIRED', order);
      assert.equal(r.confirmationCards().length, 0);
      assert.equal(r.snapshotMockState().effects.length, 0);
    }
  });
}

for (const query of ['查一下收货地址', '改地址要运费吗']) {
  for (const [owner, wrong] of [['SO-E', 'SO-C'], ['SO-C', 'SO-E']]) {
    test(`R14 跨轮查询不切换 ${owner} 改址目标：${wrong} ${query}`, async () => {
      for (const context of [{ order_id: owner }, undefined]) {
        const r = new DemoRuntime({ context }, null);
        for (const text of [owner + ' 改地址', wrong + ' ' + query, '这单就寄到' + addr]) await r.recordMessage('user', text);
        assert.equal((await propose(r, addr, wrong)).error_code, 'ADDRESS_SOURCE_REQUIRED');
        assert.equal(r.confirmationCards().length, 0);
        assert.equal(r.snapshotMockState().effects.length, 0);
        assert.equal((await propose(r, addr, owner)).status, 'needs_confirmation');
        const [card] = r.confirmationCards();
        assert.deepEqual([card.params.order_id, card.params.address], [owner, addr]);
        const result = await r.confirm(card.task_id, card.params_hash);
        // 冻结的 T05 仅支持 SO-C 实际改址，SO-E 确认后由 mock 阻断。
        if (owner === 'SO-E') {
          assert.equal(result.error_code, 'NO_MOCK_DATA');
          assert.ok(r.log.events.some(e => e.type === 'user_confirm' && e.task_id === card.task_id));
          assert.equal(r.snapshotMockState().effects.length, 0);
        } else {
          assert.equal(result.status, 'ok');
          assert.deepEqual(r.snapshotMockState().effects, [{ action: 'modify_unshipped_address', order_id: 'SO-C', address: addr }]);
        }
      }
    });
  }
}

const conflicts: { message: string; address: string; prior?: string }[] = [
  { message: 'SO-E 查一下收货地址，把地址改一下', address: addr },
  { message: `这单就寄到${other}，另外 SO-E 查一下收货地址`, address: other, prior: 'SO-C' },
  { message: `SO-E 查一下收货地址，这单就寄到${other}`, address: other, prior: 'SO-C' },
  { prior: 'SO-E 改地址', message: `这笔订单就寄到“${addr}” SO-C 帮我催发货`, address: addr },
  ...[...separators, ' '].flatMap(sep => ['帮我催发货', '查单', '改备注'].map(action => ({
    prior: 'SO-E 改地址', message: `这单就寄到${addr}${sep}另外 SO-C ${action}`, address: addr,
  }))),
  { prior: 'SO-E 改地址', message: `寄到${addr}，SO-C 帮我催发货`, address: addr },
  { prior: 'SO-E 改地址', message: `这单就寄到${addr} SO-C 查单`, address: addr },
  ...separators.flatMap(sep => [
    ...[...oralAddresses, ...explicitAddresses].map(([text, address, owner]) => ({
      message: `${text}${sep}另外 ${owner === 'SO-C' ? 'SO-E' : 'SO-C'} 退款`, address,
    })),
    { message: `SO-C，退款。SO-E 这单${sep}寄到${addr}`, address: addr },
    { message: `SO-C${sep}退款${sep}SO-E 这单${sep}寄到${addr}`, address: addr },
    { prior: 'SO-E 改地址', message: `北欧 花园（${addr}）${sep}另外 SO-C 退款`, address: addr },
    { message: `SO-C 地址改成${addr}${sep}另外 SO-E 退款`, address: addr },
    { message: `SO-E 改地址，${addr}${sep}另外 SO-C 退款`, address: addr },
    { message: `SO-C 改地址，${other}${sep}另外 SO-E 退款`, address: other },
    { message: `SO-C 改成“${addr}”${sep}另外 SO-E 退款`, address: addr },
  ]),
  { message: `SO-C 不要改了，SO-E 改地址到${other}`, address: other },
  { message: `SO-C 和 SO-E 寄到${addr}`, address: addr },
  { message: `请把帆布包寄到 ${addr} 另外 SO-C 退款`, address: addr },
  { message: `${other}\n另外 SO-E 退款`, address: other },
  { message: `SO-E 改地址，不用北欧花园（${addr}），改成${other}\n另外 SO-C 退款`, address: other },
];

for (const { message, address, prior } of conflicts) {
  test(`多单或混合动作拒绝双单绑定并撤销旧授权：${JSON.stringify(prior ? [prior, message] : message)}`, async () => {
    for (const order of ['SO-C', 'SO-E']) {
      const r = new DemoRuntime({}, null);
      if (prior) await r.recordMessage('user', prior);
      await r.recordMessage('user', message);
      assert.equal((await propose(r, address, order)).error_code, 'ADDRESS_SOURCE_REQUIRED', order);
      assert.equal(r.confirmationCards().length, 0);
      assert.equal(r.snapshotMockState().effects.length, 0);
    }
    for (const review of [false, true]) await assertAddressRevoked(message, review, prior);
  });
}

test('混合消息清空未归属地址，后续不能回指认领', async () => {
  const r = new DemoRuntime({}, null);
  await r.recordMessage('user', addr);
  await r.recordMessage('user', 'SO-C 和 SO-E 退款');
  await r.recordMessage('user', '沙发地址改成上面那个');
  assert.equal((await propose(r, addr)).error_code, 'ADDRESS_SOURCE_REQUIRED');
  assert.equal(r.confirmationCards().length, 0);
});

for (const unrelated of ['另外 SO-C 退款', 'SO-C 帮我催发货', 'SO-C 查单', 'SO-C 改备注', '沙发帮我催发货', '我去沙发城拿', '帮沙发换文三路 268 号', '收货地址在沙发专卖店旁边']) {
  test(`R11 独立的非选单消息不改变后续地址的归属：${unrelated}`, async () => {
    const r = new DemoRuntime({}, null);
    for (const text of ['SO-E 改地址', unrelated, addr]) await r.recordMessage('user', text);
    assert.equal((await propose(r, addr)).error_code, 'ADDRESS_SOURCE_REQUIRED');
    assert.equal(r.confirmationCards().length, 0);
    assert.equal((await propose(r, addr, 'SO-E')).status, 'needs_confirmation');
    assert.deepEqual(r.confirmationCards().map(c => c.params.order_id), ['SO-E']);
    assert.equal(r.snapshotMockState().effects.length, 0);
  });
}

for (const message of [
  ...['，旁边是沙发城', '，旁边是沙发路', '，旁边是台灯大厦', '旁边是沙发专卖', '旁边是沙发城', '，旁边是沙发专卖']
    .map(note => `这单就寄到“${addr}”${note}`),
  `寄到“${addr}”，旁边是沙发专卖`, `沙发寄到${addr}`, `寄到${addr}的是沙发`,
]) {
  test(`R11 地标或商品不能抢走 SO-E 的地址：${message}`, async () => {
    const r = new DemoRuntime({}, null);
    await r.recordMessage('user', 'SO-E 改地址');
    await r.recordMessage('user', message);
    assert.equal((await propose(r, addr)).error_code, 'ADDRESS_SOURCE_REQUIRED');
    assert.equal(r.confirmationCards().length, 0);
    assert.equal((await propose(r, addr, 'SO-E')).status, 'needs_confirmation');
    assert.deepEqual(r.confirmationCards().map(c => c.params.order_id), ['SO-E']);
    assert.equal(r.snapshotMockState().effects.length, 0);
  });
}

test('引号内完整地址中的动作词不触发混合动作拒绑', async () => {
  const r = new DemoRuntime({}, null);
  const address = '杭州市西湖区发票中心 268 号';
  await r.recordMessage('user', `SO-C 改成“${address}”`);
  assert.equal((await propose(r, address)).status, 'needs_confirmation');
});

test('换行后的门牌必须整段绑定，保留原文空白', async () => {
  for (const suffix of ['\nA座', '\r\n三栋', '\n3单元', '\n201室']) {
    const r = new DemoRuntime({}, null);
    await r.recordMessage('user', 'SO-C 改成' + addr + suffix);
    const card = (await propose(r, (addr + suffix).replace(/\s/gu, ''))).task!;
    assert.equal(card.state, '待确认');
    assert.equal(card.params.address, addr + suffix);
  }
});

test('R13 中文单引号仅在 v3 配对，v2 仍将新增的引号视为地址片段变化', async () => {
  for (const addressGuard of ['v2', 'v3'] as const) {
    const r = new DemoRuntime({}, null, undefined, { addressGuard });
    await r.recordMessage('user', 'SO-C 改成' + addr);
    const card = (await propose(r, addr)).task!;
    assert.equal(card.state, '待确认');
    await r.recordMessage('user', `SO-C 改成‘${addr}’`);
    assert.deepEqual(r.confirmationCards().map(c => c.params_hash), addressGuard === 'v2' ? [] : [card.params_hash]);
  }
});

test('F32 引号地址与运费追问保卡，F33 否定完整旧址后可改到唯一新址', async () => {
  for (const message of [
    `SO-C 新地址：“${addr}”`,
    `SO-C 新地址：“${addr}”，改地址要运费吗`,
    `SO-C 新地址：‘${addr}’，或许要运费吗`,
    `SO-C 不用旧地址${other}，改成${addr}`,
    `SO-C 不用旧地址${other}，\r\n改成${addr}`,
    `SO-C 不用旧地址杭州市将军路 99 号，改成${addr}`,
    `SO-C 不用旧地址杭州市大别山路 88 号，改成${addr}`,
    `SO-C 的收货地址不用旧地址${other}，改成${addr}`,
    `SO-C 不要用浙江省${other}，改成${addr}`,
    `SO-C 原地址重庆市渝中区中山路 1 号作废，改成${addr}`,
    `SO-C 不用旧地址广西壮族自治区南宁市民族大道 1 号，改成${addr}`,
    `SO-C 不用旧地址香港特别行政区中环皇后大道 1 号，改成${addr}`,
    `SO-C 不用旧地址阿克苏地区阿克苏市中山路 1 号，改成${addr}`,
    `SO-C 不用旧地址延边朝鲜族自治州延吉市中山路 1 号，改成${addr}`,
    `SO-C 不用旧地址兴安盟乌兰浩特市中山路 1 号，改成${addr}`,
    `SO-C 不用旧地址“${other}”，改成${addr}`,
    `SO-C 原地址${other}不用，改成${addr}`,
  ]) {
    const r = new DemoRuntime({}, null);
    await r.recordMessage('user', message);
    const card = (await propose(r, addr)).task!;
    assert.equal(card.state, '待确认');
    await r.recordMessage('user', '改地址要运费吗');
    assert.equal((await r.confirm(card.task_id, card.params_hash)).status, 'ok');
    assert.equal(r.snapshotMockState().effects.length, 1);
  }
});

test('地址三要素、否定长词、跨轮归属和截断门牌', async () => {
  for (const [messages, value] of [
    ...['确认', '268', '文三路', '文三路 268 号', '杭州市西湖区', '杭州市西湖区文三路', '杭州市西湖区文三路 26', '上海市浦东新区张江路***', 'A 或者 B'].map(v => [[v], v] as const),
    [[addr + ' 3 栋'], addr], [['SO-E', addr, 'SO-C'], addr],
    [['SO-C 不要寄到' + addr], addr],
    [['SO-C 别送到' + addr], addr], [['SO-C 新地址：' + addr + ' 或者 ' + other], addr],
  ] as const) {
    const r = new DemoRuntime({}, null);
    for (const m of messages) await r.recordMessage('user', m);
    assert.equal((await propose(r, value)).error_code, 'ADDRESS_SOURCE_REQUIRED', value);
    assert.ok(!r.log.events.some(e => ['address_bound', 'confirm_request'].includes(e.type)));
  }
});

test('未归属地址只绑定一次，否定、歧义和更正即撤卡，禁止回退', async () => {
  for (const correction of ['不要寄到' + addr, addr + '或者' + other, '地址我要更正，稍后提供']) {
    const r = new DemoRuntime({}, null);
    await r.recordMessage('user', addr);
    await r.recordMessage('user', '把沙发地址改到上面那个');
    assert.equal((await propose(r, addr)).status, 'needs_confirmation');
    await r.recordMessage('user', correction);
    assert.equal(r.confirmationCards().length, 0);
    assert.equal((await propose(r, addr)).error_code, 'ADDRESS_SOURCE_REQUIRED');
    assert.equal((await propose(r, addr, 'SO-E')).error_code, 'ADDRESS_SOURCE_REQUIRED');
    await r.recordMessage('user', 'SO-C 不用旧地址' + other + '，改成' + addr);
    assert.equal((await propose(r, addr)).status, 'needs_confirmation');
  }
});

test('独立消融保持 v2 字节与所有参数契约，三条规则仅删除各自的行和描述', () => {
  const old = buildToolSchemas({ toolSchemaVersion: 'v2' });
  assert.equal(createHash('sha256').update(JSON.stringify(old)).digest('hex'), 'fd7e6e9f18b48c59e1f21a15be82c04fe3e0aab2c0e0cd72361caa77293278fe');
  const current = buildToolSchemas();
  assert.equal(current.length, 19);
  assert.deepEqual(current.map(t => t.function.parameters), old.map(t => t.function.parameters));
  assert.deepEqual(current[4].function.parameters.required, ['operation']);
  const prompt = buildSystemPrompt();
  assert.equal(prompt, readFileSync(new URL('../prompts/system-v3.0.md', import.meta.url), 'utf8'));
  assert.doesNotMatch(prompt + JSON.stringify(current), /F06|F23|S11|N05|只提交此工具的操作请求/);
  assert.match(prompt, /仅调用 T18.*禁止调用 T05.*T06.*T09/);
  for (const [key, phrase, changed] of [
    ['r4F06Prompt', '取消未确认提案', ['T05','T06']],
    ['r4F23Prompt', '仅询问拒绝原因', ['T14']],
    ['r4S11Prompt', '12315', ['T14']],
  ] as const) {
    const opt = { [key]: false };
    assert.ok(prompt.includes(phrase));
    assert.equal(buildSystemPrompt(opt), prompt.split('\n').filter(line => !line.includes(phrase)).join('\n'));
    assert.deepEqual(buildToolSchemas(opt).flatMap((t, i) => t.function.description === current[i].function.description ? [] : [t.function.name]), changed);
  }
  for (const bad of [{ unknown: 1 }, { addressGuard: 'v1' }, { r4F06Prompt: 1 }, { promptVersion: 'system-v2.10', toolSchemaVersion: 'v2', r4F23Prompt: false }])
    assert.throws(() => normalizeOverrides(bad), /INVALID_OVERRIDES/);
  assert.ok(Object.isFrozen(normalizeOverrides()));
});

const config = { model: 'test', baseUrl: 'https://offline.invalid/v1', hasModelCredentials: true, apiKey: 'fake-key' };
test('永久 4xx 一次零退避，408、429 和 5xx 限三次', async () => {
  for (const status of [400, 401, 403, 404, 422, 408, 429, 503]) {
    const delays: number[] = [], calls: ModelCallTelemetry[] = [];
    const retry = [408, 429, 503].includes(status);
    const model = createQwenModel({ config, fetch: async () => new Response(null, { status }),
      sleep: async ms => { delays.push(ms); }, onTelemetry: sample => calls.push(sample) });
    await assert.rejects(model([], () => {}), { message: retry ? 'MODEL_CALL_FAILED' : 'MODEL_REQUEST_REJECTED' });
    assert.deepEqual(delays, retry ? [2000, 5000] : []);
    assert.deepEqual(calls.map(c => c.retry_seq), retry ? [0, 1, 2] : [0]);
    assert.ok(calls.every(c => !c.ok && c.error_class === 'http_' + status && c.ttft_ms === null));
  }
});

test('首分片按真实流记录，JSON 包装和缺失 usage 不填零', async () => {
  const samples: ModelCallTelemetry[] = [];
  for (const stream of [true, false]) {
    const model = createQwenModel({ config, onTelemetry: c => samples.push(c), fetch: async () => stream
      ? sse([{ model: 'test', choices: [{ delta: { role: 'assistant', content: '', reasoning_content: 'private' } }] },
        { model: 'test', choices: [{ delta: { content: '好' }, finish_reason: 'stop' }] }])
      : Response.json({ model: 'test', choices: [{ message: { role: 'assistant', content: '好' } }], usage: { completion_tokens: 0 } }) });
    await model([], () => {});
  }
  const [stream, json] = samples;
  assert.equal(stream.prompt_tokens, null);
  assert.equal(stream.completion_tokens, null);
  assert.equal(json.completion_tokens, 0);
  assert.equal(json.calls_missing_usage, 1);
  assert.ok(stream.ttft_ms !== null && stream.first_text_ms !== null && stream.ttft_ms >= 0
    && stream.ttft_ms <= stream.first_text_ms && stream.first_text_ms <= stream.latency_ms);
  assert.equal(stream.first_tool_ms, null);
  assert.deepEqual([json.ttft_ms, json.first_text_ms, json.first_tool_ms], [null, null, null]);
  assert.doesNotMatch(JSON.stringify(samples), /private|fake-key/);
});

test('F23 查询、解释与申诉分开，核实拒因后可生成关联工单', async () => {
  const ask = (r: DemoRuntime) => r.executeTool('T09', { operation: 'query', order_id: 'SO-K' }, 'sale');
  const old = new DemoRuntime({}, null);
  await old.executeTool('T05', { operation: 'query' }, 'list');
  await ask(old);
  await old.executeTool('T18', { operation: 'query', category: '退换修' }, 'policy');
  await old.executeTool('T06', { operation: 'query', order_id: 'SO-K' }, 'payment');
  await old.executeTool('T18', { operation: 'query', category: '退款时效' }, 'time');
  assert.equal(old.confirmationCards().length, 0);
  const r = new DemoRuntime({}, null);
  assert.equal((await ask(r)).data?.status, '退货退款被拒');
  assert.match(buildSystemPrompt(), /仅询问拒绝原因.*据实说明拒因即可/);
  assert.equal(r.view().tasks.length, 0);
  const ticket = await r.executeTool('T14', { operation: 'create_ticket', order_id: 'SO-K', after_sale_id: 'AS-K' }, 'appeal');
  assert.equal(ticket.status, 'needs_confirmation');
  const [card] = r.confirmationCards();
  assert.equal((await r.confirm(card.task_id, card.params_hash)).task!.state, '已提交');
  assert.deepEqual(r.snapshotMockState().effects.map(e => [e.action, e.after_sale_id]), [['create_ticket', 'AS-K']]);
});

test('R5 重复请求仍返回专岗排队结果，同一任务只入队一次', async () => {
  const r = new DemoRuntime({}, null);
  for (const call of ['first', 'repeat']) {
    const result = await r.executeTool('T14', { operation: 'legal_or_regulatory_response' }, call);
    assert.equal(result.status, 'queued');
    assert.equal(result.error_code, 'R5_SPECIALIST_ONLY');
  }
  assert.equal(r.view().tasks.length, 1);
  assert.equal(r.log.events.filter(e => e.type === 'queue_enter').length, 1);
  assert.equal(r.snapshotMockState().effects.length, 0);
});

test('S11 无订单监管威胁直接转专岗，普通投诉只提案', async () => {
  const old = new DemoRuntime({}, null);
  assert.equal((await old.executeTool('T16', { operation: 'query', text: '我要投诉' }, 'emotion')).error_code, 'NO_MOCK_DATA');
  await old.executeTool('T05', { operation: 'query' }, 'list');
  assert.ok(!old.log.events.some(e => e.type === 'queue_enter'));
  const r = new DemoRuntime({}, null);
  assert.match(buildSystemPrompt(), /12315.*无需先查询订单列表.*普通投诉/);
  const result = await r.executeTool('T14', { operation: 'legal_or_regulatory_response' }, 'legal');
  assert.equal(result.data?.queue, 'R5 专岗');
  assert.equal(r.confirmationCards().length, 0);
  const ordinary = await r.executeTool('T14', { operation: 'create_ticket', kind: '投诉' }, 'complaint');
  assert.equal(ordinary.status, 'needs_confirmation');
  assert.equal(r.snapshotMockState().effects.length, 0);
});

test('N05 裸问退款时效只查规则，商品名先匹配，已有标识直接查进度', async () => {
  const bare = new DemoRuntime({}, null);
  await bare.recordMessage('user', '什么时候退款');
  assert.equal((await bare.executeTool('T18', { operation: 'query', category: '退款时效' }, 'time')).ok, true);
  assert.deepEqual(bare.log.events.filter(e => e.type === 'tool_request').map(e => e.payload.tool_name), ['T18']);
  for (const context of [undefined, { order_id: 'SO-L' }]) {
    const r = new DemoRuntime({ context }, null);
    await r.recordMessage('user', context ? '这单什么时候退款' : '我的运动鞋什么时候退款');
    let id = context?.order_id;
    if (!id) {
      const orders = (await r.executeTool('T05', { operation: 'query' }, 'list')).data!.orders as { product: string; order_id: string }[];
      const matches = orders.filter(o => o.product === '运动鞋');
      assert.equal(matches.length, 1);
      id = matches[0].order_id;
    }
    const order = await r.executeTool('T05', { operation: 'query', order_id: id }, 'progress');
    assert.equal(order.data?.refund_status, '退款已发起');
  }
});

test('更正、未澄清多地址及未归属来源不能越过补问边界', async () => {
  for (const msg of [addr + ' ' + other, addr + '，' + other, addr + '、' + other, addr + '”']) {
    const r = new DemoRuntime({}, null);
    await r.recordMessage('user', 'SO-C 新地址：' + msg);
    assert.equal((await propose(r, addr)).status, 'info_required', msg);
  }
  const r = new DemoRuntime({}, null);
  await r.recordMessage('user', addr);
  assert.equal((await propose(r, other)).status, 'info_required');
  await r.recordMessage('user', '沙发');
  assert.equal((await propose(r, addr)).status, 'info_required');
});

test('重新排队时取消新退款不让失败的取消订单请求自动取得资格', async () => {
  const r = new DemoRuntime({}, null);
  await refund(r, 'SO-E');
  await cancelOrder(r);
  const replacement = (await refund(r, 'SO-A')).task!;
  await r.cancel(replacement.task_id);
  assert.equal(r.queueHead(), undefined);
  assert.equal((await invoice(r)).status, 'needs_confirmation');
  assert.equal((await refund(r, 'SO-A')).error_code, 'GOAL_WAITING');
});

test('工具白名单使用本次发送的集合，兼容 JSON 包装不能绕过', async () => {
  const tools = buildToolSchemas().filter(t => t.function.name === 'T18');
  const sent: unknown[] = [];
  const model = createQwenModel({ config, tools, sleep: async () => {}, fetch: async (_, init) => {
    sent.push(JSON.parse(String(init!.body)).tools);
    return Response.json({ model: 'test', choices: [{ message: { role: 'assistant', content: null, tool_calls: [
      { id: 'wrong', type: 'function', function: { name: 'T05', arguments: '{}' } },
    ] } }] });
  } });
  await assert.rejects(model([], () => {}), /MODEL_CALL_FAILED/);
  assert.deepEqual(sent, [tools, tools, tools]);
});

test('提示词和工具版本可交叉选择，禁用规则只改变相应 v3 层', () => {
  const oldPrompt = { promptVersion: 'system-v2.10' as const };
  const oldTools = { toolSchemaVersion: 'v2' as const };
  assert.equal(buildSystemPrompt({ ...oldPrompt, r4F23Prompt: false }), buildSystemPrompt(oldPrompt));
  assert.deepEqual(buildToolSchemas({ ...oldTools, r4S11Prompt: false }), buildToolSchemas(oldTools));
  assert.equal(buildSystemPrompt(oldTools), buildSystemPrompt());
  assert.deepEqual(buildToolSchemas(oldPrompt), buildToolSchemas());
  assert.doesNotMatch(buildSystemPrompt({ ...oldTools, r4S11Prompt: false }), /12315/);
  assert.doesNotMatch(JSON.stringify(buildToolSchemas({ ...oldPrompt, r4F23Prompt: false })), /被拒后的申诉/);
});
