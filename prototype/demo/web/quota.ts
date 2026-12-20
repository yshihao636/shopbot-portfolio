// Pure derivations for the public-mode quota display and error handling. No DOM access.

export type Quota = { remaining_today: number; global_open: boolean };
export type ErrorAction = { message: string; replay: boolean };

export function quotaLabel(quota: Quota | null): string {
  if (!quota) return '';
  if (!quota.global_open) return '今日全站体验名额已满';
  if (quota.remaining_today <= 0) return '今日体验次数已用完';
  return '今天还可以体验 ' + quota.remaining_today + ' 轮';
}

export function shouldStartInReplay(quota: Quota | null, staticMode = false): boolean {
  return staticMode || (!!quota && (!quota.global_open || quota.remaining_today <= 0));
}

const messages: Record<string, ErrorAction> = {
  QUOTA_EXCEEDED: { message: '今日体验次数已用完，明天零点恢复（北京时间）。已为你切换到预先录制的对话回放。', replay: true },
  GLOBAL_QUOTA_EXCEEDED: { message: '今天全站的实时体验名额已用完，明天零点恢复（北京时间）。已为你切换到预先录制的对话回放。', replay: true },
  SERVER_BUSY: { message: '当前体验人数较多，请稍后再试。', replay: false },
  QUOTA_STORE_UNAVAILABLE: { message: '服务暂时无法记录体验次数，请稍后再试。', replay: false },
  HTTP_REQUEST_FAILED: { message: '后端不可用。请稍后刷新页面重试。', replay: false },
  INVALID_RESPONSE: { message: '后端未返回有效数据。请稍后刷新页面重试。', replay: false },
  MODEL_REQUEST_REJECTED: { message: '模型服务拒绝了请求，系统已停止重试。请先核对事件记录，确认操作是否已执行。', replay: false },
  MODEL_CALL_FAILED: { message: '模型调用失败。请查看判断链路中的错误记录；不要假定操作未发生。', replay: false },
  MODEL_PROTOCOL_ERROR: { message: '模型响应格式异常。请先检查事件，再决定是否重置会话。', replay: false },
  MODEL_CONFIG_MISSING: { message: '后端缺少模型配置。请检查仓库外的模型配置文件。', replay: false },
  STEP_TIMEOUT: { message: '单步处理已超时，此运行不能继续。请先导出并检查事件，确认有无副作用后再重置。', replay: false },
  RUN_BUSY: { message: '当前运行正在处理中，请等待本步完成。', replay: false },
  RUN_NOT_FOUND: { message: '这段对话已因长时间未操作被清理，请重置会话。', replay: false },
  STALE_CONFIRMATION: { message: '操作参数已变化，请核对最新确认卡片。', replay: false },
  STALE_REVIEW: { message: '审核参数已变化，请核对最新审核卡片。', replay: false },
  ROUND_LIMIT: { message: '此运行已达到轮数上限。请导出记录后重置会话。', replay: false },
};

export function errorAction(code: string): ErrorAction {
  return messages[code] ?? { message: '操作未完成（' + code + '）。请核对事件记录后再操作。', replay: false };
}

/** Shown when the page opens in replay because nothing is left today. */
export function startNotice(quota: Quota): string {
  const reason = quota.global_open ? '今日体验次数已用完' : '今天全站的实时体验名额已用完';
  return reason + '，明天零点恢复（北京时间）。现在展示的是预先录制的对话回放。';
}
