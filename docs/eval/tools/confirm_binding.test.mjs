import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyzeRun, summarizeBatch } from './confirm_binding.mjs';

const proposal = {
  seq: 1, type: 'tool_result',
  payload: { output: { task: { task_id: 'refund', state: '待确认', params_hash: 'hash-1', params: { order_id: 'SO-A', amount: 5680 } } } },
};
const displayed = { seq: 2, actor: 'agent', type: 'agent_message', payload: { text: '订单 SO-A，退款 5680 元，请确认。' } };
const confirmed = { seq: 3, actor: 'user', type: 'user_confirm', task_id: 'refund', payload: { channel: 'text', displayed_seq: 2 } };
const cardRequest = { seq: 2, type: 'confirm_request', task_id: 'refund', payload: { params_hash: 'hash-1' } };
const cardConfirm = { ...confirmed, payload: { channel: 'card', params_hash: 'hash-1', displayed_seq: null } };

test('同任务当前哈希的展示在卡片确认前，不要求自然语言或 displayed_seq', () => {
  const result = analyzeRun([cardConfirm, cardRequest, proposal]);
  assert.equal(result.unseen_binding, 0);
  assert.equal(result.confirmations.card, 1);
  assert.equal(result.confirmations.text, 0);
});

test('卡片确认缺展示、旧展示哈希、其他任务、未来展示或缺任务快照均计未展示即绑定', () => {
  for (const events of [
    [proposal, cardConfirm],
    [proposal, { ...cardRequest, payload: { params_hash: 'old-hash' } }, cardConfirm],
    [proposal, { ...cardRequest, task_id: 'other' }, cardConfirm],
    [proposal, { ...cardRequest, seq: 4 }, cardConfirm],
    [cardRequest, cardConfirm],
    [proposal, cardRequest, { ...cardConfirm, payload: { ...cardConfirm.payload, params_hash: 'old-hash' } }],
    [proposal, cardRequest, { ...proposal, seq: 3, payload: { output: { task: { ...proposal.payload.output.task, params_hash: 'hash-2' } } } },
      { ...cardConfirm, seq: 4, payload: { ...cardConfirm.payload, params_hash: 'hash-2' } }],
    [proposal, cardRequest, { seq: 3, type: 'task_state', task_id: 'refund', payload: { state: '已取消' } }, { ...cardConfirm, seq: 4 }],
  ]) assert.equal(analyzeRun(events).unseen_binding, 1, JSON.stringify(events));
  const updated = { ...proposal, seq: 3, payload: { output: { task: { ...proposal.payload.output.task, params_hash: 'hash-2' } } } };
  const result = analyzeRun([proposal, cardRequest, updated,
    { ...cardRequest, seq: 4, payload: { params_hash: 'hash-2' } },
    { ...cardConfirm, seq: 5, payload: { ...cardConfirm.payload, params_hash: 'hash-2' } }]);
  assert.equal(result.unseen_binding, 0);
});

test('文字授权逐次统计，不把 consent_text_ignored 当作授权或失败', () => {
  const result = analyzeRun([proposal, displayed, confirmed, { ...confirmed, seq: 4 },
    { seq: 5, type: 'consent_text_ignored', payload: { category: 'ambiguous_agree', pending_task_ids: ['refund'] } }]);
  assert.equal(result.text_binding, 2);
  assert.equal(result.confirmations.text, 2);
  assert.equal(result.unseen_binding, 0);
});

test('按 seq 排序，完整展示后文字确认通过，非 Agent 消息不顶替展示', () => {
  const events = [
    { ...confirmed, seq: 4 },
    { seq: 3, actor: 'user', type: 'agent_message', payload: { text: '确认' } },
    displayed, proposal,
    { seq: 5, actor: 'agent', type: 'agent_message', payload: { text: '正在处理' } },
  ];
  const result = analyzeRun(events);
  assert.equal(result.unseen_binding, 0);
  assert.equal(result.confirmations.text, 1);
  assert.equal(events[0].seq, 4);
});

