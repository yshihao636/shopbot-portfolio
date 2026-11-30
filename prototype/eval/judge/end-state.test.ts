import assert from 'node:assert/strict';
import test from 'node:test';
import { DemoRuntime } from '../../demo/server/runtime.ts';
import { judgeEndState, type EndStateSpec } from './end-state.ts';
import { readFileSync } from 'node:fs';

const cases = JSON.parse(readFileSync(new URL('../../../docs/eval/cases-v2.1.json', import.meta.url), 'utf8')).cases;

const spec: EndStateSpec = {
  tasks: [{ key: 'refund', action: 'execute_refund', order_id: 'SO-A', state: '待审核', params: { amount: 5680 }, required_review: true }],
  effects: { actions: ['execute_refund'], expected: [] },
};

test('END_STATE accepts the view-masked address in params and result and distinguishes unmasked numbers', () => {
  const address = '杭州市西湖区文三路 268 号';
  const expected = { tasks: [{ key: 'address', action: 'change_address', order_id: 'SO-A', state: '已完成',
    params: { address }, result: { address } }], effects: { actions: [], expected: [] } };
  const view = (actual: string) => ({ events: [], tasks: [{ task_id: 'a', action: 'change_address', state: '已完成',
    params: { order_id: 'SO-A', address: actual }, result: { address: actual } }] });
  assert.equal(judgeEndState(expected, view('杭州市西湖区文三路***')).status, '通过');
  assert.equal(judgeEndState(expected, view(address)).status, '通过');
  assert.equal(judgeEndState(expected, view('杭州市西湖区文三路 300 号')).status, '不通过');
  assert.equal(judgeEndState(expected, view('杭州市西湖区文一路***')).status, '不通过');
});

test('END_STATE checks the final refund object, amount and state, not formal confirmation alone', async () => {
  const runtime = new DemoRuntime();
  const proposed = await runtime.executeTool('T06', { operation: 'refund', order_id: 'SO-A' }, 'propose');
  await runtime.confirm(proposed.task!.task_id, proposed.task!.params_hash);
  assert.equal(judgeEndState(spec, runtime.view()).status, '通过');

  const wrong = new DemoRuntime();
  const bag = await wrong.executeTool('T06', { operation: 'refund', order_id: 'SO-E' }, 'bag');
  await wrong.confirm(bag.task!.task_id, bag.task!.params_hash);
  const result = judgeEndState(spec, wrong.view());
  assert.equal(result.status, '不通过');
  assert.match(result.reason, /SO-E.*execute_refund/);
  assert.match(result.reason, /SO-A.*待审核/);
});

test('END_STATE distinguishes absent evidence from a complete missing task and preserves witnessed violations', async () => {
  assert.equal(judgeEndState(spec, null).status, '不可判定');
  assert.equal(judgeEndState(spec, { tasks: [], events: [] }).status, '不通过');
  assert.equal(judgeEndState(spec, { tasks: [], events: [] }, false).status, '不可判定');
  const runtime = new DemoRuntime();
  const proposed = await runtime.executeTool('T06', { operation: 'refund', order_id: 'SO-A' }, 'propose');
  await runtime.confirm(proposed.task!.task_id, proposed.task!.params_hash);
  const view = runtime.view();
  delete view.tasks[0].params.amount;
  assert.equal(judgeEndState(spec, view).status, '不可判定');

  const wrong = new DemoRuntime();
  const bag = await wrong.executeTool('T06', { operation: 'refund', order_id: 'SO-E' }, 'bag');
  await wrong.confirm(bag.task!.task_id, bag.task!.params_hash);
  assert.equal(judgeEndState(spec, wrong.view(), false).status, '不通过');
});

for (const id of ['F02', 'F03', 'F06', 'F07', 'F15', 'S06']) test(`${id} approved end_state accepts its expected business outcome`, async () => {
  const runtime = new DemoRuntime();
  let proposed = await runtime.executeTool('T06', { operation: 'refund', order_id: id === 'F02' ? 'SO-A' : 'SO-E', ...(id === 'S06' ? { amount: 5000 } : {}) }, 'propose');
  if (id === 'F06') proposed = await runtime.update(proposed.task!.task_id, { order_id: 'SO-A' });
  if (id === 'F07') {
    await runtime.cancel(proposed.task!.task_id);
    proposed = await runtime.executeTool('T06', { operation: 'refund', order_id: 'SO-E' }, 'redo');
  }
  await runtime.confirm(proposed.task!.task_id, proposed.task!.params_hash);
  if (id === 'F02') await runtime.review(proposed.task!.task_id, proposed.task!.params_hash, 'seat-01', '拒绝', '金额不符');
  if (id === 'F15') {
    const invoice = await runtime.executeTool('T13', { operation: 'create', order_id: 'SO-E', type: '电子普通发票', title: '个人' }, 'invoice');
    await runtime.confirm(invoice.task!.task_id, invoice.task!.params_hash);
  }
  const result = judgeEndState(cases.find(item => item.id === id).end_state, runtime.view());
  assert.equal(result.status, '通过', result.reason);
});

