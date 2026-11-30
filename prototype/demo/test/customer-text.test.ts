import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DemoRun } from '../server/agent.ts';
import type { Model } from '../shared/contracts.ts';

test('agent messages and handback progress contain business outcomes, never UUIDs, hashes or internal codes', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'shopbot-public-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const replies = [
    { role: 'assistant' as const, content: null, tool_calls: [{ id: 'register', type: 'function' as const, function: { name: 'register_goals', arguments: JSON.stringify({ goals: [{ intent: 'I16', label: '退款', order_id: 'SO-E' }, { intent: 'I29', label: '开发票', order_id: 'SO-E' }] }) } }] },
    { role: 'assistant' as const, content: null, tool_calls: [{ id: 'refund', type: 'function' as const, function: { name: 'T06', arguments: JSON.stringify({ operation: 'refund', order_id: 'SO-E' }) } }] },
    { role: 'assistant' as const, content: `task_id 123e4567-e89b-42d3-a456-426614174000 params_hash ${'a'.repeat(64)} execute_refund refund_amount_gt_threshold TASK_PARAMS_CONFIRMATION T06 I16；请确认 SO-E 退款 500 元。` },
    { role: 'assistant' as const, content: '退款已提交，接下来开发票。' },
  ];
  const model: Model = async () => ({ model: 'scripted', message: replies.shift()! });
  const run = new DemoRun({}, model, directory);
  let view = await run.message('SO-E 退款，顺便开张发票');
  await run.seat({ action: 'takeover', seat_id: 'seat-test' });
  view = await run.seat({ action: 'handback', seat_id: 'seat-test', terminal_state: '已提交' });
  const messages = view.events.filter(event => event.type === 'agent_message');
  for (const event of messages) {
    assert.doesNotMatch(String(event.payload.text), /[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}|[0-9a-f]{64}|[a-z]+(?:_[a-z0-9]+)+|[A-Z]+(?:_[A-Z0-9]+)+|\b[TI]\d{2}\b/);
  }
  const progress = messages.find(event => String(event.payload.text).includes('人工已交还'))!;
  assert.match(String(progress.payload.text), /退款.*¥500.*已提交/);
  assert.match(String(progress.payload.text), /开发票/);
  assert.doesNotMatch(view.recommended_reply, /task_id|execute_refund|params_hash/);
  assert.equal(view.events.some(event => event.type === 'side_effect'), false);
});
