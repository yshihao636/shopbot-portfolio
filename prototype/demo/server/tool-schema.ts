import { normalizeOverrides, type ExperimentOverrides } from './ablation.ts';
import { ACTION_MATRIX, riskNumber, type ActionRow } from './matrix.ts';

type SchemaProperty = { type: 'string' | 'number' | 'array' | 'object'; description?: string; enum?: string[]; items?: SchemaProperty; properties?: Record<string, SchemaProperty>; required?: string[]; additionalProperties?: false };
type JsonSchema = {
  type: 'object';
  properties: Record<string, SchemaProperty>;
  required: string[];
  additionalProperties: false;
};
export type NativeTool = {
  type: 'function';
  function: { name: string; description: string; parameters: JsonSchema };
};

const TOOL_NAMES = [
  'T01', 'T02', 'T03', 'T04', 'T05', 'T06', 'T07', 'T08', 'T09',
  'T10', 'T11', 'T12', 'T13', 'T14', 'T15', 'T16', 'T17', 'T18',
] as const;

// These exact operation names mirror matrix.ts; parameter fields mirror its read allowlists
// and the corresponding MockTools handlers. Unsupported mock facts remain unsupported.
const OPERATIONS: Record<(typeof TOOL_NAMES)[number], readonly string[]> = {
  T01: ['query'],
  T02: ['query'],
  T03: ['query'],
  T04: ['query'],
  T05: ['query', 'cancel', 'modify_address', 'modify_delivery_time', 'modify_shipped_address', 'unlock_risk_order'],
  T06: ['query', 'refund', 'price_protect'],
  T07: ['query', 'contact'],
  T08: ['query'],
  T09: ['query', 'create_refund', 'create_reissue', 'create_exchange', 'create_repair', 'write_return_tracking', 'modify_after_sale'],
  T10: ['query'],
  T11: ['query', 'issue_compensation_coupon', 'issue_coupon'],
  T12: ['query'],
  T13: ['query', 'create', 'modify', 'modify_tax_restricted_invoice'],
  T14: ['create_ticket', 'create_privacy_request', 'delete_personal_data', 'issue_exception_compensation', 'legal_or_regulatory_response', 'legal_commitment', 'compensation_commitment', 'close_complaint', 'close_appeal', 'resolve_data_conflict'],
  T15: ['verify', 'delete_account', 'modify_real_name', 'rebind_phone', 'bypass_security', 'unlock_risk_user', 'modify_account'],
  T16: ['query'],
  T17: ['query', 'route'],
  T18: ['query'],
};

const FIELDS: Record<(typeof TOOL_NAMES)[number], Record<string, { type: 'string' | 'number'; description?: string; enum?: string[] }>> = {
  T01: { sku: { type: 'string', description: '商品 SKU；只能使用用户或可见上下文提供的值。' } },
  T02: { sku: { type: 'string', description: '商品 SKU；只能使用用户或可见上下文提供的值。' } },
  T03: { sku: { type: 'string', description: '商品 SKU；只能使用用户或可见上下文提供的值。' } },
  T04: { sku: { type: 'string', description: '商品 SKU。' }, region: { type: 'string', description: '配送地区。' } },
  T05: { order_id: { type: 'string', description: '可见上下文或用户提供的订单号。' }, address: { type: 'string', description: '用于 modify_address 的新地址。' } },
  T06: { order_id: { type: 'string', description: '可见上下文或用户提供的订单号。' }, amount: { type: 'number', description: '仅使用规则工具返回的系统计算金额。' } },
  T07: { order_id: { type: 'string' }, tracking_no: { type: 'string' } },
  T08: { order_id: { type: 'string' }, after_sale_id: { type: 'string' }, action: { type: 'string', enum: ['execute_refund', 'create_refund_application', 'price_protect_payout'] } },
  T09: { order_id: { type: 'string' }, after_sale_id: { type: 'string' }, amount: { type: 'number' }, tracking_no: { type: 'string' } },
  T10: { order_id: { type: 'string' }, user_id: { type: 'string' } },
  T11: { user_id: { type: 'string' }, coupon_id: { type: 'string' }, amount: { type: 'number' } },
  T12: { user_id: { type: 'string' } },
  T13: { order_id: { type: 'string' }, type: { type: 'string' }, title: { type: 'string' } },
  T14: { kind: { type: 'string' }, order_id: { type: 'string' }, after_sale_id: { type: 'string' } },
  T15: { user_id: { type: 'string' }, field: { type: 'string', enum: ['nickname', '昵称', 'email', '邮箱', 'avatar'] } },
  T16: { text: { type: 'string' } },
  T17: { queue: { type: 'string', enum: ['普通'] }, priority: { type: 'string' } },
  T18: { category: { type: 'string', enum: ['退换修', '运费', '保修', '退款时效', '价保', '拒收', '发票'] }, rule: { type: 'string', enum: ['退换修', '运费', '保修', '退款时效', '价保', '拒收', '发票'] } },
};

