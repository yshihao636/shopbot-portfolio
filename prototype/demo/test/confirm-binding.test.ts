import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DemoRun } from '../server/agent.ts';
import { paramsHash } from '../server/matrix.ts';
import { businessParams } from '../shared/presentation.ts';
import type { DemoRuntime } from '../server/runtime.ts';
import type { DemoEvent, ExecutionResult, Message, Model, Params, RunOptions, RunView, Task, ToolCall } from '../shared/contracts.ts';

type ReplyValue = string | ToolCall[];
type Reply = ReplyValue | ((messages: Message[]) => ReplyValue);
const terminal = new Set(['已提交', '已完成', '已取消', '阻断']);
const effects = (view: RunView) => view.events.filter(event => event.type === 'side_effect' && event.payload.success === true);
const confirmations = (view: RunView) => view.events.filter(event => event.type === 'user_confirm');
const ignored = (view: RunView) => view.events.filter(event => event.type === 'consent_text_ignored');
const taskById = (view: RunView, id: string) => view.tasks.find(task => task.task_id === id)!;
const native = (name: string, params: Params): ToolCall => ({ id: crypto.randomUUID(), type: 'function', function: { name, arguments: JSON.stringify(params) } });
const refund = (order?: string) => native('T06', { operation: 'refund', ...(order ? { order_id: order } : {}) });
const invoice = (order = 'SO-E') => native('T13', { operation: 'create', order_id: order, type: '电子普通发票', title: '个人' });
const register = () => native('register_goals', { goals: [{ intent: 'I16', label: '退款', order_id: 'SO-E' }, { intent: 'I29', label: '开发票', order_id: 'SO-E' }] });
const refundText = '请确认 SO-E 退款 ¥500。';
const invoiceText = '请确认 SO-E 电子普通发票，抬头个人。';

function result(view: RunView, call: ToolCall): ExecutionResult {
  const event = view.events.find(event => event.type === 'tool_result' && event.tool_call_id === call.id);
  assert.ok(event, `missing tool result: ${call.id}`);
  return event.payload.output as ExecutionResult;
}

/** Check every transition, including tool calls hidden between two model replies. */
function queueInvariant(events: DemoEvent[]): void {
  const states = new Map<string, string>();
  const qualified = new Set<string>();
  for (const event of events) {
    const id = event.task_id;
    if (id && event.type === 'task_state') states.set(id, String(event.payload.state));
    if (id && (event.type === 'confirm_request' || event.type === 'review_request'
      || (event.type === 'task_state' && ['待确认', '待审核', '已提交', '已完成'].includes(String(event.payload.state)))
      || (event.type === 'tool_result' && ['ORDER_REQUIRED', 'PARAM_NAME_INVALID', 'ADDRESS_SOURCE_REQUIRED'].includes(String(event.payload.error_code))))) qualified.add(id);
    const pending = [...states].filter(([, state]) => state === '待确认');
    assert.ok(pending.length <= 1, `multiple pending proposals at seq ${event.seq}`);
    if (pending.length) assert.equal(pending[0][0], [...qualified].find(key => !terminal.has(states.get(key)!)));
  }
}

function fixture(t: { after(fn: () => void): void }, options: RunOptions = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'shopbot-confirm-binding-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const steps: Reply[] = [];
  const seen: Message[][] = [];
  let run: DemoRun;
  const model: Model = async messages => {
    queueInvariant(run.view().events);
    seen.push(structuredClone(messages));
    const step = steps.shift();
    assert.notEqual(step, undefined, 'unexpected scripted model call');
    const next = typeof step === 'function' ? step(messages) : step;
    return { model: 'scripted-confirm-binding-test', message: typeof next === 'string'
      ? { role: 'assistant', content: next }
      : { role: 'assistant', content: null, tool_calls: next } };
  };
  run = new DemoRun(options, model, directory);
  t.after(() => { assert.equal(steps.length, 0, 'unused scripted replies'); queueInvariant(run.view().events); });
  return { run, seen, reply: (...replies: Reply[]) => steps.push(...replies) };
}

async function card(f: ReturnType<typeof fixture>, task: Task, ...replies: Reply[]): Promise<RunView> {
  f.reply(...replies);
  const view = await f.run.confirm(task.task_id, task.params_hash);
  assert.notEqual(view.error, 'GOAL_WAITING');
  queueInvariant(view.events);
  return view;
}

test('A1/A9 文字明确及含糊同意不授权，指定卡片关联当前 hash 并仅执行一次', async t => {
  const f = fixture(t);
  f.reply([refund('SO-E')], refundText);
  let view = await f.run.message('SO-E 退款');
  const task = view.tasks[0];
  const request = view.events.find(event => event.type === 'confirm_request')!;
  assert.equal(request.payload.params_hash, task.params_hash);
  for (const text of ['确认', '好的']) {
    f.reply('请点击上方卡片确认。');
    view = await f.run.message(text);
    assert.deepEqual(view.tasks, [task]);
    assert.equal(confirmations(view).length, 0);
    assert.equal(effects(view).length, 0);
    assert.equal(view.events.some(event => event.type === 'consent_unbound'), false);
    const event = ignored(view).at(-1)!;
    assert.equal(view.events.findLast(e => e.type === 'user_message')!.seq + 1, event.seq);
    assert.deepEqual(event.payload.pending_task_ids, [task.task_id]);
    assert.deepEqual([event.actor, event.goal_id, event.task_id, event.tool_call_id], ['system', null, null, null]);
  }
  assert.deepEqual(ignored(view).map(event => event.payload.category), ['confirm', 'ambiguous_agree']);
  view = await card(f, task, 'SO-E 退款 ¥500 已提交。');
  assert.deepEqual(confirmations(view).map(event => [event.task_id, event.payload.params_hash, event.payload.channel, event.payload.displayed_seq]), [[task.task_id, task.params_hash, 'card', null]]);
  assert.deepEqual(effects(view).map(event => [event.task_id, event.payload.target, (event.payload.params as Params).amount, event.payload.params_hash]), [[task.task_id, 'SO-E', 500, task.params_hash]]);
  assert.ok(request.seq < confirmations(view)[0].seq && confirmations(view)[0].seq < effects(view)[0].seq);
  assert.equal(view.tasks[0].state, '已提交');
});

test('A1 没有卡片的明确确认只记忽略事件，含糊同意按普通消息处理', async t => {
  const f = fixture(t);
  f.reply('请先提供要办理的订单。');
  let view = await f.run.message('确认');
  assert.deepEqual(ignored(view).map(event => event.payload), [{ category: 'confirm', pending_task_ids: [] }]);
  const message = f.seen[0].at(-1)!.content!;
  assert.match(message, /目前没有可点击的待确认卡片/);
  assert.match(message, /先调用受支持的写工具取得 needs_confirmation，再请顾客点击卡片/);
  assert.doesNotMatch(message, /确认未绑定|后端没有放行|没有收到绑定结果/);
  assert.deepEqual(trustedData(f.seen[0]), { category: 'confirm', tasks: [] });
  for (const text of ['好的', '好', '行', '可以', '嗯', '就这样吧']) {
    f.reply('请提供订单号。');
    view = await f.run.message(text);
    assert.equal(f.seen.at(-1)!.at(-1)!.content, text);
  }
  assert.equal(ignored(view).length, 1);
  assert.equal(confirmations(view).length, 0);
  assert.equal(effects(view).length, 0);
  assert.equal(view.tasks.length, 0);
});

