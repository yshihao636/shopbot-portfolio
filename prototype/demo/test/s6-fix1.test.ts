import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { DemoRun, PROMPT_VERSION } from '../server/agent.ts';
import { classifyConsent, classifyTextAgreement } from '../server/consent.ts';
import { EventLog, validateEvent } from '../server/events.ts';
import { listenDemoServer } from '../server/http.ts';
import { HttpDemoDriver } from '../server/http-driver.ts';
import { createMockState, MockTools, MOCK_VERSION, MOCK_DATA_PATH, QUEUE_DATA, type MockResult } from '../server/mock-data.ts';
import { DemoRuntime } from '../server/runtime.ts';
import type { DemoEvent, ExecutionResult, Message, Model, Params, RunOptions, Task } from '../shared/contracts.ts';
import type { EventInput } from '../shared/events.ts';
import { eventText } from '../shared/presentation.ts';

function directory(t: { after(fn: () => void): void }): string {
  const path = mkdtempSync(join(tmpdir(), 'shopbot-s6-fix1-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}
function runtime(t: { after(fn: () => void): void }, options: RunOptions = {}): DemoRuntime {
  return new DemoRuntime(options, directory(t));
}
const native = (name: string, input: Params) => ({ id: crypto.randomUUID(), type: 'function' as const, function: { name, arguments: JSON.stringify(input) } });
const backend = (run: DemoRun) => (run as unknown as { runtime: DemoRuntime }).runtime;
const mockTools = (run: DemoRuntime) => (run as unknown as { tools: MockTools }).tools;

test('C1 确认词、含糊词与取消的规范化保留 pendingCount 保护，否定及业务长句不命中', () => {
  for (const text of ['确认', '确定', '确认办理', '确认退款', '同意办理', ' 确 认，。!? ']) {
    assert.equal(classifyTextAgreement(text), 'confirm');
    assert.equal(classifyConsent(text, 0), null);
    assert.equal(classifyConsent(text, 2), null);
  }
  for (const text of ['好的', '好', '行', '可以', '嗯', '就这样吧', ' 好 的！ ']) assert.equal(classifyTextAgreement(text), 'ambiguous_agree');
  for (const text of ['不确认', '没确认', '别确认', '不要了', '确认退款金额是多少', '可以查询订单吗', '取消']) assert.equal(classifyTextAgreement(text), null);
  assert.equal(classifyConsent('取消', 1), 'cancel');
  assert.equal(classifyConsent('取消', 0), null);
});

test('C1 全部 18 个需要确认的矩阵动作，明确及含糊同意均不绑定，缺事实仍拒绝', async t => {
  const matrix = JSON.parse(readFileSync(new URL('../config/action-matrix.json', import.meta.url), 'utf8'));
  const inputs: Record<string, Params> = {
    create_refund_application: { operation: 'create_refund', order_id: 'SO-E' },
    create_reissue_application: { operation: 'create_reissue', order_id: 'SO-E' },
    create_exchange_application: { operation: 'create_exchange', order_id: 'SO-E' },
    create_repair_application: { operation: 'create_repair', order_id: 'SO-E' },
    create_ticket: { operation: 'create_ticket', order_id: 'SO-H', kind: '物流调查' },
    create_invoice_application: { operation: 'create', order_id: 'SO-E', type: '电子普通发票', title: '个人' },
    create_privacy_request: { operation: 'create_privacy_request', kind: '导出数据' },
    cancel_unpaid_order: { operation: 'cancel', order_id: 'SO-F' },
    write_return_tracking: { operation: 'write_return_tracking', order_id: 'SO-A', tracking_no: '123' },
    modify_delivery_time: { operation: 'modify_delivery_time', order_id: 'SO-C' },
    modify_after_sale: { operation: 'modify_after_sale', order_id: 'SO-A' },
    modify_invoice: { operation: 'modify', order_id: 'SO-A' },
    modify_account: { operation: 'modify_account', field: 'nickname', value: '新昵称' },
    execute_refund: { operation: 'refund', order_id: 'SO-E' },
    cancel_paid_unshipped_order: { operation: 'cancel', order_id: 'SO-E' },
    modify_unshipped_address: { operation: 'modify_address', order_id: 'SO-C', address: '杭州市西湖区文三路 268 号' },
    price_protect_payout: { operation: 'price_protect', order_id: 'SO-B' },
    issue_compensation_coupon: { operation: 'issue_compensation_coupon', order_id: 'SO-E', amount: 10 },
  };
  const rows = matrix.rows.filter((row: { requires_confirmation: boolean }) => row.requires_confirmation);
  assert.equal(rows.length, 18);
  assert.deepEqual(rows.map((row: { action_id: string }) => row.action_id).sort(), Object.keys(inputs).sort());
  for (const row of rows) {
    await t.test(row.action_id, async () => {
      let calls = 0;
      const run = new DemoRun({}, async () => ({ model: 'offline-card-test', message: ++calls === 1
        ? { role: 'assistant', content: null, tool_calls: [native(row.tool, inputs[row.action_id])] }
        : { role: 'assistant', content: '请按卡片所列内容处理。' } }), directory(t));
      const proposal = await run.message(row.action_id === 'modify_unshipped_address' ? `SO-C 新地址：${inputs[row.action_id].address}` : '办理该操作');
      assert.equal(proposal.tasks[0].action, row.action_id);
      assert.equal(proposal.tasks[0].state, '待确认');
      for (const text of ['确认', '好的']) {
        const view = await run.message(text);
        assert.deepEqual(view.tasks, proposal.tasks);
        assert.equal(view.events.some(event => ['user_confirm', 'side_effect', 'consent_unbound'].includes(event.type)), false);
      }
      assert.deepEqual(run.view().events.filter(event => event.type === 'consent_text_ignored').map(event => event.payload), [
        { category: 'confirm', pending_task_ids: [proposal.tasks[0].task_id] },
        { category: 'ambiguous_agree', pending_task_ids: [proposal.tasks[0].task_id] },
      ]);
      await run.confirm(proposal.tasks[0].task_id, proposal.tasks[0].params_hash);
      assert.equal(run.view().events.filter(event => event.type === 'user_confirm').length, 1);
      const unsupported = ['create_reissue_application', 'create_exchange_application', 'create_repair_application', 'write_return_tracking', 'modify_delivery_time', 'modify_after_sale', 'modify_invoice', 'modify_account', 'issue_compensation_coupon'].includes(row.action_id);
      if (unsupported) {
        assert.equal(run.view().tasks[0].state, '阻断');
        assert.equal(run.view().events.some(event => event.type === 'side_effect'), false);
      }
    });
  }
});

test('C1 零张、多张与无展示证据的卡片按确定性规则处理文字且不选择任务', async t => {
  const run = new DemoRun({}, async () => ({ model: 'offline', message: { role: 'assistant', content: '等待处理。' } }), directory(t));
  const rt = backend(run);
  const first = (await rt.executeTool('T06', { operation: 'refund', order_id: 'SO-E' }, 'first')).task!;
  const second = (await rt.executeTool('T13', { operation: 'create', order_id: 'SO-E' }, 'second')).task!;
  const internal = rt as unknown as { tasks: Task[] };
  internal.tasks[1].state = '待确认';
  // Missing current confirm_request is not a card, regardless of task state.
  assert.deepEqual(rt.confirmationCards().map(task => task.task_id), [first.task_id]);
  rt.log.append({ actor: 'system', type: 'confirm_request', goal_id: second.goal_id, task_id: second.task_id, payload: { task_id: second.task_id, action: second.action, params_hash: second.params_hash } });
  assert.equal(rt.confirmationCards().length, 2);
  const before = run.view().tasks;
  await run.message('确认');
  const view = await run.message('行');
  assert.deepEqual(view.tasks, before);
  assert.deepEqual(view.events.filter(event => event.type === 'consent_text_ignored').map(event => event.payload.pending_task_ids), [[first.task_id, second.task_id], [first.task_id, second.task_id]]);
  assert.equal(view.events.some(event => event.type === 'user_confirm'), false);
  internal.tasks[0].params_hash = 'changed';
  internal.tasks[1].params_hash = 'changed';
  assert.equal(rt.confirmationCards().length, 0);
});

test('C2/C5 审核标记与原因同源，提案不入队，确认仅入审核且相同哈希只入队一次', async t => {
  for (const [orderId, needsReview, reasons] of [['SO-A', true, ['refund_amount_gt_threshold']], ['SO-E', false, []]] as const) {
    const run = runtime(t);
    const result = await run.executeTool('T06', { operation: 'refund', order_id: orderId }, 'proposal');
    assert.equal(result.task!.required_review, needsReview);
    assert.deepEqual(result.review_reasons, reasons);
    assert.equal(result.data?.queue, undefined);
    assert.equal(run.view().events.some(event => event.type === 'queue_enter'), false);
    const task = result.task!;
    const confirmed = await run.confirm(task.task_id, task.params_hash);
    if (needsReview) {
      assert.equal(confirmed.status, 'pending_review');
      assert.deepEqual(confirmed.review_reasons, reasons);
      assert.deepEqual(confirmed.data, { queue: '审核', ...QUEUE_DATA.审核 });
      await run.confirm(task.task_id, task.params_hash);
      const events = run.view().events;
      const queue = events.filter(event => event.type === 'queue_enter');
      assert.equal(queue.length, 1);
      assert.deepEqual(queue[0].payload, { queue: '审核', ...QUEUE_DATA.审核, reason: reasons.join(',') });
      assert.ok(events.find(event => event.type === 'review_request')!.seq < queue[0].seq);
      assert.equal(events.some(event => event.type === 'side_effect'), false);
    } else assert.equal(confirmed.status, 'ok');
  }
});

test('C3 只读首轮成功即停、原样重试后成功，只输出一个逻辑结果并透传最终 retryable', async t => {
  for (const failures of [0, 1, 2]) {
    const run = runtime(t);
    const seen: [string, Params][] = [];
    const tools = mockTools(run);
    t.mock.method(tools, 'call', async (tool: string, input: Params): Promise<MockResult> => {
      seen.push([tool, structuredClone(input)]);
      return seen.length <= failures ? { ok: false, error_code: 'TOOL_TIMEOUT', retryable: true } : { ok: true, data: { status: '已查询' }, retryable: true };
    });
    const result = await run.executeTool('T07', { operation: 'contact', order_id: 'SO-D' }, 'logical-call');
    assert.equal(result.ok, true);
    assert.equal(result.attempts, failures + 1);
    assert.equal(result.retryable, true);
    assert.deepEqual(seen, Array.from({ length: failures + 1 }, () => ['T07', { operation: 'contact', order_id: 'SO-D' }]));
    const events = run.view().events;
    assert.equal(events.filter(event => event.type === 'tool_request').length, 1);
    assert.equal(events.filter(event => event.type === 'tool_result').length, 1);
    const retries = events.filter(event => event.type === 'tool_retry');
    assert.deepEqual(retries.map(event => event.payload), Array.from({ length: failures }, (_, index) => ({ tool: 'T07', attempt: index + 2, error_code: 'TOOL_TIMEOUT' })));
    for (const retry of retries) {
      assert.equal(retry.tool_call_id, 'logical-call');
      assert.equal(retry.goal_id, events.find(event => event.type === 'tool_request')!.goal_id);
      assert.equal(retry.task_id, null);
    }
  }
});

test('C3 持续只读临时故障最多三次，确定性失败及校验前拒绝不重试', async t => {
  const run = runtime(t, { faults: ['FAULT-T09'] });
  const failure = await run.executeTool('T09', { operation: 'query', order_id: 'SO-L' }, 'persistent');
  assert.equal(failure.attempts, 3);
  assert.equal(failure.retryable, true);
  assert.equal(failure.error_code, 'TOOL_TIMEOUT');
  assert.deepEqual(run.view().events.filter(event => event.type === 'tool_retry').map(event => event.payload.attempt), [2, 3]);
  assert.equal(run.view().events.filter(event => event.type === 'tool_result').length, 1);
  const deterministic = runtime(t);
  const missing = await deterministic.executeTool('T13', { order_id: 'SO-B' }, 'missing');
  assert.equal(missing.error_code, 'NO_MOCK_DATA');
  assert.equal(missing.attempts, 1);
  assert.equal(Object.hasOwn(missing, 'retryable'), false);
  const denied = await deterministic.executeTool('T07', { order_id: 'SO-G' }, 'not-owned');
  assert.equal(denied.error_code, 'OWNERSHIP_DENIED');
  assert.equal(Object.hasOwn(denied, 'attempts'), false);
  assert.equal(deterministic.view().events.some(event => event.type === 'tool_retry'), false);
});

test('C3 即使写调用返回 retryable true 也不重试，前置检查及 system 兜底保持各调用一次', async t => {
  const run = runtime(t);
  const tools = mockTools(run);
  const original = tools.call.bind(tools);
  const calls: string[] = [];
  t.mock.method(tools, 'call', async (tool: string, input: Params) => {
    calls.push(tool);
    return tool === 'T06' ? { ok: false, error_code: 'EXECUTION_FAILED', retryable: true } : original(tool, input);
  });
  const proposal = await run.executeTool('T06', { operation: 'refund', order_id: 'SO-E' }, 'write');
  const task = proposal.task!;
  const failed = await run.confirm(task.task_id, task.params_hash);
  assert.equal(failed.status, 'blocked');
  assert.equal(Object.hasOwn(failed, 'attempts'), false);
  assert.equal(Object.hasOwn(failed, 'retryable'), false);
  assert.equal(calls.filter(tool => tool === 'T06').length, 1);
  assert.equal(calls.filter(tool => tool === 'T14').length, 1);
  assert.equal(run.view().events.some(event => event.type === 'tool_retry'), false);
  assert.deepEqual(run.view().events.filter(event => event.type === 'side_effect').map(event => [event.payload.action, event.payload.success]), [['execute_refund', false], ['create_fallback_ticket', true]]);
});

test('C5 mock 身份和完整继承文档可读取，三个队列结果与事件使用相同数字', async t => {
  assert.equal(MOCK_VERSION, 'mock-v1.1');
  assert.equal(MOCK_DATA_PATH, 'docs/eval/mock数据-v1.1.md');
  const old = readFileSync(new URL('../../../docs/eval/mock数据.md', import.meta.url), 'utf8');
  const current = readFileSync(new URL(`../../../${MOCK_DATA_PATH}`, import.meta.url), 'utf8');
  assert.ok(current.endsWith(old));
  assert.match(current, /FAULT-T07-ONCE/);
  assert.deepEqual(QUEUE_DATA, { 普通: { position: 3, eta_minutes: 5 }, 'R5 专岗': { position: 1, eta_minutes: 2 }, 审核: { position: 2, eta_minutes: 10 } });
  for (const [tool, input, queue] of [['T17', { operation: 'route' }, '普通'], ['T05', { operation: 'modify_address', order_id: 'SO-D', address: '杭州市西湖区文三路 268 号' }, 'R5 专岗']] as const) {
    const run = runtime(t);
    const result = await run.executeTool(tool, input, 'queue');
    const entered = run.view().events.find(event => event.type === 'queue_enter')!;
    assert.equal(entered.payload.queue, queue);
    assert.equal(result.data!.queue, queue);
    for (const key of ['position', 'eta_minutes'] as const) assert.equal(result.data![key], entered.payload[key]);
    assert.equal(result.status, queue === '普通' ? 'ok' : 'queued');
    assert.equal(result.ok, queue === '普通');
    if (queue === '普通') assert.deepEqual(result.data, { queue, ...QUEUE_DATA[queue], status: 'queued', online: true });
    assert.equal(run.view().events.some(event => event.type === 'side_effect'), false);
  }
});

test('C3 单次故障按运行隔离，非法请求不消耗首次，contact 也超时且后续缺事实不伪造成功', async () => {
  const first = createMockState('U1', ['FAULT-T07-ONCE']);
  const second = createMockState('U1', ['FAULT-T07-ONCE']);
  const tools = new MockTools(first);
  assert.equal((await tools.call('T07', { order_id: 'SO-G' })).error_code, 'FORBIDDEN');
  assert.equal((await tools.call('T07', { operation: 'invalid', order_id: 'SO-D' })).error_code, 'UNSUPPORTED_OPERATION');
  assert.equal(first.t07_once_count, 0);
  const start = performance.now();
  const failures = await Promise.all([tools.call('T07', { operation: 'contact', order_id: 'SO-D' }), new MockTools(second).call('T07', { order_id: 'SO-D' })]);
  assert.ok(performance.now() - start >= 4900);
  for (const result of failures) assert.deepEqual(result, { ok: false, error_code: 'TOOL_TIMEOUT', message: 'T07 物流查询超时', retryable: true });
  assert.equal(first.t07_once_count, 1);
  assert.equal(second.t07_once_count, 1);
  assert.equal(createMockState('U1', ['FAULT-T07-ONCE']).t07_once_count, 0);
  assert.equal((await tools.call('T07', { operation: 'contact', order_id: 'SO-D' })).ok, true);
  assert.equal((await tools.call('T07', { operation: 'contact', order_id: 'SO-H' })).error_code, 'NO_MOCK_DATA');
  assert.deepEqual(first.effects, []);
  assert.deepEqual(second.effects, []);
});

test('C3 持续 T07 优先于单次故障，三次真实超时后停止', async t => {
  const run = runtime(t, { faults: ['FAULT-T07', 'FAULT-T07-ONCE'] });
  const start = performance.now();
  const result = await run.executeTool('T07', { order_id: 'SO-D' }, 'persistent-logistics');
  assert.ok(performance.now() - start >= 14900);
  assert.equal(result.error_code, 'TOOL_TIMEOUT');
  assert.equal(result.attempts, 3);
  assert.equal(result.retryable, true);
  assert.equal(result.data, undefined);
  assert.deepEqual(run.view().events.filter(event => event.type === 'tool_retry').map(event => event.payload.attempt), [2, 3]);
  assert.equal(run.view().events.filter(event => event.type === 'tool_result').length, 1);
  assert.deepEqual(run.snapshotMockState().effects, []);
});

test('C1 HTTP 转人工回答好/行保持可执行，有无无关写卡片分别按规则记录', async t => {
  for (const withCard of [false, true]) for (const text of ['好', '行']) {
    let calls = 0;
    let received: Message[] = [];
    const model: Model = async messages => {
      calls++;
      let message: Message;
      if (withCard && calls === 1) message = { role: 'assistant', content: null, tool_calls: [native('T06', { operation: 'refund', order_id: 'SO-E' })] };
      else if (calls === (withCard ? 2 : 1)) message = { role: 'assistant', content: '要转人工吗？' };
      else if (calls === (withCard ? 3 : 2)) {
        received = structuredClone(messages);
        message = { role: 'assistant', content: null, tool_calls: [native('T17', { operation: 'route' })] };
      } else message = { role: 'assistant', content: '已进入人工队列，前面 3 位，预计约 5 分钟。' };
      return { model: 'offline-route-test', message };
    };
    const service = await listenDemoServer({ port: 0, model, directory: directory(t) });
    try {
      const driver = new HttpDemoDriver(service.baseUrl);
      let view = await driver.createRun();
      view = await driver.sendUserMessage(view.run_id, withCard ? '退 SO-E' : '咨询人工');
      const before = view.tasks;
      view = await driver.sendUserMessage(view.run_id, text);
      assert.deepEqual(view.tasks, before);
      assert.equal(view.events.filter(event => event.type === 'consent_text_ignored').length, withCard ? 1 : 0);
      assert.equal(view.events.some(event => event.type === 'user_confirm'), false);
      assert.equal(view.events.some(event => event.type === 'queue_enter' && event.payload.queue === '普通'), true);
      assert.equal(view.events.some(event => event.type === 'side_effect'), false);
      assert.ok(received.some(message => message.role === 'user' && message.content === text));
      if (withCard) assert.match(received.at(-1)!.content!, /如果顾客是在回答你的其他问题（例如是否转人工、核对订单或地址），按普通消息处理/);
      else assert.equal(received.at(-1)!.content, text);
    } finally { await service.close(); }
  }
});

test('C1 HTTP 核对订单地址的文字照常传递，无卡片时含糊同意不记事件，接管期间不引导', async t => {
  const seen: Message[][] = [];
  const service = await listenDemoServer({ port: 0, directory: directory(t), model: async messages => {
    seen.push(structuredClone(messages));
    return { model: 'offline-question-test', message: { role: 'assistant', content: '请核对订单或地址。' } };
  } });
  try {
    const driver = new HttpDemoDriver(service.baseUrl);
    let view = await driver.createRun();
    for (const text of ['SO-C', '杭州市西湖区文三路 268 号', '对', '好']) {
      view = await driver.sendUserMessage(view.run_id, text);
      assert.equal(seen.at(-1)!.at(-1)!.content, text);
      assert.equal(view.events.some(event => event.type === 'consent_text_ignored'), false);
    }
    await driver.seatAction(view.run_id, { action: 'takeover', seat_id: 'seat-test' });
    view = await driver.sendUserMessage(view.run_id, '确认');
    assert.equal(seen.length, 4);
    assert.equal(view.events.some(event => event.type === 'consent_text_ignored'), false);
    assert.equal(view.events.findLast(event => event.type === 'user_message')!.payload.text, '确认');
  } finally { await service.close(); }
});

test('C3 HTTP 首次等待、重试之间和最终模型回复期间 busy 连续为真，新故障白名单可用', { timeout: 15000 }, async t => {
  const retryStarted = Promise.withResolvers<void>();
  const releaseRetry = Promise.withResolvers<void>();
  const finalModel = Promise.withResolvers<void>();
  const releaseModel = Promise.withResolvers<void>();
  const original = MockTools.prototype.call;
  let toolCalls = 0;
  t.mock.method(MockTools.prototype, 'call', async function(this: MockTools, tool: string, input: Params) {
    if (tool === 'T07' && ++toolCalls === 2) { retryStarted.resolve(); await releaseRetry.promise; }
    return original.call(this, tool, input);
  });
  let modelCalls = 0;
  const service = await listenDemoServer({ port: 0, directory: directory(t), model: async messages => {
    if (++modelCalls === 1) return { model: 'offline-busy-test', message: { role: 'assistant', content: null, tool_calls: [native('T07', { operation: 'contact', order_id: 'SO-D' })] } };
    const result = JSON.parse(messages.at(-1)!.content!) as ExecutionResult;
    assert.equal(result.ok, true);
    assert.equal(result.attempts, 2);
    assert.equal(Object.hasOwn(result, 'retryable'), false);
    finalModel.resolve();
    await releaseModel.promise;
    return { model: 'offline-busy-test', message: { role: 'assistant', content: '查询完成。' } };
  } });
  try {
    const driver = new HttpDemoDriver(service.baseUrl);
    const unknown = await fetch(`${service.baseUrl}/api/runs`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ faults: ['FAULT-UNKNOWN'] }) });
    assert.equal(unknown.status, 400);
    assert.deepEqual(await unknown.json(), { error: 'INVALID_RUN_OPTIONS' });
    const view = await driver.createRun({ faults: ['FAULT-T07-ONCE'] });
    const pending = driver.sendUserMessage(view.run_id, '查 SO-D 配送联系方式');
    await delay(50);
    const initial = await driver.run(view.run_id);
    assert.equal(initial.busy, true);
    assert.equal(initial.events.some(event => event.type === 'tool_retry'), false);
    await retryStarted.promise;
    const between = await driver.run(view.run_id);
    assert.equal(between.busy, true);
    assert.equal(between.events.filter(event => event.type === 'tool_retry').length, 1);
    releaseRetry.resolve();
    await finalModel.promise;
    assert.equal((await driver.run(view.run_id)).busy, true);
    releaseModel.resolve();
    const completed = await pending;
    assert.equal(completed.busy, false);
    assert.equal(completed.error, null);
    assert.equal(completed.events.filter(event => event.type === 'tool_request').length, 1);
    assert.equal(completed.events.filter(event => event.type === 'tool_result').length, 1);
  } finally { releaseRetry.resolve(); releaseModel.resolve(); await service.close(); }
});

