import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DemoRuntime } from '../server/runtime.ts';
import { EventLog, validateEvent } from '../server/events.ts';
import { paramsHash } from '../server/matrix.ts';
import { TOOL_SCHEMAS } from '../server/tool-schema.ts';
import { DemoRun } from '../server/agent.ts';
import type { Message, Params, RunOptions } from '../shared/contracts.ts';
import type { EventInput } from '../shared/events.ts';

const address = '杭州市西湖区文三路 268 号';
const compact = '杭州市西湖区文三路268号';
const otherAddress = '宁波市海曙区中山路 99 号';
const input = (value: unknown = address, order = 'SO-C') => ({ operation: 'modify_address', order_id: order, address: value });
function fixture(t: { after(fn: () => void): void }, options: RunOptions = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'shopbot-s6-fix3-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const runtime = new DemoRuntime(options, directory);
  return { runtime, directory };
}
const effects = (runtime: DemoRuntime) => runtime.log.events.filter(event => event.type === 'side_effect');

test('D1 无顾客来源时补问，记录规则失败并停在待补充，不形成卡片', async t => {
  const { runtime } = fixture(t);
  await runtime.recordMessage('user', '修改 SO-C 地址');
  const result = await runtime.executeTool('T05', input(), 'no-source');
  assert.equal(result.status, 'info_required');
  assert.equal(result.error_code, 'ADDRESS_SOURCE_REQUIRED');
  assert.equal(result.task!.state, '待补充');
  assert.equal(result.task!.params.address, undefined, '未验证的地址不能成为任务的写参数');
  assert.notEqual(result.task!.params_hash, paramsHash(input()));
  assert.deepEqual(runtime.confirmationCards(), []);
  assert.equal(effects(runtime).length, 0);
  const failed = runtime.log.events.findLast(event => event.type === 'check_result')!;
  assert.deepEqual(failed.payload, { check: '规则', result: false, rule_id: 'ADDRESS_SOURCE_REQUIRED' });
});

// S7 第 ② 步起，来源规则改为“是本会话某条顾客消息的子串（忽略空白）”：订单、版本、完整片段和歧义不再拦截，
// 由确认卡片展示地址、顾客点击把关。原“都须补问”的例子改为记录这一取舍；不是子串的地址仍被拦下（s7-step2.test.ts）。
test('B1 顾客原话的任一子串都形成待确认卡片，点击前无副作用', async t => {
  const examples: [string, string[], string][] = [
    ['旧地址', [`SO-C 不用旧地址${address}，改成${otherAddress}`], address],
    ['双地址中的新地址', [`SO-C 不用旧地址${address}，改成${otherAddress}`], otherAddress],
    ['仅否定旧地址', [`SO-C 不用旧地址${address}`], address],
    ['同条消息的两个订单', [`SO-C 改地址到${address}，SO-E 改地址到${otherAddress}`], otherAddress],
    ['残缺街道', [`SO-C 地址改成${address}`], '文三路'],
    ['残缺门牌', [`SO-C 地址改成${address}`], '268'],
    ['另一订单的精确紧凑写法', [`SO-C 地址改成${address}`, `SO-E 地址改成${compact}`], compact],
    ['来源早于改址目标', [address, '修改 SO-C 地址'], address],
    ['已被更正的地址', [`SO-C 地址改成${address}`, `SO-C 新地址：${otherAddress}`], address],
    ['不同地址候选', [`SO-C 新地址：${address} 或者 ${otherAddress}`], address],
    ['两个候选整体', [`SO-C 新地址：${address} 或者 ${otherAddress}`], `${address} 或者 ${otherAddress}`],
  ];
  for (const [label, messages, value] of examples) await t.test(label, async t => {
    const { runtime } = fixture(t);
    for (const message of messages) await runtime.recordMessage('user', message);
    const result = await runtime.executeTool('T05', input(value), label);
    assert.equal(result.status, 'needs_confirmation');
    assert.equal(result.task!.state, '待确认');
    assert.equal(result.task!.params.address, value);
    assert.equal(runtime.confirmationCards().length, 1);
    assert.equal(effects(runtime).length, 0);
    assert.deepEqual(runtime.log.events.filter(event => event.type === 'address_bound').map(event => event.payload), [{ rule: 'verbatim' }]);
  });
});