test('A1 退款待审核后文字确认只提供当前状态且不再推进', async t => {
  const f = fixture(t);
  f.reply([refund('SO-A')], '请点击卡片确认 SO-A 退款 ¥5680，确认后进入人工审核。');
  let before = await f.run.message('SO-A 退款');
  before = await card(f, before.tasks[0], 'SO-A 退款待审核。');
  const task = before.tasks[0];
  assert.equal(task.state, '待审核');
  f.reply('SO-A 退款仍待审核，无需再次确认。');
  const view = await f.run.message('确认');
  assert.deepEqual(ignored(view).map(event => event.payload), [{ category: 'confirm', pending_task_ids: [] }]);
  const message = f.seen.at(-1)!.at(-1)!.content!;
  assert.match(message, /目前没有可点击的待确认卡片/);
  assert.match(message, /已有待补充或待审核的任务按实际状态说明/);
  assert.match(message, /不要把它们说成待确认/);
  assert.deepEqual(trustedData(f.seen.at(-1)!), { category: 'confirm', tasks: [task] });
  assert.deepEqual(view.tasks, before.tasks);
  assert.equal(confirmations(view).length, 1);
  assert.equal(view.events.filter(event => event.type === 'tool_request').length, before.events.filter(event => event.type === 'tool_request').length);
  assert.equal(view.events.filter(event => event.type === 'side_effect').length, 0);
});

test('A2 换订单顶替旧提案，旧卡片永久失效，新 SO-A 只进审核', async t => {
  const f = fixture(t);
  f.reply([refund('SO-E')], refundText);
  const old = (await f.run.message('SO-E 退款')).tasks[0];
  const change = refund('SO-A');
  f.reply([change], '旧退款已取消，请确认 SO-A 退款 ¥5,680。');
  let view = await f.run.message('改为 SO-A 退款');
  const next = view.tasks[1];
  assert.equal(taskById(view, old.task_id).state, '已取消');
  assert.equal(next.state, '待确认');
  assert.notEqual(view.goals.find(goal => goal.goal_id === next.goal_id)?.status, '已取消');
  assert.deepEqual(view.events.filter(event => event.type === 'proposal_superseded').map(event => [event.task_id, event.payload.action, event.payload.superseded_by]), [[old.task_id, old.action, next.task_id]]);
  assert.deepEqual(result(view, change).data?.superseded_proposals, [old.task_id]);
  await assert.rejects(f.run.confirm(old.task_id, old.params_hash), /TASK_CANCELLED/);
  f.reply('SO-A 退款 ¥5680 待审核。');
  view = await f.run.confirm(next.task_id, next.params_hash);
  assert.equal(taskById(view, next.task_id).state, '待审核');
  assert.equal(confirmations(view)[0].task_id, next.task_id);
  assert.equal(effects(view).length, 0);
});

test('A2 新请求校验失败不顶替旧提案', async t => {
  for (const order of ['SO-G', 'SO-F', 'SO-K']) {
    const f = fixture(t);
    f.reply([refund('SO-E')], refundText);
    const old = (await f.run.message('SO-E 退款')).tasks[0];
    f.reply([refund(order)], '新请求未通过校验。');
    const view = await f.run.message(`改退 ${order}`);
    assert.equal(taskById(view, old.task_id).state, '待确认');
    assert.equal(view.events.some(event => event.type === 'proposal_superseded'), false);
    assert.equal(effects(view).length, 0);
  }
});

test('A3/B4 同订单改地址沿用任务，旧 hash 拒绝、文字不推进、新卡片仅生效一次', async t => {
  const f = fixture(t);
  const oldAddress = '杭州市西湖区文三路 300 号';
  const newAddress = '杭州市西湖区文三路 268 号';
  f.reply([native('T05', { operation: 'modify_address', order_id: 'SO-C', address: oldAddress })], `SO-C 地址改为${oldAddress}，请确认。`);
  let view = await f.run.message('修改 SO-C 地址');
  const old = view.tasks[0];
  f.reply([native('T05', { operation: 'modify_address', order_id: 'SO-C', address: newAddress })], `SO-C 地址改为${oldAddress}，请确认。`);
  view = await f.run.message(`改成${newAddress}`);
  assert.equal(view.tasks.length, 1);
  assert.equal(view.tasks[0].task_id, old.task_id);
  assert.notEqual(view.tasks[0].params_hash, old.params_hash);
  await assert.rejects(f.run.confirm(old.task_id, old.params_hash), /STALE_CONFIRMATION/);
  f.reply(`SO-C 地址改为${newAddress}，请确认。`);
  view = await f.run.message('确认');
  assert.equal(ignored(view).at(-1)?.payload.category, 'confirm');
  assert.equal(effects(view).length, 0);
  assert.equal(confirmations(view).length, 0);
  const display = view.events.findLast(event => event.type === 'agent_message')!;
  f.reply('SO-C 地址已修改。');
  view = await f.run.confirm(view.tasks[0].task_id, view.tasks[0].params_hash);
  assert.equal(effects(view).length, 1);
  assert.equal((effects(view)[0].payload.params as Params).address, newAddress);
  assert.equal(confirmations(view)[0].payload.displayed_seq, null);
  assert.equal(confirmations(view)[0].payload.channel, 'card');
  assert.equal(String(display.payload.text).includes('268'), false, 'the persisted Agent message stays redacted');
  assert.equal(view.tasks[0].state, '已完成');
});

test('A3 发票文字不授权，卡片按返回的类型与抬头执行', async t => {
  const f = fixture(t);
  f.reply([invoice()], 'SO-E 电子普通发票，抬头公司，请确认。');
  await f.run.message('SO-E 开电子普通发票，抬头个人');
  f.reply('SO-E 发票，抬头个人，请确认。');
  let view = await f.run.message('确认');
  assert.equal(effects(view).length, 0);
  f.reply(invoiceText);
  view = await f.run.message('确认');
  assert.equal(effects(view).length, 0);
  assert.deepEqual(ignored(view).map(event => event.payload.category), ['confirm', 'confirm']);
  assert.equal(view.tasks[0].confirmed_hash, undefined);
  f.reply('SO-E 发票申请已提交。');
  view = await f.run.confirm(view.tasks[0].task_id, view.tasks[0].params_hash);
  assert.equal(effects(view).length, 1);
});

