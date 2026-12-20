import './style.css';
import type { RunOptions, RunView } from '../shared/contracts.ts';
import { HttpDemoDriver, HttpDemoError } from '../server/http-driver.ts';
import { element, escape } from './dom.ts';
import { renderChat, scenarios } from './chat.ts';
import { ChainPanel } from './chain.ts';
import { acceptPolled, chatSignature as signatureOf } from './status.ts';
import { SeatPanel } from './seat.ts';
import { errorAction, quotaLabel, shouldStartInReplay, startNotice, type Quota } from './quota.ts';
import { LINKS } from './links.ts';
import { REPLAYS, loadReplay, replayFromUrl, step, type Replay, type ReplayId } from './replay.ts';

const staticMode = import.meta.env.MODE === 'portfolio';
if (staticMode) document.body.classList.add('portfolio');
const navigation = staticMode ? [
  { label: '首页', href: '../index.html' }, { label: '原型', href: '../prototype/index.html' },
  { label: '实验 13', href: '../cases/exp13.html' }, { label: 'PRD', href: '../prd.html' },
] : LINKS;
const driver = staticMode ? null : new HttpDemoDriver(location.origin);
let view: RunView | undefined;
let working = false;
let polling = false;
let chatSignature = '';
let replay: { data: Replay; index: number } | undefined;
let quota: Quota | null = null;

element('app').innerHTML = 
  '<header class="topbar"><div class="brand"><span class="bot-mark">S</span><div><h1>ShopBot <span>智能客服演示</span></h1><p>同一会话，看见判断与协作</p></div></div><div class="top-actions"><nav class="top-links" aria-label="作品集">' + navigation.map(link => '<a href="' + escape(link.href) + '" target="_blank" rel="noopener">' + escape(link.label) + '</a>').join('') + '</nav><span id="quota" class="quota" role="status" hidden></span><span id="connection" role="status">连接中</span><button id="replay-open" class="secondary">看回放</button><button id="export" class="secondary" disabled>导出事件 JSONL</button></div></header>' +
  '<section class="configuration" aria-label="运行配置"><label>灰度阶段<select id="phase"><option value="1">Phase 1 · 只读查询</option><option value="2">Phase 2 · 申请创建</option><option value="3">Phase 3 · 低风险执行</option><option value="4" selected>Phase 4 · 受控高风险</option></select></label><label>自动退款阈值（元）<input id="threshold" type="number" min="0" step="0.01" value="500"></label><label>模拟身份<select id="identity"><option value="U1">U1 · 已验证</option><option value="U1-unverified">U1 · 未验证</option></select></label><label>可见上下文<select id="context"><option value="">无上下文</option><option value="P-AIR">商品页 P-AIR</option>' + ['SO-A','SO-B','SO-C','SO-D','SO-E','SO-F','SO-G','SO-H','SO-I','SO-K','SO-L'].map(id => '<option value="' + id + '">选中订单 ' + id + '</option>').join('') + '</select></label><button id="reset" class="secondary">重置会话</button><fieldset class="faults"><legend>故障注入</legend><label><input type="checkbox" id="FAULT-T07" name="FAULT-T07" value="FAULT-T07">物流 T07 超时</label><label><input type="checkbox" id="FAULT-T07-ONCE" name="FAULT-T07-ONCE" value="FAULT-T07-ONCE">物流 T07 单次超时</label><label><input type="checkbox" id="FAULT-T06-EXEC" name="FAULT-T06-EXEC" value="FAULT-T06-EXEC">退款 T06 执行失败</label><label><input type="checkbox" id="FAULT-T09" name="FAULT-T09" value="FAULT-T09">售后 T09 超时</label></fieldset><p class="config-note">配置变更将创建新运行；业务事实来自 mock-v1.1</p></section>' +
  '<section id="replay-bar" class="replay-bar" aria-label="只读回放" hidden><strong>只读回放</strong><label class="sr-only" for="replay-select">回放场景</label><select id="replay-select">' + REPLAYS.map(item => '<option value="' + item.id + '">' + escape(item.title) + '</option>').join('') + '</select><button id="replay-prev" class="secondary">上一步</button><span id="replay-step" role="status"></span><button id="replay-next">下一步</button><span class="replay-note">预先录制的真实模型对话，不调用模型 · ← → 翻页</span><button id="replay-exit" class="secondary">返回实时体验</button></section>' +
  '<div id="error" class="error-banner" role="alert" hidden></div>' +
  '<main class="workspace"><section class="panel chat-panel" aria-labelledby="chat-title"><div class="panel-heading"><div><h2 id="chat-title">用户对话</h2><p id="chat-mode">Agent 在线</p></div><span class="tag">用户端</span></div><div id="messages" class="messages" role="log" aria-label="对话记录"></div><div class="scenarios"><div class="section-label">热门问题 <small>八个演示场景</small></div><div class="scenario-grid">' + scenarios.map(([label], i) => '<button class="scenario" data-scenario="' + i + '" data-lock disabled>' + escape(label) + '</button>').join('') + '</div><p>阶段对比请切换顶部阶段；物流故障请先开启 T07。</p></div><form id="chat-form" class="composer"><label class="sr-only" for="user-input">发送消息</label><textarea id="user-input" rows="2" placeholder="输入订单或售后问题…" required></textarea><div><span>Enter 发送 · Shift + Enter 换行</span><button id="send" data-lock disabled>发送</button></div></form></section>' +
  '<section class="panel chain-panel" aria-labelledby="chain-title"><div class="panel-heading"><div><h2 id="chain-title">判断链路</h2><p>后端事件 · 只读</p></div><span id="event-count" class="tag">0 条事件</span></div><div class="model-info"><div>模型 <strong id="model">等待首次调用</strong></div><div>提示词 <strong id="prompt">system-v3.0</strong></div></div><div id="chain" class="chain-content"><div class="empty">发送一条消息，查看校验与工具调用。</div></div></section>' +
  '<section class="panel seat-panel" aria-labelledby="seat-title"><div class="panel-heading"><div><h2 id="seat-title">坐席工作台</h2><p>审核与完整接管分开处理</p></div><span id="seat-mode" class="tag">Agent 处理中</span></div><div id="seat" class="seat-content"><div class="empty">尚无待处理任务。</div></div></section></main><footer class="page-footer"><span>业务数据来自 mock，没有真实支付<span id="quota-note" hidden> · 每个网络每天 10 轮，北京时间零点刷新；同一网络下的访客共用额度</span></span><span id="run-id">正在创建运行…</span><span>提交 ≠ 到账；自动解决率在本环境不可测</span></footer>';