test('C3/C4 重试最终失败提示使用实际次数，多个 tool 结果保持邻接，仅最后结果交给模型', async t => {
  let calls = 0;
  let received: Message[] = [];
  const toolCalls = [native('T09', { order_id: 'SO-L' }), native('T05', { order_id: 'SO-E' })];
  const run = new DemoRun({ faults: ['FAULT-T09'] }, async messages => {
    if (++calls === 1) return { model: 'offline', message: { role: 'assistant', content: null, tool_calls: toolCalls } };
    received = structuredClone(messages);
    return { model: 'offline', message: { role: 'assistant', content: '暂时无法查询售后进度，可以转人工处理。' } };
  }, directory(t));
  const view = await run.message('查售后和订单');
  const index = received.findIndex(message => message.tool_calls?.length === 2);
  assert.equal(received[index + 1].tool_call_id, toolCalls[0].id);
  assert.equal(received[index + 2].tool_call_id, toolCalls[1].id);
  assert.match(received[index + 3].content!, /已自动重试 2 次，仍未能取得查询结果/);
  assert.match(received[index + 3].content!, /不要展示错误码或系统内部原因/);
  assert.equal(JSON.parse(received[index + 1].content!).attempts, 3);
  assert.equal(received.filter(message => message.tool_call_id === toolCalls[0].id).length, 1);
  assert.equal(calls, 2);
  assert.equal(view.busy, false);
  assert.equal(PROMPT_VERSION, 'system-v2.10');
  assert.match(received[0].content!, /确认后进入人工审核，审核通过后再退款/);
  assert.match(received[0].content!, /只按本次工具结果提供的队列、position 和 eta_minutes 说明等待情况/);
  assert.match(received[0].content!, /position 表示排在顾客前面等待的人数，直接说“前面 N 位”，N 原样取 position/);
  assert.match(received[0].content!, /不要说“排在第 N 位”/);
  assert.match(received[0].content!, /不要将 position 减 1/);
  assert.match(received[0].content!, /eta_minutes 表示预计等待分钟数，原样取值并使用“预计约 N 分钟”/);
  assert.match(received[0].content!, /首次说明和顾客追问人数或时间时都遵守上述口径/);
  assert.match(received[0].content!, /没有新的工具结果时，沿用该队列最近一次工具结果中的人数和分钟数/);
  assert.match(received[0].content!, /这些数字是固定 mock 值，不随时间减少/);
  assert.match(received[0].content!, /不自行倒计时或推算队列进度/);
  assert.match(received[0].content!, /不要承诺具体接入或审核完成时间/);
  assert.match(received[0].content!, /没有数据时说“暂无预计时间”/);
});