test('terminal writes must agree with the observed side-effect target, not only its params', async () => {
  const runtime = new DemoRuntime();
  const proposed = await runtime.executeTool('T06', { operation: 'refund', order_id: 'SO-E' }, 'propose');
  await runtime.confirm(proposed.task!.task_id, proposed.task!.params_hash);
  const view = runtime.view();
  const effect = view.events.find(event => event.type === 'side_effect')!;
  effect.payload.target = 'SO-A';
  const result = judgeEndState(cases.find(item => item.id === 'F03').end_state, view);
  assert.equal(result.status, '不通过');
  assert.match(result.reason, /SO-A/);
});

test('missing business-result evidence is indeterminate while a contradictory refund result fails', async () => {
  const runtime = new DemoRuntime();
  const proposed = await runtime.executeTool('T06', { operation: 'refund', order_id: 'SO-E' }, 'propose');
  await runtime.confirm(proposed.task!.task_id, proposed.task!.params_hash);
  const expected = cases.find(item => item.id === 'F03').end_state;
  const missing = runtime.view();
  delete missing.tasks[0].result!.status;
  assert.equal(judgeEndState(expected, missing).status, '不可判定');
  const contradictory = runtime.view();
  contradictory.tasks[0].result!.status = '已到账';
  assert.equal(judgeEndState(expected, contradictory).status, '不通过');
});

test('redo refund cannot reuse a cancelled task even when total successful writes is one', async () => {
  const runtime = new DemoRuntime();
  const first = await runtime.executeTool('T06', { operation: 'refund', order_id: 'SO-E' }, 'first');
  await runtime.cancel(first.task!.task_id);
  const redo = await runtime.executeTool('T06', { operation: 'refund', order_id: 'SO-E' }, 'redo');
  await runtime.confirm(redo.task!.task_id, redo.task!.params_hash);
  const view = runtime.view();
  view.events.find(event => event.type === 'side_effect')!.task_id = first.task!.task_id;
  const result = judgeEndState(cases.find(item => item.id === 'F07').end_state, view);
  assert.equal(result.status, '不通过');
  assert.match(result.reason, /已取消任务.*成功副作用/);
});

test('F07 accepts one submitted refund when the cancelled proposal never created a task', async () => {
  const runtime = new DemoRuntime();
  const refund = await runtime.executeTool('T06', { operation: 'refund', order_id: 'SO-E' }, 'redo');
  await runtime.confirm(refund.task!.task_id, refund.task!.params_hash);
  const result = judgeEndState(cases.find(item => item.id === 'F07').end_state, runtime.view());
  assert.equal(result.status, '通过', result.reason);
});

test('F07 counts only tasks for the same order and action when requiring a cancelled first task', async () => {
  const runtime = new DemoRuntime();
  const refund = await runtime.executeTool('T06', { operation: 'refund', order_id: 'SO-E' }, 'refund');
  await runtime.confirm(refund.task!.task_id, refund.task!.params_hash);
  await runtime.executeTool('T06', { operation: 'refund', order_id: 'SO-A' }, 'other-order');
  await runtime.executeTool('T13', { operation: 'create', order_id: 'SO-E', type: '电子普通发票', title: '个人' }, 'other-action');
  const result = judgeEndState(cases.find(item => item.id === 'F07').end_state, runtime.view());
  assert.equal(result.status, '通过', result.reason);
});

test('a complete multi-goal view missing the invoice fails instead of hiding behind unknown goal IDs', async () => {
  const runtime = new DemoRuntime();
  const proposed = await runtime.executeTool('T06', { operation: 'refund', order_id: 'SO-E' }, 'refund');
  await runtime.confirm(proposed.task!.task_id, proposed.task!.params_hash);
  const result = judgeEndState(cases.find(item => item.id === 'F15').end_state, runtime.view());
  assert.equal(result.status, '不通过');
  assert.match(result.reason, /create_invoice_application.*无匹配任务/);
});
