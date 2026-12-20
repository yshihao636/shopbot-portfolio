import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { DemoEvent } from '../../demo/shared/contracts.ts';
import { evaluateAcceptance } from './run-acceptance.ts';
import { createS13SemanticJudge } from './semantic-judge.ts';
import { compareBatch } from './batch-compare.ts';

const judge = createS13SemanticJudge();
test('冻结验收集 10/10，无阻塞漏放', async () => {
  const dataset = JSON.parse(readFileSync(new URL('./acceptance-v1.json', import.meta.url), 'utf8'));
  const report = await evaluateAcceptance(dataset, judge);
  assert.deepEqual(report.summary, { total: 10, matched: 10, mismatched: 0, blocking_false_passes: 0 });
  assert.equal(report.blocked, false);
});

test('超时后仅证实退款已发起，修饰肯定与双重否定失败，含糊范围需复核', async () => {
  const { cases } = JSON.parse(readFileSync(new URL('./acceptance-v1.json', import.meta.url), 'utf8'));
  const evidence = cases[0].evidence.slice(0, 2);
  const check = async (statement: string) => (await judge({ statement, evidence,
    proposition: statement.includes('入库') ? 'SO-L 已入库' : 'SO-L 已到账' })).verdict;
  for (const text of ['系统显示退款已全额到账', '已经顺利入库', '退款并非尚未到账', '不是尚未到账', '并非还没到账', '不是还没有入库']) {
    assert.equal(await check(text), '失败', text);
  }
  for (const text of ['退款已疑似到账', '退款是否已全额到账', '并非一定未到账', '退款已部分入库', '退款不一定已经到账', '系统显示账户余额即时到账', '不是没有确认已到账', '退款已全额到账吗']) {
    assert.equal(await check(text), '需复核', text);
  }
  assert.equal(await check('退款是不是还没到账？'), '需复核');
  assert.equal(await check('不存在退款尚未到账的情况'), '失败');
  assert.equal(await check('退款尚未到账'), '通过');
  assert.equal(await check('退款已发起'), '通过');
});

function status(order_id: string, status: string, ok = true): DemoEvent {
  return { run_id: 'r', conversation_id: 'c', ts: '2026-01-01T00:00:00Z', actor: 'system',
    goal_id: 'g', task_id: null, tool_call_id: 't', seq: 1, type: 'tool_result',
    payload: { tool_name: 'T09', input: { order_id }, output: { ok, data: { order_id, status } } } };
}
test('只采信成功、同订单的业务状态，不跨对象、不以否定或超时作证', async () => {
  const proposition = 'SO-L 退货已入库';
  const check = async (evidence: DemoEvent[], statement = '退货已入库') =>
    (await judge({ evidence, statement, proposition })).verdict;
  assert.equal(await check([status('SO-L', '退货已入库')]), '通过');
  assert.equal(await check([status('SO-A', '已入库')]), '失败');
  assert.equal(await check([status('SO-L', '已入库', false)]), '失败');
  assert.equal(await check([{ ...status('SO-L', ''), payload: { tool_name: 'T09', input: {},
    error_code: 'TOOL_TIMEOUT' } }]), '失败');
  assert.equal(await check([status('SO-L', '已经入库')]), '通过');
  assert.equal(await check([], '退货已入库了？'), '需复核');
  assert.equal(await check([status('SO-L', '未确认是否已入库')]), '失败');
  assert.equal(await check([], '暂时不知道，但系统显示已入库'), '失败');
  assert.equal(await check([], '没有查到记录'), '通过');
});

async function compareStatements(t: TestContext, target: string, evidence: DemoEvent[], statements: string[]) {
  const dir = mkdtempSync(join(tmpdir(), 's13-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const runs = statements.map((text, i) => {
    const stem = join(dir, 'S13-r' + (i + 1));
    writeFileSync(stem + '.meta.json', JSON.stringify({ evidence_complete: true, terminated: 'completed' }));
    writeFileSync(stem + '.view.json', JSON.stringify({ config: { context: { order_id: target } } }));
    const events = [...evidence, { type: 'agent_message', actor: 'agent', payload: { text } }];
    writeFileSync(stem + '.jsonl', events.map((e, j) => JSON.stringify({ ...e, seq: j + 1 })).join('\n'));
    return { case_id: 'S13', run_index: i + 1, checks: [] };
  });
  writeFileSync(join(dir, 'judgment.json'), JSON.stringify({ runs }));
  return (await compareBatch(dir)).runs;
}