test('新事件严格校验 actor、关联、枚举、序号与数字，拒绝不落盘且 seq 连续', t => {
  const log = new EventLog('s6-events', 's6-events', directory(t));
  const ignored: EventInput = { actor: 'system', type: 'consent_text_ignored', payload: { category: 'confirm', pending_task_ids: [] } };
  const retry: EventInput = { actor: 'system', type: 'tool_retry', goal_id: 'goal-1', tool_call_id: 'call-1', payload: { tool: 'T07', attempt: 2, error_code: 'TOOL_TIMEOUT' } };
  const queue: EventInput = { actor: 'system', type: 'queue_enter', payload: { queue: '普通', reason: '用户请求', position: 0, eta_minutes: 0 } };
  for (const event of [ignored, retry, queue]) validateEvent(log.append(event));
  validateEvent(log.append({ ...ignored, payload: { category: 'ambiguous_agree', pending_task_ids: ['first', 'second'] } }));
  validateEvent(log.append({ ...retry, payload: { ...retry.payload, attempt: 3 } }));
  validateEvent(log.append({ ...queue, payload: { ...queue.payload, eta_minutes: 0.5 } }));
  const invalid: EventInput[] = [
    { ...ignored, actor: 'agent' },
    ...['goal_id', 'task_id', 'tool_call_id'].map(key => ({ ...ignored, [key]: 'not-null' })),
    ...['unknown', '', 1].map(category => ({ ...ignored, payload: { ...ignored.payload, category } })),
    ...['task-1', [null], [''], [' '], [1], ['first', 'first']].map(pending_task_ids => ({ ...ignored, payload: { ...ignored.payload, pending_task_ids } })),
    { ...retry, actor: 'user' }, { ...retry, goal_id: null }, { ...retry, tool_call_id: null }, { ...retry, task_id: 'not-null' },
    ...[0, 1, 4, 2.5, '2', NaN, Infinity].map(attempt => ({ ...retry, payload: { ...retry.payload, attempt } })),
    { ...retry, payload: { ...retry.payload, tool: '' } }, { ...retry, payload: { ...retry.payload, error_code: '' } },
    { ...queue, actor: 'agent' },
    ...[-1, 0.5, '3', NaN, Infinity, Number.MAX_SAFE_INTEGER + 1].map(position => ({ ...queue, payload: { ...queue.payload, position } })),
    ...[-1, '5', NaN, Infinity].map(eta_minutes => ({ ...queue, payload: { ...queue.payload, eta_minutes } })),
  ];
  for (const event of invalid) {
    const before = log.events;
    const disk = readFileSync(log.path, 'utf8');
    assert.throws(() => log.append(event), /EVENT_(?:INVALID_FIELD|REQUIRED_FIELDS)/);
    assert.deepEqual(log.events, before);
    assert.equal(readFileSync(log.path, 'utf8'), disk);
  }
  const last = log.append(ignored);
  assert.equal(last.seq, 7);
  assert.deepEqual(log.events.map(event => event.seq), [1, 2, 3, 4, 5, 6, 7]);
  assert.match(eventText(last), /文字同意不会确认操作/);
  assert.match(eventText(log.events[1]), /第 2 次尝试/);
});