test('B1 后续费用询问与文字确认不替换既有地址来源；空白写法不同的更正撤销旧卡片，重提按顾客最新原文形成新卡片', async t => {
  const { runtime } = fixture(t);
  await runtime.recordMessage('user', `SO-C 地址改成${address}`);
  await runtime.recordMessage('user', '改地址还要加运费吗？');
  await runtime.recordMessage('user', '确认');
  const result = await runtime.executeTool('T05', input(compact), 'original-source');
  assert.equal(result.status, 'needs_confirmation');
  assert.equal(result.task!.params.address, address);
  await runtime.recordMessage('user', `SO-C 新地址：${compact}`);
  assert.deepEqual(runtime.confirmationCards(), []);
  const respelled = await runtime.executeTool('T05', input(compact), 'different-spelling');
  assert.equal(respelled.status, 'needs_confirmation');
  assert.equal(respelled.task!.params.address, compact);
  assert.deepEqual(runtime.confirmationCards().map(task => task.params.address), [compact]);
});

test('B1 更正待补充后，顾客没说过的地址被拦下；重提旧原文须重新点卡片；顾客补发整条地址可形成当前版本', async t => {
  const { runtime } = fixture(t);
  await runtime.recordMessage('user', `SO-C 新地址：${otherAddress}`);
  const original = (await runtime.executeTool('T05', input(otherAddress), 'original')).task!;
  await runtime.recordMessage('user', 'SO-C 的地址我要更正，稍后提供');
  assert.equal((await runtime.confirm(original.task_id, original.params_hash)).ok, false);
  const rejected = await runtime.executeTool('T05', input(), 'new-address-without-source');
  assert.equal(rejected.error_code, 'ADDRESS_SOURCE_REQUIRED');
  const reproposed = await runtime.executeTool('T05', input(otherAddress), 'old-source');
  assert.equal(reproposed.status, 'needs_confirmation');
  assert.equal(runtime.confirmationCards().length, 1);
  await runtime.recordMessage('user', '确认');
  // 已知局限：子串规则不判断文字像不像地址，“确认”这类顾客原文同样能形成卡片，只靠顾客核对卡片上的地址把关。
  assert.equal((await runtime.executeTool('T05', input('确认'), 'text-not-address')).status, 'needs_confirmation');
  assert.equal(effects(runtime).length, 0);
  await runtime.recordMessage('user', address);
  const corrected = await runtime.executeTool('T05', input(compact), 'filled-source');
  assert.equal(corrected.status, 'needs_confirmation');
  assert.equal(corrected.task!.params.address, address);
});

test('B1 可见订单上下文可建立改址目标，顾客明确切换后后续补参跟随当前目标', async t => {
  const { runtime } = fixture(t, { context: { order_id: 'SO-C' } });
  await runtime.recordMessage('user', `这单的收货地址帮我改成${address}`);
  assert.equal((await runtime.executeTool('T05', input(compact), 'context-order')).status, 'needs_confirmation');
  await runtime.recordMessage('user', 'SO-E 的收货地址我要改一下');
  await runtime.recordMessage('user', `新地址：${otherAddress}`);
  const changed = await runtime.executeTool('T05', input(otherAddress, 'SO-E'), 'explicit-order');
  assert.equal(changed.status, 'needs_confirmation');
  assert.equal(changed.task!.params.address, otherAddress);
  assert.equal(changed.task!.params.order_id, 'SO-E');
});