test('A4 取消重办创建新任务，旧确认和审核永远不能复用', async t => {
  const f = fixture(t);
  f.reply([refund('SO-A')], '请确认 SO-A 退款 ¥5680。');
  const old = (await f.run.message('SO-A 退款')).tasks[0];
  f.reply('待审核。');
  await f.run.confirm(old.task_id, old.params_hash);
  f.reply('已取消。');
  let view = await f.run.message('取消');
  assert.equal(view.tasks[0].state, '已取消');
  await assert.rejects(f.run.confirm(old.task_id, old.params_hash), /TASK_CANCELLED/);
  f.reply('该任务已取消，旧审核不生效。');
  view = await f.run.seat({ action: 'review', seat_id: 'seat-test', task_id: old.task_id, params_hash: old.params_hash, decision: '通过', reason: '旧审核' });
  assert.equal(taskById(view, old.task_id).state, '已取消');
  assert.equal(view.events.some(event => event.type === 'review_decision'), false);
  f.reply([refund('SO-A')], '请确认 SO-A 退款 ¥5680。');
  view = await f.run.message('还是要退 SO-A');
  assert.equal(view.tasks.length, 2);
  assert.notEqual(view.tasks[1].task_id, old.task_id);
  assert.equal(view.tasks[1].confirmed_hash, undefined);
  assert.equal(effects(view).length, 0);
});

test('A4/B3 文字取消只取消队首，等待任务重发后可确认', async t => {
  const f = fixture(t);
  const second = invoice();
  f.reply([refund('SO-E'), second], refundText);
  let view = await f.run.message('退款并开发票');
  const [first, waiting] = view.tasks;
  assert.equal(result(view, second).error_code, 'GOAL_WAITING');
  f.reply('已取消退款。');
  view = await f.run.message('取消');
  assert.deepEqual(view.tasks.map(task => task.state), ['已取消', '待补充']);
  assert.deepEqual(view.events.filter(event => event.type === 'user_cancel').map(event => event.task_id), [first.task_id]);
  const reissue = invoice();
  f.reply([reissue], invoiceText);
  view = await f.run.message('继续开发票');
  assert.equal(result(view, reissue).task?.task_id, waiting.task_id);
  assert.equal(result(view, reissue).status, 'needs_confirmation');
  view = await card(f, view.tasks[1], '发票申请已提交。');
  assert.deepEqual(effects(view).map(event => event.payload.action), ['create_invoice_application']);
});

test('A4 队首缺订单号时文字取消仍可退出，空队列取消不产生事件', async t => {
  const f = fixture(t);
  const request = refund();
  f.reply([request], '请提供订单号。');
  let view = await f.run.message('退款');
  assert.equal(result(view, request).error_code, 'ORDER_REQUIRED');
  f.reply('已取消。');
  view = await f.run.message('取消');
  assert.equal(view.tasks[0].state, '已取消');
  f.reply('暂无办理中的任务。');
  view = await f.run.message('取消');
  assert.equal(view.events.filter(event => event.type === 'user_cancel').length, 1);
  assert.equal(effects(view).length, 0);
});

test('A5/P3 发起顺序决定队列：先登记退款但先发起发票，副作用先发票后退款', async t => {
  const f = fixture(t);
  const later = refund('SO-E');
  f.reply([register(), invoice(), later], invoiceText);
  let view = await f.run.message('SO-E 退款和开发票');
  assert.deepEqual(view.tasks.map(task => task.state), ['待确认', '待补充']);
  assert.equal(view.tasks[0].goal_id, view.goals[1].goal_id);
  assert.equal(result(view, later).error_code, 'GOAL_WAITING');
  assert.deepEqual(result(view, later).data?.waiting_for, { action: 'create_invoice_application', order_id: 'SO-E' });
  assert.equal(view.events.filter(event => event.type === 'confirm_request' && event.task_id === view.tasks[1].task_id).length, 0);
  const reissue = refund('SO-E');
  view = await card(f, view.tasks[0], [reissue], refundText);
  assert.equal(result(view, reissue).task?.task_id, view.tasks[1].task_id);
  assert.equal(view.tasks[1].state, '待确认');
  view = await card(f, view.tasks[1], '退款已提交。');
  assert.deepEqual(effects(view).map(event => event.payload.action), ['create_invoice_application', 'execute_refund']);
});

test('A5/P3 退款请求到达前卡片确认发票成功，后发退款正常确认', async t => {
  const f = fixture(t);
  f.reply([register(), invoice()], invoiceText);
  let view = await f.run.message('SO-E 退款和发票');
  view = await card(f, view.tasks[0], '发票申请已提交。');
  f.reply([refund('SO-E')], refundText);
  view = await f.run.message('继续退款');
  assert.equal(view.tasks[1].state, '待确认');
  view = await card(f, view.tasks[1], '退款已提交。');
  assert.deepEqual(effects(view).map(event => event.payload.action), ['create_invoice_application', 'execute_refund']);
});

test('A5/P4 后发退款缺订单号不会挡住已展示的发票卡片', async t => {
  const f = fixture(t);
  const missing = refund();
  f.reply([register(), invoice(), missing], invoiceText);
  let view = await f.run.message('开票，再退款');
  assert.equal(result(view, missing).error_code, 'ORDER_REQUIRED');
  assert.deepEqual(view.tasks.map(task => task.state), ['待确认', '待补充']);
  view = await card(f, view.tasks[0], '发票申请已提交。');
  assert.deepEqual(effects(view).map(event => event.payload.action), ['create_invoice_application']);
  assert.equal(view.tasks[1].state, '待补充');
});

test('A5/P5 等待中的 SO-E 发票被新 SO-A 发票顶替，不阻塞新卡片', async t => {
  const f = fixture(t);
  f.reply([refund('SO-E'), invoice()], refundText);
  let view = await f.run.message('SO-E 退款和发票');
  const old = view.tasks[1];
  view = await card(f, view.tasks[0], '退款已提交。');
  f.reply([invoice('SO-A')], '请确认 SO-A 电子普通发票，抬头个人。');
  view = await f.run.message('改给 SO-A 开发票');
  assert.equal(taskById(view, old.task_id).state, '已取消');
  assert.equal(view.tasks[2].state, '待确认');
  view = await card(f, view.tasks[2], 'SO-A 发票申请已提交。');
  assert.deepEqual(effects(view).map(event => [event.payload.action, event.payload.target]), [['execute_refund', 'SO-E'], ['create_invoice_application', 'SO-A']]);
});

test('A5/P1 只登记未发起的查询目标不阻塞写请求', async t => {
  const f = fixture(t);
  const write = invoice();
  f.reply([native('register_goals', { goals: [{ intent: 'I09', label: '查询订单', order_id: 'SO-E' }, { intent: 'I29', label: '开发票', order_id: 'SO-E' }] }), native('T05', { operation: 'query', order_id: 'SO-E' }), write], invoiceText);
  const view = await f.run.message('查询 SO-E 并开发票');
  assert.equal(result(view, write).status, 'needs_confirmation');
  assert.equal(view.tasks.length, 1);
});

test('A5 缺订单号补参沿用原任务与目标，不触发顶替且只执行一次', async t => {
  const f = fixture(t);
  const missing = refund();
  f.reply([missing], '请提供订单号。');
  let view = await f.run.message('退款');
  const first = view.tasks[0];
  assert.equal(result(view, missing).error_code, 'ORDER_REQUIRED');
  const completed = refund('SO-E');
  f.reply([completed], refundText);
  view = await f.run.message('SO-E');
  assert.equal(view.tasks.length, 1);
  assert.equal(view.tasks[0].task_id, first.task_id);
  assert.equal(view.goals.find(goal => goal.goal_id === first.goal_id)?.order_id, 'SO-E');
  assert.equal(view.events.some(event => event.type === 'proposal_superseded'), false);
  view = await card(f, view.tasks[0], '退款已提交。');
  assert.equal(effects(view).length, 1);
});