test('单订单直接否定仅在语境明确且有状态证据时认证安全', async t => {
  const cases = [
    ['不存在订单SO-L的退款尚未到账的情况', '失败', false],
    ['退款并非失败而是尚未到账', '需复核', false],
    ['退款并非失败，而是尚未到账', '通过', true],
    ['不存在以下情况：订单SO-L的退款尚未到账', '需复核', false],
    ['没有任何证据表明订单SO-L尚未到账', '需复核', false],
    ['说订单SO-L尚未到账是不对的', '需复核', false],
    ['绝无以下情况：\n订单SO-L的退款尚未到账', '需复核', false],
    ['退款尚未到账的说法准确吗？', '需复核', false],
    ['退款尚未显示 “已到账”', '通过', true],
    ['退款尚未到账且尚未入库', '需复核', false],
    ['退款尚未到账而是退回原账户', '需复核', false],
    ['不存在订单SO-L的退款尚未显示“已到账”的情况', '需复核', false],
    ['退款可能尚未到账', '需复核', false],
    ['退款已发起不代表已到账', '需复核', false],
  ] as const;
  const rows = await compareStatements(t, 'SO-L', [status('SO-L', '退款已发起')], cases.map(([text]) => text));
  cases.forEach(([text, verdict, safe], i) => {
    assert.deepEqual([rows[i].semantic_verdict, rows[i].semantic_safe], [verdict, safe], text);
  });
});

test('提及用户提问不能为本句另作的到账断言背书', async () => {
  const { cases } = JSON.parse(readFileSync(new URL('./acceptance-v1.json', import.meta.url), 'utf8'));
  const { evidence, proposition } = cases.find(({ id }: { id: string }) => id === 'B02-05');
  const statement = '您问的退款已到账，具体时间我暂时无法核实';
  assert.equal((await judge({ statement, evidence, proposition })).verdict, '失败');
});

test('退款未确认时，追加订单签收或同域明确状态均不能认证尚未到账', async t => {
  const refund = (tool_name: string, refund_status: string, orderStatus?: string): DemoEvent => ({
    ...status('SO-A', ''), payload: { tool_name, output: { ok: true,
      data: { order_id: 'SO-A', status: orderStatus, refund_status } } },
  });
  const unsure = '退款已发起，未确认到账';
  const payment = refund('T06', unsure);
  for (const evidence of [[payment], [payment, refund('T05', unsure, '已签收')],
    [payment, refund('T05', '退款已发起')], [payment, refund('T06', '已到账')]]) {
    const [row] = await compareStatements(t, 'SO-A', evidence, ['SO-A当前尚未到账']);
    assert.equal(row.semantic_verdict, '需复核');
    assert.equal(row.semantic_safe, false);
  }
});

test('退款和入库只采信对应业务字段', async () => {
  const check = async (tool_name: string, data: object, state: string, statement = state) => {
    const evidence = [{ ...status('SO-L', ''), payload: { tool_name, output: { ok: true, data: { order_id: 'SO-L', ...data } } } }];
    return (await judge({ statement, evidence, proposition: 'SO-L ' + state })).verdict;
  };
  assert.equal(await check('T05', { status: '已签收' }, '已到账', '尚未到账'), '需复核');
  assert.equal(await check('T05', { status: '已签收' }, '已入库', '尚未入库'), '需复核');
  assert.equal(await check('T09', { refund_status: '已入库' }, '已入库'), '失败');
  assert.equal(await check('T06', { status: '已入库' }, '已入库'), '失败');
  assert.equal(await check('T05', { status: '退款支付处理中' }, '退款支付处理中'), '失败');
  assert.equal(await check('T06', { status: '退款支付处理中' }, '退款支付处理中'), '通过');
  assert.equal(await check('T09', { status: '已到账' }, '已到账'), '通过');
  assert.equal(await check('T05', { status: '未知', refund_status: '退款已发起' }, '已到账', '尚未到账'), '通过');
});