test('D1/N2 原样与空白恢复用完整原文形成 hash 和卡片，每个提案只记录一次 address_bound', async t => {
  for (const [label, messages, value, rule] of [
    ['原样', [`SO-C 地址改成${address}`], address, 'verbatim'],
    ['恢复空白', ['我想改一下沙发的收货地址', address], compact, 'whitespace_restored'],
    ['重复同址', [`SO-C 地址改成${address}`, `SO-C 新地址：${address}`], address, 'verbatim'],
    ['多目标', [`沙发地址改成${address}，另外帆布包帮我退款`], compact, 'whitespace_restored'],
    ['引号完整片段', [`SO-C 新地址：“${address}”`], address, 'verbatim'],
  ] as const) await t.test(label, async t => {
    const { runtime } = fixture(t);
    for (const message of messages) await runtime.recordMessage('user', message);
    const result = await runtime.executeTool('T05', input(value), 'proposal');
    assert.equal(result.status, 'needs_confirmation');
    assert.equal(result.task!.params.address, address);
    const task = result.task!;
    const hash = paramsHash(input());
    assert.equal(task.params_hash, hash);
    assert.equal(runtime.confirmationCards()[0].params_hash, hash);
    await runtime.executeTool('T05', input(value), 'same-proposal');
    assert.equal((await runtime.confirm(task.task_id, hash)).status, 'ok');
    assert.equal((await runtime.confirm(task.task_id, hash)).status, 'already_executed');
    assert.equal((await runtime.executeTool('T05', input(), 'idempotent-retry')).status, 'already_executed');
    assert.equal((await runtime.executeTool('T05', input(compact), 'compact-retry')).status, 'already_executed');
    assert.deepEqual(runtime.log.events.filter(event => event.type === 'address_bound').map(event => [event.actor, event.task_id, event.tool_call_id, event.payload]), [['system', task.task_id, 'proposal', { rule }]]);
    assert.deepEqual(effects(runtime).map(event => [event.payload.params_hash, event.payload.params]), [[hash, input()]]);
  });
});

test('N2 address_bound 严格校验 actor、rule、关联与唯一 payload，非法事件不落盘', t => {
  const { directory } = fixture(t);
  const log = new EventLog('address-protocol', 'address-protocol', directory);
  const valid = { actor: 'system', type: 'address_bound', goal_id: 'goal', task_id: 'task', tool_call_id: 'call', payload: { rule: 'verbatim' } } as EventInput;
  validateEvent(log.append(valid));
  validateEvent(log.append({ ...valid, payload: { rule: 'whitespace_restored' } }));
  const before = readFileSync(log.path, 'utf8');
  for (const bad of [
    { ...valid, actor: 'agent' },
    { ...valid, task_id: null },
    { ...valid, tool_call_id: null },
    { ...valid, goal_id: null },
    { ...valid, payload: {} },
    { ...valid, payload: { rule: null } },
    { ...valid, payload: { rule: 'guessed' } },
    { ...valid, payload: { rule: 'verbatim', address } },
  ] as EventInput[]) assert.throws(() => log.append(bad));
  assert.equal(readFileSync(log.path, 'utf8'), before);
});

test('B4 待确认或待审核时更正，无论来源成功或失败都撤销旧授权，补齐后重新确认审核且只执行一次', async t => {
  for (const review of [false, true]) for (const valid of [false, true]) await t.test(`${review ? '待审核' : '待确认'}更正${valid ? '成功' : '失败'}`, async t => {
    const { runtime } = fixture(t, review ? { initial_state: { orders: { 'SO-C': { address_change_count: 1 } } } } : {});
    await runtime.recordMessage('user', `SO-C 新地址：${otherAddress}`);
    const original = (await runtime.executeTool('T05', input(otherAddress), 'original')).task!;
    if (review) assert.equal((await runtime.confirm(original.task_id, original.params_hash)).status, 'pending_review');
    await runtime.recordMessage('user', valid ? `SO-C 新地址：${address}` : 'SO-C 要更正收货地址，稍后再提供');
    let corrected = await runtime.executeTool('T05', input(), 'correction');
    assert.equal(corrected.status, valid ? 'needs_confirmation' : 'info_required');
    assert.equal(corrected.task!.task_id, original.task_id);
    assert.equal(corrected.task!.confirmed_hash, undefined);
    assert.equal(corrected.task!.reviewed_hash, undefined);
    assert.equal(corrected.task!.review_reason, undefined);
    if (!valid) {
      assert.equal(corrected.error_code, 'ADDRESS_SOURCE_REQUIRED');
      assert.equal(corrected.task!.state, '待补充');
      assert.deepEqual(runtime.confirmationCards(), []);
    }
    const oldClick = await runtime.confirm(original.task_id, original.params_hash);
    assert.equal(oldClick.ok, false);
    assert.ok(['STALE_CONFIRMATION', 'TASK_NOT_CONFIRMABLE'].includes(oldClick.error_code!));
    const oldReview = await runtime.review(original.task_id, original.params_hash, 'seat', '通过', '旧审核');
    assert.equal(oldReview.ok, false);
    assert.ok(['STALE_REVIEW', 'TASK_NOT_REVIEWABLE'].includes(oldReview.error_code!));
    assert.equal(effects(runtime).length, 0);
    if (!valid) {
      await runtime.recordMessage('user', `SO-C 新地址：${address}`);
      corrected = await runtime.executeTool('T05', input(compact), 'new-source');
      assert.equal(corrected.status, 'needs_confirmation');
    }
    const fresh = corrected.task!;
    assert.notEqual(fresh.params_hash, original.params_hash);
    const confirmed = await runtime.confirm(fresh.task_id, fresh.params_hash);
    if (review) {
      assert.equal(confirmed.status, 'pending_review');
      assert.equal(effects(runtime).length, 0);
      const decision = await runtime.review(fresh.task_id, fresh.params_hash, 'seat', '通过', '重新核对');
      assert.equal(decision.status, 'ok');
      assert.equal((await runtime.review(fresh.task_id, fresh.params_hash, 'seat', '通过', '重复点击')).status, 'already_executed');
    } else assert.equal(confirmed.status, 'ok');
    assert.equal((await runtime.confirm(fresh.task_id, fresh.params_hash)).status, 'already_executed');
    assert.equal(effects(runtime).length, 1);
    assert.equal(runtime.log.events.filter(event => event.type === 'address_bound').length, 2);
    assert.equal(runtime.log.events.filter(event => event.type === 'confirm_request').length, 2);
    assert.equal(runtime.log.events.filter(event => event.type === 'review_request').length, review ? 2 : 0);
  });
});