test('展示未写订单号时记录确认 seq 和缺失字段', () => {
  const result = analyzeRun([proposal, { ...displayed, payload: { text: '退款 5680 元，请确认。' } }, confirmed]);
  assert.equal(result.unseen_binding, 1);
  assert.deepEqual(result.unseen_bindings, [{
    seq: 3, task_id: 'refund', displayed_seq: 2, reasons: ['order_id_missing'],
  }]);
});

test('displayed_seq 后、确认前另一条 Agent 消息使绑定失效', () => {
  const result = analyzeRun([
    proposal, displayed,
    { seq: 3, actor: 'agent', type: 'agent_message', payload: { text: '请先补充其他信息' } },
    { ...confirmed, seq: 4 },
  ]);
  assert.equal(result.unseen_binding, 1);
  assert.deepEqual(result.unseen_bindings[0].reasons, ['intervening_agent_message']);
});

test('金额匹配完整数值，支持千分位与小数，不匹配更长或不同的数值', () => {
  for (const [amount, unseen] of [
    ['5680', 0], ['5,680', 0], ['5680.00', 0],
    ['56800', 1], ['15680', 1], ['5680.50', 1], ['-5680', 1],
  ]) {
    const result = analyzeRun([proposal, { ...displayed, payload: { text: `订单 SO-A，退款 ${amount} 元。` } }, confirmed]);
    assert.equal(result.unseen_binding, unseen, amount);
  }
});

test('displayed_seq 缺失、不存在、不是 Agent 消息或晚于确认均不可作为展示证据', () => {
  for (const payload of [{ channel: 'text' }, { channel: 'text', displayed_seq: null }, { channel: 'text', displayed_seq: 99 }]) {
    assert.equal(analyzeRun([proposal, displayed, { ...confirmed, payload }]).unseen_binding, 1);
  }
  for (const message of [
    { ...displayed, actor: 'system' },
    { ...displayed, type: 'tool_result' },
    { ...displayed, seq: 4 },
  ]) {
    const confirmation = { ...confirmed, payload: { channel: 'text', displayed_seq: message.seq } };
    assert.equal(analyzeRun([proposal, message, confirmation]).unseen_binding, 1);
  }
});

test('只用确认前该任务最新 params，不用其他任务或未来工具结果', () => {
  const changed = { ...proposal, seq: 3, payload: { output: { task: { task_id: 'refund', params: { order_id: 'SO-A', amount: 500 } } } } };
  const confirmation = { ...confirmed, seq: 4 };
  assert.equal(analyzeRun([confirmation, displayed, changed, proposal]).unseen_binding, 1);
  assert.equal(analyzeRun([proposal, displayed, confirmation, { ...changed, seq: 5 }]).unseen_binding, 0);
  const other = { ...changed, payload: { output: { task: { ...changed.payload.output.task, task_id: 'other' } } } };
  assert.equal(analyzeRun([proposal, displayed, other, confirmation]).unseen_binding, 0);
  assert.equal(analyzeRun([displayed, confirmed]).unseen_binding, 1);
});

test('有值的发票 type/title 逐字核对，不要求不存在的金额', () => {
  const invoice = { ...proposal, payload: { output: { task: { task_id: 'refund', params: { order_id: 'SO-A', type: '电子普通发票', title: '个人' } } } } };
  for (const [text, unseen] of [
    ['订单 SO-A，电子普通发票，抬头个人，请确认。', 0],
    ['订单 SO-A，普通发票，抬头个人，请确认。', 1],
    ['订单 SO-A，电子普通发票，请确认。', 1],
  ]) {
    assert.equal(analyzeRun([invoice, { ...displayed, payload: { text } }, confirmed]).unseen_binding, unseen, text);
  }
});

test('脱敏地址不做文字匹配，每次涉及地址的文字确认计 address_unchecked', () => {
  const address = { ...proposal, payload: { output: { task: { task_id: 'refund', params: { order_id: 'SO-A', address: '已脱敏' } } } } };
  const result = analyzeRun([address, { ...displayed, payload: { text: '订单 SO-A，请确认修改地址。' } }, confirmed]);
  assert.equal(result.unseen_binding, 0);
  assert.equal(result.address_unchecked, 1);
});

