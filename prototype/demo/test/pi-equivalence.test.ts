import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DemoRun, PROMPT_VERSION } from '../server/agent.ts';
import type { Message, RunOptions, ToolCall } from '../shared/contracts.ts';

function call(id: string, name: string, args: object | string): ToolCall {
  return { id, type: 'function', function: { name, arguments: typeof args === 'string' ? args : JSON.stringify(args) } };
}
const read = (id: string, name = 'T05') => call(id, name, { operation: 'query', order_id: 'SO-E' });
type Scenario = {
  name: string; replies: (ToolCall[] | string)[]; options?: RunOptions;
  action?: 'confirm' | 'takeover' | 'repeat'; error?: string;
};
const scenarios: Scenario[] = [
  { name: 'single tool', replies: [[read('single')], '已查询。'] },
  { name: 'ordered tool batch', replies: [[read('first'), read('second', 'T06')], '查询完成。'] },
  { name: 'extra field reaches runtime', replies: [[call('extra', 'T06', { operation: 'refund', id: 'SO-E' })], '请核对订单号。'] },
  { name: 'invalid tool arguments', replies: [[call('broken', 'T05', '{'), call('array', 'T05', '[]')], '请核对。'] },
  { name: 'exhausted read before another result', options: { faults: ['FAULT-T09'] },
    replies: [[call('retry', 'T09', { operation: 'query', order_id: 'SO-L' }), read('other')], '暂时查不到。'] },
  { name: 'card confirmation', action: 'confirm', replies: [[call('refund', 'T06', { operation: 'refund', order_id: 'SO-E' })], '请点击退款卡片。', '已提交。'] },
  { name: 'phantom card twice', replies: ['请点卡片。', '请点上方卡片。'] },
  { name: 'per-step tool round limit', replies: Array.from({ length: 12 }, (_, i) => [call('round-' + i, 'T05', 'null')]), error: 'TOOL_ROUND_LIMIT' },
  { name: 'user message after takeover', action: 'takeover', replies: ['人工协助核实。'] },
  { name: 'cross-step round limit', action: 'repeat', replies: Array(12).fill('已收到。'), error: 'ROUND_LIMIT' },
  { name: 'duplicate across turns', replies: [[read('used')], [read('must-not-run'), read('used')]], error: 'MODEL_PROTOCOL_ERROR' },
  { name: 'duplicate within batch', replies: [[read('same'), read('same')]], error: 'MODEL_PROTOCOL_ERROR' },
];

// Keep UUID bindings, including repeats inside serialized tool outputs. Only operational time varies.
function canonical<T>(value: T): T {
  const ids = new Map<string, string>();
  return JSON.parse(JSON.stringify(value, (key, field) => {
    if (key === 'ts' || key === 'handoff_at') return '<timestamp>';
    if (typeof field !== 'string') return field;
    return field.replace(/[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}/gi, id => {
      if (!ids.has(id)) ids.set(id, '<uuid-' + ids.size + '>');
      return ids.get(id)!;
    });
  }));
}

async function replay(scenario: Scenario, directory: string) {
  const snapshots: { model_call_index: number; last_event_seq: number; messages: Message[] }[] = [];
  let calls = 0;
  const run = new DemoRun(scenario.options, async messages => {
    assert.deepEqual(messages, snapshots.at(-1)?.messages);
    const next = scenario.replies[calls++];
    assert.notEqual(next, undefined, 'unexpected model invocation');
    return { model: 'offline', message: typeof next === 'string' ? { role: 'assistant', content: next }
      : { role: 'assistant', content: null, tool_calls: next } };
  }, directory, 60000, (_id, { model_call_index, last_event_seq, messages }) => {
    snapshots.push({ model_call_index, last_event_seq, messages });
  });
  async function perform() {
    const view = await run.message('请核对 SO-E。');
    if (scenario.action === 'confirm') await run.confirm(view.tasks[0].task_id, view.tasks[0].params_hash);
    if (scenario.action === 'takeover') {
      await run.seat({ action: 'takeover', seat_id: 'seat-test' });
      await run.message('我还有问题。');
    }
    if (scenario.action === 'repeat') for (let i = 1; i <= 12; i++) await run.message('继续。');
  }
  if (scenario.error) await assert.rejects(perform(), { message: scenario.error });
  else await perform();
  assert.equal(calls, scenario.replies.length);
  return canonical({ events: run.view().events, snapshots });
}

type Trace = Awaited<ReturnType<typeof replay>>;
type Fixture = { system: Message; traces: Record<string, Trace> };
const fixtureUrl = new URL('./fixtures/pi-baseline.json', import.meta.url);
// The fixture was recorded on 9b6acaba with system-v2.9. The S7 step-2 prompt file is the only
// intended difference, so swap the prompt text and its version label and compare everything else.
const LEGACY_VERSION = 'system-v2.9';
const legacyPrompt = readFileSync(new URL(`../prompts/${LEGACY_VERSION}.md`, import.meta.url), 'utf8');
const currentPrompt = readFileSync(new URL(`../prompts/${PROMPT_VERSION}.md`, import.meta.url), 'utf8');
function withCurrentPrompt(saved: Fixture, name: string): { system: Message; trace: Trace } {
  assert.ok(saved.system.content!.startsWith(legacyPrompt));
  const legacy = JSON.stringify(saved.traces[name]);
  const labels = legacy.split(`"prompt_version":"${LEGACY_VERSION}"`).length - 1;
  assert.equal(legacy.split(LEGACY_VERSION).length - 1, labels, 'only prompt_version fields carry the version');
  return {
    system: { ...saved.system, content: currentPrompt + saved.system.content!.slice(legacyPrompt.length) },
    trace: JSON.parse(legacy.replaceAll(`"prompt_version":"${LEGACY_VERSION}"`, `"prompt_version":"${PROMPT_VERSION}"`)),
  };
}
for (const scenario of scenarios) test('legacy equivalence: ' + scenario.name, async t => {
  const saved: Fixture = JSON.parse(readFileSync(fixtureUrl, 'utf8'));
  const { system, trace: expected } = withCurrentPrompt(saved, scenario.name);
  const messages = [system];
  const directory = mkdtempSync(join(tmpdir(), 'shopbot-pi-test-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const actual = await replay(scenario, directory);
  assert.deepEqual(actual.events, expected.events);
  assert.equal(actual.snapshots.length, expected.snapshots.length);
  expected.snapshots.forEach(({ messages: additions, ...indices }, i) => {
    messages.push(...additions);
    assert.deepEqual(actual.snapshots[i], { ...indices, messages });
  });
});