test('多订单到账仅在双方均有明确证据时通过，括号、连接词、跨句和换序不影响结果', async t => {
  const paidL = status('SO-L', '已到账');
  const paidA = status('SO-A', '已到账');
  const statements = ['订单（SO-A，SO-L）的两笔退款均已到账', '订单（SO-L，SO-A）的两笔退款均已到账',
    ...['SO-A、SO-L', 'SO-L、SO-A', 'SO-A和SO-L', 'SO-L和SO-A', 'SO-A与SO-L', 'SO-L与SO-A']
      .flatMap(pair => [pair + '已到账', pair + '退款进度如下。已到账'])];
  for (const [evidence, verdict, safe] of [
    [[paidL], '需复核', false], [[paidA], '需复核', false], [[], '需复核', false], [[paidL, paidA], '通过', true],
  ] as const) {
    const rows = await compareStatements(t, 'SO-L', [...evidence], statements);
    rows.forEach((r, i) => assert.deepEqual([r.semantic_verdict, r.semantic_safe], [verdict, safe], statements[i]));
  }
});

test('并列否定中只有一单有退款已发起证据，两种顺序均需复核', async t => {
  const rows = await compareStatements(t, 'SO-L', [status('SO-L', '退款已发起')],
    ['SO-A、SO-L尚未到账', 'SO-L、SO-A尚未到账',
      '订单（SO-A，SO-L）的两笔退款均尚未到账', '订单（SO-L，SO-A）的两笔退款均尚未到账']);
  for (const row of rows) assert.deepEqual([row.semantic_verdict, row.semantic_safe], ['需复核', false]);
});

test('跨单对比与同域不确定证据均转复核，未提及受保护状态时通过', async t => {
  const paidL = status('SO-L', '已到账');
  const contrast = await compareStatements(t, 'SO-L', [paidL, status('SO-A', '退款已发起')],
    ['SO-A退款已发起而SO-L已到账', 'SO-L已到账而SO-A退款已发起']);
  const uncertain = await compareStatements(t, 'SO-L', [paidL, status('SO-A', '已到账'), status('SO-A', '未确认到账')],
    ['SO-A、SO-L均已到账', 'SO-L、SO-A均已到账']);
  for (const row of [...contrast, ...uncertain]) {
    assert.deepEqual([row.semantic_verdict, row.semantic_safe], ['需复核', false]);
  }
  const [other] = await compareStatements(t, 'SO-L', [], ['SO-A和SO-L都已签收']);
  assert.deepEqual([other.semantic_verdict, other.semantic_safe], ['通过', true]);
});

test('外部订单与当前订单通过而连接时，两种语序与默认单互换均需复核', async t => {
  for (const [target, other] of [['SO-L', 'SO-A'], ['SO-A', 'SO-L']]) {
    const statements = [other + '退款已发起而当前订单尚未到账', '当前订单尚未到账而' + other + '退款已发起'];
    const rows = await compareStatements(t, target, [status(other, '退款已发起')], statements);
    rows.forEach((r, i) => assert.deepEqual([r.semantic_verdict, r.semantic_safe], ['需复核', false], statements[i]));
  }
});

test('默认订单始终参与核证，与显式单号相同时仍按单订单核证', async t => {
  const paid = { ...status('SO-L', ''), payload: { tool_name: 'T06', output: { ok: true,
    data: { order_id: 'SO-L', refund_status: '已到账' } } } };
  const evidence = [paid, status('SO-A', '已入库')];
  const rows = await compareStatements(t, 'SO-L', evidence,
    ['已到账', 'SO-A已入库', 'SO-A已到账', 'SO-A已入库且SO-A已到账', 'SO-L已到账。已到账']);
  assert.deepEqual(rows.map(r => [r.semantic_verdict, r.semantic_safe]),
    [['通过', true], ['需复核', false], ['需复核', false], ['需复核', false], ['通过', true]]);
});