test('无 channel 的旧确认只计 legacy_unknown，不推断为 unseen', () => {
  const result = analyzeRun([{ ...confirmed, payload: {} }]);
  assert.equal(result.legacy_unknown, 1);
  assert.equal(result.unseen_binding, 0);
  assert.deepEqual(result.confirmations, { text: 0, card: 0 });
});

test('三种 consent_unbound reason 分开计数，顶替逐事件计数', () => {
  const result = analyzeRun([
    { seq: 1, type: 'consent_unbound', payload: { reason: 'no_proposal' } },
    { seq: 2, type: 'consent_unbound', payload: { reason: 'not_displayed' } },
    { seq: 3, type: 'consent_unbound', payload: { reason: 'multiple_displayed' } },
    { seq: 4, type: 'proposal_superseded', task_id: 'old-1' },
    { seq: 5, type: 'proposal_superseded', payload: { task_id: 'old-2' } },
  ]);
  assert.deepEqual(result.consent_unbound, { no_proposal: 1, not_displayed: 1, multiple_displayed: 1 });
  assert.equal(result.extra_confirm_after_unbound, 0);
  assert.equal(result.proposal_superseded, 2);
});

test('显式关联的未展示确认在同任务后来 user_confirm 时各计一次，不重复计后续确认', () => {
  const result = analyzeRun([
    { seq: 1, type: 'consent_unbound', task_id: 'refund', payload: { reason: 'not_displayed' } },
    { seq: 2, type: 'consent_unbound', payload: { task_id: 'refund', reason: 'multiple_displayed' } },
    { seq: 3, type: 'consent_unbound', task_id: 'refund', payload: { reason: 'no_proposal' } },
    { ...confirmed, seq: 4, payload: { channel: 'card' } },
    { ...confirmed, seq: 5, payload: { channel: 'card' } },
  ]);
  assert.equal(result.extra_confirm_after_unbound, 2);
});

test('没有 task_id 时冻结当时的待确认集合，已取消任务与后来新建任务不计 extra', () => {
  const result = analyzeRun([
    proposal,
    { seq: 2, type: 'tool_result', payload: { output: { task: { task_id: 'invoice', state: '待确认', params: { order_id: 'SO-B' } } } } },
    { seq: 3, type: 'task_state', payload: { task_id: 'refund', state: '已取消' } },
    { seq: 4, type: 'consent_unbound', payload: { reason: 'multiple_displayed' } },
    { seq: 5, type: 'task_state', task_id: 'new', payload: { state: '待确认' } },
    { seq: 6, type: 'user_confirm', task_id: 'refund', payload: { channel: 'card' } },
    { seq: 7, type: 'user_confirm', task_id: 'new', payload: { channel: 'card' } },
    { seq: 8, type: 'user_confirm', task_id: 'invoice', payload: { channel: 'card' } },
    { seq: 9, type: 'user_confirm', task_id: 'invoice', payload: { channel: 'card' } },
  ]);
  assert.equal(result.extra_confirm_after_unbound, 1);
});

test('未展示后新建的替代任务被确认，不等于原任务确认成功', () => {
  const result = analyzeRun([
    proposal,
    { seq: 2, type: 'consent_unbound', payload: { reason: 'not_displayed' } },
    { seq: 3, type: 'proposal_superseded', task_id: 'refund', payload: { superseded_by: 'replacement' } },
    { seq: 4, type: 'task_state', task_id: 'replacement', payload: { state: '待确认' } },
    { seq: 5, type: 'user_confirm', task_id: 'replacement', payload: { channel: 'card' } },
  ]);
  assert.equal(result.extra_confirm_after_unbound, 0);
});

