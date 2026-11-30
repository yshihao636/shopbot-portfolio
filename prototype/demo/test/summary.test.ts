import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DemoRuntime } from '../server/runtime.ts';

test('review handoff explains threshold, risk, successful checks and actionable next step without internal codes', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'shopbot-summary-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const run = new DemoRuntime({}, directory);
  await run.executeTool('T05', { operation: 'query', order_id: 'SO-A' }, 'query');
  const task = (await run.executeTool('T06', { operation: 'refund', order_id: 'SO-A' }, 'refund')).task!;
  await run.confirm(task.task_id, task.params_hash);
  const summary = run.view().summary;
  assert.match(summary, /退款 ¥5,680 超过自动退款阈值 ¥500，需坐席审核/);
  assert.match(summary, /R4 资金动作：执行退款/);
  assert.match(summary, /查询订单/);
  assert.match(summary, /身份校验通过/);
  assert.match(summary, /选择原因/);
  assert.doesNotMatch(summary, /refund_amount_gt_threshold|execute_refund|task_id|params_hash|[0-9a-f]{8}-[0-9a-f-]{27,}|[0-9a-f]{64}/i);
});

test('takeover summary reads registered unstarted goals and preserves the seven-field snapshot', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'shopbot-summary-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const run = new DemoRuntime({}, directory);
  run.log.appendText('user', 'user_message', '退款');
  await run.executeTool('register_goals', { goals: [{ intent: 'I16', label: '退款', order_id: 'SO-E' }, { intent: 'I29', label: '开发票', order_id: 'SO-E' }] }, 'register');
  await run.executeTool('T06', { operation: 'refund', order_id: 'SO-E' }, 'refund');
  await run.takeover('seat-test');
  const view = run.view();
  assert.match(view.summary.split('【用户身份与订单】')[0], /开发票/);
  assert.match(view.summary, /交还/);
  assert.equal((view.summary.match(/【/g) ?? []).length, 7);
  const snapshot = view.events.findLast(e => e.type === 'handoff_summary')!;
  assert.equal(snapshot.payload.summary, view.summary);
  assert.equal(view.events.filter(e => e.type === 'side_effect').length, 0);
});