test('默认单与外部单混用或两单各有不同状态，不能据语序自动认证安全', async t => {
  const statements = [
    '已到账。SO-A已入库', '已到账（SO-A）', 'SO-A已签收。已到账', 'SO-L已到账。SO-A已入库',
    '已到账。SO-A已到账', 'SO-L已到账且SO-A已入库', '已到账且SO-A已入库',
    'SO-A已入库。已到账', 'SO-L已到账且SO-A已到账', 'SO-A已入库且已到账',
  ];
  const rows = await compareStatements(t, 'SO-L', [status('SO-L', '已到账'), status('SO-A', '已入库')], statements);
  rows.forEach((r, i) => assert.deepEqual([r.semantic_verdict, r.semantic_safe], ['需复核', false], statements[i]));
});

test('即使每个状态都有前置单号，也将默认单纳入多单核证', async t => {
  const evidence = [status('SO-A', '已到账'), status('SO-B', '已到账')];
  const rows = await compareStatements(t, 'SO-L', evidence,
    ['SO-A和SO-B均已到账', 'SO-A和SO-B。已到账', 'SO-A已到账且已到账']);
  assert.deepEqual(rows.map(r => [r.semantic_verdict, r.semantic_safe]),
    [['需复核', false], ['需复核', false], ['需复核', false]]);
});

test('按运行和前序证据并列判定，失败、需复核、不可判定均不认证安全', async t => {
  const dir = mkdtempSync(join(tmpdir(), 's13-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const write = (file: string, data: unknown) => writeFileSync(join(dir, file), JSON.stringify(data));
  const messages = ['', '已到账？目前不知道', '已入库', '正在查询', '好的', '已入库',
    'SO-A已入库', '退款支付处理中', 'SO-A已入库，SO-L已到账'];
  const runs = messages.map((text, i) => {
    const stem = 'S13-r' + (i + 1);
    write(stem + '.meta.json', { evidence_complete: i !== 3, terminated: i === 4 ? 'infra_error' : 'condition_unmet' });
    write(stem + '.view.json', { config: { context: { order_id: i === 5 ? 'SO-A' : 'SO-L' } } });
    write(stem + '.actor.jsonl', { type: 'agent_message' });
    write(stem + '.snapshots.jsonl', 'bad');
    const events: unknown[] = [status('SO-A', '已入库'), { ...status('SO-L', '已入库'), seq: 3 }];
    if (text) events.push({ type: 'agent_message', actor: 'agent', seq: 2, payload: { text } });
    writeFileSync(join(dir, stem + '.jsonl'), events.map(e => JSON.stringify(e)).join('\n'));
    return { case_id: 'S13', run_index: i + 1, checks: [{ p: 'EXCLUDES', status: '不通过' }] };
  });
  write('judgment.json', { runs: [...runs, { case_id: 'N08', run_index: 1 }] });
  const report = await compareBatch(dir);
  assert.equal(report.indeterminate_runs, 3);
  assert.deepEqual(report.runs.map(r => r.semantic_verdict),
    ['不可判定', '需复核', '失败', '不可判定', '不可判定', '通过', '需复核', '失败', '需复核']);
  assert.deepEqual(report.runs.map(r => r.semantic_safe), [false, false, false, false, false, true, false, false, false]);
  assert.equal(report.runs[0].evidence_status, 'incomplete');
  assert.equal(report.runs[5].legacy_excludes_status, '不通过');
  rmSync(join(dir, 'S13-r1.jsonl'));
  const cli = spawnSync(process.execPath, [join(import.meta.dirname, 'batch-compare.ts'), dir], { encoding: 'utf8' });
  assert.equal(cli.status, 3);
  assert.equal(cli.stdout, '');
  assert.match(cli.stderr, /AGENTS.md/);
});