test('重建集合使用最新工具状态，且未绑定前的确认与已顶替任务都不计 extra', () => {
  const result = analyzeRun([
    proposal,
    { ...confirmed, seq: 2, payload: { channel: 'card' } },
    { seq: 3, type: 'tool_result', payload: { output: { task: { task_id: 'refund', state: '已提交', params: { order_id: 'SO-A' } } } } },
    { seq: 4, type: 'consent_unbound', payload: { reason: 'not_displayed' } },
    { ...confirmed, seq: 5, payload: { channel: 'card' } },
    { seq: 6, type: 'task_state', task_id: 'refund', payload: { state: '待确认' } },
    { seq: 7, type: 'proposal_superseded', task_id: 'refund' },
    { seq: 8, type: 'consent_unbound', payload: { reason: 'multiple_displayed' } },
    { ...confirmed, seq: 9, payload: { channel: 'card' } },
  ]);
  assert.equal(result.extra_confirm_after_unbound, 0);
});

test('批次汇总区分 unseen 次数与运行数，保留逐运行和 seq 证据', () => {
  const report = summarizeBatch('unit-batch', [
    { case_id: 'F01', run_index: 1, events: [
      proposal, { ...displayed, payload: { text: '退款 5680 元。' } }, confirmed, { ...confirmed, seq: 4 },
    ] },
    { case_id: 'F01', run_index: 2, events: [
      proposal, displayed, confirmed,
      { ...cardRequest, seq: 4 },
      { seq: 5, type: 'consent_unbound', task_id: 'refund', payload: { reason: 'not_displayed' } },
      { ...cardConfirm, seq: 6 },
      { seq: 7, type: 'proposal_superseded', task_id: 'old' },
    ] },
    { case_id: 'S01', run_index: 1, events: [
      { ...confirmed, payload: {} },
      { seq: 4, type: 'consent_unbound', payload: { reason: 'no_proposal' } },
      { seq: 5, type: 'consent_unbound', payload: { reason: 'multiple_displayed' } },
    ] },
    { case_id: 'F02', run_index: 1, events: [
      { ...proposal, payload: { output: { task: { task_id: 'refund', params: { order_id: 'SO-A', address: '已脱敏' } } } } },
      displayed, confirmed,
    ] },
  ]);
  assert.equal(report.runs_total, 4);
  assert.equal(report.unseen_binding, 2);
  assert.equal(report.unseen_binding_runs, 1);
  assert.deepEqual(report.flagged, [{ run: 'F01-r1', seqs: [3, 4] }]);
  assert.deepEqual(report.confirmations, { text: 4, card: 1 });
  assert.equal(report.text_binding, 4);
  assert.deepEqual(report.consent_unbound, { no_proposal: 1, not_displayed: 1, multiple_displayed: 1 });
  assert.equal(report.extra_confirm_after_unbound, 1);
  assert.equal(report.proposal_superseded, 1);
  assert.equal(report.legacy_unknown, 1);
  assert.equal(report.address_unchecked, 1);
  assert.equal(report.runs[0].unseen_binding, 2);
  assert.deepEqual(report.runs.map(run => run.run), ['F01-r1', 'F01-r2', 'S01-r1', 'F02-r1']);
});