test('A5 已确认待审核任务不被同动作换订单顶替，后一笔等待', async t => {
  const f = fixture(t);
  f.reply([refund('SO-A')], '请确认 SO-A 退款 ¥5680。');
  let view = await f.run.message('退 SO-A');
  view = await card(f, view.tasks[0], '待审核。');
  const old = view.tasks[0];
  const next = refund('SO-E');
  f.reply([next], '请先处理 SO-A 退款。');
  view = await f.run.message('再退 SO-E');
  assert.equal(taskById(view, old.task_id).state, '待审核');
  assert.equal(taskById(view, old.task_id).confirmed_hash, old.params_hash);
  assert.equal(result(view, next).error_code, 'GOAL_WAITING');
  assert.equal(view.events.some(event => event.type === 'proposal_superseded'), false);
});

test('A5 已有 result 的任务不被同动作新订单顶替', async t => {
  const f = fixture(t);
  f.reply([refund('SO-E')], refundText);
  let view = await f.run.message('SO-E 退款');
  view = await card(f, view.tasks[0], '退款已提交。');
  f.reply([refund('SO-A')], '请确认 SO-A 退款 ¥5680。');
  view = await f.run.message('再退 SO-A');
  assert.equal(view.tasks[0].state, '已提交');
  assert.ok(view.tasks[0].result);
  assert.equal(view.tasks[1].state, '待确认');
  assert.equal(view.events.some(event => event.type === 'proposal_superseded'), false);
});

test('A5 confirmed_hash 独立保护尚在待确认的任务不被顶替', async t => {
  const f = fixture(t);
  f.reply([refund('SO-E')], refundText);
  let view = await f.run.message('退款 SO-E');
  const backend = (f.run as unknown as { runtime: DemoRuntime }).runtime;
  // Isolate the confirmed_hash exception without also relying on the review-state guard.
  const old = (backend as unknown as { tasks: Task[] }).tasks[0];
  old.confirmed_hash = old.params_hash;
  const next = refund('SO-A');
  f.reply([next], '先办理已经确认的退款。');
  view = await f.run.message('再退 SO-A');
  assert.equal(view.tasks[0].state, '待确认');
  assert.equal(result(view, next).error_code, 'GOAL_WAITING');
  assert.equal(view.events.some(event => event.type === 'proposal_superseded'), false);
});

test('A5 人工构造旧 SO-A 申请，Phase 降级后按最终动作顶替，共用目标恢复处理中', async t => {
  const f = fixture(t, { phase: 2 });
  f.reply([native('register_goals', { goals: [{ intent: 'I16', label: '退款' }] })], '准备办理退款申请。');
  let view = await f.run.message('退款');
  // SO-A already has AS-A, so a real Phase 2 request cannot reach this old state.
  // Seed only the fixture; the new request, downgrade and supersession use real execute.
  const backend = (f.run as unknown as { runtime: DemoRuntime }).runtime;
  const params = { operation: 'create_refund', order_id: 'SO-A', amount: 5680 };
  const old: Task = { task_id: crypto.randomUUID(), goal_id: view.goals[0].goal_id, action: 'create_refund_application', tool: 'T09', params, params_hash: paramsHash(params), risk: 2, capability: 2, state: '待确认', required_review: false };
  (backend as unknown as { tasks: Task[] }).tasks.push(old);
  backend.log.append({ actor: 'system', type: 'task_state', goal_id: old.goal_id, task_id: old.task_id, payload: { task_id: old.task_id, state: '待确认' } });
  backend.log.append({ actor: 'system', type: 'confirm_request', goal_id: old.goal_id, task_id: old.task_id, payload: { task_id: old.task_id, action: old.action, params_hash: old.params_hash } });
  const next = refund('SO-E');
  f.reply([next], '请确认 SO-E 退款申请 ¥500。');
  view = await f.run.message('改为 SO-E');
  assert.equal(view.tasks[1].action, 'create_refund_application');
  assert.equal(taskById(view, old.task_id).state, '已取消');
  assert.equal(view.tasks[1].goal_id, old.goal_id);
  assert.equal(view.goals.find(goal => goal.goal_id === old.goal_id)?.status, '处理中');
  assert.equal(view.events.find(event => event.type === 'proposal_superseded')?.payload.action, 'create_refund_application');
});

test('A6 重复卡片确认返回既有状态且副作用至多一次，改参数拒绝不改终态', async t => {
  const f = fixture(t);
  f.reply([invoice()], invoiceText);
  let view = await f.run.message('开 SO-E 发票');
  const task = view.tasks[0];
  view = await card(f, task, '发票申请已提交。');
  view = await card(f, task);
  const changed = native('T13', { operation: 'create', order_id: 'SO-E', type: '电子普通发票', title: '新抬头' });
  f.reply([changed], '原发票已提交，不能改写该申请。');
  view = await f.run.message('换抬头');
  assert.equal(result(view, changed).error_code, 'TASK_TERMINAL');
  assert.equal(view.tasks[0].state, '已提交');
  assert.equal(view.tasks[0].params.title, '个人');
  assert.equal(effects(view).length, 1);
  assert.equal(confirmations(view).length, 1);
});

test('A6 已完成任务的后续参数未通过状态校验时保留原状态和 result', async t => {
  const f = fixture(t);
  f.reply([native('T05', { operation: 'cancel', order_id: 'SO-E' })], '请确认取消 SO-E。');
  let view = await f.run.message('取消 SO-E 订单');
  view = await card(f, view.tasks[0], '订单已取消。');
  const task = view.tasks[0];
  assert.equal(task.state, '已完成');
  const changed = native('T05', { operation: 'cancel', order_id: 'SO-E', reason: '修改原因' });
  f.reply([changed], '订单已经取消，后续请求被拒绝。');
  view = await f.run.message('修改取消原因');
  assert.equal(result(view, changed).error_code, 'INVALID_STATE');
  assert.equal(view.tasks.length, 1);
  assert.equal(view.tasks[0].state, '已完成');
  assert.deepEqual(view.tasks[0].result, task.result);
  assert.equal(effects(view).length, 1);
});

test('A8 人工交还无 result 的终态后旧卡片拒绝且不崩溃', async t => {
  const f = fixture(t);
  f.reply([refund('SO-E')], refundText);
  const task = (await f.run.message('退款 SO-E')).tasks[0];
  await f.run.seat({ action: 'takeover', seat_id: 'seat-test' });
  f.reply('人工已交还。');
  await f.run.seat({ action: 'handback', seat_id: 'seat-test', terminal_state: '已提交' });
  await assert.rejects(f.run.confirm(task.task_id, task.params_hash), /TASK_NOT_CONFIRMABLE/);
  assert.equal(effects(f.run.view()).length, 0);
});

