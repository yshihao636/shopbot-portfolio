import type { Order } from './mock-data.ts';
import { classifyTextAgreement } from './consent.ts';

type Source = { fragments: Set<string>; ambiguous: boolean };
const compact = (value: string) => value.replace(/\s/gu, '');
const markers = /改地址(?:到|为|成)|改成|改为|改到|改至|换成|换为|换到|寄到|送到|(?:新地址|旧地址|原地址)(?:\s*(?:是|为|[:：]))?|(?:收货)?地址\s*(?:是|为|[:：])/gu;

// Delimit prose, not address shapes. Quoted values keep their internal punctuation.
function clauses(text: string): string[] | undefined {
  const result: string[] = [];
  const closing: Record<string, string> = { '“': '”', '「': '」', '『': '』', '"': '"' };
  let quote = '', start = 0;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (quote) { if (char === quote) quote = ''; }
    else if (closing[char]) quote = closing[char];
    else if (/[，,。！？!?；;\r\n]/u.test(char)) { result.push(text.slice(start, index).trim()); start = index + 1; }
  }
  if (quote) return;
  result.push(text.slice(start).trim());
  return result.filter(Boolean);
}

function unquote(text: string): string {
  const pairs: Record<string, string> = { '“': '”', '「': '」', '『': '』', '"': '"' };
  const value = text.trim();
  return pairs[value[0]] === value.at(-1) ? value.slice(1, -1) : value;
}

/** Customer source text and its order/version index never leave this object. */
export class AddressSources {
  #messages: string[] = [];
  #sources = new Map<string, Source>();
  #activeOrder: string | null = null;

  require(orderId: unknown): void {
    if (orderId === this.#activeOrder) this.#sources.set(this.#activeOrder!, { fragments: new Set(), ambiguous: false });
  }

  record(text: string, orders: Order[], contextOrder?: string): Set<string> {
    const previous = new Map(this.#sources);
    this.recordSource(text, orders, contextOrder);
    return new Set([...this.#sources].filter(([id, source]) => {
      const before = previous.get(id);
      return !before || before.ambiguous !== source.ambiguous || before.fragments.size !== source.fragments.size
        || [...source.fragments].some(fragment => !before.fragments.has(fragment));
    }).map(([id]) => id));
  }

  private recordSource(text: string, orders: Order[], contextOrder?: string): void {
    this.#messages.push(text);
    if (classifyTextAgreement(text) || /^(?:谢谢|感谢|取消)[。！!\s]*$/u.test(text)) return;
    const parts = clauses(text);
    const explicitOrders = [...new Set(text.match(/\bSO-[A-Z0-9]+\b/gu) ?? [])];
    const addressParts = (parts ?? [text]).filter(part => /地址|改成|改为|改到|改至|寄到|送到/u.test(part));
    const references = new Set<string>();
    for (const part of addressParts) {
      const ids = part.match(/\bSO-[A-Z0-9]+\b/gu) ?? [];
      if (ids.length) ids.forEach(id => references.add(id));
      else {
        // Match a customer product phrase only when it identifies a unique order.
        const matches = orders.filter(order => [...order.product.matchAll(/[\p{Script=Han}]{2,}/gu)]
          .some(([word]) => Array.from({ length: word.length - 1 }, (_, index) => word.slice(index, index + 2)).some(word => part.includes(word))));
        if (matches.length === 1) references.add(matches[0].order_id);
        else if (matches.length > 1) matches.forEach(order => references.add(order.order_id));
      }
    }
    if (!references.size && addressParts.length && explicitOrders.length === 1) references.add(explicitOrders[0]);
    if (!references.size && addressParts.length && (this.#activeOrder || contextOrder)) references.add(this.#activeOrder ?? contextOrder!);
    if (!parts) {
      for (const id of references) this.#sources.set(id, { fragments: new Set(), ambiguous: true });
      if (references.size) this.#activeOrder = references.size === 1 ? [...references][0] : null;
      return;
    }
    if (references.size > 1 || (addressParts.length && explicitOrders.length > 1)) {
      for (const id of new Set([...references, ...explicitOrders, ...(this.#activeOrder ? [this.#activeOrder] : [])])) {
        this.#sources.set(id, { fragments: new Set(), ambiguous: true });
      }
      this.#activeOrder = null;
      return;
    }
    const target = [...references][0] ?? this.#activeOrder;
    if (!target) return;
    if (target !== this.#activeOrder) {
      this.#sources.set(target, { fragments: new Set(), ambiguous: false });
      this.#activeOrder = target;
    }
    const fragments: string[] = [];
    const unlabelled: string[] = [];
    for (const part of parts) {
      const found = [...part.matchAll(markers)];
      if (!found.length) unlabelled.push(part);
      for (let index = 0; index < found.length; index++) {
        const value = unquote(part.slice(found[index].index! + found[index][0].length, found[index + 1]?.index));
        if (value) fragments.push(value);
      }
    }
    const previous = this.#sources.get(target)!;
    // A whole-message answer fills an empty source slot, not an unrelated follow-up.
    if (!fragments.length && !addressParts.length && parts.length === 1 && !explicitOrders.length
      && (!previous.fragments.size || previous.fragments.has(unquote(parts[0])))) fragments.push(unquote(parts[0]));
    if (!fragments.length) {
      if (addressParts.length && /地址.*(?:更正|重新|改|换)|(?:更正|重新|修改|换|改).*地址/u.test(text)
        && !/[?？]|吗|多少|怎么|如何/u.test(text)) this.require(target);
      return;
    }
    const values = new Set(fragments);
    if (values.size === 1 && !previous.ambiguous && previous.fragments.size
      && [...previous.fragments].every(value => compact(value) === compact(fragments[0]))) {
      previous.fragments.forEach(value => values.add(value));
    }
    const ambiguous = values.size > 1 || explicitOrders.some(id => id !== target)
      || /不用|不要|别用|旧地址|原地址/u.test(text)
      || fragments.some(value => /或者|或是|还是|以及|、|\s[或和]\s/u.test(value))
      || (addressParts.length > 0 && unlabelled.some(part => !/^(?:SO-[A-Z0-9]+)\s*[:：]?$/u.test(part)
        && !/地址|退款|发票|谢谢|感谢|[?？]/u.test(part)));
    this.#sources.set(target, { fragments: values, ambiguous });
  }

  // S7 step 2: an address is accepted when it is a substring of one customer message, ignoring
  // whitespace. Order, version and ambiguity are no longer checked here; the card shows the address.
  // The per-order sources above now only drive revocation of pending proposals on correction.
  bind(value: unknown): { address: string; rule: 'verbatim' | 'whitespace_restored' } | undefined {
    if (typeof value !== 'string' || !compact(value)) return;
    const trimmed = value.trim();
    if (this.#messages.some(message => message.includes(trimmed))) return { address: trimmed, rule: trimmed === value ? 'verbatim' : 'whitespace_restored' };
    for (const message of [...this.#messages].reverse()) {
      const address = restoreWhitespace(message, compact(value));
      if (address) return { address, rule: 'whitespace_restored' };
    }
  }
}

/** The span of `message` that equals `target` once whitespace is removed, with the customer's own spacing. */
function restoreWhitespace(message: string, target: string): string | undefined {
  const positions: number[] = [];
  let text = '';
  for (let index = 0; index < message.length; index++) {
    if (/\s/u.test(message[index])) continue;
    positions.push(index);
    text += message[index];
  }
  const start = text.indexOf(target);
  return start < 0 ? undefined : message.slice(positions[start], positions[start + target.length - 1] + 1);
}