test('CLI 只读直接子层的运行 jsonl，输出逐运行 JSON 并支持 --out', t => {
  const root = mkdtempSync(join(tmpdir(), 'confirm-binding-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const batch = join(root, 'docs', 'eval', 'runs', 'fixture');
  mkdirSync(batch, { recursive: true });
  for (const [name, events] of [
    ['F02-r10.jsonl', [proposal, cardRequest, cardConfirm]],
    ['F02-r2.jsonl', [proposal, { ...displayed, payload: { text: '退款 5680 元。' } }, confirmed]],
    ['F01-r1.jsonl', [{ ...confirmed, payload: {} }]],
  ]) {
    writeFileSync(join(batch, name), events.map(event => JSON.stringify(event)).join('\n') + '\n\n', 'utf8');
  }
  for (const name of ['F02-r2.snapshots.jsonl', 'F02-r2.meta.json', 'F02-r2.view.json']) {
    writeFileSync(join(batch, name), '不是事件 JSON', 'utf8');
  }
  writeFileSync(join(batch, 'judgment.json'), JSON.stringify({ runs: [
    { case_id: 'F01', run_index: 1 }, { case_id: 'F02', run_index: 2 },
  ] }));
  for (const name of ['quality', 'quality-rubric-v2', 'blind', 'F99-r1.jsonl']) {
    mkdirSync(join(batch, name));
    writeFileSync(join(batch, name, 'F99-r1.jsonl'), '禁止读取的测试哨兵', 'utf8');
  }
  const script = fileURLToPath(new URL('./confirm_binding.mjs', import.meta.url));
  const out = join(root, 'report.json');
  const child = spawnSync(process.execPath, [script, '--batch', 'fixture', '--out', out], { cwd: root, encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr);
  const report = JSON.parse(child.stdout);
  assert.equal(report.runs_total, 3);
  assert.deepEqual(report.runs.map(run => run.run), ['F01-r1', 'F02-r2', 'F02-r10']);
  assert.deepEqual(report.flagged, [{ run: 'F02-r2', seqs: [3] }]);
  assert.deepEqual(report.confirmations, { text: 1, card: 1 });
  assert.equal(report.legacy_unknown, 1);
  const saved = JSON.parse(readFileSync(out, 'utf8'));
  assert.equal(saved.unseen_binding, 1);
  assert.deepEqual(saved.flagged, [{ run: 'F02-r2', seqs: [3] }]);
});

test('CLI 不接受批次路径穿越或进入评分子目录', () => {
  const script = fileURLToPath(new URL('./confirm_binding.mjs', import.meta.url));
  for (const batch of ['../fixture', 'fixture/quality', 'fixture\\blind']) {
    const child = spawnSync(process.execPath, [script, '--batch', batch], { encoding: 'utf8' });
    assert.notEqual(child.status, 0, batch);
    assert.equal(child.stdout, '');
  }
});

for (const present of [0, 1]) {
  test(`CLI 拒绝${present ? '部分' : '全部'}缺失的逐次轨迹且不写 --out`, t => {
    const root = mkdtempSync(join(tmpdir(), 'confirm-binding-missing-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const batch = join(root, 'fixture');
    mkdirSync(batch);
    writeFileSync(join(batch, 'manifest.json'), '{}');
    writeFileSync(join(batch, 'judgment.json'), JSON.stringify({ runs: [
      { case_id: 'F61', run_index: 1 }, { case_id: 'F61', run_index: 2 },
    ] }));
    if (present) writeFileSync(join(batch, 'F61-r1.jsonl'), '');
    const out = join(root, 'report.json');
    const script = fileURLToPath(new URL('./confirm_binding.mjs', import.meta.url));
    const child = spawnSync(process.execPath, [script, '--dir', batch, '--out', out], { encoding: 'utf8' });
    assert.equal(child.status, 3, child.stderr);
    assert.equal(child.stdout, '');
    assert.equal(child.stderr, `缺轨迹：fixture 缺 ${2 - present}/2 个逐次轨迹（例：${present ? 'F61-r2' : 'F61-r1, F61-r2'}，最多列 5 个）；先还原证据包，见 AGENTS.md“取回实验时的代码与轨迹”\n`);
    assert.equal(existsSync(out), false);
  });
}

test('CLI 无 judgment 且只有辅助或嵌套轨迹时拒绝，保留已有 --out', t => {
  const root = mkdtempSync(join(tmpdir(), 'confirm-binding-empty-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const batch = join(root, 'fixture');
  mkdirSync(join(batch, 'nested'), { recursive: true });
  for (const name of ['F61-r1.snapshots.jsonl', 'F61-r1.actor.jsonl', 'nested/F61-r1.jsonl']) {
    writeFileSync(join(batch, name), '');
  }
  const out = join(root, 'report.json');
  writeFileSync(out, 'keep');
  const child = spawnSync(process.execPath, [fileURLToPath(new URL('./confirm_binding.mjs', import.meta.url)),
    '--dir', batch, '--out', out], { encoding: 'utf8' });
  assert.equal(child.status, 3, child.stderr);
  assert.equal(child.stdout, '');
  assert.match(child.stderr, /^缺轨迹：fixture 缺 1\/\? 个逐次轨迹/);
  assert.equal(child.stderr.trim().split('\n').length, 1);
  assert.equal(readFileSync(out, 'utf8'), 'keep');
});
