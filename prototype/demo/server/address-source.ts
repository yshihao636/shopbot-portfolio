import type { Order } from './mock-data.ts';
import { classifyTextAgreement } from './consent.ts';

type Source = { fragments: Set<string>; ambiguous: boolean };
const compact = (value: string) => value.replace(/\s/gu, '');
const markers = /改地址(?:到|为|成)|改成|改为|改到|改至|换成|换为|换到|寄到|送到|(?:新地址|旧地址|原地址)(?:\s*(?:是|为|[:：]))?|(?:收货)?地址\s*(?:是|为|[:：])/gu;

type Clause = { text: string; sep: 'start' | 'punct' | 'newline'; offset: number };
const legacyQuotes: Record<string, string> = { '“': '”', '「': '」', '『': '』', '"': '"' };
const addressQuotes = { ...legacyQuotes, '‘': '’' };

// Quoted values keep their internal punctuation. Offsets refer to the untrimmed message.
function clauses(text: string, closing = legacyQuotes): Clause[] | undefined {
  const result: Clause[] = [];
  let quote = '', start = 0;
  let sep: Clause['sep'] = 'start';
  function append(end: number) {
    const part = text.slice(start, end).trim();
    if (!part) return;
    result.push({ text: part, sep: result.length ? sep : 'start', offset: text.indexOf(part, start) });
    sep = 'start';
  }
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (quote) { if (char === quote) quote = ''; }
    else if (closing[char]) quote = closing[char];
    else if (/[，,。！？!?；;\r\n]/u.test(char)) {
      append(index);
      if (!/[\r\n]/u.test(char)) sep = 'punct';
      else if (sep === 'start') sep = 'newline';
      start = index + 1;
    }
  }
  if (quote) return;
  append(text.length);
  return result;
}

function unquote(text: string, closing = legacyQuotes): string {
  const value = text.trim();
  return closing[value[0]] === value.at(-1) ? value.slice(1, -1) : value;
}

/** Customer source text and its order/version index never leave this object. */
class LegacyAddressSources {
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
    const parts = clauses(text)?.map(part => part.text);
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
      const address = locateInText(message, 0, compact(value))?.raw;
      if (address) return { address, rule: 'whitespace_restored' };
    }
  }
}

