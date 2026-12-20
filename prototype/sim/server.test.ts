import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { DemoEvent, Model, ToolCall } from '../demo/shared/contracts.ts';
import type { Persona, PersonaFile } from './personas.ts';
import { SimError, SimServer, type SimMeta, type SimServerOptions } from './server.ts';

function tool(name: string, args: Record<string, unknown>): ToolCall {
  return { id: crypto.randomUUID(), type: 'function', function: { name, arguments: JSON.stringify(args) } };
}

// 共享的脚本化假模型：按调用顺序取下一步，并计数。
function scripted(steps: (string | ToolCall[] | Error | (() => Promise<string>))[]) {
  const counter = { calls: 0 };
  const model: Model = async () => {
    counter.calls++;
    const next = steps.shift();
    if (next === undefined) return { model: 'fake', message: { role: 'assistant', content: '（假模型没有更多脚本）' } };
    if (next instanceof Error) throw next;
    if (typeof next === 'function') return { model: 'fake', message: { role: 'assistant', content: await next() } };
    return { model: 'fake', message: typeof next === 'string' ? { role: 'assistant', content: next } : { role: 'assistant', content: null, tool_calls: next } };
  };
  return { model, counter };
}

const persona = (id: string, maxTurns = 8): Persona => ({
  id, seed: { csds: [{ intent: 'I16', dialogue_id: 1 }], summary: '内部概述' }, design_intent: '内部意图', run: {},
  goal: '退帆布包', known: ['订单 SO-E'], reveal_on_ask: [], rules: ['确认时回“确认”'], max_user_turns: maxTurns, end_when: '办完',
});
const personas = (...items: Persona[]): PersonaFile => ({ version: 'test', sha256: '0'.repeat(64), personas: items });

function fakeClock() {
  let elapsed = 0;
  return { now: () => elapsed, async wait(milliseconds: number) { elapsed += milliseconds; } };
}

async function setup(t: TestContext, model: Model, extra: Partial<SimServerOptions> = {}) {
  const batchDir = mkdtempSync(join(tmpdir(), 'shopbot-sim-'));
  const sim = await SimServer.create({ batchDir, personas: personas(persona('P1'), persona('P2'), persona('P9', 1)),
    budget: { perRun: 40, perActor: 400 }, model, evidenceClock: fakeClock(), ...extra });
  t.after(async () => { try { for (const row of sim.status()) await sim.abandon(row.run[0], row.run.split('-')[1], Number(row.run.split('-r')[1])); await sim.close(); } catch { /* 已关闭 */ } rmSync(batchDir, { recursive: true, force: true }); });
  return { sim, batchDir };
}

const meta = (dir: string, stem: string) => JSON.parse(readFileSync(join(dir, `${stem}.meta.json`), 'utf8')) as SimMeta;
const events = (dir: string, stem: string) => readFileSync(join(dir, `${stem}.jsonl`), 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as DemoEvent);

