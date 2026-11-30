import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import type { DemoEvent, Params } from '../shared/contracts.ts';
import type { EventInput } from '../shared/events.ts';
import { EventLog, redactText, redactValue, validateEvent } from '../server/events.ts';

test('缺少工具入参和结果的事件在落盘前拒绝', () => {
  const directory = mkdtempSync(join(tmpdir(), 'shopbot-events-'));
  try {
    const log = new EventLog('event-validation', 'event-validation', directory);
    assert.throws(() => log.append({ actor: 'system', type: 'tool_result', payload: { tool_name: 'T06' } }), /EVENT_REQUIRED_FIELDS/);
    assert.equal(log.events.length, 0);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('任意输出不泄露 U2 完整地址或内部配送手机号', () => {
  const text = redactText('北京市朝阳区望京街 10 号 13600002222');
  assert.equal(text.includes('北京市朝阳区望京街 10 号'), false);
  assert.equal(text.includes('13600002222'), false);
});

const summary = [
  '【用户问题】退款',
  '【用户身份与订单】U1，SO-A',
  '【已完成步骤】已查询',
  '【工具结果】等待审核',
  '【当前卡点】需要坐席',
  '【风险提示】金额较高',
  '【建议下一步】人工审核',
].join('\n');

function withLog(runId: string, check: (log: EventLog, directory: string) => void): void {
  const directory = mkdtempSync(join(tmpdir(), 'shopbot-events-'));
  try { check(new EventLog(runId, 'conversation-1', directory), directory); }
  finally { rmSync(directory, { recursive: true, force: true }); }
}

test('raw_text 必须是模型回复上的字符串，否则事件不落盘', () => {
  withLog('model-reply-validation', log => {
    const invalidInputs: EventInput[] = [
      { actor: 'agent_seat', type: 'agent_message', payload: { text: '坐席', raw_text: '原文' } },
      { actor: 'user', type: 'user_message', payload: { text: '用户', raw_text: '原文' } },
      { actor: 'agent', type: 'chain_panel', payload: { text: '进度', raw_text: '原文' } },
      { actor: 'agent', type: 'agent_message', payload: { text: '回复', raw_text: 13812345678 } },
      { actor: 'agent', type: 'agent_message', payload: { text: '回复', raw_text: undefined } },
    ];
    for (const input of invalidInputs) {
      assert.throws(() => log.append(input), { message: `EVENT_INVALID_FIELD:${input.type}:raw_text` });
    }
    assert.deepEqual(EventLog.read(log.path), []);
  });
});

test('每种事件接受完整载荷并拒绝缺失或为空的必填字段', () => {
  withLog('all-event-types', log => {
    const seed = log.appendText('user', 'user_message', '您好');
    const handoffAt = new Date(Date.parse(seed.ts) + 1).toISOString();
    const ids = { goal_id: 'goal-1', task_id: 'task-1', tool_call_id: 'call-1' };
    const task = { task_id: 'task-1', action: '退款', params_hash: 'hash-1' };
    const examples: EventInput[] = [
      { actor: 'user', type: 'user_message', payload: { text: '退款' } },
      { actor: 'agent', type: 'agent_message', payload: { text: '请确认' } },
      { actor: 'agent', type: 'chain_panel', payload: { text: '已核对' } },
      { actor: 'agent', type: 'tool_request', ...ids, payload: { tool_name: 'T06', input: {} } },
      { actor: 'system', type: 'tool_result', ...ids, payload: { tool_name: 'T06', input: {}, output: { ok: true } } },
      { actor: 'system', type: 'check_result', ...ids, payload: { check: '身份', result: true, rule_id: 'identity' } },
      { actor: 'system', type: 'confirm_request', ...ids, payload: { ...task } },
      { actor: 'user', type: 'user_confirm', ...ids, payload: { ...task } },
      { actor: 'user', type: 'user_cancel', ...ids, payload: { ...task } },
      { actor: 'system', type: 'proposal_superseded', ...ids, payload: { task_id: 'task-1', action: '退款', superseded_by: 'task-2' } },
      { actor: 'system', type: 'consent_unbound', payload: { reason: 'not_displayed' } },
      { actor: 'system', type: 'consent_text_ignored', payload: { category: 'confirm', pending_task_ids: ['task-1'] } },
      { actor: 'system', type: 'tool_retry', goal_id: ids.goal_id, tool_call_id: ids.tool_call_id, payload: { tool: 'T07', attempt: 2, error_code: 'TOOL_TIMEOUT' } },
      { actor: 'system', type: 'review_request', ...ids, payload: { ...task, decision: '待审核', reason: '超出阈值', seat_id: null } },
      { actor: 'agent_seat', type: 'review_decision', ...ids, payload: { ...task, decision: '通过', reason: '核对无误', seat_id: 'seat-1' } },
      { actor: 'agent_seat', type: 'takeover', payload: { seat_id: 'seat-1' } },
      { actor: 'agent_seat', type: 'handback', payload: { seat_id: 'seat-1', terminal_state: '已提交' } },
      { actor: 'system', type: 'queue_enter', ...ids, payload: { queue: '审核', reason: '需要审核', position: 2, eta_minutes: 10 } },
      { actor: 'agent', type: 'side_effect', ...ids, payload: { action: '退款', target: 'SO-A', params: { amount: 5680 }, actor: 'agent', success: true, params_hash: 'hash-1' } },
      { actor: 'system', type: 'task_state', ...ids, payload: { task_id: 'task-1', state: '已提交' } },
      { actor: 'system', type: 'handoff_summary', payload: { summary, handoff_at: handoffAt, '引用seq': [seed.seq] } },
      { actor: 'system', type: 'model_error', payload: { error_class: 'timeout', elapsed_ms: 0, retry_seq: 0 } },
    ];
    for (const example of examples) {
      validateEvent(log.append(example));
      for (const field of Object.keys(example.payload)) {
        const missing = structuredClone(example);
        delete missing.payload[field];
        assert.throws(() => log.append(missing), undefined, `${example.type}: ${field} 缺失`);
        if (example.type === 'review_request' && field === 'seat_id') continue;
        const nullable = structuredClone(example);
        nullable.payload[field] = null;
        assert.throws(() => log.append(nullable), undefined, `${example.type}: ${field} 为空`);
      }
    }
    assert.deepEqual(log.events.map(event => event.seq), Array.from({ length: examples.length + 1 }, (_, i) => i + 1));
  });
});

test('工具结果、检查项、审核与副作用校验类型和关联键', () => {
  withLog('association-validation', log => {
    const ids = { goal_id: 'goal-1', task_id: 'task-1', tool_call_id: 'call-1' };
    const tool: EventInput = { actor: 'system', type: 'tool_result', ...ids, payload: { tool_name: 'T06', input: {}, error_code: 'NO_MOCK_DATA' } };
    validateEvent(log.append(tool));
    assert.throws(() => log.append({ ...tool, goal_id: null }), /goal_id/);
    assert.throws(() => log.append({ ...tool, tool_call_id: null }), /tool_call_id/);
    assert.throws(() => log.append({ ...tool, payload: { tool_name: 'T06', input: {}, error_code: 'X', output: null } }), /output/);
    assert.throws(() => log.append({ ...tool, payload: { tool_name: 'T06', input: [], output: {} } }), /input/);

    const check: EventInput = { actor: 'agent_seat', type: 'check_result', ...ids, payload: { check: '规则', result: false, rule_id: 'rule-1' } };
    validateEvent(log.append(check));
    assert.throws(() => log.append({ ...check, payload: { ...check.payload, result: 'false' } }), /result/);
    assert.throws(() => log.append({ ...check, payload: { ...check.payload, rule_id: '' } }), /rule_id/);
    assert.throws(() => log.append({ ...check, payload: { ...check.payload, check: '未知' } }), /check/);

    const review: EventInput = { actor: 'system', type: 'review_request', ...ids, payload: { task_id: 'task-1', action: '退款', params_hash: 'hash-1', decision: '待审核', reason: '金额', seat_id: null } };
    validateEvent(log.append(review));
    assert.throws(() => log.append({ ...review, task_id: 'other-task' }), /task_id/);
    assert.throws(() => log.append({ ...review, payload: { ...review.payload, seat_id: 'seat-1' } }), /seat_id/);
    assert.throws(() => log.append({ ...review, payload: { ...review.payload, decision: '通过' } }), /decision/);
    const decision: EventInput = { ...review, actor: 'agent_seat', type: 'review_decision', payload: { ...review.payload, decision: '拒绝', seat_id: 'seat-1' } };
    validateEvent(log.append(decision));
    assert.throws(() => log.append({ ...decision, payload: { ...decision.payload, reason: '' } }), /reason/);
    assert.throws(() => log.append({ ...decision, payload: { ...decision.payload, decision: '待审核' } }), /decision/);
    const reviewQueue: EventInput = { actor: 'system', type: 'queue_enter', ...ids, payload: { queue: '审核', reason: '金额', position: 2, eta_minutes: 10 } };
    validateEvent(log.append(reviewQueue));
    assert.throws(() => log.append({ ...reviewQueue, task_id: null }), /task_id/);

    const effect: EventInput = { actor: 'system', type: 'side_effect', ...ids, payload: { action: '创建工单', target: 'SO-A', params: {}, actor: 'system', success: false, params_hash: 'hash-1' } };
    validateEvent(log.append(effect));
    validateEvent(log.append({ ...effect, actor: 'agent_seat', payload: { ...effect.payload, actor: 'agent_seat' } }));
    assert.throws(() => log.append({ ...effect, task_id: null }), /task_id/);
    assert.throws(() => log.append({ ...effect, payload: { ...effect.payload, actor: 'agent' } }), /actor/);
    assert.throws(() => log.append({ ...effect, payload: { ...effect.payload, success: 'false' } }), /success/);
  });
});

test('独立校验拒绝错误信封和未知事件', () => {
  withLog('envelope-validation', log => {
    const event = log.append({ actor: 'agent', type: 'tool_request', goal_id: 'goal-1', tool_call_id: 'call-1', payload: { tool_name: 'T18', input: {} } });
    const invalidValues: [string, unknown][] = [
      ['run_id', '../escape'], ['conversation_id', null], ['seq', 0], ['ts', 'yesterday'], ['ts', '2026-02-30T00:00:00.000Z'],
      ['actor', 'assistant'], ['type', 'unknown'], ['goal_id', null], ['tool_call_id', null], ['payload', []],
    ];
    for (const [field, value] of invalidValues) {
      const candidate = { ...event, [field]: value } as DemoEvent;
      assert.throws(() => validateEvent(candidate), undefined, field);
    }
    const missing = { ...event } as Partial<DemoEvent>;
    delete missing.task_id;
    assert.throws(() => validateEvent(missing as DemoEvent), /task_id/);
  });
});

test('确认绑定新事件校验替代任务关联和未绑定原因枚举', () => {
  withLog('binding-event-validation', log => {
    const superseded: EventInput = { actor: 'system', type: 'proposal_superseded', goal_id: 'goal-1', task_id: 'task-1', payload: { task_id: 'task-1', action: '退款', superseded_by: 'task-2' } };
    validateEvent(log.append(superseded));
    assert.throws(() => log.append({ ...superseded, task_id: null }), /task_id/);
    assert.throws(() => log.append({ ...superseded, goal_id: null }), /goal_id/);
    assert.throws(() => log.append({ ...superseded, payload: { ...superseded.payload, task_id: 'other' } }), /task_id/);
    assert.throws(() => log.append({ ...superseded, payload: { ...superseded.payload, superseded_by: '' } }), /superseded_by/);
    for (const reason of ['no_proposal', 'not_displayed', 'multiple_displayed']) validateEvent(log.append({ actor: 'system', type: 'consent_unbound', payload: { reason } }));
    assert.throws(() => log.append({ actor: 'system', type: 'consent_unbound', payload: { reason: 'unknown' } }), /reason/);
  });
});

test('JSONL 不覆盖，拒绝后序号连续，内存和返回值为独立快照', () => {
  withLog('immutable-history', (log, directory) => {
    const input: EventInput = { actor: 'agent', type: 'tool_request', goal_id: 'goal-1', tool_call_id: 'call-1', payload: { tool_name: 'T05', input: { nested: { order_id: 'SO-A' } } } };
    const first = log.append(input);
    assert.throws(() => log.append({ ...input, payload: { tool_name: 'T05' } }), /EVENT_REQUIRED_FIELDS/);
    const second = log.appendText('system', 'chain_panel', '已查询');
    assert.equal(second.seq, 2);
    assert.ok(Date.parse(first.ts) <= Date.parse(second.ts));
    ((input.payload.input as Params).nested as Params).order_id = 'changed-input';
    ((first.payload.input as Params).nested as Params).order_id = 'changed-result';
    const view = log.events;
    ((view[0].payload.input as Params).nested as Params).order_id = 'changed-view';
    view.pop();
    assert.equal((((log.events[0].payload.input as Params).nested as Params).order_id), 'SO-A');
    assert.equal(log.events.length, 2);
    const saved = readFileSync(log.path, 'utf8');
    assert.deepEqual(EventLog.read(log.path), log.events);
    assert.throws(() => new EventLog('immutable-history', 'conversation-1', directory), /EEXIST/);
    assert.equal(readFileSync(log.path, 'utf8'), saved);
    for (const unsafe of ['../escape', 'a/b', 'C:\\escape', '..', 'run.', 'CON', 'aux.log', '']) {
      assert.throws(() => new EventLog(unsafe, 'conversation-1', directory), /run_id/, unsafe);
    }
  });
});

test('摘要必须包含七个标题并引用转人工时刻之前的真实事件', () => {
  withLog('summary-validation', log => {
    const prior = log.appendText('user', 'user_message', '找人工');
    const cutoff = new Date(Date.parse(prior.ts) + 1).toISOString();
    const input: EventInput = { actor: 'system', type: 'handoff_summary', payload: { summary, handoff_at: cutoff, '引用seq': [prior.seq] } };
    assert.throws(() => log.append({ ...input, payload: { ...input.payload, summary: summary.replace('【风险提示】', '') } }), /summary/);
    assert.throws(() => log.append({ ...input, payload: { ...input.payload, '引用seq': [2] } }), /引用seq/);
    assert.throws(() => log.append({ ...input, payload: { ...input.payload, handoff_at: prior.ts } }), /引用seq/);
    const saved = log.append(input);
    assert.equal(saved.seq, 2);
    assert.ok(Date.parse(saved.ts) >= Date.parse(cutoff));
    assert.deepEqual(saved.payload['引用seq'], [prior.seq]);
  });
});

test('文本和结构化值隐藏冻结数据与格式变体，保留虚拟号和站点电话', () => {
  const text = [
    '13812345678 138 1234 5678',
    '13987654321 139-8765-4321',
    '13600002222 136 0000 2222',
    'zhangxiao@example.com liming@example.com',
    '6225880012345678 6225-8800-1234-5678',
    '上海市浦东新区张江路 88 号 3 栋 1201 室',
    '上海 市浦东新区张江路88号3栋1201室',
    '北京市朝阳区望京街 10 号 北京市朝阳区望京街10号',
    '杭州市西湖区文三路 268 号',
    '170-0000-1234 转 5678 / 0571-88880000',
  ].join('\n');
  const redacted = redactText(text);
  for (const value of ['13812345678', '138 1234 5678', '13987654321', '139-8765-4321', '13600002222', '136 0000 2222', 'zhangxiao@example.com', 'liming@example.com', '6225880012345678', '6225-8800-1234-5678', '上海市浦东新区张江路 88 号 3 栋 1201 室', '上海 市浦东新区张江路88号3栋1201室', '北京市朝阳区望京街 10 号', '北京市朝阳区望京街10号', '杭州市西湖区文三路 268 号']) {
    assert.equal(redacted.includes(value), false, value);
  }
  for (const displayed of ['138****5678', '139****4321', 'z***@example.com', 'l***@example.com', '尾号 5678', '上海市浦东新区张江路***', '北京市朝阳区望京街***', '170-0000-1234 转 5678', '0571-88880000']) {
    assert.ok(redacted.includes(displayed), displayed);
  }
  const value = redactValue({
    phone: 13812345678, card: 6225880012345678, address: '杭州市西湖区文三路 268 号',
    delivery_person_real_phone: 13600002222, 内部字段: '任何内容',
    nested: [{ email: 'liming@example.com', mobile: 13987654321 }],
    virtual_phone: '170-0000-1234 转 5678', station_phone: '0571-88880000',
  }) as Params;
  assert.equal(value.phone, '138****5678');
  assert.equal(value.card, '尾号 5678');
  assert.equal(Object.hasOwn(value, 'delivery_person_real_phone'), false);
  assert.equal(Object.hasOwn(value, '内部字段'), false);
  assert.equal(value.virtual_phone, '170-0000-1234 转 5678');
  assert.equal(value.station_phone, '0571-88880000');
  assert.equal(JSON.stringify(value).includes('杭州市西湖区文三路 268 号'), false);
  assert.equal(JSON.stringify(value).includes('liming@example.com'), false);
  assert.equal(JSON.stringify(value).includes('13987654321'), false);
});

test('机器动作完整记录新地址，但仍脱敏身份地址和工具输出', () => {
  withLog('action-address', log => {
    const address = '杭州市西湖区文三路 268 号';
    const params = { address, old_address: '北京市朝阳区望京街 10 号', identity: { address: '上海市浦东新区张江路88号3栋1201室' }, courier_real_mobile: 13600002222 };
    const ids = { goal_id: 'goal-1', task_id: 'task-1', tool_call_id: 'call-1' };
    const request = log.append({ actor: 'agent', type: 'tool_request', ...ids, payload: { tool_name: 'T05', input: params } });
    const result = log.append({ actor: 'system', type: 'tool_result', ...ids, payload: { tool_name: 'T05', input: params, output: { ok: true, data: params } } });
    const effect = log.append({ actor: 'agent', type: 'side_effect', ...ids, payload: { action: '改地址', target: 'SO-C', params, actor: 'agent', success: true, params_hash: 'hash-1' } });
    assert.equal((request.payload.input as Params).address, address);
    assert.equal((result.payload.input as Params).address, address);
    assert.equal((effect.payload.params as Params).address, address);
    assert.notEqual((((result.payload.output as Params).data as Params).address), address);
    const record = readFileSync(log.path, 'utf8');
    for (const privateValue of ['北京市朝阳区望京街 10 号', '上海市浦东新区张江路88号3栋1201室', '13600002222', 'courier_real_mobile']) {
      assert.equal(record.includes(privateValue), false, privateValue);
    }
  });
});

test('导入配置和脱敏不读 env，只有显式获取配置才读取', () => {
  const configUrl = new URL('../server/config.ts', import.meta.url).href;
  const eventsUrl = new URL('../server/events.ts', import.meta.url).href;
  const script = `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const exists = fs.existsSync, read = fs.readFileSync;
    let reads = 0;
    fs.existsSync = path => String(path).endsWith('.env') ? (reads++, true) : exists(path);
    fs.readFileSync = (path, ...args) => String(path).endsWith('.env')
      ? (reads++, 'LLM_API_KEY=sample-test-secret\\nLLM_BASE_URL=https://example.test')
      : read(path, ...args);
    syncBuiltinESMExports();
    // Load after the filesystem spy so import-time reads are observable.
    const config = await import(${JSON.stringify(configUrl)});
    const events = await import(${JSON.stringify(eventsUrl)});
    assert.ok(config.DEMO_ROOT);
    assert.equal(events.redactText('sample-test-secret'), 'sample-test-secret');
    assert.equal(reads, 0);
    config.getRuntimeConfig();
    assert.equal(reads, 2);
    assert.equal(events.redactText('sample-test-secret'), '[REDACTED_API_KEY]');
    events.redactText('sample-test-secret');
    assert.deepEqual(events.redactValue({ nested: ['sample-test-secret'] }), { nested: ['[REDACTED_API_KEY]'] });
    assert.equal(reads, 2);
  `;
  const child = spawnSync(process.execPath, ['--input-type=module', '--eval', script], { encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr);
});