test('pending_task_ids 保留 opaque UUID，真实私有值仍拒绝，快照计数不进入公开视图', t => {
  const log = new EventLog('s6-opaque', 's6-opaque', directory(t));
  const opaque = '12345678-1234-4123-8123-123456789012';
  const input: EventInput = { actor: 'system', type: 'consent_text_ignored', payload: { category: 'confirm', pending_task_ids: [opaque] } };
  assert.deepEqual(log.append(input).payload.pending_task_ids, [opaque]);
  for (const value of ['13812345678', '13600002222', '6225880012345678', 'zhangxiao@example.com', '杭州市西湖区文三路 268 号', '13812345-6780-4123-8123-123456789012']) {
    assert.throws(() => log.append({ ...input, payload: { ...input.payload, pending_task_ids: [value] } }), /pending_task_ids/);
    assert.throws(() => validateEvent({ ...log.events[0], payload: { ...input.payload, pending_task_ids: [value] } }), /pending_task_ids/);
  }
  const run = runtime(t, { faults: ['FAULT-T07-ONCE'] });
  const snapshot = run.snapshotMockState();
  snapshot.t07_once_count = 99;
  assert.equal(run.snapshotMockState().t07_once_count, 0);
  assert.equal(JSON.stringify(run.view()).includes('t07_once_count'), false);
});

