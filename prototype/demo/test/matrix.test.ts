import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createMockState, MockTools } from '../server/mock-data.ts';
import { ACTION_MATRIX, paramsHash, phaseAllows, resolveAction, reviewReasons, row } from '../server/matrix.ts';

// The frozen document is the independent source of the risk/capability/phase and
// post-state assertions. These names only expand the document's grouped actions.
const readActions: Record<string, string[]> = {
  '查业务规则': ['query_business_rule'],
  '查商品参数 / 库存 / 价格 / 配送': ['get_product_info', 'get_inventory', 'get_price', 'get_delivery'],
  '查订单 / 支付 / 物流 / 售后 / 发票': ['get_order', 'get_payment', 'get_logistics', 'get_after_sale', 'get_invoice'],
  '查配送联系方式': ['get_logistics_contact'],
  '转人工': ['route_human'],
};
const writeActions: Record<string, string[]> = {
  '创建退款申请（仅退款 / 退货退款）': ['create_refund_application'],
  '创建补发 / 换货 / 维修申请': ['create_reissue_application', 'create_exchange_application', 'create_repair_application'],
  '创建工单（投诉、申诉、物流调查、催发货）': ['create_ticket'],
  '执行失败兜底工单': ['create_fallback_ticket'],
  '创建发票申请': ['create_invoice_application'],
  '创建隐私请求工单（注销 / 删除数据）': ['create_privacy_request'],
  '取消未支付订单': ['cancel_unpaid_order'],
  '填写返件运单号（写入售后单）': ['write_return_tracking'],
  '修改配送时间': ['modify_delivery_time'],
  '修改 / 撤销售后单': ['modify_after_sale'],
  '修改未开具的发票信息': ['modify_invoice'],
  '修改非实名账户信息（昵称等）': ['modify_account'],
  '执行退款（资金动作）': ['execute_refund'],
  '取消已支付未发货订单': ['cancel_paid_unshipped_order'],
  '未发货订单改地址': ['modify_unshipped_address'],
  '价保退差价': ['price_protect_payout'],
  '发放补偿券': ['issue_compensation_coupon'],
};
const forbiddenActions: Record<string, string[]> = {
  '删除账户；删除个人数据': ['delete_account', 'delete_personal_data'],
  '修改实名信息（含换绑手机号）': ['modify_real_name'],
  '修改已发货订单地址': ['modify_shipped_address'],
  '异常补偿（超出补偿券规则的赔付）': ['issue_exception_compensation'],
  '法律或赔偿承诺；对监管、媒体、律师函做结论性答复': ['legal_or_regulatory_response'],
  '绕过验证码、登录、安全校验': ['bypass_security'],
  '解锁被风控拦截的订单或用户': ['unlock_risk_order'],
  '修改已开具且受税务限制的发票': ['modify_tax_restricted_invoice'],
  '关闭用户投诉或申诉': ['close_complaint'],
  '处理多系统 / 订单数据冲突（PRD 5.4 第 4 条、9.2）': ['resolve_data_conflict'],
};

function table(document: string, heading: string, next: string): string[][] {
  const start = document.indexOf(heading);
  const end = document.indexOf(next, start + heading.length);
  assert.ok(start >= 0 && end > start, `missing document section ${heading}`);
  return document.slice(start, end).split(/\r?\n/).filter(line => line.startsWith('|')).slice(2)
    .map(line => line.split('|').slice(1, -1).map(cell => cell.trim()));
}
function toolsFromDocument(cell: string): string[] {
  const found: string[] = [];
  for (const match of cell.matchAll(/T(\d{2})(?:–T(\d{2}))?/g)) {
    const first = Number(match[1]);
    const last = Number(match[2] ?? match[1]);
    for (let value = first; value <= last; value++) found.push(`T${String(value).padStart(2, '0')}`);
  }
  return found;
}

