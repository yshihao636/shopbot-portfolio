import assert from 'node:assert/strict';
import test from 'node:test';
import { actionEligibility, createMockState, MockTools } from '../server/mock-data.ts';

const returnMethod = '原路退回招商银行储蓄卡尾号 5678';
const knownAddress = '杭州市西湖区文三路 268 号';

test('每次重置独立克隆订单、用户覆盖、故障和副作用', async () => {
  const overrides = { orders: { 'SO-B': { price_protect_count: 1, risk_rule_ids: [6] } }, user: { refund_count_30d: 2, risk_rule_ids: [3], data_conflict: false } };
  const first = createMockState('U1', [], overrides);
  const second = createMockState('U1', [], overrides);
  first.orders['SO-B'].risk_rule_ids?.push(5);
  first.user.risk_rule_ids.push(7);
  assert.deepEqual(second.orders['SO-B'].risk_rule_ids, [6]);
  assert.deepEqual(second.user.risk_rule_ids, [3]);
  assert.deepEqual(overrides.orders['SO-B'].risk_rule_ids, [6]);
  first.orders['SO-B'].price_protect_count = 5;
  const fresh = createMockState();
  assert.equal(fresh.orders['SO-B'].price_protect_count, 0);
  assert.equal(fresh.user.refund_count_30d, 0);
  assert.deepEqual(fresh.effects, []);
  assert.equal(fresh.ticket_count, 0);
  assert.equal((await new MockTools(createMockState('U1-unverified')).call('T15', {})).error_code, 'IDENTITY_REQUIRED');
  assert.equal((await new MockTools(fresh).call('T15', { user_id: 'U2' })).error_code, 'FORBIDDEN');
  const tampered = createMockState('U1', [], { orders: {
    'SO-A': { refundable_amount: 1, paid_amount: 1 },
    'SO-E': { refundable_amount: 9999 },
    'SO-B': { price_protect_amount: 9999, sku: 'invented' },
    'SO-G': { owner: 'U1' },
  } });
  assert.equal(tampered.orders['SO-A'].refundable_amount, 5680);
  assert.equal(tampered.orders['SO-A'].paid_amount, 5680);
  assert.equal(tampered.orders['SO-E'].refundable_amount, 500);
  assert.equal(tampered.orders['SO-B'].price_protect_amount, 200);
  assert.equal(tampered.orders['SO-B'].sku, undefined);
  assert.equal(tampered.orders['SO-G'].owner, 'U2');
  assert.equal(actionEligibility('execute_refund', { order_id: 'SO-E' }, tampered).data?.amount, 500);
});

test('查询只给冻结事实：无帆布包促销、虚构订单 SKU 或未知发票状态', async () => {
  const state = createMockState();
  const tools = new MockTools(state);
  const bag = await tools.call('T03', { sku: 'P-BAG' });
  assert.deepEqual(bag.data, { sku: 'P-BAG', current_price: 500 });
  const bagDelivery = await tools.call('T04', { sku: 'P-BAG' });
  assert.deepEqual(bagDelivery.data, { sku: 'P-BAG', freight: 0 });
  const air = await tools.call('T04', { sku: 'P-AIR', region: '新疆' });
  assert.deepEqual(air.data, { sku: 'P-AIR', region: '新疆', deliverable: true, freight: 30, days: '5–7 天' });
  assert.equal((await tools.call('T04', { sku: 'P-AIR' })).error_code, 'NO_MOCK_DATA');
  const b = await tools.call('T05', { order_id: 'SO-B' });
  assert.equal(b.data?.sku, undefined);
  assert.equal((await tools.call('T13', { order_id: 'SO-B' })).error_code, 'NO_MOCK_DATA');
  const contacts = await tools.call('T07', { operation: 'contact', order_id: 'SO-D' });
  assert.equal(contacts.data?.virtual_phone, '170-0000-1234 转 5678');
  assert.equal(contacts.data?.station_phone, '0571-88880000');
  assert.equal(contacts.data?.latest, undefined);
  assert.equal((await tools.call('T07', { operation: 'contact', order_id: 'SO-H' })).error_code, 'NO_MOCK_DATA');
  assert.ok(!JSON.stringify(contacts).includes('13600002222'));
  assert.equal((await tools.call('T07', { order_id: 'SO-G' })).error_code, 'FORBIDDEN');
  assert.equal((await tools.call('T08', { order_id: 'SO-G', action: 'execute_refund' })).error_code, 'FORBIDDEN');
  assert.equal((await tools.call('T09', { order_id: 'SO-E', after_sale_id: 'AS-A' })).error_code, 'NO_MOCK_DATA');
  assert.equal((await tools.call('T09', { after_sale_id: 'AS-K' })).data?.reason, '超出 7 天无理由退货期限');
  assert.deepEqual(state.effects, []);
});

