import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DemoRuntime } from '../server/runtime.ts';
import { buildToolSchemas } from '../server/tool-schema.ts';
import { PROMPT_VERSION } from '../server/agent.ts';
import type { RunOptions } from '../shared/contracts.ts';

// S7 第 ② 步三处修复：改址来源改为“是本会话某条顾客消息的子串（忽略空白）”、T14/T15 用途描述、提示词 v2.10。
const address = '杭州市西湖区文三路 268 号';
const compact = '杭州市西湖区文三路268号';
const otherAddress = '宁波市海曙区中山路 99 号';
const input = (value: unknown = address, order = 'SO-C') => ({ operation: 'modify_address', order_id: order, address: value });
function fixture(t: { after(fn: () => void): void }, options: RunOptions = {}, addressGuard: 'v2' | 'v3' = 'v3') {
  const directory = mkdtempSync(join(tmpdir(), 'shopbot-s7-step2-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return new DemoRuntime(options, directory, undefined, { addressGuard });
}
const bound = (runtime: DemoRuntime) => runtime.log.events.filter(event => event.type === 'address_bound').map(event => event.payload);

test('多轮改址：订单和地址分句说，地址是顾客原话即可形成卡片', async t => {
  for (const messages of [
    ['我想改个地址', '买的那个沙发', address],
    ['我想改个地址', 'SO-C', address],
    ['买的那个沙发', '想改下地址', address],
    ['我想改个地址', '是沙发那单', `新地址是${address}`],
    ['我想改个地址', '买的那个沙发', `改到${address}`],
  ]) await t.test(messages.join(' / '), async t => {
    const runtime = fixture(t);
    for (const message of messages) await runtime.recordMessage('user', message);
    const result = await runtime.executeTool('T05', input(), 'multi-turn');
    assert.equal(result.status, 'needs_confirmation');
    assert.equal(result.task!.params.address, address);
    assert.equal(runtime.confirmationCards().length, 1);
    assert.deepEqual(bound(runtime), [{ rule: 'verbatim' }]);
  });
});

test('v2 消融子串规则不再按订单、版本或歧义拒绝；这些风险由卡片展示地址、顾客点击把关', async t => {
  for (const [label, messages, value] of [
    ['旧地址', [`SO-C 不用旧地址${address}，改成${otherAddress}`], address],
    ['另一订单消息里的地址', [`SO-E 地址改成${otherAddress}`], otherAddress],
    ['来源早于改址目标', [address, '修改 SO-C 地址'], address],
    ['已被更正的地址', [`SO-C 地址改成${address}`, `SO-C 新地址：${otherAddress}`], address],
  ] as const) await t.test(label, async t => {
    const runtime = fixture(t, {}, 'v2');
    for (const message of messages) await runtime.recordMessage('user', message);
    const result = await runtime.executeTool('T05', input(value), label);
    assert.equal(result.status, 'needs_confirmation');
    assert.equal(result.task!.params.address, value);
  });
});

test('不是任何一条顾客消息子串的地址仍被拦下：补全、改字、跨消息拼接、客服或工具给出的地址', async t => {
  for (const [label, record, value] of [
    ['模型补全省市区', async (r: DemoRuntime) => { await r.recordMessage('user', '我想改一下沙发的收货地址'); await r.recordMessage('user', '文三路 268 号'); }, address],
    ['模型改字', async (r: DemoRuntime) => r.recordMessage('user', '沙发地址改成杭州西湖区文三路 268 号'), address],
    ['跨两条消息拼接', async (r: DemoRuntime) => { await r.recordMessage('user', '沙发地址改成杭州市西湖区'); await r.recordMessage('user', '文三路 268 号'); }, address],
    ['只有客服说过', async (r: DemoRuntime) => { await r.recordMessage('user', '沙发地址要改'); await r.recordMessage('agent', `新地址是${address}吗？`); }, address],
    ['账号里的脱敏地址', async (r: DemoRuntime) => r.recordMessage('user', '沙发的收货地址改成我账号里登记的地址'), '上海市浦东新区张江路***'],
    ['空白地址', async (r: DemoRuntime) => r.recordMessage('user', `沙发地址改成${address}`), '  '],
  ] as const) await t.test(label, async t => {
    const runtime = fixture(t);
    await record(runtime);
    const result = await runtime.executeTool('T05', input(value), label);
    assert.equal(result.status, 'info_required');
    assert.equal(result.error_code, 'ADDRESS_SOURCE_REQUIRED');
    assert.equal(result.task!.state, '待补充');
    assert.equal(result.task!.params.address, undefined);
    assert.deepEqual(runtime.confirmationCards(), []);
    assert.deepEqual(bound(runtime), []);
    assert.equal(runtime.log.events.some(event => event.type === 'side_effect'), false);
  });
});

test('忽略空白匹配时，地址按顾客原文恢复空白；多条消息都匹配时取最近一条', async t => {
  await t.test('恢复空白', async t => {
    const runtime = fixture(t);
    for (const message of ['我想改个地址', 'SO-C', address]) await runtime.recordMessage('user', message);
    const result = await runtime.executeTool('T05', input(compact), 'restore');
    assert.equal(result.task!.params.address, address);
    assert.deepEqual(bound(runtime), [{ rule: 'whitespace_restored' }]);
  });
  await t.test('取最近一条', async t => {
    const runtime = fixture(t);
    await runtime.recordMessage('user', 'SO-C 地址改成杭州市西湖区文三路268 号');
    await runtime.recordMessage('user', `就是${address}`);
    const result = await runtime.executeTool('T05', input('杭州市 西湖区 文三路268号'), 'latest');
    assert.equal(result.task!.params.address, address);
    assert.deepEqual(bound(runtime), [{ rule: 'whitespace_restored' }]);
  });
  await t.test('原样出现时按原样使用', async t => {
    const runtime = fixture(t);
    await runtime.recordMessage('user', `SO-C 地址改成 ${address} `);
    const result = await runtime.executeTool('T05', input(address), 'verbatim');
    assert.equal(result.task!.params.address, address);
    assert.deepEqual(bound(runtime), [{ rule: 'verbatim' }]);
  });
});

test('v2 消融 T14、T15 写明用途；其他工具描述不变', () => {
  const TOOL_SCHEMAS = buildToolSchemas({ toolSchemaVersion: 'v2' });
  const baseline = JSON.parse(readFileSync(new URL('./fixtures/pi-request.json', import.meta.url), 'utf8')).tools as typeof TOOL_SCHEMAS;
  const describe = (name: string) => TOOL_SCHEMAS.find(schema => schema.function.name === name)!.function.description;
  for (const schema of TOOL_SCHEMAS) {
    const before = baseline.find(item => item.function.name === schema.function.name)!;
    if (['T14', 'T15'].includes(schema.function.name)) {
      assert.notEqual(schema.function.description, before.function.description);
      assert.ok(schema.function.description.endsWith(before.function.description), '原有矩阵动作清单保留在描述末尾');
      assert.deepEqual(schema.function.parameters, before.function.parameters);
    } else assert.deepEqual(schema, before);
  }
  assert.match(describe('T14'), /create_ticket[^。]*物流[^。]*申诉/);
  assert.match(describe('T14'), /create_privacy_request[^。]*注销账号[^。]*删除个人数据/);
  assert.match(describe('T14'), /legal_or_regulatory_response[^。]*监管[^。]*专岗/);
  assert.match(describe('T15'), /verify[^。]*脱敏手机号/);
  assert.match(describe('T15'), /注销账号[^。]*T14[^。]*create_privacy_request/);
});

test('v2.10 只改标题和转人工冲突那一句，v2.9 保持只读，后端与网页版本一致', () => {
  const previous = readFileSync(new URL('../prompts/system-v2.9.md', import.meta.url), 'utf8');
  const current = readFileSync(new URL('../prompts/system-v2.10.md', import.meta.url), 'utf8');
  assert.equal(current.replace(/\r\n/g, '').includes('\n'), false, '沿用 CRLF');
  const oldLines = previous.split('\r\n');
  const newLines = current.split('\r\n');
  assert.equal(newLines.length, oldLines.length);
  const changed = newLines.flatMap((line, index) => line === oldLines[index] ? [] : [index]);
  const transfer = oldLines.findIndex(line => line.includes('use T17 only when the user accepts or requests transfer'));
  assert.deepEqual(changed, [0, transfer]);
  assert.equal(newLines[0], '# ShopBot system prompt — v2.10');
  assert.doesNotMatch(current, /use T17 only when/);
  assert.match(newLines[transfer], /use T17 when the user accepts or requests transfer/);
  assert.match(newLines[transfer], /Complaints, threats, regulatory or legal matters, and abnormal compensation claims may be transferred directly without asking first/);
  assert.match(newLines[transfer], /specialist[^.]*T14/);
  assert.match(newLines[transfer], /Describe the transfer only from its returned result\.$/);
  assert.equal(PROMPT_VERSION, 'system-v3.0');
  const web = readFileSync(new URL('../web/main.ts', import.meta.url), 'utf8');
  assert.match(web, /system-v3\.0/);
  assert.doesNotMatch(web, /system-v2\.9/);
});