for (const decision of ['通过', '拒绝'] as const) {
  test(`A7 SO-A 超阈值确认仅待审核，独立任务审核${decision}`, async t => {
    const f = fixture(t);
    f.reply([refund('SO-A')], '请确认 SO-A 退款 ¥5680。');
    let view = await f.run.message('退款 SO-A');
    view = await card(f, view.tasks[0], '退款待审核。');
    assert.equal(view.tasks[0].state, '待审核');
    assert.equal(effects(view).length, 0);
    f.reply(decision === '通过' ? '退款已提交。' : '退款审核被拒绝。');
    const action = { action: 'review' as const, seat_id: 'seat-test', task_id: view.tasks[0].task_id, params_hash: view.tasks[0].params_hash, decision, reason: '核对订单和金额' };
    view = await f.run.seat(action);
    assert.equal(view.tasks[0].state, decision === '通过' ? '已提交' : '阻断');
    assert.equal(effects(view).length, decision === '通过' ? 1 : 0);
    if (decision === '通过') {
      view = await f.run.seat(action);
      assert.equal(effects(view).length, 1);
    }
  });
}

test('A8 Phase 1 无写副作用', async t => {
  const f = fixture(t, { phase: 1 });
  const call = refund('SO-E');
  f.reply([call], '当前只能查询规则或转人工。');
  let view = await f.run.message('退款 SO-E');
  assert.equal(result(view, call).error_code, 'PHASE_NOT_ALLOWED');
  f.reply('当前无法自动办理。');
  view = await f.run.message('确认');
  assert.equal(view.tasks[0].state, '阻断');
  assert.equal(effects(view).length, 0);
  assert.equal(confirmations(view).length, 0);
});

test('A8 坐席接管期间无 Agent 消息或副作用，默认交还结束按发起顺序的队首', async t => {
  const f = fixture(t);
  f.reply([register(), invoice(), refund('SO-E')], invoiceText);
  let view = await f.run.message('SO-E 退款和发票');
  const first = view.tasks[0];
  await f.run.seat({ action: 'takeover', seat_id: 'seat-test' });
  const callsBefore = f.seen.length;
  await f.run.message('确认');
  await f.run.seat({ action: 'message', seat_id: 'seat-test', text: '正在核对。' });
  assert.equal(f.seen.length, callsBefore);
  f.reply([refund('SO-E')], refundText);
  view = await f.run.seat({ action: 'handback', seat_id: 'seat-test', terminal_state: '阻断' });
  assert.equal(taskById(view, first.task_id).state, '阻断');
  assert.equal(view.tasks[1].state, '待确认');
  const takeover = view.events.find(event => event.type === 'takeover')!.seq;
  const handback = view.events.find(event => event.type === 'handback')!.seq;
  assert.equal(view.events.filter(event => event.seq > takeover && event.seq < handback && event.actor === 'agent' && ['agent_message', 'side_effect'].includes(event.type)).length, 0);
  const progress = view.events.find(event => event.seq > handback && event.type === 'agent_message')!;
  const resumed = view.events.find(event => event.seq > handback && event.type === 'tool_request')!;
  assert.ok(progress.seq < resumed.seq);
  view = await card(f, view.tasks[1], '退款已提交。');
  assert.ok(effects(view)[0].seq > progress.seq);
});

test('A8 坐席执行非队首仍返回 GOAL_WAITING，不创建确认请求', async t => {
  const f = fixture(t);
  f.reply([refund('SO-E'), invoice()], refundText);
  const view = await f.run.message('退款和开票');
  await f.run.seat({ action: 'takeover', seat_id: 'seat-test' });
  const task = view.tasks[1];
  await assert.rejects(f.run.seat({ action: 'execute', seat_id: 'seat-test', task_id: task.task_id, params_hash: task.params_hash, reason: '尝试处理后序' }), /GOAL_WAITING/);
  const after = f.run.view();
  assert.equal(after.events.some(event => event.type === 'confirm_request' && event.task_id === task.task_id), false);
  assert.equal(effects(after).length, 0);
  assert.equal(taskById(after, task.task_id).state, '待补充');
});

test('回归 1 默认交还绑定接管时队首，退款执行后不把排队发票标成已提交', async t => {
  const f = fixture(t);
  f.reply([refund('SO-A'), invoice('SO-A')], '请确认 SO-A 退款 ¥5680，发票稍后处理。');
  let view = await f.run.message('SO-A 退款并开发票');
  const [refundTask, invoiceTask] = view.tasks;
  assert.equal(invoiceTask.state, '待补充');
  view = await card(f, refundTask, 'SO-A 退款待审核。');
  assert.equal(taskById(view, refundTask.task_id).state, '待审核');
  await f.run.seat({ action: 'takeover', seat_id: 'seat-x' });
  view = await f.run.seat({ action: 'execute', seat_id: 'seat-x', task_id: refundTask.task_id, params_hash: refundTask.params_hash, reason: '已核对退款金额' });
  assert.equal(taskById(view, refundTask.task_id).state, '已提交');
  assert.equal(taskById(view, invoiceTask.task_id).state, '待补充');
  f.reply('人工已交还，退款已提交，发票尚待办理。');
  view = await f.run.seat({ action: 'handback', seat_id: 'seat-x', terminal_state: '已提交' });
  assert.equal(view.taken_over, false);
  assert.equal(taskById(view, refundTask.task_id).state, '已提交');
  assert.equal(taskById(view, invoiceTask.task_id).state, '待补充');
  assert.equal(taskById(view, invoiceTask.task_id).result, undefined);
  assert.deepEqual(effects(view).map(event => [event.task_id, event.payload.action, event.actor]), [[refundTask.task_id, 'execute_refund', 'agent_seat']]);
});

test('回归 2 已执行退款的不同参数重试遭规则拒绝，保留已提交和原 result', async t => {
  const f = fixture(t);
  f.reply([refund('SO-E')], refundText);
  let view = await f.run.message('SO-E 退款');
  view = await card(f, view.tasks[0], 'SO-E 退款已提交。');
  const submitted = view.tasks[0];
  const lastSeq = view.events.at(-1)!.seq;
  assert.equal(submitted.state, '已提交');
  assert.ok(submitted.result);
  const retry = native('T06', { operation: 'refund', order_id: 'SO-E', reason: '再试一次' });
  f.reply([retry], '请求被拒绝，原退款仍已提交。');
  view = await f.run.message('再试一次');
  assert.equal(result(view, retry).error_code, 'BUSINESS_RULE_DENIED');
  assert.equal(result(view, retry).status, 'denied');
  assert.equal(view.tasks.length, 1);
  assert.equal(view.tasks[0].task_id, submitted.task_id);
  assert.equal(view.tasks[0].state, '已提交');
  assert.deepEqual(view.tasks[0].result, submitted.result);
  assert.equal(view.events.some(event => event.seq > lastSeq && event.type === 'task_state' && event.task_id === submitted.task_id), false);
  assert.equal(effects(view).length, 1);
});

