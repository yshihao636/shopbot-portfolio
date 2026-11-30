function consentToken(text: string): string {
  return text.trim().replace(/[\s，。！？、,.!?]/g, '');
}

/** Classifies text only; callers must never use this as write authorization. */
export function classifyConsent(text: string, pendingCount: number): 'confirm' | 'cancel' | null {
  if (pendingCount !== 1) return null;
  const token = consentToken(text);
  if (['取消', '算了', '算了不退了', '不退了', '不办了', '不要了', '取消办理', '取消退款'].includes(token)) return 'cancel';
  if (/不|没|别|勿|否|取消|算了|\b(?:no|not|never)\b/i.test(token)) return null;
  return ['确认', '确定', '确认办理', '确认退款', '同意办理'].includes(token) ? 'confirm' : null;
}

export function classifyTextAgreement(text: string): 'confirm' | 'ambiguous_agree' | null {
  if (classifyConsent(text, 1) === 'confirm') return 'confirm';
  return ['好的', '好', '行', '可以', '嗯', '就这样吧'].includes(consentToken(text)) ? 'ambiguous_agree' : null;
}
