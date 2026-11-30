import type { DemoEvent, Params } from './contracts.ts';

const actions: Record<string, string> = {
  query_business_rule: '查询业务规则', get_product_info: '查询商品参数', get_inventory: '查询库存',
  get_price: '查询价格', get_delivery: '查询配送', get_order: '查询订单', get_payment: '查询支付',
  get_logistics: '查询物流', get_logistics_contact: '查询配送联系方式', get_after_sale: '查询售后',
  get_invoice: '查询发票', route_human: '转人工', get_coupon: '查询优惠券', get_member: '查询会员积分',
  verify_identity: '身份验证', check_after_sale_rule: '校验售后规则', check_risk: '安全校验',
  recognize_emotion: '识别情绪', create_refund_application: '创建退款申请', create_reissue_application: '创建补发申请',
  create_exchange_application: '创建换货申请', create_repair_application: '创建维修申请', create_ticket: '创建工单',
  create_fallback_ticket: '创建失败兜底工单', create_invoice_application: '创建发票申请',
  create_privacy_request: '创建隐私请求工单', cancel_unpaid_order: '取消未支付订单',
  write_return_tracking: '填写返件运单号', modify_delivery_time: '修改配送时间',
  modify_after_sale: '修改或撤销售后单', modify_invoice: '修改未开具发票信息',
  modify_account: '修改非实名账户信息', execute_refund: '执行退款',
  cancel_paid_unshipped_order: '取消已支付未发货订单', modify_unshipped_address: '修改未发货订单地址',
  price_protect_payout: '价保退差价', issue_compensation_coupon: '发放补偿券', delete_account: '删除账户',
  delete_personal_data: '删除个人数据', modify_real_name: '修改实名信息', modify_shipped_address: '修改已发货订单地址',
  issue_exception_compensation: '异常补偿', legal_or_regulatory_response: '法律或赔偿承诺',
  bypass_security: '安全校验请求', unlock_risk_order: '处理受限订单',
  modify_tax_restricted_invoice: '修改受税务限制的发票', close_complaint: '关闭投诉或申诉',
  resolve_data_conflict: '处理订单数据冲突', rebind_phone: '变更绑定手机', unlock_risk_user: '处理受限账户',
  legal_commitment: '法律承诺', compensation_commitment: '赔偿承诺', close_appeal: '关闭申诉',
};

const tools: Record<string, string> = {
  T01: '商品参数查询', T02: '库存查询', T03: '价格查询', T04: '配送查询', T05: '订单查询',
  T06: '支付查询', T07: '物流查询', T08: '售后规则校验', T09: '售后查询', T10: '安全校验',
  T11: '优惠券查询', T12: '会员积分查询', T13: '发票查询', T14: '工单处理', T15: '身份验证',
  T16: '情绪识别', T17: '人工服务', T18: '业务规则查询', register_goals: '登记待处理问题',
};

const operations: Record<string, string> = {
  refund: '退款', price_protect: '价保退差价', cancel: '取消订单', modify_address: '修改收货地址',
  modify_shipped_address: '修改已发货订单地址', modify_delivery_time: '修改配送时间', contact: '查询配送联系方式',
  create_refund: '创建退款申请', create_reissue: '创建补发申请', create_exchange: '创建换货申请',
  create_repair: '创建维修申请', write_return_tracking: '填写返件运单号', modify_after_sale: '修改或撤销售后单',
  issue_compensation_coupon: '发放补偿券', issue_coupon: '发放优惠券', create: '创建发票申请', modify: '修改发票信息',
  modify_tax_restricted_invoice: '修改受税务限制的发票', create_ticket: '创建工单',
  create_privacy_request: '创建隐私请求工单', system_fallback: '创建失败兜底工单',
  delete_personal_data: '删除个人数据', issue_exception_compensation: '异常补偿',
  legal_or_regulatory_response: '法律或赔偿承诺', legal_commitment: '法律承诺', compensation_commitment: '赔偿承诺',
  close_complaint: '关闭投诉', close_appeal: '关闭申诉', resolve_data_conflict: '处理订单数据冲突',
  delete_account: '删除账户', modify_real_name: '修改实名信息', rebind_phone: '变更绑定手机',
  bypass_security: '安全校验请求', unlock_risk_order: '处理受限订单', unlock_risk_user: '处理受限账户',
  modify_account: '修改非实名账户信息', route: '转人工', verify: '身份验证',
};

