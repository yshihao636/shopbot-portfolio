import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Message, Model } from '../shared/contracts.ts';
import { DemoRun, type ModelCallSnapshot } from '../server/agent.ts';

function directory(t: { after(fn: () => void): void }): string {
  const path = mkdtempSync(join(tmpdir(), 'shopbot-snapshot-hook-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

test('ordinary demo runs keep only their event log and expose no snapshots', async t => {
  const path = directory(t);
  const run = new DemoRun({}, async () => ({ model: 'fake-snapshot-model', message: { role: 'assistant', content: '请提供订单号。' } }), path);
  const view = await run.message('查订单');
  assert.equal(view.events.findLast(event => event.type === 'agent_message')?.payload.text, '请提供订单号。');
  assert.equal(Object.hasOwn(view, 'snapshots'), false);
  assert.deepEqual(readdirSync(path), [`${view.run_id}.jsonl`]);
});

test('snapshot observers cannot mutate outbound messages or live mock state, and earlier states stay detached', async t => {
  const path = directory(t);
  const requests: Message[][] = [];
  const observed: ModelCallSnapshot[] = [];
  const model: Model = async messages => {
    requests.push(structuredClone(messages));
    return { model: 'fake-snapshot-model', message: requests.length === 1
      ? { role: 'assistant', content: null, tool_calls: [{ id: 'snapshot-refund', type: 'function', function: {
        name: 'T06', arguments: JSON.stringify({ operation: 'refund', order_id: 'SO-E' }),
      } }] }
      : { role: 'assistant', content: requests.length === 2 ? '请确认 SO-E 退款 ¥500。' : '退款已提交。' } };
  };
  const run = new DemoRun({ faults: ['FAULT-T09'] }, model, path, 60000, (_id, snapshot) => {
    observed.push(snapshot);
    snapshot.messages[0].content = 'observer tampered with the system prompt';
    snapshot.mock_state.orders['SO-E'].refundable_amount = 1;
    snapshot.mock_state.faults.push('FAULT-T06-EXEC');
    snapshot.mock_state.t07_once_count = 99;
  });
  const pending = await run.message('退 SO-E');
  const view = await run.confirm(pending.tasks[0].task_id, pending.tasks[0].params_hash);
  assert.notEqual(requests[0][0].content, 'observer tampered with the system prompt');
  assert.equal(view.tasks[0].state, '已提交');
  assert.deepEqual(observed[0].mock_state.effects, []);
  assert.equal(observed[0].mock_state.orders['SO-E'].refund_amount, undefined);
  assert.equal(observed[2].mock_state.orders['SO-E'].refund_amount, 500);
});
