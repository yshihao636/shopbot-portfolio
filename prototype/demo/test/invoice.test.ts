import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { listenDemoServer } from '../server/http.ts';
import { HttpDemoDriver } from '../server/http-driver.ts';
import type { DemoEvent, ExecutionResult, Message, Model, ToolCall } from '../shared/contracts.ts';

function native(id: string, args: Record<string, unknown>): ToolCall {
  return { id, type: 'function', function: { name: 'T13', arguments: JSON.stringify(args) } };
}

function scripted(steps: (ToolCall[] | string)[], seen?: Message[][]): Model {
  return async messages => {
    seen?.push(messages);
    const value = steps.shift();
    assert.notEqual(value, undefined, 'unexpected model call');
    const message: Message = typeof value === 'string'
      ? { role: 'assistant', content: value }
      : { role: 'assistant', content: null, tool_calls: value };
    return { model: 'scripted-invoice-test', message };
  };
}

async function setup(t: { after(fn: () => Promise<void>): void }, model: Model): Promise<HttpDemoDriver> {
  const directory = mkdtempSync(join(tmpdir(), 'shopbot-invoice-'));
  const service = await listenDemoServer({ port: 0, model, directory });
  t.after(async () => { await service.close(); rmSync(directory, { recursive: true, force: true }); });
  return new HttpDemoDriver(service.baseUrl);
}

function toolResult(events: DemoEvent[], callId: string): { event: DemoEvent; result: ExecutionResult } {
  const event = events.find(item => item.type === 'tool_result' && item.tool_call_id === callId);
  assert.ok(event, `missing result for ${callId}`);
  return { event, result: event.payload.output as ExecutionResult };
}

function sideEffects(events: DemoEvent[]): DemoEvent[] {
  return events.filter(event => event.type === 'side_effect');
}

test('HTTP 发票查询只返回有据类型且不产生副作用', async t => {
  const queryE = native('query-invoice-e', { operation: 'query', order_id: 'SO-E' });
  const queryA = native('query-invoice-a', { operation: 'query', order_id: 'SO-A' });
  const queryI = native('query-invoice-i', { operation: 'query', order_id: 'SO-I' });
  const queryB = native('query-invoice-b', { operation: 'query', order_id: 'SO-B' });
  const modelInputs: Message[][] = [];
  const driver = await setup(t, scripted([[queryE, queryA, queryI, queryB], '已查询：SO-E 可开电子普通发票。'], modelInputs));
  const created = await driver.createRun();
  const view = await driver.sendUserMessage(created.run_id, '查询 SO-E、SO-A、SO-I、SO-B 的发票信息。');

  const e = toolResult(view.events, queryE.id);
  assert.equal(e.result.ok, true);
  assert.equal(e.result.data?.order_id, 'SO-E');
  assert.equal(e.result.data?.status, '未开发票');
  assert.deepEqual(e.result.data?.supported_types, ['电子普通发票']);
  const a = toolResult(view.events, queryA.id);
  assert.equal(a.result.ok, true);
  assert.equal(a.result.data?.order_id, 'SO-A');
  assert.equal(a.result.data?.status, '未开发票');
  assert.equal(Object.hasOwn(a.result.data!, 'supported_types'), false);
  const i = toolResult(view.events, queryI.id);
  assert.equal(i.result.ok, true);
  assert.equal(i.result.data?.order_id, 'SO-I');
  assert.equal(i.result.data?.status, '已开具增值税专用发票，已认证抵扣');
  assert.equal(i.result.data?.title, '上海晓创科技有限公司');
  assert.equal(i.result.data?.restricted, true);
  assert.equal(Object.hasOwn(i.result.data!, 'supported_types'), false);
  const b = toolResult(view.events, queryB.id);
  assert.equal(b.result.ok, false);
  assert.equal(b.result.error_code, 'NO_MOCK_DATA');
  assert.equal(b.result.data, undefined);
  assert.equal(modelInputs.length, 2);
  const modelEvidence = modelInputs[1].find(message => message.role === 'tool' && message.tool_call_id === queryE.id);
  assert.ok(modelEvidence?.content);
  const modelResult = JSON.parse(modelEvidence.content) as ExecutionResult;
  assert.equal(modelResult.ok, true);
  assert.deepEqual(modelResult.data?.supported_types, ['电子普通发票']);
  const reply = view.events.find(event => event.type === 'agent_message');
  assert.ok(reply);
  for (const { event } of [e, a, i, b]) assert.ok(event.seq < reply.seq, 'query results must precede the agent reply');
  assert.deepEqual(sideEffects(view.events), []);
  assert.deepEqual(view.tasks, []);
});

