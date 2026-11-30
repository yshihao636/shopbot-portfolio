import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { EventLog } from '../server/events.ts';
import type { EventInput } from '../shared/events.ts';

// Digit-heavy UUID v4 values: the card and phone patterns would rewrite them if they were treated as text.
const OLD = '12345678-1234-4123-8123-123456789012';
const NEW = '87654321-4321-4321-9321-210987654321';

function newLog(t: TestContext): EventLog {
  const directory = mkdtempSync(join(tmpdir(), 'shopbot-s7-stage4-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return new EventLog('s7-stage4', 's7-stage4', directory);
}

function superseded(by: string): EventInput {
  return { actor: 'system', type: 'proposal_superseded', goal_id: 'goal-1', task_id: OLD,
    payload: { task_id: OLD, action: '退款', superseded_by: by } };
}

function waiting(ids: string[]): EventInput {
  return { actor: 'system', type: 'tool_result', goal_id: 'goal-1', task_id: NEW, tool_call_id: 'call-1',
    payload: { tool_name: 'execute_refund', input: {}, output: { status: 'denied', data: { superseded_proposals: ids } } } };
}

test('E4 替代提案的关联字段原样保留数字很多的 UUID，内存与落盘一致', t => {
  const log = newLog(t);
  assert.equal(log.append(superseded(NEW)).payload.superseded_by, NEW);
  const result = log.append(waiting([OLD, NEW]));
  assert.deepEqual((result.payload.output as { data: { superseded_proposals: string[] } }).data.superseded_proposals, [OLD, NEW]);
  const [disk1, disk2] = EventLog.read(log.path);
  assert.equal(disk1.payload.superseded_by, NEW);
  assert.deepEqual((disk2.payload.output as { data: { superseded_proposals: string[] } }).data.superseded_proposals, [OLD, NEW]);
});

test('E4 伪装成 UUID 的已知隐私值和 API Key 仍被隐去', t => {
  const log = newLog(t);
  const phone = '13812345-6780-4123-8123-123456789012'; // starts with the mock customer's phone number
  assert.notEqual(log.append(superseded(phone)).payload.superseded_by, phone);
  const list = (log.append(waiting([phone])).payload.output as { data: { superseded_proposals: string[] } }).data.superseded_proposals;
  assert.notEqual(list[0], phone);
  assert.equal(readFileSync(log.path, 'utf8').includes('13812345'), false);

  // A UUID-shaped key, given only through the environment of a child process.
  const key = '9b2c4d6e-8f01-4a23-b456-7890abcdef12';
  const eventsUrl = new URL('../server/events.ts', import.meta.url).href;
  const script = `
    import assert from 'node:assert/strict';
    import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
    import { tmpdir } from 'node:os';
    import { join } from 'node:path';
    const { EventLog } = await import(${JSON.stringify(eventsUrl)});
    const key = process.env.PROBE_API_KEY;
    const directory = mkdtempSync(join(tmpdir(), 'shopbot-s7-key-'));
    try {
      const log = new EventLog('s7-key', 's7-key', directory);
      const ids = { actor: 'system', goal_id: 'goal-1', task_id: ${JSON.stringify(OLD)} };
      const a = log.append({ ...ids, type: 'proposal_superseded', payload: { task_id: ids.task_id, action: '退款', superseded_by: key } });
      assert.equal(a.payload.superseded_by, '[REDACTED_API_KEY]');
      const b = log.append({ ...ids, type: 'tool_result', tool_call_id: 'call-1',
        payload: { tool_name: 'execute_refund', input: {}, output: { status: 'denied', data: { superseded_proposals: [key] } } } });
      assert.deepEqual(b.payload.output.data.superseded_proposals, ['[REDACTED_API_KEY]']);
      assert.equal(readFileSync(log.path, 'utf8').includes(key), false);
    } finally { rmSync(directory, { recursive: true, force: true }); }
  `;
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.endsWith('_API_KEY')));
  const child = spawnSync(process.execPath, ['--input-type=module', '--eval', script],
    { encoding: 'utf8', env: { ...env, PROBE_API_KEY: key } });
  assert.equal(child.status, 0, child.stderr);
});