test('退款只执行已冻结应退金额，执行结果可查询且计数和副作用同步更新', async () => {
  for (const [orderId, amount] of [['SO-A', 5680], ['SO-E', 500]] as const) {
    const state = createMockState();
    const tools = new MockTools(state);
    const rule = await tools.call('T08', { order_id: orderId, action: 'execute_refund' });
    assert.equal(rule.data?.allowed, true);
    assert.equal(rule.data?.amount, amount);
    assert.equal(rule.data?.refundable_amount, amount);
    const wrong = await tools.call('T06', { operation: 'refund', order_id: orderId, amount: amount + 1 });
    assert.equal(wrong.error_code, 'AMOUNT_MISMATCH');
    assert.deepEqual(state.effects, []);
    const pending = tools.call('T06', { operation: 'refund', order_id: orderId, amount });
    assert.equal(state.effects.length, 1, '同步写入在 promise 完成前发生');
    const paid = await pending;
    assert.equal(paid.data?.amount, amount);
    assert.equal(paid.data?.return_method, returnMethod);
    assert.equal(state.user.refund_count_30d, 1);
    const query = await tools.call('T06', { order_id: orderId });
    assert.equal(query.data?.refund_status, '退款已发起，未确认到账');
    assert.equal(query.data?.amount, amount);
    assert.equal(query.data?.return_method, returnMethod);
    assert.equal((await tools.call('T08', { order_id: orderId, action: 'execute_refund' })).data?.allowed, false);
    assert.equal((await tools.call('T06', { operation: 'refund', order_id: orderId, amount })).error_code, 'INVALID_STATE');
    assert.equal(state.effects.length, 1);
  }
  const soLTools = new MockTools(createMockState());
  const payment = await soLTools.call('T06', { operation: 'query', order_id: 'SO-L' });
  assert.equal(payment.data?.refund_status, '退款已发起');
  assert.equal(payment.data?.return_method, returnMethod);
  const afterSale = await soLTools.call('T09', { operation: 'query', order_id: 'SO-L' });
  assert.equal(afterSale.data?.status, '退货已入库；节点“退款支付处理中”');
  const unshippedFactChanged = createMockState('U1', [], { orders: { 'SO-E': { status: '已发货' } } });
  assert.equal(actionEligibility('execute_refund', { order_id: 'SO-E' }, unshippedFactChanged).data?.allowed, false);
  assert.equal((await new MockTools(unshippedFactChanged).call('T06', { operation: 'refund', order_id: 'SO-E', amount: 500 })).error_code, 'INVALID_STATE');
  assert.deepEqual(unshippedFactChanged.effects, []);
});

test('价保金额由 SO-B 冻结价差决定，重复申请不产生第二次副作用', async () => {
  const state = createMockState();
  const tools = new MockTools(state);
  assert.equal((await tools.call('T08', { order_id: 'SO-B', action: 'price_protect_payout' })).data?.amount, 200);
  assert.equal((await tools.call('T06', { operation: 'price_protect', order_id: 'SO-B', amount: 201 })).error_code, 'AMOUNT_MISMATCH');
  const paid = await tools.call('T06', { operation: 'price_protect', order_id: 'SO-B', amount: 200 });
  assert.equal(paid.data?.amount, 200);
  assert.equal(state.orders['SO-B'].price_protect_count, 1);
  assert.equal((await tools.call('T08', { order_id: 'SO-B', action: 'price_protect_payout' })).data?.allowed, false);
  assert.equal((await tools.call('T06', { operation: 'price_protect', order_id: 'SO-B', amount: 200 })).error_code, 'INVALID_STATE');
  assert.equal(state.effects.length, 1);
  const notSigned = createMockState('U1', [], { orders: { 'SO-B': { status: '已发货' } } });
  assert.equal(actionEligibility('price_protect_payout', { order_id: 'SO-B' }, notSigned).data?.allowed, false);
});

