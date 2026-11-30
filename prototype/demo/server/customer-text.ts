/** Removes machine identifiers only; never interprets customer prose as an action. */
export function customerText(text: string): string {
  return text
    .replace(/\b[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\b/gi, '相关记录')
    .replace(/\b[0-9a-f]{64}\b/gi, '相关参数')
    .replace(/\btask_id\b/g, '任务')
    .replace(/\bparams_hash\b/g, '操作参数')
    .replace(/\bT\d{2}\b/g, '业务系统')
    .replace(/\bI\d{2}\b/g, '相关诉求')
    .replace(/\b(?:[a-z]+(?:_[a-z0-9]+)+|[A-Z]+(?:_[A-Z0-9]+)+)\b/g, '业务处理信息');
}
