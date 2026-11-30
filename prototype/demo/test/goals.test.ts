import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DemoRuntime } from '../server/runtime.ts';

test('composite goals are visible before execution, survive queries, and bind separate tasks without granting consent', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'shopbot-goals-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const run = new DemoRuntime({}, directory);
  const input = { goals: [{ intent: 'I16', label: '退款', order_id: 'SO-E' }, { intent: 'I29', label: '开发票', order_id: 'SO-E' }] };
  assert.equal((await run.executeTool('register_goals', input, 'register')).ok, true);
  assert.deepEqual(run.view().goals.map(g => [g.label, g.status]), [['退款', '待处理'], ['开发票', '待处理']]);
  assert.equal(run.view().tasks.length, 0);
  await run.executeTool('register_goals', input, 'repeat');
  await run.executeTool('T05', { operation: 'query', order_id: 'SO-E' }, 'query');
  const refund = (await run.executeTool('T06', { operation: 'refund', order_id: 'SO-E' }, 'refund')).task!;
  assert.equal(refund.state, '待确认');
  assert.equal(refund.goal_id, run.view().goals[0].goal_id);
  await run.takeover('seat-test');
  assert.match(run.view().summary, /开发票/);
  assert.equal(run.view().goals[1].status, '待处理');
  assert.equal(run.view().events.filter(e => e.type === 'side_effect').length, 0);
  assert.equal((await run.executeTool('register_goals', { goals: [{ intent: 'I25', label: '价保' }] }, 'during-seat')).error_code, 'AGENT_TAKEN_OVER');
});

test('invalid registration is atomic and cannot forge a task, confirmation or order access', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'shopbot-goals-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const run = new DemoRuntime({}, directory);
  const invalid = await run.executeTool('register_goals', { goals: [{ intent: 'I16', label: '退款' }, { intent: 'invalid', label: '伪造' }] }, 'invalid');
  assert.equal(invalid.ok, false);
  assert.deepEqual(run.view().goals, []);
  await run.executeTool('register_goals', { goals: [{ intent: 'I16', label: '退款', order_id: 'SO-G' }], confirmed: true }, 'other-order');
  const result = await run.executeTool('T06', { operation: 'refund', order_id: 'SO-G' }, 'other-refund');
  assert.equal(result.error_code, 'OWNERSHIP_DENIED');
  assert.equal(run.view().events.some(e => e.type === 'user_confirm' || e.type === 'side_effect'), false);
});

test('a registered goal without an order binds to the later verified task instead of leaving a duplicate pending goal', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'shopbot-goals-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const run = new DemoRuntime({}, directory);
  await run.executeTool('register_goals', { goals: [{ intent: 'I16', label: '退款' }, { intent: 'I29', label: '开发票' }] }, 'register');
  const registeredId = run.view().goals[0].goal_id;
  const result = await run.executeTool('T06', { operation: 'refund', order_id: 'SO-E' }, 'refund');
  assert.equal(result.task?.goal_id, registeredId);
  assert.equal(run.view().goals.length, 2);
  assert.equal(run.view().goals[0].order_id, 'SO-E');
  assert.equal(run.view().goals[1].status, '待处理');
  assert.equal(result.status, 'needs_confirmation');
  assert.equal(run.view().events.some(event => event.type === 'side_effect'), false);
});