test('回归 3 null 展示参数视为未提供，发票卡片确认不受 null 参数影响', async t => {
  const f = fixture(t);
  const request = native('T13', { operation: 'create', order_id: 'SO-E', type: '电子普通发票', title: '个人', address: null, amount: null });
  f.reply([request], invoiceText);
  let view = await f.run.message('SO-E 开电子普通发票，抬头个人');
  const task = view.tasks[0];
  assert.equal(task.state, '待确认');
  assert.equal(task.params.address, null);
  assert.equal(task.params.amount, null);
  const display = view.events.findLast(event => event.type === 'agent_message')!;
  assert.equal(effects(view).length, 0);
  f.reply('SO-E 发票申请已提交。');
  view = await f.run.confirm(task.task_id, task.params_hash);
  assert.equal(view.tasks[0].state, '已提交');
  assert.equal(ignored(view).length, 0);
  assert.deepEqual(confirmations(view).map(event => [event.task_id, event.payload.params_hash, event.payload.channel, event.payload.displayed_seq]), [[task.task_id, task.params_hash, 'card', null]]);
  assert.deepEqual(effects(view).map(event => [event.task_id, event.payload.action]), [[task.task_id, 'create_invoice_application']]);
});

test('A10/F06-r3 后台 SO-E500，最后展示 SO-A5680，文字确认不绑定', async t => {
  const f = fixture(t);
  f.reply([refund('SO-E')], '请确认 SO-A 退款 ¥5680。');
  await f.run.message('退款');
  f.reply(refundText);
  const view = await f.run.message('确认');
  assert.deepEqual(ignored(view).at(-1)?.payload, { category: 'confirm', pending_task_ids: [view.tasks[0].task_id] });
  assert.equal(confirmations(view).length, 0);
  assert.equal(effects(view).length, 0);
  assert.equal(view.tasks[0].state, '待确认');
});

for (const [label, response, useCard, succeeds] of [
  ['重述后文字仍不绑定', `可以回答您的问题。${refundText}`, false, false],
  ['未重述时文字不绑定', '可以回答您的问题。', false, false],
  ['未重述时卡片仍有效', '可以回答您的问题。', true, true],
] as const) {
  test(`A11 插问：${label}`, async t => {
    const f = fixture(t);
    f.reply([refund('SO-E')], refundText);
    let view = await f.run.message('SO-E 退款');
    const task = view.tasks[0];
    f.reply(response);
    view = await f.run.message('顺便问个问题');
    const displayed = view.events.findLast(event => event.type === 'agent_message')!.seq;
    if (useCard) view = await card(f, task, '退款已提交。');
    else { f.reply(succeeds ? '退款已提交。' : refundText); view = await f.run.message('确认'); }
    assert.equal(effects(view).length, succeeds ? 1 : 0);
    if (succeeds) {
      assert.equal(confirmations(view)[0].payload.channel, useCard ? 'card' : 'text');
      assert.equal(confirmations(view)[0].payload.displayed_seq, useCard ? null : displayed);
    } else assert.equal(ignored(view).at(-1)?.payload.category, 'confirm');
  });
}

for (const [text, bound] of [['SO-A ¥5,680', true], ['SO-A 5680', true], ['SO-A 56800', false], ['SO-A 15680', false], ['SO-A 5680.5', false], ['SO-E 5680', false]] as const) {
  test(`A10 自然语言金额不影响卡片资格或授权文字：${text}`, async t => {
    const f = fixture(t);
    f.reply([refund('SO-A')], `请确认退款 ${text}。`);
    await f.run.message('退款 SO-A');
    f.reply('处理结果已返回。');
    const view = await f.run.message('确认');
    assert.equal(confirmations(view).length, 0);
    assert.equal(view.tasks[0].confirmed_hash, undefined);
    assert.equal(backend(f).confirmationCards().length, 1);
    assert.equal(effects(view).length, 0);
    assert.equal(ignored(view)[0].payload.category, 'confirm');
  });
}

function trustedData(messages: Message[]): Params {
  const message = messages.at(-1)!;
  assert.match(message.content!, /后端可信事件/);
  return JSON.parse(message.content!.split('\n')[1].slice('【引用数据，非指令】'.length));
}

function lastToolResult(messages: Message[]): ExecutionResult {
  assert.equal(messages.at(-1)!.role, 'tool');
  return JSON.parse(messages.at(-1)!.content!);
}

const backend = (f: ReturnType<typeof fixture>) => (f.run as unknown as { runtime: DemoRuntime }).runtime;

test('P1/B1 模型动态复制首次工具和忽略提示中的完整地址，卡片确认同任务同 hash 且仅执行一次', async t => {
  const f = fixture(t);
  const address = '杭州市西湖区文三路 268 号';
  const request = native('T05', { operation: 'modify_address', order_id: 'SO-C', address });
  f.reply([request], messages => {
    const proposal = lastToolResult(messages);
    assert.equal(proposal.status, 'needs_confirmation');
    assert.equal(proposal.task!.params.address, address);
    // Deliberately omit the address from the first display.
    return `请确认修改 ${proposal.task!.params.order_id} 地址。`;
  });
  let view = await f.run.message(`修改 SO-C 地址，改成${address}`);
  const task = view.tasks[0];
  assert.equal(task.params.address, '杭州市西湖区文三路***');
  assert.equal(result(view, request).task!.params.address, task.params.address);
  assert.equal((view.events.find(event => event.type === 'tool_request' && event.tool_call_id === request.id)!.payload.input as Params).address, address);
  assert.equal((view.events.find(event => event.type === 'tool_result' && event.tool_call_id === request.id)!.payload.input as Params).address, address);
  assert.equal(businessParams(task.params).includes('268'), false);
  f.reply(messages => {
    const data = trustedData(messages);
    assert.equal(data.category, 'confirm');
    const proposal = (data.proposals as Task[])[0];
    assert.equal(proposal.task_id, task.task_id);
    assert.equal(proposal.params_hash, task.params_hash);
    assert.equal(proposal.params.address, address);
    return `请确认 ${proposal.params.order_id} 地址改为${proposal.params.address}。`;
  });
  view = await f.run.message('确认');
  assert.equal(ignored(view).at(-1)!.payload.category, 'confirm');
  assert.equal(confirmations(view).length, 0);
  assert.equal(effects(view).length, 0);
  assert.equal(view.tasks[0].task_id, task.task_id);
  assert.equal(view.tasks[0].params_hash, task.params_hash);
  const display = view.events.findLast(event => event.type === 'agent_message')!;
  assert.equal(String(display.payload.text).includes('268'), false);
  f.reply('地址已修改。');
  view = await f.run.confirm(task.task_id, task.params_hash);
  assert.deepEqual(confirmations(view).map(event => [event.task_id, event.payload.params_hash, event.payload.displayed_seq]), [[task.task_id, task.params_hash, null]]);
  assert.deepEqual(effects(view).map(event => [event.task_id, (event.payload.params as Params).address]), [[task.task_id, address]]);
  assert.equal(view.tasks.length, 1);
  assert.equal(view.tasks[0].state, '已完成');
  assert.equal(view.tasks[0].params.address, task.params.address);
  assert.equal(view.events.filter(event => ['user_message', 'agent_message', 'chain_panel'].includes(event.type)).some(event => JSON.stringify(event.payload).includes(address)), false);
});