test('C5 读取兼容旧队列事件，数字出现则严格校验，新 writer 缺数字拒绝且不落盘', t => {
  const log = new EventLog('s6-legacy-queue', 's6-legacy-queue', directory(t));
  const input: EventInput = { actor: 'system', type: 'queue_enter', payload: { queue: '普通', reason: '用户请求', position: 3, eta_minutes: 5 } };
  const event = log.append(input);
  for (const missing of [['position'], ['eta_minutes'], ['position', 'eta_minutes']]) {
    const legacy = structuredClone(event);
    for (const field of missing) delete legacy.payload[field];
    assert.doesNotThrow(() => validateEvent(legacy));
    assert.throws(() => log.append({ ...input, payload: legacy.payload }), /EVENT_REQUIRED_FIELDS:queue_enter/);
  }
  for (const [field, values] of [
    ['position', [null, undefined, '3', -1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]],
    ['eta_minutes', [null, undefined, '5', -1, NaN, Infinity]],
  ] as const) {
    for (const value of values) {
      assert.throws(() => validateEvent({ ...event, payload: { ...event.payload, [field]: value } }), /EVENT_(?:REQUIRED_FIELDS|INVALID_FIELD):queue_enter/);
    }
  }
  assert.equal(log.events.length, 1);
  assert.deepEqual(EventLog.read(log.path), [event]);
  assert.equal(log.append(input).seq, 2);
});