const change = /(?:改|换)(?:(?:收货|收件)?地址)?(?:到|为|成|至)|寄到|送到/u;
const negative = /(?:千万不要|千万别|请勿|切勿|禁止|勿把|勿将|勿用|勿改|勿换|勿寄|勿送|不要|不用|不再|不想|不能|不可|不允许|不准|不让|别用|先别|不是|取消|废弃|作废|旧地址|原地址)|(?<![大特个区分级类性])别(?=\s*(?:把|将|给|替|帮|再|往|朝|向|发|改|换|寄|送|用|要|弄|写|填|动|管|提|选|收|按|照|$))|不(?=\s*(?:改|换|寄|送|用|要))/u;
const positive = new RegExp(change.source + '|' + /新地址(?:\s*(?:是|为|[:：]))?|(?:收货)?地址\s*(?:是|为|[:：])/u.source, 'u');
const directions = new RegExp(positive.source, 'gu');
const correction = /更正|重新|稍后|待会|一会|过会|先别用|先别改/u;
const choices = /或者|或是|还是|二选一|\s+或\s+|(?:[号栋幢座楼层室]|单元)\s*或\s*[\dA-Za-z]/u;
const previousAddress = /^(?:(?:上面|刚才|前面)那(?:个|条)|[这那]个地址)$/u;
const district = /省|市|自治区|区|县|旗|州|盟|镇|乡|街道|园区|开发区|新区/u;
const street = /路|街|道|巷|弄|胡同|村|组|广场|大厦|大楼|中心|小区|花园|公寓|别墅|院|城|园/u;
const house = /(?:\d|[一二三四五六七八九十百千零〇]+)\s*(?:号|栋|幢|座|楼|层|单元|室)|[A-Za-z]\s*(?:座|栋|幢|区|楼)/u;
const houseContinuation = /^\s*(?:\p{Nd}|[一二三四五六七八九十百千零〇号栋幢座楼层室]|单元|[A-Za-z]\s*(?:座|栋|幢|区|楼|单元|室))/u;
const closingWrapper = /^[\s”」』’"'）)]*/u;
const commaHouse = /^[,，]\s*(?:(?:\d+|[一二三四五六七八九十百千零〇]+)\s*(?:号|栋|幢|座|楼|层|单元|室)|[A-Za-z]\s*(?:座|栋|幢|区|楼|单元|室))/u;
function hasHouseContinuation(after: string): boolean {
  const rest = after.replace(closingWrapper, '');
  return houseContinuation.test(rest) || commaHouse.test(rest);
}
const houseLine = /^(?:(?:[\p{Nd}一二三四五六七八九十百千零〇]+|[A-Za-z])(?:号|栋|幢|座|区|楼|层|单元|室))+$/u;

function complete(text: string): boolean {
  return compact(text).length >= 8 && district.test(text) && street.test(text) && house.test(text);
}

function extractAddressSpans(part: string): string[] {
  return part.split(directions).map(value => unquote(value, addressQuotes)).filter(complete);
}

// F33 只接受以省级或地级行政区全称开头的旧址。
const chinaAdminHead = '(?:(?:北京|天津|上海|重庆)市'
  + '|(?:河北|山西|辽宁|吉林|黑龙江|江苏|浙江|安徽|福建|江西|山东|河南|湖北|湖南|广东|海南|四川|贵州|云南|陕西|甘肃|青海|台湾)省'
  + '|内蒙古自治区|广西壮族自治区|西藏自治区|宁夏回族自治区|新疆维吾尔自治区|香港特别行政区|澳门特别行政区'
  + '|(?:石家庄|唐山|秦皇岛|邯郸|邢台|保定|张家口|承德|沧州|廊坊|衡水'
  + '|太原|大同|阳泉|长治|晋城|朔州|晋中|运城|忻州|临汾|吕梁'
  + '|呼和浩特|包头|乌海|赤峰|通辽|鄂尔多斯|呼伦贝尔|巴彦淖尔|乌兰察布'
  + '|沈阳|大连|鞍山|抚顺|本溪|丹东|锦州|营口|阜新|辽阳|盘锦|铁岭|朝阳|葫芦岛'
  + '|长春|吉林|四平|辽源|通化|白山|松原|白城'
  + '|哈尔滨|齐齐哈尔|鸡西|鹤岗|双鸭山|大庆|伊春|佳木斯|七台河|牡丹江|黑河|绥化'
  + '|南京|无锡|徐州|常州|苏州|南通|连云港|淮安|盐城|扬州|镇江|泰州|宿迁'
  + '|杭州|宁波|温州|嘉兴|湖州|绍兴|金华|衢州|舟山|台州|丽水'
  + '|合肥|芜湖|蚌埠|淮南|马鞍山|淮北|铜陵|安庆|黄山|滁州|阜阳|宿州|六安|亳州|池州|宣城'
  + '|福州|厦门|莆田|三明|泉州|漳州|南平|龙岩|宁德'
  + '|南昌|景德镇|萍乡|九江|新余|鹰潭|赣州|吉安|宜春|抚州|上饶'
  + '|济南|青岛|淄博|枣庄|东营|烟台|潍坊|济宁|泰安|威海|日照|临沂|德州|聊城|滨州|菏泽'
  + '|郑州|开封|洛阳|平顶山|安阳|鹤壁|新乡|焦作|濮阳|许昌|漯河|三门峡|南阳|商丘|信阳|周口|驻马店'
  + '|武汉|黄石|十堰|宜昌|襄阳|鄂州|荆门|孝感|荆州|黄冈|咸宁|随州'
  + '|长沙|株洲|湘潭|衡阳|邵阳|岳阳|常德|张家界|益阳|郴州|永州|怀化|娄底'
  + '|广州|韶关|深圳|珠海|汕头|佛山|江门|湛江|茂名|肇庆|惠州|梅州|汕尾|河源|阳江|清远|东莞|中山|潮州|揭阳|云浮'
  + '|南宁|柳州|桂林|梧州|北海|防城港|钦州|贵港|玉林|百色|贺州|河池|来宾|崇左'
  + '|海口|三亚|三沙|儋州'
  + '|成都|自贡|攀枝花|泸州|德阳|绵阳|广元|遂宁|内江|乐山|南充|眉山|宜宾|广安|达州|雅安|巴中|资阳'
  + '|贵阳|六盘水|遵义|安顺|毕节|铜仁'
  + '|昆明|曲靖|玉溪|保山|昭通|丽江|普洱|临沧'
  + '|拉萨|日喀则|昌都|林芝|山南|那曲'
  + '|西安|铜川|宝鸡|咸阳|渭南|延安|汉中|榆林|安康|商洛'
  + '|兰州|嘉峪关|金昌|白银|天水|武威|张掖|平凉|酒泉|庆阳|定西|陇南'
  + '|西宁|海东'
  + '|银川|石嘴山|吴忠|固原|中卫'
  + '|乌鲁木齐|克拉玛依|吐鲁番|哈密)市'
  + '|大兴安岭地区|阿里地区|阿克苏地区|喀什地区|和田地区|塔城地区|阿勒泰地区'
  + '|延边朝鲜族自治州|恩施土家族苗族自治州|湘西土家族苗族自治州|阿坝藏族羌族自治州|甘孜藏族自治州|凉山彝族自治州'
  + '|黔西南布依族苗族自治州|黔东南苗族侗族自治州|黔南布依族苗族自治州|楚雄彝族自治州|红河哈尼族彝族自治州'
  + '|文山壮族苗族自治州|西双版纳傣族自治州|大理白族自治州|德宏傣族景颇族自治州|怒江傈僳族自治州|迪庆藏族自治州'
  + '|临夏回族自治州|甘南藏族自治州|海北藏族自治州|黄南藏族自治州|海南藏族自治州|果洛藏族自治州|玉树藏族自治州'
  + '|海西蒙古族藏族自治州|昌吉回族自治州|博尔塔拉蒙古自治州|巴音郭楞蒙古自治州|克孜勒苏柯尔克孜自治州|伊犁哈萨克自治州'
  + '|兴安盟|锡林郭勒盟|阿拉善盟)';

function parseClause(part: string) {
  if (negative.test(compact(part))) {
    return { spans: [], hasNegation: true, negatedComplete: complete(part), trailingDirection: true, hasPositive: false };
  }
  const spans = extractAddressSpans(part);
  const hasPositive = positive.test(part);
  const trailingDirection = hasPositive && !complete(unquote(part.split(directions).at(-1)!, addressQuotes));
  return { spans, hasNegation: false, negatedComplete: false, trailingDirection, hasPositive };
}

function multipleAddresses(span: string): boolean {
  const first = house.exec(span);
  if (!first) return false;
  return complete(span.slice(first.index + first[0].length).trim());
}

type AddressClause = Clause & ReturnType<typeof parseClause>;
const isAddressClause = (p: AddressClause) => /地址/u.test(p.text) || positive.test(p.text) || complete(p.text)
  || p.spans.length > 0 || (p.hasNegation && /改|换/u.test(p.text));
const isAddressChangeClause = (p: AddressClause) => /(?:改|换).*地址|地址.*(?:改|换)|新地址|旧地址|原地址/u.test(p.text)
  || positive.test(p.text);
const orderLine = /^SO-[A-Z0-9]+\s*[:：]?$/u;

function isExplicitAddressTarget(pieces: AddressClause[], pieceIds: string[][], id: string, anyNegation: boolean): boolean {
  if (pieces.length === 1 && orderLine.test(pieces[0].text)) return true;
  const spanIndex = pieces.findIndex(p => p.spans.length > 0);
  const targetsOrder = (p: AddressClause) => isAddressChangeClause(p) || (anyNegation && isAddressClause(p));
  const firstAddressIndex = spanIndex >= 0 ? spanIndex : pieces.findIndex(targetsOrder);
  return pieces.every((p, i) => {
    if (!pieceIds[i].includes(id)) return true;
    if (i === firstAddressIndex - 1 && pieces[firstAddressIndex].sep === 'newline' && orderLine.test(p.text)) return true;
    if (spanIndex < 0) return targetsOrder(p);
    if (i > spanIndex) return false;
    if (i === spanIndex) return p.text.indexOf(id) < p.text.indexOf(p.spans[0]);
    return isAddressChangeClause(p) || (p.hasNegation && p.negatedComplete);
  });
}

const compactClauses = (parts: AddressClause[]) => compact(parts.map(p => p.text).join(''));

const oldPrefix = /^(?:SO-[A-Z0-9]+)?(?:(?:的)?(?:收货|收件)?地址)?(?:(?:不用|不要用|别用|不再用|不是|废弃|作废)(?:旧地址|原地址)|(?:旧地址|原地址)(?:不用|不要用|别用|不再用|不是|废弃|作废)|不要用|别用|不再用|废弃|作废)[:：]?(.+)$/u;
const oldSuffix = /^(?:SO-[A-Z0-9]+)?(?:(?:的)?(?:旧地址|原地址|收货地址|收件地址))?[:：]?(.+?)(?:不用了?|不要用了?|别用了?|不再用了?|废弃了?|作废了?)$/u;
const adminStart = new RegExp('^' + chinaAdminHead, 'u');
const houseEnd = new RegExp('(?:' + house.source + ')$', 'u');

function isAbandonedOldAddress(oldClause: string): boolean {
  function isCleanOldAddress(raw: string): boolean {
    const target = unquote(raw, addressQuotes);
    return complete(target) && !/把|地址/u.test(target) && !negative.test(target) && !positive.test(target)
      && adminStart.test(target) && houseEnd.test(target);
  }

  const prefix = oldPrefix.exec(oldClause);
  if (prefix && isCleanOldAddress(prefix[1])) return true;
  const suffix = oldSuffix.exec(oldClause);
  return !!suffix && isCleanOldAddress(suffix[1]);
}

// Only a complete rejected address followed by an explicit, punctuated replacement (F33).
function permitsReplacement(parts: AddressClause[], index: number): boolean {
  const replacement = parts[index];
  if (replacement.sep !== 'punct' || replacement.hasNegation || replacement.trailingDirection || !replacement.hasPositive) return false;
  const before = parts.slice(0, index);
  const old = before.findLastIndex(p => p.hasNegation && p.negatedComplete);
  if (old < 0) return false;
  const earlier = before.slice(0, old);
  const context = compactClauses(earlier);
  if (earlier.some(p => p.hasNegation) || negative.test(context) || /[把将勿]|禁止/u.test(context)
    || !isAbandonedOldAddress(compact(before[old].text))) return false;
  const afterOld = parts.slice(old + 1);
  return !afterOld.some(p => p.hasNegation) && !negative.test(compactClauses(afterOld))
    && !parts.slice(index + 1).some(p => p.hasPositive || p.trailingDirection || correction.test(p.text));
}

type RecordedSource = {
  seq: number; explicitOrder: string | null; text: string;
  clauses: AddressClause[];
};

export class AddressSources {
  #legacy?: LegacyAddressSources;
  #messages: RecordedSource[] = [];
  #explicitActive: string | null = null;
  #globalValidFromSeq = 1;
  #validFromSeq = new Map<string, number>();
  #latest = new Map<string, string>();
  #unassigned?: { message: RecordedSource; span: string };

  constructor(version: 'v2' | 'v3' = 'v3') {
    if (version === 'v2') this.#legacy = new LegacyAddressSources();
  }

  require(orderId: unknown): void {
    if (this.#legacy) return this.#legacy.require(orderId);
    if (typeof orderId === 'string') {
      this.#validFromSeq.set(orderId, this.#messages.length + 1);
      this.#latest.delete(orderId);
    }
  }

  record(text: string, orders: Order[], contextOrder?: string): Set<string> {
    if (this.#legacy) return this.#legacy.record(text, orders, contextOrder);
    const changed = new Set<string>();
    const seq = this.#messages.length + 1;
    const message: RecordedSource = { seq, clauses: [], explicitOrder: null, text };
    this.#messages.push(message);
    if (classifyTextAgreement(text) || /^(?:谢谢|感谢|取消)[。！!\s]*$/u.test(text)) return changed;

    const parts = clauses(text, addressQuotes);
    const pieces = (parts ?? [{ text, sep: 'start' as const, offset: 0 }]).map(part => ({
      ...part, ...parseClause(part.text),
    }));
    const explicitIds = [...new Set(text.match(/\bSO-[A-Z0-9]+\b/gu) ?? [])];
    const pieceIds = pieces.map(p => [...new Set(p.text.match(/\bSO-[A-Z0-9]+\b/gu) ?? [])]);
    const id = explicitIds[0];
    const anyNegation = pieces.some(p => p.hasNegation) || negative.test(compactClauses(pieces));
    const hasCorrection = correction.test(text);
    const revokeAll = () => {
      this.#explicitActive = null;
      if (this.#unassigned) this.#unassigned.message.clauses = [];
      this.#unassigned = undefined;
      this.#globalValidFromSeq = seq + 1;
      this.#latest.clear();
      for (const order of new Set([...orders.map(o => o.order_id), ...explicitIds, ...(contextOrder ? [contextOrder] : [])])) {
        this.require(order);
        changed.add(order);
      }
      return changed;
    };

    if (explicitIds.length > 1 || (id && !isExplicitAddressTarget(pieces, pieceIds, id, anyNegation))) {
      if (explicitIds.length === 1 && !pieces.some(p => p.spans.length > 0 || isAddressChangeClause(p))
        && !anyNegation && !hasCorrection) return changed;
      return revokeAll();
    }
    if (id) {
      // A space can separate the withdrawal from the next order just as punctuation can.
      const first = pieceIds.findIndex(ids => ids.includes(id));
      const prefix = pieces[first].text.slice(0, pieces[first].text.indexOf(id));
      if (pieces.slice(0, first).some(p => p.hasNegation || correction.test(p.text))
        || negative.test(compact(prefix)) || correction.test(prefix)) return revokeAll();
    }

    // Keep the full raw address bindable when the next line is just a house suffix.
    for (const [index, part] of pieces.entries()) {
      const span = part.spans.at(-1);
      if (!span || !part.text.endsWith(span)) continue;
      const start = part.offset + part.text.length - span.length;
      for (let i = index + 1; i < pieces.length; i++) {
        const next = pieces[i];
        if (next.sep !== 'newline' || !houseLine.test(compact(next.text))) break;
        part.spans[part.spans.length - 1] = text.slice(start, next.offset + next.text.length);
      }
    }
    const content = pieces.map(p => p.text).join('，');
    const spans = pieces.flatMap(p => p.spans);
    const ambiguous = !parts || choices.test(content) || spans.length > 1 || spans.some(multipleAddresses)
      || /[”」』’]/u.test(content.replace(/“[^”]*”|‘[^’]*’|「[^」]*」|『[^』]*』/gu, ''));
    const last = pieces.findLastIndex(p => p.spans.length > 0);
    const located = spans.length === 1 && locateInText(text, pieces[last].offset, compact(spans[0]))!;
    // 同行续写或括号后拼接的楼座可能已经在 span 内，仍须从闭合符检查。
    const wrapped = located && /^[“「『‘"'（(].+?[”」』’"'）)]/su.exec(located.raw);
    const truncated = located && (hasHouseContinuation(text.slice(located.end))
      || (wrapped && complete(wrapped[0]) && hasHouseContinuation(located.raw.slice(wrapped[0].length))));
    const marker = positive.exec(content);
    // F31: the entire suffix after the first direction must be a single back-reference.
    const pureReference = this.#unassigned && !spans.length && marker
      && previousAddress.test(content.slice(marker.index + marker[0].length).trim());
    const revoked = truncated || hasCorrection
      || (anyNegation && (spans.length !== 1 || !permitsReplacement(pieces, last)))
      || (!pureReference && pieces.slice(Math.max(last, 0)).some(p => p.trailingDirection));
    if (ambiguous || revoked) {
      if (!id) return revokeAll();
      // A withdrawal for one order leaves the source available to other orders.
      if (this.#explicitActive === id) this.#explicitActive = null;
      this.require(id);
      changed.add(id);
      return changed;
    }

    if (!spans.length && !marker && /运费|费用|收费/u.test(content)) return changed;
    if (id) {
      this.#explicitActive = id;
      // Only an explicit order can claim an earlier unassigned address.
      if (this.#unassigned) {
        const { message: old, span } = this.#unassigned;
        if (old.seq >= Math.max(this.#globalValidFromSeq, this.#validFromSeq.get(id) ?? 1)) {
          this.#unassigned = undefined;
          old.explicitOrder = id;
          for (const m of this.#messages) {
            if (m !== old && m.explicitOrder === null) m.clauses = [];
          }
          this.#latest.delete('*');
          this.#latest.set(id, span);
          this.#validFromSeq.set(id, old.seq);
          // Revoke both pending proposals and the sources that could recreate them.
          for (const order of new Set([...orders.map(o => o.order_id), ...(contextOrder ? [contextOrder] : [])])) {
            if (order === id) continue;
            this.require(order);
            changed.add(order);
          }
          changed.add(id);
          if (!spans.length && (!marker || pureReference)) return changed;
        }
      }
    }

    const owner = this.#explicitActive ?? contextOrder ?? null;
    if (spans.length) {
      message.clauses = pieces;
      message.explicitOrder = owner;
      const key = owner ?? '*';
      if (!owner) {
        if (this.#unassigned) this.#unassigned.message.clauses = [];
        this.#unassigned = { message, span: spans[0] };
      }
      if (this.#latest.get(key) !== spans[0]) {
        this.#latest.set(key, spans[0]);
        if (owner) {
          this.#validFromSeq.set(owner, seq);
          changed.add(owner);
        } else {
          this.#globalValidFromSeq = seq;
          for (const order of orders) changed.add(order.order_id);
        }
      }
      return changed;
    }

    if (this.#unassigned && pureReference) return changed;
    if (id ? marker || /地址.*(?:改|换)/u.test(content) : /(?:改|换).*地址|地址.*(?:改|换)/u.test(content)) {
      if (!owner) return revokeAll();
      this.require(owner);
      changed.add(owner);
    }
    return changed;
  }

  bind(value: unknown, orderId?: unknown): { address: string; rule: 'verbatim' | 'whitespace_restored' } | undefined {
    if (this.#legacy) return this.#legacy.bind(value);
    if (typeof value !== 'string' || typeof orderId !== 'string' || !complete(value)
      || choices.test(value) || negative.test(value) || positive.test(value) || /\*{3}|新地址/u.test(value)) return;
    const target = compact(value);
    const minSeq = Math.max(this.#globalValidFromSeq, this.#validFromSeq.get(orderId) ?? 1);
    for (let i = this.#messages.length - 1; i >= 0; i--) {
      const msg = this.#messages[i];
      if (msg.seq < minSeq) break;
      if (msg.explicitOrder !== null && msg.explicitOrder !== orderId) continue;
      for (const part of msg.clauses) {
        for (const span of part.spans) {
          const start = msg.text.indexOf(span, part.offset);
          const match = locateInText(msg.text, start, target, start + span.length);
          if (!match || hasHouseContinuation(msg.text.slice(match.end))) continue;
          const address = match.raw;
          return { address, rule: address === value ? 'verbatim' : 'whitespace_restored' };
        }
      }
    }
  }
}

/** The span of `message` that equals `target` once whitespace is removed, with the customer's own spacing. */
function locateInText(message: string, offset: number, target: string, limit = message.length) {
  const positions: number[] = [];
  let text = '';
  for (let index = offset; index < limit; index++) {
    if (/\s/u.test(message[index])) continue;
    positions.push(index);
    text += message[index];
  }
  const start = text.indexOf(target);
  if (start < 0) return;
  const end = positions[start + target.length - 1] + 1;
  return { raw: message.slice(positions[start], end), end };
}