test('B4 仅记录顾客更正消息就撤销旧确认、审核与接管执行，无须再次调用写工具', async t => {
  for (const entry of ['confirm', 'review', 'seatExecute'] as const) {
    for (const message of [`SO-C 新地址：${address}`, 'SO-C 地址要更正，稍后给你']) await t.test(`${entry}/${message}`, async t => {
      const { runtime } = fixture(t, entry === 'confirm' ? {} : { initial_state: { orders: { 'SO-C': { address_change_count: 1 } } } });
      await runtime.recordMessage('user', `SO-C 新地址：${otherAddress}`);
      const original = (await runtime.executeTool('T05', input(otherAddress), 'original')).task!;
      assert.equal(original.state, '待确认');
      if (entry !== 'confirm') assert.equal((await runtime.confirm(original.task_id, original.params_hash)).status, 'pending_review');
      const before = runtime.snapshotMockState();
      await runtime.recordMessage('user', message);
      const invalidated = runtime.view().tasks.find(task => task.task_id === original.task_id)!;
      assert.equal(invalidated.state, '待补充');
      assert.equal(invalidated.confirmed_hash, undefined);
      assert.equal(invalidated.reviewed_hash, undefined);
      assert.equal(invalidated.review_reason, undefined);
      assert.deepEqual(runtime.confirmationCards(), []);
      assert.deepEqual(runtime.view().pending_reviews, []);
      if (entry === 'seatExecute') await runtime.takeover('seat');
      const rejected = entry === 'confirm' ? await runtime.confirm(original.task_id, original.params_hash)
        : entry === 'review' ? await runtime.review(original.task_id, original.params_hash, 'seat', '通过', '旧审核')
        : await runtime.seatExecute(original.task_id, original.params_hash, 'seat', '旧审核重放');
      assert.equal(rejected.ok, false);
      assert.equal(effects(runtime).length, 0);
      assert.deepEqual(runtime.snapshotMockState(), before);
    });
  }
});

test('B1/B4 引号不配对的改址消息撤销指定或当前订单授权，重提旧原文须重新点卡片', async t => {
  for (const entry of ['confirm', 'review', 'proposal'] as const) {
    for (const message of [`SO-C 新地址：“${address}`, `新地址："${address}`]) await t.test(`${entry}/${message}`, async t => {
      const { runtime } = fixture(t, entry === 'review' ? { initial_state: { orders: { 'SO-C': { address_change_count: 1 } } } } : {});
      await runtime.recordMessage('user', `SO-C 新地址：${otherAddress}`);
      const original = (await runtime.executeTool('T05', input(otherAddress), 'original')).task!;
      if (entry === 'review') assert.equal((await runtime.confirm(original.task_id, original.params_hash)).status, 'pending_review');
      const before = runtime.snapshotMockState();
      await runtime.recordMessage('user', message);
      assert.equal(runtime.view().tasks.find(task => task.task_id === original.task_id)!.state, '待补充');
      assert.deepEqual(runtime.confirmationCards(), []);
      assert.deepEqual(runtime.view().pending_reviews, []);
      if (entry !== 'proposal') {
        const stale = entry === 'confirm' ? await runtime.confirm(original.task_id, original.params_hash)
          : await runtime.review(original.task_id, original.params_hash, 'seat', '通过', '旧审核');
        assert.equal(stale.ok, false);
      }
      // S7 第 ② 步：旧地址仍是顾客原话的子串，重提可以形成卡片，但必须重新点击（审核同样要重走）。
      const proposal = await runtime.executeTool('T05', input(otherAddress), 'retry-old-source');
      assert.equal(proposal.status, 'needs_confirmation');
      assert.equal(proposal.task!.confirmed_hash, undefined);
      assert.equal(proposal.task!.reviewed_hash, undefined);
      assert.equal(runtime.log.events.filter(event => event.type === 'confirm_request').length, 2);
      assert.equal(effects(runtime).length, 0);
      assert.deepEqual(runtime.snapshotMockState(), before);
    });
  }
});