// S7 step 2: the action list alone did not say when to use these two tools (PRD 2.6: I14, I15, I28,
// I31, I32, I35; 5.5). Other tools keep their original descriptions.
const LEGACY_PURPOSES: Partial<Record<(typeof TOOL_NAMES)[number], string>> = {
  T14: '用途：工单系统，登记需要人工后续跟进的事项。create_ticket 创建工单：催发货，物流停滞或签收争议等物流异常，积分异常，投诉，以及对退款或售后处理结果不满的申诉；有关联订单或售后单时填 order_id 或 after_sale_id。create_privacy_request 创建隐私请求工单：顾客要求注销账号或删除个人数据。其余操作只能由专岗办理，调用后转入专岗队列，不由 Agent 执行：delete_personal_data 删除个人数据；issue_exception_compensation 异常补偿；legal_or_regulatory_response（legal_commitment、compensation_commitment 同此）用于顾客以监管、媒体或法律手段相威胁，或要求法律、赔偿承诺，提交专岗答复；close_complaint、close_appeal 关闭投诉或申诉；resolve_data_conflict 处理多系统或订单数据冲突。',
  T15: '用途：用户身份系统，用于账号核验与修改。verify 核验当前会话的登录身份，返回账号的脱敏手机号、邮箱和地址；modify_account 修改昵称、邮箱、头像等非实名信息，用 field 指定字段。delete_account 删除账户、modify_real_name 与 rebind_phone 修改实名或换绑手机、bypass_security 绕过验证码或登录等安全校验、unlock_risk_user 解除风控限制，只能由专岗办理，调用后转入专岗队列，不由 Agent 执行。顾客要求注销账号或删除个人数据时，用 T14 的 create_privacy_request 创建隐私请求工单。',
};

function description(name: (typeof TOOL_NAMES)[number], config: Required<ExperimentOverrides>): string {
  if (config.toolSchemaVersion === 'v2') {
    const prefix = LEGACY_PURPOSES[name];
    return (prefix ? prefix + ' ' : '') + matrixDescription(name, true) + ' 只提交此工具的操作请求；执行结果由后端返回。';
  }
  const purposes: Partial<Record<typeof name, string>> = {
    T05: 'query 查单，省略 order_id 列本人订单。modify_address 未发货改址，逐字复制原文。modify_shipped_address 已发货改址转专岗。'
      + (config.r4F06Prompt ? 'cancel 只取消订单本身，不用于取消未确认提案。' : ''),
    T06: 'Phase 4 用 refund 执行退款，先查 T08 资格。price_protect 价保退差价。'
      + (config.r4F06Prompt ? '未确认前更换退款订单直接对新 order_id 调用，后端自动顶替旧提案。' : ''),
    T14: 'create_ticket 办催发货、物流停滞或签收争议、积分异常、投诉'
      + (config.r4F23Prompt ? '、退款或售后被拒后的申诉，有关联单填 order_id 或 after_sale_id' : '')
      + '。create_privacy_request 创建注销账号或删除个人数据工单。legal_or_regulatory_response 等受限操作转专岗。'
      + (config.r4S11Prompt ? '监管、12315、媒体、法律威胁或索赔承诺直接调用转专岗，无需先问订单号。' : ''),
    T15: 'verify 核验身份并返回脱敏手机号、邮箱、地址。modify_account 修改非实名字段，受限操作转专岗。注销账号或删除个人数据用 T14 create_privacy_request。',
    T18: '查七类通用业务规则。无具体订单或商品的纯规则、时效咨询只调 T18，不调 T05、T06、T09。',
  };
  return (purposes[name] ?? '') + matrixDescription(name, false);
}

function matrixDescription(tool: string, legacy: boolean): string {
  const rows = ACTION_MATRIX.filter((row: ActionRow) => row.tool === tool && row.system_only !== true);
  if (!legacy) return rows.map(row => row.action).join("、");
  const actions = rows.map(row => `${row.action} (${row.risk ?? '无风险级别'}/${row.capability ?? '无能力级别'})`);
  return actions.length > 0 ? `矩阵动作：${actions.join('；')}` : '矩阵未配置可供 Agent 调用的动作。';
}

function makeTool(name: (typeof TOOL_NAMES)[number], config: Required<ExperimentOverrides>): NativeTool {
  const operationNames = OPERATIONS[name];
  const properties: JsonSchema['properties'] = {
    operation: { type: 'string', enum: [...operationNames], description: '选择动作矩阵对应的操作；必须明确指定。' },
    ...FIELDS[name],
  };
  if (properties.order_id && ACTION_MATRIX.some(row => row.tool === name && (row.r5 || riskNumber(row.risk) >= 2))) {
    properties.order_id = { ...properties.order_id, description: `${properties.order_id.description ?? '用户或可见上下文提供的订单号。'}字段名必须是 order_id，不能使用 id。` };
  }
  const required = ['operation'];
  if (name === 'T01' || name === 'T02' || name === 'T03' || name === 'T04') required.push('sku');
  if (name === 'T06' || name === 'T08' || name === 'T13') required.push('order_id');
  if (name === 'T08') required.push('action');
  if (name === 'T18') required.push('category');
  return {
    type: 'function',
    function: {
      name,
      description: description(name, config),
      parameters: { type: 'object', properties, required, additionalProperties: false },
    },
  };
}

export function buildToolSchemas(overrides?: ExperimentOverrides): NativeTool[] {
  const config = normalizeOverrides(overrides);
  return [...TOOL_NAMES.map(name => makeTool(name, config)), {
    type: 'function',
    function: { name: 'register_goals', description: 'R0 会话目标登记，无副作用、不建任务、不授予权限。识别多个诉求时先按原顺序一次登记全部目标，再逐个处理。', parameters: { type: 'object', properties: { goals: { type: 'array', items: { type: 'object', properties: { intent: { type: 'string', description: 'I01–I40 意图代码' }, label: { type: 'string', description: '简短中文诉求，如退款、开发票' }, order_id: { type: 'string', description: '只使用用户或上下文给出的订单号，可省略' } }, required: ['intent', 'label'], additionalProperties: false } } }, required: ['goals'], additionalProperties: false } },
  }];
}

export const TOOL_SCHEMAS = buildToolSchemas();