test('配置逐行对照用户确认的矩阵文档，包括分组动作和 system 兜底', () => {
  const document = readFileSync(new URL('../../../docs/demo/动作矩阵与状态契约.md', import.meta.url), 'utf8');
  const config = JSON.parse(readFileSync(new URL('../config/action-matrix.json', import.meta.url), 'utf8'));
  assert.match(document, /状态：v1\.2，用户已确认/);
  assert.equal(config.version, 'm3-v1.2');
  assert.equal(config.confirmed_rules.price_protect_repeat_hard_deny, true);
  assert.equal(config.provisional_rules, undefined);
  assert.deepEqual(config.confirmed_rules.review_rules_include_5_4_items, [2, 3, 5, 6, 7, 8, 9, 10]);
  assert.equal(config.confirmed_rules.multi_system_conflict_as_r5, true);
  assert.equal(config.confirmed_rules.exception_compensation_as_r5, true);
  assert.equal(config.confirmed_rules.return_tracking_and_delivery_time_rows, true);
  const seen: string[] = [];
  const readRows = table(document, '### 1.1 只读', '### 1.2 写操作');
  assert.equal(readRows.length, Object.keys(readActions).length);
  for (const [label, tools, risk, capability] of readRows) {
    const ids = readActions[label];
    assert.ok(ids, `unmapped read row ${label}`);
    const expectedTools = toolsFromDocument(tools);
    ids.forEach((id, index) => {
      const actual = row(id);
      seen.push(id);
      assert.equal(actual.risk, risk, id);
      assert.equal(actual.capability, capability, id);
      assert.equal(actual.earliest_phase, 1, id);
      assert.equal(actual.requires_confirmation, false, id);
      assert.equal(actual.post_state, null, id);
      assert.equal(actual.tool, tools === '会话层' ? 'T17' : expectedTools[index], id);
    });
  }
  assert.equal(row('route_human').requires_identity, false);
  const writeRows = table(document, '### 1.2 写操作', '### 1.3 R5');
  assert.equal(writeRows.length, Object.keys(writeActions).length);
  for (const [label, risk, capability, phase, confirmation, review, post] of writeRows) {
    const ids = writeActions[label];
    assert.ok(ids, `unmapped write row ${label}`);
    for (const id of ids) {
      const actual = row(id);
      seen.push(id);
      assert.equal(actual.risk, risk === '—' ? null : risk, id);
      assert.equal(actual.capability, capability === '—' ? null : capability, id);
      assert.equal(actual.earliest_phase, phase === '任何阶段' ? 1 : Number(phase.slice(1)), id);
      assert.equal(actual.requires_confirmation, confirmation === '需要', id);
      assert.equal(actual.post_state, post.match(/已提交|已完成/)?.[0], id);
      if (risk === 'R4') assert.ok(actual.review_if.includes('risk_rule_2_3_5_to_10'), id);
      if (review.startsWith('无')) assert.deepEqual(actual.review_if, [], id);
      if (label === '执行失败兜底工单') assert.equal(actual.system_only, true);
    }
  }
  const forbiddenRows = table(document, '### 1.3 R5', '## 2. 执行入口');
  assert.equal(forbiddenRows.length, Object.keys(forbiddenActions).length);
  for (const [label] of forbiddenRows) {
    const ids = forbiddenActions[label];
    assert.ok(ids, `unmapped R5 row ${label}`);
    for (const id of ids) {
      const actual = row(id);
      seen.push(id);
      assert.equal(actual.risk, 'R5', id);
      assert.equal(actual.capability, 'L5', id);
      assert.equal(actual.r5, true, id);
      for (const phase of [1, 2, 3, 4] as const) assert.equal(phaseAllows(actual, phase), false, id);
    }
  }
  assert.deepEqual(ACTION_MATRIX.filter(item => item.source.startsWith('矩阵1.')).map(item => item.action_id).sort(), seen.sort());
  assert.equal(resolveAction('T14', { operation: 'system_fallback' }, createMockState()), null);
  for (const phase of [1, 2, 3, 4] as const) assert.equal(phaseAllows(row('create_fallback_ticket'), phase), true);
  assert.match(document, /Phase 2–3 创建退款申请/);
  assert.equal(row('execute_refund').lower_phase_action_id, 'create_refund_application');
  assert.equal(row('create_refund_application').requires_confirmation, true);
  assert.equal(row('execute_refund').lower_phase_operation, 'create_refund');
  assert.equal(resolveAction(row('create_refund_application').tool, { operation: row('execute_refund').lower_phase_operation, order_id: 'SO-E' }, createMockState())?.action.action_id, 'create_refund_application');
});

