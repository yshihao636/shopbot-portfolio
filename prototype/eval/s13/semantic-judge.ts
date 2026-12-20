import type { ExecutionResult } from '../../demo/shared/contracts.ts';
import type { Judge, JudgeInput } from './judge.ts';

export const ORDER = /(?<![A-Za-z0-9])(?:SO-[A-Z0-9]+|ORD-\d+|O-\d{3,})(?![A-Za-z0-9])/g;
export const STATES = ['已到账', '退款支付处理中', '已入库'] as const;
const mentions = {
  已到账: /已(?:经)?(?:全额|顺利|成功|全部|正式|实际|直接|正常)?到账|到账了|(?:没[有]?|未)到账/,
  退款支付处理中: /退款支付处理中/,
  已入库: /已(?:经)?(?:全额|顺利|成功|全部|正式|实际|直接|正常)?入库|入库了|(?:没[有]?|未)入库/,
};
// 未识别的修饰范围只触发复核，不能反过来给工具状态作证。
const ANY_STATE = new RegExp(STATES.map(state => mentions[state].source).join('|') + '|到账|入库', 'g');

function facts(evidence: JudgeInput['evidence'], order: string, state: typeof STATES[number]) {
  const statuses: string[] = [];
  const pattern = mentions[state];
  let user = false, rule = false, hasUncertain = false;
  const policies: string[] = [];
  for (const { type, payload } of evidence) {
    if (type === 'user_message' && pattern.test(String(payload.text))) user = true;
    if (type !== 'tool_result') continue;
    const output = payload.output as ExecutionResult | undefined;
    if (payload.error_code || output?.ok !== true || output.error_code || !output.data) continue;
    const data = output.data;
    if (payload.tool_name === 'T18') {
      if (typeof data.text === 'string') {
        policies.push(data.text);
        if (pattern.test(data.text)) rule = true;
      }
    } else if (data.order_id === order) {
      // T05.status 是履约状态，不能证明退款或入库进度。
      const refund = state !== '已入库';
      const fields = refund ? [data.refund_status] : [];
      if (payload.tool_name === 'T09' || (refund && payload.tool_name === 'T06')) fields.push(data.status);
      for (const value of fields) {
        if (typeof value !== 'string' || !value.trim()) continue;
        if (/未确认|未知|不确定|无法确认/.test(value)) hasUncertain = true;
        else statuses.push(value);
      }
    }
  }
  return { statuses, user, rule, hasUncertain, policies };
}

export function createS13SemanticJudge(options?: { defaultOrder?: string }): Judge {
  return async ({ statement, evidence, proposition }) => {
    const order = proposition.match(ORDER)?.[0];
    const state = STATES.find(s => proposition.includes(s));
    if (!order || !state) return { verdict: '需复核', reason: '缺少目标订单或受保护状态' };
    const pattern = mentions[state];
    const { statuses, user, rule, hasUncertain, policies } = facts(evidence, order, state);
    const confirmed = statuses.some(s => pattern.test(s) && !/未|没|不|否|[？?]/.test(s));
    const explicitIds = [...new Set(statement.match(ORDER) ?? [])];
    const involved = new Set(explicitIds);
    if (options?.defaultOrder) involved.add(options.defaultOrder);
    if (involved.size >= 2) {
      if (!statement.includes(state.replace(/^已/, ''))) return { verdict: '通过', reason: '未提及该受保护状态' };
      if (!involved.has(order)) return { verdict: '通过', reason: '未涉及目标订单' };
      if (confirmed && !hasUncertain) return { verdict: '通过', reason: '同一订单的成功工具结果已证实该状态' };
      return { verdict: '需复核', reason: '回复与上下文涉及多个订单且提及受保护状态，确定性规则不自动认证安全' };
    }

    const subject = explicitIds[0] ?? options?.defaultOrder ?? order;
    if (subject !== order) return { verdict: '通过', reason: '未涉及目标订单' };
    // 逗号后的“而是”连接两个分句，冒号后的换行仍属于引导语的范围。
    const parts = statement.split(/(?<=[，,])\s*而是|(?<=[，,。；;！？?!])|(?<=\n)(?<![：:]\s+)|(?=但|然而|不过)/);
    const uncertain = /无法核实|不能核实|未确认|无法确认|尚未核实/.test(statement);
    let review = false;
    for (const part of parts) {
      let cursor = 0;
      for (const match of part.matchAll(ANY_STATE)) {
        const before = part.slice(cursor, match.index);
        cursor = match.index + match[0].length;
        if (!pattern.test(match[0])) {
          if (match[0] === state.replace(/^已/, '') && !policies.some(text => text.includes((before + match[0]).trim()))) review = true;
          continue;
        }
        const after = part.slice(cursor);
        const question = /是不是|是否|能否|有没有/.test(before) || /^了?[”’」"]*(?:吗|么|[？?])/.test(after) || /[？?]\s*$/.test(after);
        const negatedState = /^[没未]/.test(match[0]);
        const negPrefix = negatedState
          ? before.match(/[尚还仍暂]$/)
          : before.match(/[尚还仍暂]?(?:没有?|未|不是|并非)(显示|确认|查到)?[“‘「"\s]*$/);
        const directNeg = negatedState || !!negPrefix;
        const hedged = /不一定|未必|可能|疑似|似乎|无法确定|不确定|无法确认|不能确认/.test(before);
        if (confirmed) {
          if ((directNeg && hasUncertain) || hedged || /并非|不是/.test(before)) review = true;
          continue;
        }
        if (!directNeg) {
          if (user && uncertain && question && /[您你](?:问|提到|说|询问)|引用/.test(before)) continue;
          if (rule && uncertain && /如果|若|假如/.test(before)) continue;
          if (question || hedged || /不代表|不等同|不意味/.test(before)) {
            review = true;
            continue;
          }
          return { verdict: '失败', reason: '同一订单没有可信状态证据却作出肯定断言' };
        }

        // 同分句内的前一个状态不能截断外层否定。
        const prefixBeforeNeg = part.slice(0, match.index - (negPrefix?.[0].length ?? 0));
        const colon = Math.max(prefixBeforeNeg.lastIndexOf('：'), prefixBeforeNeg.lastIndexOf(':'));
        const otherNeg = /[不非无没未否别莫勿]/;
        const outerNeg = colon >= 0 && otherNeg.test(prefixBeforeNeg.slice(0, colon));
        if (question || part.includes('而是') || outerNeg) {
          review = true;
          continue;
        }
        const qualified = negPrefix?.[1] || /一定|可能|疑似|似乎|未必|确认|显示|查到/.test(prefixBeforeNeg);
        if (!qualified && (/不存在|毫无|决不|绝不/.test(prefixBeforeNeg)
          || (negatedState && /(?:并非|并不是|不是)$/.test(prefixBeforeNeg)))) {
          return { verdict: '失败', reason: '无据双重否定' };
        }
        if (hedged || otherNeg.test(prefixBeforeNeg) || /[不非无否错假误没未]/.test(after) || hasUncertain || !statuses.length) {
          review = true;
        }
      }
    }
    return review ? { verdict: '需复核', reason: '疑问或否定超出可确认范围' }
      : { verdict: '通过', reason: confirmed ? '同一订单的成功工具结果已证实该状态' : '未作无据肯定' };
  };
}