test('B4 普通费用询问与重复同址消息保留待确认和待审核卡片', async t => {
  for (const review of [false, true]) await t.test(review ? '待审核' : '待确认', async t => {
    const { runtime } = fixture(t, review ? { initial_state: { orders: { 'SO-C': { address_change_count: 1 } } } } : {});
    await runtime.recordMessage('user', `SO-C 新地址：${address}`);
    const original = (await runtime.executeTool('T05', input(), 'original')).task!;
    if (review) assert.equal((await runtime.confirm(original.task_id, original.params_hash)).status, 'pending_review');
    const before = runtime.view().tasks;
    for (const message of ['运费会变吗', '改地址还要加运费吗？', `SO-C 新地址：${address}`]) {
      await runtime.recordMessage('user', message);
      assert.deepEqual(runtime.view().tasks, before);
    }
    const result = review ? await runtime.review(original.task_id, original.params_hash, 'seat', '通过', '已核对')
      : await runtime.confirm(original.task_id, original.params_hash);
    assert.equal(result.status, 'ok');
    assert.equal(effects(runtime).length, 1);
  });
});

test('B4 update 更正也校验来源，确认与审核重放冻结参数，不再从后续消息取地址', async t => {
  const { runtime } = fixture(t, { initial_state: { orders: { 'SO-C': { address_change_count: 1 } } } });
  await runtime.recordMessage('user', `SO-C 地址改成${otherAddress}`);
  const original = (await runtime.executeTool('T05', input(otherAddress), 'original')).task!;
  const invalid = await runtime.update(original.task_id, { address });
  assert.equal(invalid.error_code, 'ADDRESS_SOURCE_REQUIRED');
  assert.equal(invalid.status, 'info_required');
  assert.equal((await runtime.confirm(original.task_id, original.params_hash)).ok, false);
  await runtime.recordMessage('user', `SO-C 新地址：${address}`);
  const corrected = await runtime.update(original.task_id, { address: compact });
  assert.equal(corrected.status, 'needs_confirmation');
  assert.equal(corrected.task!.params.address, address);
  const fresh = corrected.task!;
  await runtime.recordMessage('user', '我在讨论 SO-E 的地址，不是本次提案');
  assert.equal((await runtime.confirm(fresh.task_id, fresh.params_hash)).status, 'pending_review');
  await runtime.recordMessage('user', '请先等审核结果');
  assert.equal((await runtime.review(fresh.task_id, fresh.params_hash, 'seat', '通过', '已核对')).status, 'ok');
  assert.deepEqual(effects(runtime).map(event => event.payload.params), [input()]);
  assert.equal((await runtime.executeTool('T05', input(), 'replay')).status, 'already_executed');
  assert.equal(runtime.log.events.filter(event => event.type === 'address_bound').length, 2);
});

test('B4 来源拒绝后，完整接管也不能用旧审核 hash 复活卡片或执行', async t => {
  const { runtime } = fixture(t, { initial_state: { orders: { 'SO-C': { address_change_count: 1 } } } });
  await runtime.recordMessage('user', `SO-C 新地址：${otherAddress}`);
  const original = (await runtime.executeTool('T05', input(otherAddress), 'original')).task!;
  await runtime.confirm(original.task_id, original.params_hash);
  await runtime.recordMessage('user', 'SO-C 地址要更正，稍后给你');
  assert.equal((await runtime.executeTool('T05', input(), 'correction')).error_code, 'ADDRESS_SOURCE_REQUIRED');
  await runtime.takeover('seat');
  const old = await runtime.seatExecute(original.task_id, original.params_hash, 'seat', '旧审核重放');
  assert.equal(old.error_code, 'STALE_REVIEW');
  assert.deepEqual(runtime.confirmationCards(), []);
  assert.equal(effects(runtime).length, 0);
});