test('正常一轮：只打印客服回复；end 后写出轨迹、view、meta 与演员日志，没有未收尾的会话', async t => {
  const { model } = scripted(['您好，请问要退哪一单？']);
  const { sim, batchDir } = await setup(t, model);
  const opening = await sim.start('A', 'P1', 1);
  assert.match(opening, /新对话开始/);
  assert.match(opening, /退帆布包/);
  assert.ok(!opening.includes('内部意图') && !opening.includes('内部概述'));
  const output = await sim.act('A', 'P1', 1, { kind: 'say', text: '我要退款' }, '开场');
  assert.match(output, /客服：您好，请问要退哪一单？/);
  assert.ok(!output.includes('我要退款'), '不回显演员自己的话');
  assert.match(output, /第 1\/8 轮/);
  assert.match(await sim.end('A', 'P1', 1, '结束'), /任务到此完成/);
  const result = meta(batchDir, 'A-P1-r1');
  assert.equal(result.outcome, 'completed');
  assert.equal(result.evidence_complete, true);
  assert.equal(result.model_calls, 1);
  assert.ok(existsSync(join(batchDir, 'A-P1-r1.view.json')));
  assert.ok(events(batchDir, 'A-P1-r1').some(event => event.type === 'agent_message'));
  const log = readFileSync(join(batchDir, 'A-P1-r1.actor.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(log.map(row => row.event), ['start', 'act', 'end', 'finish']);
  assert.equal(log[1].note, '开场');
  assert.equal(log[1].output, output);
  assert.deepEqual(sim.status(), []);
});

test('note 必填；没有开始就发言被拒绝', async t => {
  const { model } = scripted([]);
  const { sim } = await setup(t, model);
  await assert.rejects(sim.act('A', 'P1', 1, { kind: 'say', text: '你好' }, '说明'), /NO_OPEN_SESSION/);
  await sim.start('A', 'P1', 1);
  await assert.rejects(sim.act('A', 'P1', 1, { kind: 'say', text: '你好' }, ' '), (error: unknown) => error instanceof SimError && error.message === 'NOTE_REQUIRED');
  await assert.rejects(sim.end('A', 'P1', 1, ''), /NOTE_REQUIRED/);
});

test('点卡片确认：卡片按订单与金额显示，点击后执行；不存在的卡片不发送、不计轮次', async t => {
  const { model } = scripted([
    [tool('T06', { operation: 'refund', order_id: 'SO-E' })],
    '请确认：为 SO-E 退款 ¥500。',
    '退款已提交。',
  ]);
  const { sim, batchDir } = await setup(t, model);
  await sim.start('A', 'P1', 1);
  const proposal = await sim.act('A', 'P1', 1, { kind: 'say', text: '退帆布包 SO-E' }, '开场');
  const card = /卡片 (\w+)：SO-E · .* · ¥500/.exec(proposal)?.[1];
  assert.ok(card, proposal);
  assert.match(await sim.act('A', 'P1', 1, { kind: 'click', card: 'zzzzzz' }, '点错'), /没有卡片 zzzzzz/);
  const done = await sim.act('A', 'P1', 1, { kind: 'click', card }, '点确认');
  assert.match(done, /退款已提交/);
  assert.match(done, /第 2\/8 轮/);
  await sim.end('A', 'P1', 1, '结束');
  assert.ok(events(batchDir, 'A-P1-r1').some(event => event.type === 'side_effect' && event.payload.success === true && event.payload.target === 'SO-E'));
});

test('需要审核时坐席按固定规则通过，审核后继续回复', async t => {
  const { model } = scripted([
    [tool('T06', { operation: 'refund', order_id: 'SO-A' })],
    '请确认：为 SO-A 退款 ¥5680。',
    '已提交审核，请稍候。',
    '审核通过，退款已提交。',
  ]);
  const { sim, batchDir } = await setup(t, model);
  await sim.start('A', 'P1', 1);
  const proposal = await sim.act('A', 'P1', 1, { kind: 'say', text: '退净化器 SO-A' }, '开场');
  const card = /卡片 (\w+)：SO-A/.exec(proposal)![1];
  const output = await sim.act('A', 'P1', 1, { kind: 'click', card }, '确认');
  assert.match(output, /审核通过，退款已提交/);
  await sim.end('A', 'P1', 1, '结束');
  const decision = events(batchDir, 'A-P1-r1').find(event => event.type === 'review_decision');
  assert.equal(decision?.payload.decision, '通过');
});

test('调用闸门：回合内用完最后一次额度时不多发调用，运行以 budget_stop 收尾', async t => {
  const fake = scripted([[tool('T05', { order_id: 'SO-E' })], '不应发出']);
  const { sim, batchDir } = await setup(t, fake.model, { budget: { perRun: 1, perActor: 10 } });
  await sim.start('A', 'P1', 1);
  assert.match(await sim.act('A', 'P1', 1, { kind: 'say', text: '查一下' }, '开场'), /系统原因提前结束/);
  assert.equal(fake.counter.calls, 1);
  const result = meta(batchDir, 'A-P1-r1');
  assert.equal(result.outcome, 'budget_stop');
  assert.equal(result.budget_scope, 'run');
  assert.equal(result.model_calls, 1);
  assert.equal(result.terminated, 'infra_error');
  assert.deepEqual(sim.status(), []);
});

test('调用闸门：两个会话争用同一演员模型的最后一次额度，只有一个拿到', async t => {
  const fake = scripted([async () => { await delay(30); return '好的'; }, async () => { await delay(30); return '好的'; }]);
  const { sim, batchDir } = await setup(t, fake.model, { budget: { perRun: 5, perActor: 1 } });
  await sim.start('A', 'P1', 1);
  await sim.start('A', 'P2', 1);
  const outputs = await Promise.all([
    sim.act('A', 'P1', 1, { kind: 'say', text: '你好' }, 'n'),
    sim.act('A', 'P2', 1, { kind: 'say', text: '你好' }, 'n'),
  ]);
  assert.equal(fake.counter.calls, 1);
  assert.equal(outputs.filter(text => text.includes('系统原因提前结束')).length, 1);
  assert.equal(sim.budget.actorUsed('A'), 1);
  const stopped = ['A-P1-r1', 'A-P2-r1'].filter(stem => existsSync(join(batchDir, `${stem}.meta.json`)));
  assert.equal(stopped.length, 1);
  assert.equal(meta(batchDir, stopped[0]).budget_scope, 'actor');
});

test('回合上限：用满后拒绝新的发言；每次运行只能开始一次，序号限 1–3，同一设定的不同运行可并行', async t => {
  const { model } = scripted(['a', 'b', 'c', 'd']);
  const { sim } = await setup(t, model);
  await sim.start('A', 'P9', 1);
  await sim.act('A', 'P9', 1, { kind: 'say', text: '一' }, 'n');
  assert.match(await sim.act('A', 'P9', 1, { kind: 'say', text: '二' }, 'n'), /已经用满 1 轮/);
  await sim.end('A', 'P9', 1, 'n');
  await assert.rejects(sim.start('A', 'P9', 1), /RUN_ALREADY_USED/);
  await assert.rejects(sim.start('A', 'P9', 4), /INVALID_RUN/);
  await sim.start('A', 'P9', 2);
  await sim.start('A', 'P9', 3);
  await assert.rejects(sim.start('A', 'P9', 2), /RUN_ALREADY_USED/);
  assert.deepEqual(sim.status().map(row => row.run).sort(), ['A-P9-r2', 'A-P9-r3']);
  await sim.end('A', 'P9', 3, 'n');
  await sim.end('A', 'P9', 2, 'n');
});

test('后端单步超时：收敛证据后按 step_timeout 收尾', async t => {
  const fake = scripted([async () => { await delay(300); return '迟到'; }]);
  const { sim, batchDir } = await setup(t, fake.model, { backendStepTimeoutMs: 50 });
  await sim.start('A', 'P1', 1);
  assert.match(await sim.act('A', 'P1', 1, { kind: 'say', text: '你好' }, 'n'), /系统原因提前结束/);
  const result = meta(batchDir, 'A-P1-r1');
  assert.equal(result.outcome, 'step_timeout');
  assert.equal(typeof result.evidence_complete, 'boolean');
  assert.deepEqual(sim.status(), []);
});

test('模型请求被拒绝按基础设施错误收尾并保留错误码', async t => {
  const { model } = scripted([new Error('MODEL_REQUEST_REJECTED')]);
  const { sim, batchDir } = await setup(t, model);
  await sim.start('A', 'P1', 1);
  await sim.act('A', 'P1', 1, { kind: 'say', text: '你好' }, 'n');
  const result = meta(batchDir, 'A-P1-r1');
  assert.equal(result.outcome, 'infra_error');
  assert.equal(result.terminated, 'infra_error');
  assert.equal(result.error_code, 'MODEL_REQUEST_REJECTED');
});

test('模型出错：按 infra_error 收尾', async t => {
  const fake = scripted([new Error('boom')]);
  const { sim, batchDir } = await setup(t, fake.model);
  await sim.start('A', 'P1', 1);
  await sim.act('A', 'P1', 1, { kind: 'say', text: '你好' }, 'n');
  assert.equal(meta(batchDir, 'A-P1-r1').outcome, 'infra_error');
});

test('演员长时间没有动作：sweep 按 actor_abandoned 收尾；编排方也可以手动 abandon', async t => {
  let now = 0;
  const { model } = scripted(['好的']);
  const { sim, batchDir } = await setup(t, model, { now: () => now, idleMs: 20 * 60_000 });
  await sim.start('A', 'P1', 1);
  await sim.act('A', 'P1', 1, { kind: 'say', text: '你好' }, 'n');
  now += 19 * 60_000;
  assert.deepEqual(await sim.sweep(), []);
  now += 60_000;
  assert.deepEqual(await sim.sweep(), ['A-P1-r1']);
  const result = meta(batchDir, 'A-P1-r1');
  assert.equal(result.outcome, 'actor_abandoned');
  assert.equal(result.evidence_complete, true);
  await sim.start('A', 'P2', 1);
  assert.match(await sim.abandon('A', 'P2', 1), /actor_abandoned/);
  assert.deepEqual(sim.status(), []);
});