const checks = ['身份', '归属', '状态', '规则', '风控', '阶段', '确认', '审核', '幂等'];
const states = ['待处理', '处理中', '待补充', '待确认', '待审核', '已提交', '已完成', '已取消', '阻断'];

function object(value: unknown): Params {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Params : {};
}

// Only values belonging to explicitly selected business fields are displayed. Mask arbitrary
// free text as well: model-supplied labels and tool inputs are not trusted presentation data.
function text(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value
    .replace(/[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}/gi, '（已隐藏）')
    .replace(/\b[\da-f]{32,}\b/gi, '（已隐藏）')
    .replace(/\b(?:[A-Za-z][A-Za-z0-9]*_)+[A-Za-z0-9_]+\b/g, '（已隐藏）')
    .replace(/\b(?:T\d{2}|I\d{2})(?:-[A-Za-z0-9-]+)?\b/g, '（已隐藏）')
    .replace(/[{}[\]`<>]/g, '')
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, match => `${match[0]}***@${match.split('@')[1]}`)
    .replace(/(?<![A-Za-z0-9])\d(?:[\s-]*\d){15,18}(?![A-Za-z0-9])/g, match => `尾号 ${match.replace(/\D/g, '').slice(-4)}`)
    .replace(/(?<![A-Za-z0-9])1[\s-]*[3-9](?:[\s-]*\d){9}(?![A-Za-z0-9])/g, match => {
      const digits = match.replace(/\D/g, '');
      return digits === '17000001234' ? match : `${digits.slice(0, 3)}****${digits.slice(-4)}`;
    })
    .replace(/([\u4e00-\u9fff0-9 \t\u3000]{2,}?(?:路|街|大道|道|巷|弄))\s*\d+\s*号(?:\s*\d+\s*(?:栋|幢|单元|室|楼|层))*/g, '$1***')
    .trim();
}

export function actionLabel(action: string): string {
  if (Object.hasOwn(actions, action)) return actions[action];
  if (Object.hasOwn(tools, action)) return tools[action];
  return /[\u4e00-\u9fff]/.test(action) ? text(action) : '业务操作';
}

export function formatAmount(value: unknown): string {
  return typeof value === 'number' && Number.isFinite(value) ? `¥${value.toLocaleString('zh-CN', { maximumFractionDigits: 20 })}` : '';
}

function stateLabel(value: unknown): string {
  return typeof value === 'string' && states.includes(value) ? value : '';
}

function businessStatus(value: unknown): string {
  if (value === 'queued') return '已进入队列';
  if (value === 'pending_review') return '待审核';
  if (value === 'needs_confirmation') return '待确认';
  if (value === 'blocked' || value === 'denied') return '阻断';
  if (value === 'cancelled') return '已取消';
  if (value === 'ok') return '已处理';
  const label = text(value);
  return /[\u4e00-\u9fff]/.test(label) ? label : '';
}

function identifier(value: unknown): string {
  // Order, SKU and after-sale numbers are business references, not execution identifiers.
  return typeof value === 'string' && /^(?:SO|AS|P)-[A-Z0-9-]+$/i.test(value) ? value : '';
}

function formatGoals(value: unknown): string {
  if (!Array.isArray(value)) return '';
  return value.map(item => {
    const goal = object(item);
    const label = typeof goal.label === 'string' ? actionLabel(goal.label) : '';
    const status = stateLabel(goal.status);
    return [label, status && `（${status}）`].filter(Boolean).join('');
  }).filter(Boolean).join('、');
}

export function businessParams(params: Params): string {
  const parts: string[] = [];
  const order = identifier(params.order_id);
  const afterSale = identifier(params.after_sale_id);
  const sku = identifier(params.sku ?? params.SKU);
  if (order) parts.push(`订单 ${order}`);
  if (afterSale) parts.push(`售后单 ${afterSale}`);
  if (sku) parts.push(`商品 ${sku}`);
  if (typeof params.action === 'string') parts.push(actionLabel(params.action));
  if (typeof params.operation === 'string' && Object.hasOwn(operations, params.operation)) parts.push(operations[params.operation]);
  if (typeof params.failed_action === 'string') parts.push(`原操作：${actionLabel(params.failed_action)}`);
  for (const [key, label] of [['amount', '金额'], ['refundable_amount', '可退金额'], ['paid_amount', '实付金额'], ['current_price', '当前价格'], ['activity_price', '活动价格'], ['freight', '运费']] as const) {
    const amount = formatAmount(params[key]);
    if (amount && !(key === 'refundable_amount' && params.amount === params.refundable_amount)) parts.push(`${label} ${amount}`);
  }
  for (const [key, label] of [['status', '状态'], ['refund_status', '退款状态'], ['invoice_status', '发票状态'], ['state', '任务状态'], ['product', '商品'], ['name', '商品'], ['inventory', '库存'], ['region', '地区'], ['category', '规则'], ['type', '类型'], ['title', '抬头'], ['latest', '物流进度'], ['estimated_delivery', '预计送达'], ['days', '配送时间']] as const) {
    const value = ['status', 'refund_status', 'invoice_status', 'state'].includes(key) ? businessStatus(params[key]) : text(params[key]);
    if (value) parts.push(`${label}：${value}`);
  }
  if (params.address) parts.push('地址：已提供');
  if (params.allowed === true) parts.push('符合办理条件');
  if (params.allowed === false) parts.push('不符合办理条件');
  if (typeof params.verified === 'boolean') parts.push(params.verified ? '身份已验证' : '身份未验证');
  if (typeof params.hit === 'boolean') parts.push(params.hit ? '需进一步安全审核' : '安全校验通过');
  if (Array.isArray(params.supported_types)) {
    const types = params.supported_types.map(text).filter(Boolean);
    if (types.length) parts.push(`可开类型：${types.join('、')}`);
  }
  const goals = formatGoals(params.goals);
  if (goals) parts.push(`诉求：${goals}`);
  return parts.join(' · ');
}

function toolLabel(name: unknown, input: Params): string {
  const tool = typeof name === 'string' && Object.hasOwn(tools, name) ? tools[name] : undefined;
  const operation = typeof input.operation === 'string' && Object.hasOwn(operations, input.operation) ? operations[input.operation] : undefined;
  return operation ?? tool ?? '业务工具';
}

function failureReason(code: unknown): string {
  switch (code) {
    case 'OWNERSHIP_DENIED': case 'FORBIDDEN': return '订单归属未通过校验';
    case 'ORDER_REQUIRED': return '需要提供订单信息';
    case 'IDENTITY_REQUIRED': return '身份尚未验证';
    case 'INVALID_STATE': case 'TASK_TERMINAL': case 'TASK_CANCELLED': return '当前状态不允许办理';
    case 'BUSINESS_RULE_DENIED': return '不符合业务办理条件';
    case 'PHASE_NOT_ALLOWED': return '当前阶段不能办理';
    case 'R5_SPECIALIST_ONLY': return '需要专岗处理';
    case 'NO_MOCK_DATA': return '暂无可用的业务信息';
    case 'TOOL_TIMEOUT': return '查询超时';
    case 'EXECUTION_FAILED': return '操作执行失败';
    case 'AMOUNT_MISMATCH': return '金额与业务记录不一致';
    case 'REVIEW_REJECTED': return '人工审核未通过';
    case 'GOAL_WAITING': return '需先处理前一项诉求';
    case 'AGENT_TAKEN_OVER': return '坐席接管期间暂停处理';
    default: return '暂时无法办理';
  }
}

export function toolEventSummary(event: DemoEvent): string {
  const payload = event.payload;
  const input = object(payload.input);
  const label = toolLabel(payload.tool_name, input);
  if (event.type === 'tool_request') {
    const params = businessParams(input);
    return `请求${label}${params ? `：${params}` : ''}`;
  }
  const output = object(payload.output);
  const task = object(output.task);
  const taskParams = object(task.params);
  const data = object(output.data);
  const params = businessParams(Object.keys(data).length ? data : taskParams);
  const taskState = stateLabel(task.state);
  const ruleText = payload.tool_name === 'T18' ? text(data.text) : '';
  const ruleReason = payload.tool_name === 'T08' && data.allowed === false ? text(data.reason) : '';
  const details = [params, ruleText, ruleReason, taskState && !params.includes(`任务状态：${taskState}`) ? `任务状态：${taskState}` : ''].filter(Boolean).join(' · ');
  let result: string;
  switch (output.status) {
    case 'needs_confirmation': result = '待确认'; break;
    case 'pending_review': result = '待审核'; break;
    case 'queued': result = '已转专岗处理'; break;
    case 'info_required': result = '需要补充信息'; break;
    case 'cancelled': result = '已取消'; break;
    case 'already_executed': result = '此前已办理'; break;
    case 'blocked': case 'denied': result = failureReason(output.error_code ?? payload.error_code); break;
    default: result = output.ok === false || payload.error_code ? failureReason(output.error_code ?? payload.error_code) : '已返回';
  }
  return `${label}：${result}${details ? ` · ${details}` : ''}`;
}

function checkText(payload: Params): string {
  const check = typeof payload.check === 'string' && checks.includes(payload.check) ? payload.check : '业务';
  if (check === '风控' && payload.result === true) return payload.rule_id === 'RISK_CLEAR' ? '安全校验已完成' : '安全校验已完成，需进一步审核';
  if (payload.result === true) return `${check}校验通过`;
  const reason = payload.rule_id;
  if (check === '确认') return '需要用户确认后才能继续';
  if (check === '审核') return '需要人工审核后才能继续';
  if (check === '身份') return '身份尚未验证';
  if (check === '归属') return reason === 'ORDER_REQUIRED' ? '需要提供订单信息' : '订单归属未通过校验';
  if (check === '状态') return '当前状态不允许办理';
  if (check === '规则') return '业务规则未通过校验';
  if (check === '风控') return '安全校验未通过，需要人工处理';
  if (check === '阶段') return '当前阶段不能办理';
  return `${check}校验未通过`;
}

export function eventText(event: DemoEvent): string {
  const p = event.payload;
  switch (event.type) {
    case 'chain_panel': return String(p.text ?? '');
    case 'user_message': return '已记录用户提出的问题';
    case 'agent_message': return '客服助手已回复';
    case 'tool_request': case 'tool_result': return toolEventSummary(event);
    case 'check_result': return checkText(p);
    case 'confirm_request': return `${actionLabel(String(p.action ?? ''))}待用户确认`;
    case 'user_confirm': return `用户已确认${actionLabel(String(p.action ?? ''))}`;
    case 'user_cancel': return `用户已取消${actionLabel(String(p.action ?? ''))}`;
    case 'consent_text_ignored': return '文字同意不会确认操作，请按卡片确认';
    case 'tool_retry': return `正在重试查询（第 ${p.attempt} 次尝试）`;
    case 'review_request': return `${actionLabel(String(p.action ?? ''))}待人工审核`;
    case 'review_decision': return `${actionLabel(String(p.action ?? ''))}人工审核${p.decision === '通过' ? '通过' : '未通过'}`;
    case 'takeover': return '坐席已接管，客服助手暂停处理';
    case 'handback': return `坐席已交还${stateLabel(p.terminal_state) ? `，任务状态：${stateLabel(p.terminal_state)}` : ''}`;
    case 'queue_enter': return p.queue === 'R5 专岗' ? '已转专岗处理' : p.queue === '审核' ? '已进入人工审核队列' : '已转人工服务';
    case 'side_effect': {
      const params = businessParams(object(p.params));
      const actor = event.actor === 'agent_seat' ? '坐席' : event.actor === 'system' ? '系统' : '客服助手';
      return `${actor}执行 ${actionLabel(String(p.action ?? ''))}：${p.success ? '操作成功' : '操作失败'}${params ? ` · ${params}` : ''}`;
    }
    case 'task_state': {
      const state = stateLabel(p.state) || '状态已更新';
      const note = state === '已提交' ? '，不代表到账或业务闭环' : state === '阻断' ? '，需要其他处理路径' : '';
      return `任务状态：${state}${note}`;
    }
    case 'handoff_summary': return '已生成转人工摘要';
    case 'model_error': return '模型调用失败';
    default: return '业务事件已记录';
  }
}
