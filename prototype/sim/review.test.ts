import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Persona } from './personas.ts';
import { reviewTable } from './review.ts';

const persona: Persona = { id: 'P1', seed: { csds: [{ intent: 'I16', dialogue_id: 1 }], summary: '内部概述' }, design_intent: '内部意图', run: {},
  goal: '退帆布包', known: ['SO-E'], reveal_on_ask: ['发票抬头：个人'], rules: ['只回“行”'], max_user_turns: 8, end_when: '办完' };

test('每个演员动作一行：客服上一句取演员当时看到的输出，不含页脚；含设定，不含设计意图', () => {
  const log = [
    { event: 'start', turn: 0, output: null },
    { event: 'act', turn: 1, action: { kind: 'say', text: '我要退款|和发票' }, note: '开场', output: '客服：请确认 SO-E ¥500\n\n——\n第 1/8 轮。下一步可用：...' },
    { event: 'rejected', turn: 1, action: { kind: 'click', card: 'zzz' }, note: '点错', output: '界面上没有卡片 zzz' },
    { event: 'act', turn: 2, action: { kind: 'say', text: '行' }, note: '按规则含糊确认', output: '客服：已提交' },
    { event: 'end', turn: 2, note: '办完了', output: null },
    { event: 'finish', turn: 2, outcome: 'completed', output: null },
  ];
  const table = reviewTable('B-P1-r2', log, { version: 't', sha256: '0', personas: [persona] });
  assert.match(table, /# 抽查表 B-P1-r2/);
  assert.match(table, /\| 1 \| （开场，客服还没说话） \| 说：我要退款\\\|和发票 \| 开场 \|  \|/);
  assert.match(table, /\| 2 \| 客服：请确认 SO-E ¥500 \| 点确认卡片 zzz（未发送：卡片不存在） \| 点错 \|  \|/);
  assert.match(table, /\| 4 \| 客服：已提交 \| 结束对话 \| 办完了 \|  \|/);
  assert.ok(!table.includes('下一步可用'));
  assert.ok(table.includes('发票抬头：个人'));
  for (const hidden of ['内部意图', '内部概述', 'hydrogen', 'sol']) assert.ok(!table.includes(hidden), hidden);
});

test('非主动结束的运行注明结局', () => {
  const log = [
    { event: 'act', turn: 1, action: { kind: 'say', text: '你好' }, note: 'n', output: null, error: 'STEP_TIMEOUT' },
    { event: 'finish', turn: 1, outcome: 'step_timeout', output: null },
  ];
  assert.match(reviewTable('A-P1-r1', log, { version: 't', sha256: '0', personas: [persona] }), /结局是 step_timeout/);
});