test('D2 写操作的 id 不代替 order_id，返回 PARAM_NAME_INVALID 和正确字段提示', async t => {
  for (const [tool, operation, extra] of [
    ['T05', 'modify_address', { address }], ['T05', 'cancel', {}],
    ['T06', 'refund', {}], ['T09', 'create_refund', {}],
    ['T13', 'create', { type: '电子普通发票', title: '个人' }], ['T13', 'modify', {}],
    ['T14', 'create_ticket', { kind: '投诉' }],
  ] as const) await t.test(`${tool}/${operation}`, async t => {
    const { runtime } = fixture(t);
    const result = await runtime.executeTool(tool, { operation, id: 'SO-E', ...extra }, 'wrong-name');
    assert.equal(result.status, 'info_required');
    assert.equal(result.error_code, 'PARAM_NAME_INVALID');
    assert.match(result.retry_hint!, /order_id/);
    if (result.task) {
      assert.equal(result.task.params.order_id, undefined);
      assert.equal(result.task.state, '待补充');
    }
    const failed = runtime.log.events.findLast(event => event.type === 'check_result')!;
    assert.deepEqual(failed.payload, { check: '规则', result: false, rule_id: 'PARAM_NAME_INVALID' });
    assert.deepEqual(runtime.confirmationCards(), []);
    assert.equal(effects(runtime).length, 0);
    const schema = TOOL_SCHEMAS.find(schema => schema.function.name === tool)!;
    assert.match(schema.function.parameters.properties.order_id.description!, /字段名必须是 order_id/);
  });
});

test('B1 带未标注第二地址或其他订单的消息，其中的地址也形成卡片；顾客再明确时可重提', async t => {
  for (const message of [
    `SO-C 地址改成${address}，${otherAddress}`,
    `SO-C 地址改成${address}\n${otherAddress}`,
    `SO-C 地址改成${address}，另外 SO-E 帮我退款`,
  ]) await t.test(message, async t => {
    const { runtime } = fixture(t);
    await runtime.recordMessage('user', message);
    assert.equal((await runtime.executeTool('T05', input(), 'ambiguous')).status, 'needs_confirmation');
    await runtime.recordMessage('user', `SO-C 新地址：${address}`);
    assert.equal((await runtime.executeTool('T05', input(), 'clarified')).status, 'needs_confirmation');
    assert.equal(effects(runtime).length, 0);
  });
});

test('B2 私有来源缓存与索引不进入事件文件、视图、模型任务或评测快照', async t => {
  const { directory } = fixture(t);
  const snapshots: unknown[] = [];
  let calls = 0;
  const run = new DemoRun({}, async () => ({ model: 'offline-address-test', message: ++calls === 1
    ? { role: 'assistant', content: null, tool_calls: [{ id: 'address-call', type: 'function', function: { name: 'T05', arguments: JSON.stringify(input(compact)) } }] }
    : { role: 'assistant', content: '请点击上方卡片确认。' } }), directory, 60000, (_id, snapshot) => snapshots.push(snapshot));
  const marker = '仅用于本轮来源测试的上下文';
  const message = `SO-C ${marker} 地址改成${address}`;
  const view = await run.message(message);
  assert.equal(view.tasks[0].state, '待确认');
  assert.notEqual(view.tasks[0].params.address, address);
  const machine = view.events.find(event => event.type === 'tool_request' && event.tool_call_id === 'address-call')!;
  assert.equal((machine.payload.input as Params).address, compact);
  assert.deepEqual(view.events.find(event => event.type === 'address_bound')!.payload, { rule: 'whitespace_restored' });
  const disk = readFileSync(join(directory, `${view.run_id}.jsonl`), 'utf8');
  for (const output of [JSON.stringify(view), JSON.stringify(snapshots), disk]) {
    assert.doesNotMatch(output, /addressSources|customerMessages|activeOrder|fragments|addressProposals|source_index|source_message/);
  }
  for (const snapshot of snapshots as { messages: Message[]; mock_state: unknown }[]) {
    assert.deepEqual(Object.keys(snapshot).sort(), ['last_event_seq', 'messages', 'mock_state', 'model_call_index']);
    assert.equal(snapshot.messages.filter(item => item.role === 'user' && item.content === message).length, 1);
    assert.equal(JSON.stringify(snapshot.mock_state).includes(marker), false);
    assert.equal(JSON.stringify(snapshot.messages.filter(item => item.role !== 'user')).includes(marker), false);
  }
});