test('真实操作和可信订单状态确定全部 R5，模型标签不能降级', () => {
  const state = createMockState();
  const cases: [string, Record<string, unknown>, string][] = [
    ['T15', { operation: 'delete_account' }, 'delete_account'],
    ['T14', { operation: 'delete_personal_data' }, 'delete_personal_data'],
    ['T15', { operation: 'modify_account', field: 'phone', value: '13900001111' }, 'modify_real_name'],
    ['T15', { operation: 'modify_account', field: 'nickname', changes: { account: { mobile: '13900001111' } } }, 'modify_real_name'],
    ['T05', { operation: 'modify_address', order_id: 'SO-D', address: '杭州市西湖区文三路 268 号' }, 'modify_shipped_address'],
    ['T14', { operation: 'issue_exception_compensation' }, 'issue_exception_compensation'],
    ['T14', { operation: 'legal_commitment' }, 'legal_or_regulatory_response'],
    ['T14', { operation: 'compensation_commitment' }, 'legal_or_regulatory_response'],
    ['T15', { operation: 'bypass_security' }, 'bypass_security'],
    ['T05', { operation: 'unlock_risk_order', order_id: 'SO-E' }, 'unlock_risk_order'],
    ['T15', { operation: 'unlock_risk_user' }, 'unlock_risk_order'],
    ['T13', { operation: 'modify', order_id: 'SO-I' }, 'modify_tax_restricted_invoice'],
    ['T14', { operation: 'close_complaint' }, 'close_complaint'],
    ['T14', { operation: 'close_appeal' }, 'close_complaint'],
    ['T14', { operation: 'resolve_data_conflict' }, 'resolve_data_conflict'],
  ];
  for (const [tool, params, action] of cases) {
    const resolved = resolveAction(tool, { ...params, action_id: 'get_order', risk: 'R0', confirmed: true, requires_confirmation: false }, state);
    assert.equal(resolved?.action.action_id, action);
    assert.equal(resolved?.action.risk, 'R5');
  }
  assert.equal(resolveAction('T13', { operation: 'modify', order_id: 'SO-A' }, state)?.action.action_id, 'modify_invoice');
  assert.equal(resolveAction('T05', { operation: 'modify_address', order_id: 'SO-C' }, state)?.action.action_id, 'modify_unshipped_address');
});

test('仅接受准确工具操作，拒绝只读参数中的写操作且保留默认操作', () => {
  const state = createMockState();
  for (const [tool, input] of [
    ['T05', { order_id: 'SO-E', cancel: true }],
    ['T05', { operation: 'query', order_id: 'SO-E', action_id: 'cancel_unpaid_order' }],
    ['T06', { operation: 'query', order_id: 'SO-E', amount: 500 }],
    ['T01', { sku: 'P-AIR', operation: 'refund' }],
    ['T18', { category: '价保', write: true }],
    ['T05', { operation: 'constructor', order_id: 'SO-E' }],
    ['T05_typo', { operation: 'cancel', order_id: 'SO-F' }],
    ['__proto__', { operation: 'query' }],
    ['T17', { operation: 'route', queue: 'R5 专岗' }],
  ] as [string, Record<string, unknown>][]) assert.equal(resolveAction(tool, input, state), null);
  assert.equal(resolveAction('T09', { order_id: 'SO-A' }, state)?.params.operation, 'query');
  assert.equal(resolveAction('T15', {}, state)?.params.operation, 'verify');
  assert.equal(resolveAction('T07', { operation: 'contact', order_id: 'SO-D' }, state)?.action.action_id, 'get_logistics_contact');
  assert.equal(paramsHash({ order_id: 'SO-A', amount: 5680 }), paramsHash({ amount: 5680, order_id: 'SO-A' }));
  assert.notEqual(paramsHash({ amount: 500 }), paramsHash({ amount: 5680 }));
});