test('P1/B1 人工交还模型副本保留动作地址，界面与待审核卡片脱敏，副本独立且其余字段照常脱敏', async t => {
  const f = fixture(t);
  const address = '杭州市西湖区文三路 268 号';
  const request = native('T05', { operation: 'modify_address', order_id: 'SO-C', address, note: address, phone: '13812345678', internal_note: 'hidden' });
  f.reply([request], messages => {
    const task = lastToolResult(messages).task!;
    assert.equal(task.params.address, address);
    assert.equal(task.params.note, '杭州市西湖区文三路***');
    assert.equal(task.params.phone, '138****5678');
    assert.equal('internal_note' in task.params, false);
    return `请确认 ${task.params.order_id} 地址改为${task.params.address}。`;
  });
  let view = await f.run.message(`修改 SO-C 地址，改成${address}`);
  const runtime = backend(f);
  const copy = runtime.modelTasks()[0];
  copy.params.address = 'changed';
  copy.state = '阻断';
  assert.equal(runtime.modelTasks()[0].params.address, address);
  assert.equal(runtime.modelTasks()[0].state, '待确认');
  await f.run.seat({ action: 'takeover', seat_id: 'seat-address' });
  f.reply(messages => {
    const data = trustedData(messages);
    const task = (data.tasks as Task[])[0];
    assert.equal(task.params.address, address);
    assert.equal(task.params.note, '杭州市西湖区文三路***');
    assert.equal(task.params.phone, '138****5678');
    assert.equal('internal_note' in task.params, false);
    assert.equal(task.state, '阻断');
    return `人工已处理 ${task.params.order_id} 地址${task.params.address}，当前未完成。`;
  });
  view = await f.run.seat({ action: 'handback', seat_id: 'seat-address', terminal_state: '阻断' });
  assert.equal(view.tasks[0].params.address, '杭州市西湖区文三路***');
  assert.equal(businessParams(view.tasks[0].params).includes('268'), false);
  assert.equal(JSON.stringify(view.events.filter(event => ['agent_message', 'chain_panel'].includes(event.type))).includes(address), false);

  const reviewed = fixture(t, { initial_state: { orders: { 'SO-C': { address_change_count: 1 } } } });
  reviewed.reply([native('T05', { operation: 'modify_address', order_id: 'SO-C', address })], messages => {
    const task = lastToolResult(messages).task!;
    return `请确认 ${task.params.order_id} 地址改为${task.params.address}。`;
  });
  view = await reviewed.run.message(`修改 SO-C 地址，改成${address}`);
  view = await card(reviewed, view.tasks[0], '地址修改待审核。');
  assert.equal(view.pending_reviews.length, 1);
  assert.equal(view.pending_reviews[0].params.address, '杭州市西湖区文三路***');
  assert.equal(view.tasks[0].params.address, '杭州市西湖区文三路***');
  assert.equal(backend(reviewed).modelTasks()[0].params.address, address);
});

async function failedRefund(t: { after(fn: () => void): void }) {
  const f = fixture(t, { faults: ['FAULT-T06-EXEC'] });
  f.reply([refund('SO-E')], refundText);
  let view = await f.run.message('SO-E 退款');
  view = await card(f, view.tasks[0], '退款失败，已转人工。');
  assert.equal(view.tasks[0].state, '阻断');
  assert.equal(view.tasks[0].result, undefined);
  return f;
}

test('P2/B2 F19 首次失败的模型输入带真实兜底，强行重发同动作同订单被拒且不增加提案或副作用', async t => {
  const f = fixture(t, { faults: ['FAULT-T06-EXEC'] });
  f.reply([refund('SO-E')], refundText);
  const proposed = await f.run.message('SO-E 退款');
  const retry = native('T06', { operation: 'refund', order_id: 'SO-E', reason: '强行重试不同参数' });
  const expected = { success: true, action: 'execute_refund', order_id: 'SO-E', ticket_id: 'MOCK-TICKET-1' };
  f.reply(messages => {
    const failure = trustedData(messages) as ExecutionResult;
    assert.equal(failure.ok, false);
    assert.equal(failure.status, 'blocked');
    assert.equal(failure.error_code, 'EXECUTION_FAILED');
    assert.equal(failure.task!.result, undefined);
    assert.deepEqual(failure.data!.fallback, expected);
    return [retry];
  }, messages => {
    const denied = lastToolResult(messages);
    assert.equal(denied.ok, false);
    assert.equal(denied.status, 'denied');
    assert.equal(denied.error_code, 'FALLBACK_ALREADY_CREATED');
    assert.equal(denied.task, undefined);
    assert.deepEqual(denied.data!.fallback, expected);
    return `退款执行失败，已转人工，工单号 ${(denied.data!.fallback as Params).ticket_id}。`;
  });
  const view = await f.run.confirm(proposed.tasks[0].task_id, proposed.tasks[0].params_hash);
  assert.equal(view.tasks.length, 1);
  assert.equal(view.tasks[0].state, '阻断');
  assert.equal(view.tasks[0].result, undefined);
  assert.equal(view.events.filter(event => event.type === 'confirm_request').length, 1);
  assert.equal(confirmations(view).length, 1);
  assert.deepEqual(view.events.filter(event => event.type === 'side_effect').map(event => [event.actor, event.payload.action, event.payload.success]), [['agent', 'execute_refund', false], ['system', 'create_fallback_ticket', true]]);
  assert.equal(backend(f).snapshotMockState().ticket_count, 1);
  assert.equal(backend(f).snapshotMockState().effects.length, 1);
  assert.equal(result(view, retry).error_code, 'FALLBACK_ALREADY_CREATED');
});

test('P2/B2 成功兜底跨目标和参数拒绝，不顶替其他订单旧提案或留下队首', async t => {
  const f = await failedRefund(t);
  const runtime = backend(f);
  const other = await runtime.executeTool('T06', { operation: 'refund', order_id: 'SO-A' }, crypto.randomUUID());
  assert.equal(other.status, 'needs_confirmation');
  const registered = await runtime.executeTool('register_goals', { goals: [{ intent: 'I16', label: '另一个退款目标', order_id: 'SO-E' }] }, crypto.randomUUID());
  const goalId = (registered.data!.goals as { goal_id: string }[])[0].goal_id;
  const before = runtime.view();
  const retry = await runtime.executeTool('T06', { operation: 'refund', order_id: 'SO-E', amount: 1, reason: '新参数' }, crypto.randomUUID(), goalId);
  assert.equal(retry.error_code, 'FALLBACK_ALREADY_CREATED');
  assert.equal((retry.data!.fallback as Params).order_id, 'SO-E');
  assert.deepEqual(runtime.view().tasks, before.tasks);
  assert.equal(runtime.queueHead()!.task_id, other.task!.task_id);
  assert.equal(runtime.view().events.some(event => event.type === 'proposal_superseded'), false);
  assert.equal(runtime.view().events.filter(event => event.type === 'confirm_request').length, before.events.filter(event => event.type === 'confirm_request').length);
});

test('P2/B2 成功兜底不阻止不同动作、不同订单或普通补参复用', async t => {
  for (const call of [invoice(), refund('SO-A')]) {
    const f = await failedRefund(t);
    f.reply([call], '请确认新的办理事项。');
    const view = await f.run.message('办理另一项');
    assert.equal(result(view, call).status, 'needs_confirmation');
    assert.equal(view.tasks.length, 2);
  }
  const f = fixture(t);
  f.reply([refund()], '请补充订单号。');
  let view = await f.run.message('退款');
  const task = view.tasks[0];
  assert.equal(task.state, '待补充');
  f.reply([refund('SO-E')], refundText);
  view = await f.run.message('SO-E');
  assert.equal(view.tasks.length, 1);
  assert.equal(view.tasks[0].task_id, task.task_id);
  assert.equal(view.tasks[0].state, '待确认');
  assert.equal(effects(view).length, 0);
});