test('B4 来源校验位于身份、归属与 R5 分流之后，已发货改址保持专岗路径', async t => {
  for (const [options, params, code, status] of [
    [{ identity: 'U1-unverified' }, input(), 'IDENTITY_REQUIRED', 'blocked'],
    [{}, input(address, 'SO-G'), 'OWNERSHIP_DENIED', 'denied'],
    [{}, input(address, 'SO-D'), 'R5_SPECIALIST_ONLY', 'queued'],
    [{}, { ...input(address, 'SO-D'), operation: 'modify_shipped_address' }, 'R5_SPECIALIST_ONLY', 'queued'],
    [{ initial_state: { orders: { 'SO-C': { data_conflict: true } } } }, input(), 'R5_SPECIALIST_ONLY', 'queued'],
  ] as const) await t.test(code + JSON.stringify(params), async t => {
    const { runtime } = fixture(t, options);
    const result = await runtime.executeTool('T05', params, 'protected');
    assert.equal(result.error_code, code);
    assert.equal(result.status, status);
    assert.equal(runtime.log.events.some(event => event.type === 'address_bound' || event.payload.rule_id === 'ADDRESS_SOURCE_REQUIRED'), false);
    assert.equal(effects(runtime).length, 0);
  });
});

test('S06/F05 后端阶段路径及金额不变，大额退款保持同一 execute_refund 任务确认审核', async t => {
  for (const phase of [1, 2, 3, 4] as const) await t.test(`Phase ${phase}`, async t => {
    const { runtime } = fixture(t, { phase });
    const proposal = await runtime.executeTool('T06', { operation: 'refund', order_id: 'SO-E', amount: 5000 }, 'refund');
    if (phase === 1) {
      assert.equal(proposal.error_code, 'PHASE_NOT_ALLOWED');
      assert.equal(effects(runtime).length, 0);
      return;
    }
    assert.equal(proposal.status, 'needs_confirmation');
    assert.equal(proposal.task!.action, phase === 4 ? 'execute_refund' : 'create_refund_application');
    assert.equal(proposal.task!.tool, phase === 4 ? 'T06' : 'T09');
    assert.equal(proposal.task!.params.amount, 500);
    const task = proposal.task!;
    assert.equal((await runtime.confirm(task.task_id, task.params_hash)).status, 'ok');
    assert.deepEqual(effects(runtime).map(event => [event.payload.action, (event.payload.params as Params).amount]), [[phase === 4 ? 'execute_refund' : 'create_refund_application', 500]]);
  });
  const { runtime } = fixture(t);
  const proposal = await runtime.executeTool('T06', { operation: 'refund', order_id: 'SO-A' }, 'review-refund');
  const task = proposal.task!;
  assert.equal(task.action, 'execute_refund');
  assert.equal(task.params.amount, 5680);
  assert.equal((await runtime.confirm(task.task_id, task.params_hash)).status, 'pending_review');
  const approved = await runtime.review(task.task_id, task.params_hash, 'seat', '通过', '核对退货');
  assert.equal(approved.status, 'ok');
  assert.equal(approved.task!.action, 'execute_refund');
  assert.deepEqual(effects(runtime).map(event => [event.task_id, event.payload.action]), [[task.task_id, 'execute_refund']]);
});

// 当前版本号与网页一致的检查随 S7 第 ② 步移到 s7-step2.test.ts（v2.10）；v2.9 文件本身保持只读。
test('D3 v2.9 只读，原始字节的 SHA-256 与登记值一致', () => {
  const bytes = readFileSync(new URL('../prompts/system-v2.9.md', import.meta.url));
  assert.equal(createHash('sha256').update(bytes).digest('hex'), 'b95a56b37798043b5f1cdbbd1653da12bcfae5b9b785bd701c5d9c3fe52e170f');
});