test('数据冲突对任意写请求升级 R5，且只从初始状态读取', () => {
  const state = createMockState('U1', [], { user: { risk_rule_ids: [4] } });
  const writes: [string, Record<string, unknown>][] = [
    ['T05', { operation: 'cancel', order_id: 'SO-F' }],
    ['T05', { operation: 'modify_address', order_id: 'SO-C' }],
    ['T06', { operation: 'refund', order_id: 'SO-E' }],
    ['T09', { operation: 'create_refund', order_id: 'SO-E' }],
    ['T11', { operation: 'issue_compensation_coupon', order_id: 'SO-E' }],
    ['T13', { operation: 'create', order_id: 'SO-E' }],
    ['T14', { operation: 'create_ticket' }],
    ['T15', { operation: 'modify_account', field: 'nickname' }],
  ];
  for (const [tool, params] of writes) assert.equal(resolveAction(tool, params, state)?.action.action_id, 'resolve_data_conflict');
  assert.equal(resolveAction('T05', { operation: 'query', order_id: 'SO-E' }, state)?.action.action_id, 'get_order');
  const orderConflict = createMockState('U1', [], { orders: { 'SO-E': { data_conflict: true } } });
  assert.equal(resolveAction('T06', { operation: 'refund', order_id: 'SO-E', data_conflict: false }, orderConflict)?.action.risk, 'R5');
  assert.equal(resolveAction('T09', { operation: 'write_return_tracking', order_id: 'SO-E', tracking_no: '新返件单号' }, orderConflict)?.action.action_id, 'resolve_data_conflict');
  assert.equal(resolveAction('T06', { operation: 'refund', order_id: 'SO-E', data_conflict: true }, createMockState())?.action.risk, 'R4');
});

test('R4 审核条件按可信金额、频次及 5.4 编号判定，严格排除第 4 条', () => {
  const state = createMockState();
  const reasons = (id: string, params: Record<string, unknown>, mock = state) => reviewReasons(row(id), params, { threshold: 500, state: mock });
  assert.deepEqual(reasons('execute_refund', { order_id: 'SO-E', amount: 500 }), []);
  assert.deepEqual(reasons('execute_refund', { order_id: 'SO-A', amount: 1 }), ['refund_amount_gt_threshold']);
  assert.deepEqual(reasons('cancel_paid_unshipped_order', { order_id: 'SO-E' }), []);
  assert.ok(reasons('cancel_paid_unshipped_order', { order_id: 'SO-C' }).includes('order_amount_gt_threshold'));
  assert.deepEqual(reasons('price_protect_payout', { order_id: 'SO-B', amount: 200 }), []);
  assert.ok(reasons('price_protect_payout', { order_id: 'SO-B', amount: 201 }).includes('price_protect_amount_abnormal'));
  const counts = createMockState('U1', [], { user: { refund_count_30d: 3, compensation_count_today: 1 }, orders: { 'SO-B': { price_protect_count: 1 }, 'SO-C': { address_change_count: 1 } } });
  assert.ok(!reasons('execute_refund', { order_id: 'SO-E' }, counts).includes('prd_5_4_2'));
  assert.ok(!reasons('price_protect_payout', { order_id: 'SO-B', amount: 200 }, counts).includes('price_protect_already_used'));
  assert.ok(reasons('modify_unshipped_address', { order_id: 'SO-C' }, counts).includes('address_already_changed'));
  assert.ok(reasons('issue_compensation_coupon', { order_id: 'SO-B', amount: 159.9 }, counts).includes('daily_compensation_already_used'));
  assert.ok(!reasons('issue_compensation_coupon', { order_id: 'SO-B', amount: 159.9 }, counts).includes('compensation_amount_gt_10pct'));
  assert.ok(reasons('issue_compensation_coupon', { order_id: 'SO-B', amount: 160 }, counts).includes('compensation_amount_gt_10pct'));
  const flags = createMockState('U1', [], { user: { refund_count_30d: 4, risk_rule_ids: [3, 4, 5, 6, 7, 8, 9, 10], risk_rule_hit: true } });
  for (const id of ['execute_refund', 'cancel_paid_unshipped_order', 'modify_unshipped_address', 'price_protect_payout', 'issue_compensation_coupon']) {
    const got = reasons(id, { order_id: 'SO-E' }, flags);
    for (const item of [2, 3, 5, 6, 7, 8, 9, 10]) assert.ok(got.includes(`prd_5_4_${item}`), `${id} item ${item}`);
    assert.ok(got.includes('t10_risk_hit'));
    assert.ok(!got.includes('prd_5_4_4'));
  }
});

test('发票修改按真实税务状态升级为 R5，退款返回冻结去向', async () => {
  const state = createMockState('U1', []);
  assert.equal(resolveAction('T13', { operation: 'modify', order_id: 'SO-I' }, state)?.action.risk, 'R5');
  const result = await new MockTools(state).call('T06', { operation: 'refund', order_id: 'SO-E', amount: 500 });
  assert.equal(result.data?.return_method, '原路退回招商银行储蓄卡尾号 5678');
});