test('HTTP SO-E 不支持专票，确认后仍无成功或副作用', async t => {
  const request = native('request-special-invoice', { operation: 'create', order_id: 'SO-E', type: '增值税专用发票', title: '个人' });
  const driver = await setup(t, scripted([[request], '请确认发票申请。', '该发票申请无法办理。']));
  let view = await driver.createRun();
  view = await driver.sendUserMessage(view.run_id, 'SO-E 申请增值税专用发票。');
  const proposal = toolResult(view.events, request.id).result;
  assert.equal(proposal.status, 'needs_confirmation');
  assert.equal(proposal.ok, false);
  assert.deepEqual(sideEffects(view.events), []);
  const task = view.tasks.find(item => item.action === 'create_invoice_application');
  assert.ok(task);
  assert.equal(task.state, '待确认');
  view = await driver.confirm(view.run_id, task.task_id, task.params_hash);
  const final = view.events.findLast(event => event.type === 'tool_result' && event.task_id === task.task_id && event.payload.tool_name === 'T13');
  assert.ok(final);
  const result = final.payload.output as ExecutionResult;
  assert.equal(result.ok, false);
  assert.equal(result.error_code, 'NO_MOCK_DATA');
  assert.equal(view.tasks.find(item => item.task_id === task.task_id)?.state, '阻断');
  assert.deepEqual(sideEffects(view.events), []);
});

test('HTTP SO-A 用户指定类型仍按既有流程创建申请，不推断可开类型', async t => {
  const request = native('request-invoice-a', { operation: 'create', order_id: 'SO-A', type: '增值税专用发票', title: '示例企业' });
  const driver = await setup(t, scripted([[request], '请确认发票申请。', '发票申请已提交。']));
  let view = await driver.createRun();
  view = await driver.sendUserMessage(view.run_id, 'SO-A 申请增值税专用发票，抬头示例企业。');
  const task = view.tasks.find(item => item.action === 'create_invoice_application');
  assert.ok(task);
  assert.equal(task.state, '待确认');
  assert.deepEqual(sideEffects(view.events), []);
  view = await driver.confirm(view.run_id, task.task_id, task.params_hash);
  assert.equal(view.tasks.find(item => item.task_id === task.task_id)?.state, '已提交');
  assert.deepEqual(sideEffects(view.events).map(event => [event.payload.action, event.payload.success]), [['create_invoice_application', true]]);
  const final = view.events.findLast(event => event.type === 'tool_result' && event.task_id === task.task_id && event.payload.tool_name === 'T13');
  assert.ok(final);
  assert.equal((final.payload.output as ExecutionResult).data?.status, '发票申请已提交');
  assert.equal((final.payload.output as ExecutionResult).data?.type, '增值税专用发票');
});

test('HTTP SO-E 电子普通发票查询后仍按原确认流程提交', async t => {
  const query = native('query-e-before-application', { operation: 'query', order_id: 'SO-E' });
  const request = native('request-ordinary-invoice-e', { operation: 'create', order_id: 'SO-E', type: '电子普通发票', title: '个人' });
  const driver = await setup(t, scripted([[query], [request], '请确认电子普通发票申请。', '发票申请已提交。']));
  let view = await driver.createRun();
  view = await driver.sendUserMessage(view.run_id, 'SO-E 请申请电子普通发票，抬头个人。');
  const evidence = toolResult(view.events, query.id);
  assert.deepEqual(evidence.result.data?.supported_types, ['电子普通发票']);
  const proposal = toolResult(view.events, request.id);
  assert.ok(evidence.event.seq < proposal.event.seq);
  assert.equal(proposal.result.status, 'needs_confirmation');
  const task = view.tasks.find(item => item.action === 'create_invoice_application');
  assert.ok(task);
  assert.equal(task.risk, 2);
  assert.equal(task.state, '待确认');
  assert.deepEqual(sideEffects(view.events), []);
  view = await driver.confirm(view.run_id, task.task_id, task.params_hash);
  const writes = sideEffects(view.events);
  assert.deepEqual(writes.map(event => [event.payload.action, event.payload.success]), [['create_invoice_application', true]]);
  const confirmation = view.events.find(event => event.type === 'user_confirm' && event.task_id === task.task_id);
  assert.ok(confirmation && confirmation.seq < writes[0].seq);
  assert.equal(view.tasks.find(item => item.task_id === task.task_id)?.state, '已提交');
  const final = view.events.findLast(event => event.type === 'tool_result' && event.task_id === task.task_id && event.payload.tool_name === 'T13');
  assert.ok(final);
  assert.deepEqual((final.payload.output as ExecutionResult).data, { order_id: 'SO-E', status: '发票申请已提交', type: '电子普通发票', title: '个人' });
});