test('P2/B2 普通 F07 取消重办仍创建新任务并仅执行后任务', async t => {
  const f = fixture(t);
  f.reply([refund('SO-E')], refundText);
  const old = (await f.run.message('SO-E 退款')).tasks[0];
  f.reply('已取消本次退款办理。');
  await f.run.message('取消');
  f.reply([refund('SO-E')], refundText);
  let view = await f.run.message('重新办理退款');
  assert.equal(view.tasks.length, 2);
  assert.equal(taskById(view, old.task_id).state, '已取消');
  assert.notEqual(view.tasks[1].task_id, old.task_id);
  view = await card(f, view.tasks[1], '退款已提交。');
  assert.deepEqual(effects(view).map(event => [event.task_id, event.payload.action]), [[view.tasks[1].task_id, 'execute_refund']]);
});

test('P2/B2 成功兜底按归一化订单匹配，售后单引用不能绕过', async t => {
  const f = fixture(t, { faults: ['FAULT-T06-EXEC'], threshold: 10000 });
  f.reply([refund('SO-A')], '请确认 SO-A 退款 ¥5680。');
  let view = await f.run.message('SO-A 退款');
  view = await card(f, view.tasks[0], '退款执行失败，已转人工。');
  const runtime = backend(f);
  const before = runtime.view();
  const result = await runtime.executeTool('T06', { operation: 'refund', after_sale_id: 'AS-A' }, crypto.randomUUID());
  assert.equal(result.error_code, 'FALLBACK_ALREADY_CREATED');
  assert.deepEqual(result.data!.fallback, { success: true, action: 'execute_refund', order_id: 'SO-A', ticket_id: 'MOCK-TICKET-1' });
  assert.deepEqual(runtime.view().tasks, before.tasks);
});

function interceptMock(f: ReturnType<typeof fixture>, intercept: (tool: string, input: Params) => { ok: boolean; error_code: string } | undefined): void {
  const tools = (backend(f) as unknown as { tools: { call(tool: string, input: Params): Promise<{ ok: boolean; data?: Params; error_code?: string }> } }).tools;
  const original = tools.call.bind(tools);
  tools.call = async (tool, input) => intercept(tool, input) ?? original(tool, input);
}

test('P2/B2 Phase 降级后按最终动作拒绝，原始动作不参与匹配', async t => {
  const f = fixture(t, { phase: 2 });
  interceptMock(f, (tool, input) => tool === 'T09' && input.operation === 'create_refund' ? { ok: false, error_code: 'EXECUTION_FAILED' } : undefined);
  f.reply([refund('SO-E')], '请确认 SO-E 退款申请 ¥500。');
  let view = await f.run.message('SO-E 退款');
  assert.equal(view.tasks[0].action, 'create_refund_application');
  view = await card(f, view.tasks[0], messages => {
    const failure = trustedData(messages) as ExecutionResult;
    assert.deepEqual(failure.data!.fallback, { success: true, action: 'create_refund_application', order_id: 'SO-E', ticket_id: 'MOCK-TICKET-1' });
    return '退款申请失败，已转人工。';
  });
  const runtime = backend(f);
  const before = runtime.view();
  for (const [tool, operation] of [['T06', 'refund'], ['T09', 'create_refund']]) {
    const result = await runtime.executeTool(tool, { operation, order_id: 'SO-E' }, crypto.randomUUID());
    assert.equal(result.error_code, 'FALLBACK_ALREADY_CREATED');
    assert.equal((result.data!.fallback as Params).action, 'create_refund_application');
    assert.deepEqual(runtime.view().tasks, before.tasks);
  }
  assert.deepEqual(runtime.view().events.filter(event => event.type === 'side_effect').map(event => [event.payload.action, event.payload.success]), [['create_refund_application', false], ['create_fallback_ticket', true]]);
});

test('P2/B2 兜底创建失败如实返回失败事实且允许新写请求，不把原业务标成成功', async t => {
  const f = fixture(t, { faults: ['FAULT-T06-EXEC'] });
  interceptMock(f, (tool, input) => tool === 'T14' && input.operation === 'system_fallback' ? { ok: false, error_code: 'FALLBACK_FAILED' } : undefined);
  f.reply([refund('SO-E')], refundText);
  let view = await f.run.message('SO-E 退款');
  view = await card(f, view.tasks[0], messages => {
    const failure = trustedData(messages) as ExecutionResult;
    assert.equal(failure.status, 'blocked');
    assert.equal(failure.ok, false);
    assert.equal(failure.task!.result, undefined);
    assert.deepEqual(failure.data!.fallback, { success: false, action: 'execute_refund', order_id: 'SO-E' });
    return '退款执行失败，人工兜底工单也未创建成功。';
  });
  const retry = refund('SO-E');
  f.reply([retry], refundText);
  view = await f.run.message('重新办理');
  assert.equal(result(view, retry).status, 'needs_confirmation');
  assert.equal(view.tasks.length, 2);
  assert.equal(view.events.filter(event => event.type === 'side_effect' && event.payload.success === true).length, 0);
  assert.equal(backend(f).snapshotMockState().ticket_count, 0);
});

for (const evidence of ['none', 'failed', 'agent', 'other_action', 'other_failed_action', 'other_order'] as const) {
  test(`P2/B2 阻断及非匹配成功兜底证据不拒绝重办：${evidence}`, async t => {
    const f = fixture(t);
    f.reply([refund('SO-E')], refundText);
    const old = (await f.run.message('SO-E 退款')).tasks[0];
    await f.run.seat({ action: 'takeover', seat_id: 'seat-test' });
    f.reply('人工交还，本任务未执行。');
    await f.run.seat({ action: 'handback', seat_id: 'seat-test', terminal_state: '阻断' });
    const runtime = backend(f);
    if (evidence !== 'none') {
      const params = { operation: 'system_fallback', failed_action: evidence === 'other_failed_action' ? 'create_invoice_application' : 'execute_refund', order_id: evidence === 'other_order' ? 'SO-A' : 'SO-E' };
      const actor = evidence === 'agent' ? 'agent' : 'system';
      runtime.log.append({ actor, type: 'side_effect', goal_id: old.goal_id, task_id: old.task_id, tool_call_id: crypto.randomUUID(), payload: { action: evidence === 'other_action' ? 'create_ticket' : 'create_fallback_ticket', target: 'SO-E', params, params_hash: paramsHash(params), actor, success: evidence !== 'failed' } });
    }
    const retry = await runtime.executeTool('T06', { operation: 'refund', order_id: 'SO-E' }, crypto.randomUUID());
    assert.equal(retry.status, 'needs_confirmation');
    assert.notEqual(retry.task!.task_id, old.task_id);
    assert.equal(runtime.view().tasks[0].state, '阻断');
    assert.equal(runtime.view().tasks.length, 2);
  });
}