const chain = new ChainPanel(element('chain'));
const seat = new SeatPanel(element('seat'), action => { if (view) { const id = view.run_id; void mutate(driver => driver.seatAction(id, action)); } });

function showNotice(message: string, reconnect: boolean): void {
  const node = element('error');
  node.hidden = false;
  node.innerHTML = '<span>' + escape(message) + '</span>' + (reconnect ? '<button id="reconnect" class="secondary">重新连接</button>' : '');
}
function showError(error: unknown): void {
  const code = error instanceof HttpDemoError ? error.code : 'HTTP_REQUEST_FAILED';
  const action = errorAction(code);
  if (action.replay) { void openReplay(REPLAYS[0].id, action.message); return; }
  showNotice(action.message, code !== 'SERVER_BUSY');
}
async function refreshQuota(driver: HttpDemoDriver): Promise<void> {
  try { quota = await driver.quota(); }
  catch (error) { if (error instanceof HttpDemoError && error.code === 'NOT_FOUND') quota = null; }
  const label = quotaLabel(quota);
  element('quota').textContent = label;
  element('quota').hidden = !label;
  element('quota-note').hidden = !quota;
  if (replay) render();
}
function render(): void {
  if (replay) { renderReplay(); return; }
  const busy = working || !!view?.busy;
  document.querySelectorAll<HTMLButtonElement | HTMLInputElement | HTMLSelectElement>('.configuration input, .configuration select, #reset, [data-lock]').forEach(node => { node.disabled = busy || !view; });
  element('connection').textContent = busy ? '处理中' : view ? '服务已连接' : '未连接';
  if (!view) return;
  const signature = signatureOf(view, busy);
  if (chatSignature !== signature) { renderChat(element('messages'), view, busy); chatSignature = signature; }
  chain.render(view);
  seat.render(view, busy);
  element('seat-mode').textContent = view.taken_over ? '完整接管' : view.pending_reviews.length ? '只审核' : 'Agent 处理中';
  if (view.taken_over) element('messages').querySelectorAll<HTMLButtonElement>('[data-action="confirm"]').forEach(button => { button.disabled = true; });
  element('chat-mode').textContent = view.taken_over ? '人工完整接管 · Agent 已暂停' : 'Agent 在线 · 可信执行入口';
  element('run-id').textContent = '运行 ' + view.run_id.slice(0, 8);
  element('run-id').title = view.run_id;
  element('model').textContent = view.model || '等待首次调用';
  element('event-count').textContent = view.events.length + ' 条事件';
  element<HTMLButtonElement>('export').disabled = false;
}
function renderReplay(): void {
  element('prompt').textContent = 'system-v2.10';
  const { data, index } = replay!;
  const frame = data.frames[index];
  view = frame.view;
  const signature = signatureOf(view, view.busy) + ':' + index;
  if (chatSignature !== signature) { renderChat(element('messages'), view, view.busy); chatSignature = signature; }
  chain.render(view);
  seat.render(view, true);
  document.querySelectorAll<HTMLButtonElement | HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>('.configuration input, .configuration select, #reset, [data-lock], #messages button, #user-input, #export').forEach(node => { node.disabled = true; });
  element('connection').textContent = '回放中';
  element('seat-mode').textContent = view.taken_over ? '完整接管' : view.pending_reviews.length ? '只审核' : 'Agent 处理中';
  element('chat-mode').textContent = '只读回放 · ' + data.title;
  element('run-id').textContent = '回放来源 实验 12 · ' + data.source.model;
  element('run-id').title = data.source.batch + ' / ' + data.source.run;
  element('model').textContent = view.model || data.source.model;
  element('event-count').textContent = view.events.length + ' 条事件';
  element('replay-step').textContent = '第 ' + (index + 1) + ' / ' + data.frames.length + ' 步：' + frame.label;
  element<HTMLButtonElement>('replay-prev').disabled = index === 0;
  element<HTMLButtonElement>('replay-next').disabled = index === data.frames.length - 1;
  const exhausted = shouldStartInReplay(quota);
  element<HTMLButtonElement>('replay-exit').disabled = exhausted;
  element('replay-exit').title = exhausted ? '今日实时体验已用完，明天零点恢复' : '';
}
async function openReplay(id: ReplayId, notice?: string): Promise<void> {
  const select = element<HTMLSelectElement>('replay-select');
  select.disabled = true;
  try {
    const data = await loadReplay(id);
    replay = { data, index: 0 };
    chain.reset(); chatSignature = '';
    element('replay-bar').hidden = false;
    if (notice) showNotice(notice, false); else element('error').hidden = true;
    element<HTMLSelectElement>('replay-select').value = id;
    render();
  } catch (error) {
    if (replay) select.value = replay.data.replay_id;
    if (staticMode) {
      if (!replay) element('connection').textContent = '回放加载失败';
      showNotice('未能加载录制文件，请刷新页面或切换场景。', false);
    } else showError(error);
  } finally { select.disabled = false; }
}
function moveReplay(delta: -1 | 1): void {
  if (!replay) return;
  const index = step(replay.index, delta, replay.data.frames.length);
  if (index === replay.index) return;
  if (index < replay.index) chain.reset();
  replay.index = index;
  render();
}
function exitReplay(): void {
  if (staticMode) return;
  element('prompt').textContent = 'system-v3.0';
  replay = undefined; view = undefined; chatSignature = '';
  chain.reset();
  element('replay-bar').hidden = true;
  history.replaceState(null, '', location.pathname);
  void reset();
}
function options(): RunOptions {
  const context = element<HTMLSelectElement>('context').value;
  return { phase: Number(element<HTMLSelectElement>('phase').value) as RunOptions['phase'], threshold: Number(element<HTMLInputElement>('threshold').value), identity: element<HTMLSelectElement>('identity').value as RunOptions['identity'], faults: Array.from(document.querySelectorAll<HTMLInputElement>('.faults input:checked'), input => input.value) as RunOptions['faults'], ...(context ? { context: context === 'P-AIR' ? { sku: context } : { order_id: context } } : {}) };
}
async function mutate(operation: (driver: HttpDemoDriver) => Promise<RunView>, clearMessage = false): Promise<void> {
  if (!driver || replay || working || view?.busy) return;
  working = true; element('error').hidden = true; render();
  try { view = await operation(driver); if (clearMessage) element<HTMLTextAreaElement>('user-input').value = ''; }
  catch (error) { showError(error); if (view) { try { view = await driver.run(view.run_id); } catch { /* Keep last known evidence visible. */ } } }
  finally { working = false; render(); void refreshQuota(driver); }
}
async function reset(): Promise<void> {
  const threshold = element<HTMLInputElement>('threshold');
  if (!threshold.reportValidity()) return;
  await mutate(async driver => { const next = await driver.createRun(options()); view = next; chatSignature = ''; return next; }, true);
}
async function send(text: string): Promise<void> {
  if (!view || !text.trim()) return;
  const id = view.run_id;
  await mutate(driver => driver.sendUserMessage(id, text.trim()), true);
}
element('chat-form').addEventListener('submit', event => { event.preventDefault(); void send(element<HTMLTextAreaElement>('user-input').value); });
element('user-input').addEventListener('keydown', event => { if (event instanceof KeyboardEvent && event.key === 'Enter' && !event.shiftKey && !event.isComposing) { event.preventDefault(); element<HTMLFormElement>('chat-form').requestSubmit(); } });
document.querySelector('.configuration')!.addEventListener('change', () => { void reset(); });
element('reset').addEventListener('click', () => { void reset(); });
element('export').addEventListener('click', async () => {
  if (!driver || !view) return;
  const id = view.run_id;
  try {
    const events = await driver.events(id);
    const url = URL.createObjectURL(new Blob([events.map(event => JSON.stringify(event)).join('\n') + (events.length ? '\n' : '')], { type: 'application/x-ndjson;charset=utf-8' }));
    const anchor = document.createElement('a'); anchor.href = url; anchor.download = 'shopbot-' + id + '.jsonl'; anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch (error) { showError(error); }
});
element('app').addEventListener('click', event => {
  const button = (event.target as HTMLElement).closest<HTMLButtonElement>('button');
  if (!button || button.disabled) return;
  if (button.id === 'replay-open') { void openReplay(replay?.data.replay_id as ReplayId ?? REPLAYS[0].id); return; }
  if (button.id === 'replay-prev') { moveReplay(-1); return; }
  if (button.id === 'replay-next') { moveReplay(1); return; }
  if (button.id === 'replay-exit') { exitReplay(); return; }
  if (replay) return;
  if (button.id === 'reconnect') { if (view) void mutate(driver => driver.run(view!.run_id)); else void reset(); }
  if (button.dataset.scenario !== undefined) void send(scenarios[Number(button.dataset.scenario)][1]);
  if (view && (button.dataset.action === 'confirm' || button.dataset.action === 'cancel')) {
    const id = view.run_id; const { task, hash, action } = button.dataset;
    if (task && hash) void mutate(driver => action === 'confirm' ? driver.confirm(id, task, hash) : driver.cancel(id, task, hash));
  }
});
if (driver) setInterval(async () => {
  if (replay || !view || polling || document.hidden) return;
  polling = true; const id = view.run_id;
  try {
    const next = await driver.run(id);
    if (view && acceptPolled(view, next, id)) {
      const changed = next.events.length !== view.events.length || next.busy !== view.busy || next.taken_over !== view.taken_over || next.error !== view.error || next.model !== view.model;
      view = next;
      if (changed) render();
    }
  }
  catch (error) { showError(error); }
  finally { polling = false; }
}, 700);
element('replay-select').addEventListener('change', event => { void openReplay((event.target as HTMLSelectElement).value as ReplayId); });
document.addEventListener('keydown', event => {
  if (!replay || event.altKey || event.ctrlKey || event.metaKey) return;
  const target = event.target as HTMLElement;
  if (target.closest('textarea, input, select')) return;
  if (event.key === 'ArrowLeft') { event.preventDefault(); moveReplay(-1); }
  if (event.key === 'ArrowRight') { event.preventDefault(); moveReplay(1); }
});
const initialReplay = replayFromUrl(location.search);
if (!driver) {
  element('connection').textContent = '正在读取回放';
  element('run-id').textContent = '实验 12 录制';
  element('chat-mode').textContent = '只读回放';
  element('replay-bar').hidden = false;
} else await refreshQuota(driver);
if (initialReplay) void openReplay(initialReplay);
else if (shouldStartInReplay(quota, staticMode)) void openReplay(REPLAYS[0].id, staticMode ? undefined : startNotice(quota!));
else void reset();