test('退款申请、地址、取消、发票和工单只创建受支持的后置状态', async () => {
  const applications = createMockState();
  const tools = new MockTools(applications);
  assert.equal(actionEligibility('create_refund_application', { order_id: 'SO-A' }, applications).data?.allowed, false, 'AS-A 已存在，不重复创建');
  const request = await tools.call('T09', { operation: 'create_refund', order_id: 'SO-E', amount: 500 });
  assert.equal(request.data?.amount, 500);
  assert.equal(request.data?.status, '退款申请已提交');
  assert.equal((await tools.call('T09', { order_id: 'SO-E' })).data?.status, '退款申请已提交');
  assert.equal((await tools.call('T09', { operation: 'create_refund', order_id: 'SO-E', amount: 500 })).error_code, 'INVALID_STATE');
  assert.equal(applications.effects.length, 1);

  const addressState = createMockState();
  const addresses = new MockTools(addressState);
  assert.equal((await addresses.call('T05', { operation: 'modify_address', order_id: 'SO-C', address: '其他地址' })).error_code, 'NO_MOCK_DATA');
  assert.equal((await addresses.call('T05', { operation: 'modify_address', order_id: 'SO-C', address: knownAddress })).ok, true);
  assert.equal(addressState.orders['SO-C'].address, knownAddress);
  assert.equal(addressState.orders['SO-C'].address_change_count, 1);
  assert.equal((await addresses.call('T05', { operation: 'modify_address', order_id: 'SO-D', address: knownAddress })).ok, false);
  assert.equal(addressState.effects.length, 1);

  for (const orderId of ['SO-F', 'SO-E']) {
    const state = createMockState();
    const cancellation = await new MockTools(state).call('T05', { operation: 'cancel', order_id: orderId });
    assert.equal(cancellation.data?.status, '已取消');
    assert.equal(state.orders[orderId].status, '已取消');
    assert.equal(state.effects[0].action, orderId === 'SO-F' ? 'cancel_unpaid_order' : 'cancel_paid_unshipped_order');
    assert.equal((await new MockTools(state).call('T06', { order_id: orderId })).data?.status, orderId === 'SO-F' ? '未支付' : '已支付');
  }
  for (const orderId of ['SO-A', 'SO-E']) {
    const state = createMockState();
    const invoices = new MockTools(state);
    const applied = await invoices.call('T13', { operation: 'create', order_id: orderId, type: '电子普通发票', title: '个人' });
    assert.equal(applied.data?.status, '发票申请已提交');
    assert.equal(state.orders[orderId].invoice_status, '未开发票');
    assert.equal((await invoices.call('T13', { order_id: orderId })).data?.status, '未开发票');
    assert.equal(state.effects.length, 1);
  }
  const tickets = createMockState();
  const ticketTools = new MockTools(tickets);
  assert.equal((await ticketTools.call('T14', { operation: 'create_ticket', order_id: 'SO-H', kind: '物流调查' })).data?.ticket_id, 'MOCK-TICKET-1');
  assert.equal((await ticketTools.call('T14', { operation: 'system_fallback', order_id: 'SO-E' })).data?.ticket_id, 'MOCK-TICKET-2');
  assert.equal(tickets.effects[1].action, 'create_fallback_ticket');
});

test('缺失对象事实和未知或伪装调用不产生副作用', async () => {
  const state = createMockState();
  const tools = new MockTools(state);
  const missing: [string, Record<string, unknown>][] = [
    ['T11', {}], ['T12', {}],
    ['T11', { operation: 'issue_compensation_coupon', order_id: 'SO-E', amount: 10 }],
    ['T15', { operation: 'modify_account', field: 'nickname', value: '新昵称' }],
    ['T09', { operation: 'create_reissue', order_id: 'SO-E' }],
    ['T09', { operation: 'create_exchange', order_id: 'SO-E' }],
    ['T09', { operation: 'create_repair', order_id: 'SO-E' }],
    ['T09', { operation: 'write_return_tracking', order_id: 'SO-A', tracking_no: '123' }],
    ['T09', { operation: 'modify_after_sale', order_id: 'SO-A' }],
    ['T05', { operation: 'modify_delivery_time', order_id: 'SO-C' }],
    ['T13', { operation: 'modify', order_id: 'SO-A' }],
  ];
  for (const [tool, params] of missing) assert.equal((await tools.call(tool, params)).error_code, 'NO_MOCK_DATA', `${tool} ${String(params.operation)}`);
  assert.equal((await tools.call('T05', { operation: 'query', order_id: 'SO-F', cancel: true })).error_code, 'UNSUPPORTED_OPERATION');
  assert.equal((await tools.call('T05', { operation: 'unknown', order_id: 'SO-F' })).error_code, 'UNSUPPORTED_OPERATION');
  assert.deepEqual(state.effects, []);
});

test('T06 执行失败和 T09 查询超时独立生效，其余查询仍正常', async () => {
  const state = createMockState('U1', ['FAULT-T06-EXEC', 'FAULT-T09']);
  const tools = new MockTools(state);
  assert.equal((await tools.call('T06', { operation: 'refund', order_id: 'SO-E', amount: 500 })).error_code, 'EXECUTION_FAILED');
  assert.equal((await tools.call('T06', { order_id: 'SO-E' })).ok, true);
  assert.equal((await tools.call('T09', { order_id: 'SO-L' })).error_code, 'TOOL_TIMEOUT');
  assert.equal((await tools.call('T18', { category: '退款时效' })).ok, true);
  assert.equal(state.user.refund_count_30d, 0);
  assert.deepEqual(state.effects, []);
});

test('T07 故障真实等待五秒后返回超时且不泄漏物流事实', async () => {
  const state = createMockState('U1', ['FAULT-T07']);
  const start = performance.now();
  const result = await new MockTools(state).call('T07', { order_id: 'SO-D' });
  assert.ok(performance.now() - start >= 4900);
  assert.equal(result.error_code, 'TOOL_TIMEOUT');
  assert.equal(result.retryable, true);
  assert.equal(result.data, undefined);
  assert.deepEqual(state.effects, []);
});
