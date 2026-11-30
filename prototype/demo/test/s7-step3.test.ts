import assert from 'node:assert/strict';
import test from 'node:test';
import { sse } from './fixtures/sse.ts';
import { getModelProfile, MODEL_PROFILES } from '../server/model-profiles.ts';
import { createQwenModel } from '../server/model.ts';
import { TOOL_SCHEMAS } from '../server/tool-schema.ts';
import type { Message } from '../shared/contracts.ts';

// S7 第 ③ 步：DeepSeek、GLM 两个 profile（参数依据 3a 探针），以及流式分片里显式 null 字段的兼容。
const config = { model: 'relay-model', apiKey: 'fake-key', baseUrl: 'https://example.invalid/v1', hasModelCredentials: true };
const messages: Message[] = [{ role: 'user', content: '订单 SO-E 现在是什么状态？' }];
const args = '{"operation":"query","order_id":"SO-E"}';
// SGLang 风格：每个分片写出全部字段，没有值的写成 null（3a 探针里 GLM 中转站的上游即此格式）。
const nulls = { role: null, content: null, reasoning_content: null, tool_calls: null };
const chunk = (delta: object, finish_reason: string | null = null) => ({ id: 'c1', object: 'chat.completion.chunk', model: 'glm_for_coding',
  choices: [{ index: 0, delta: { ...nulls, ...delta }, finish_reason, matched_stop: null, logprobs: null }], usage: null });

test('流式分片里显式写成 null 的 role、工具 type 等字段按“未提供”处理', async () => {
  const errors: string[] = [];
  const model = createQwenModel({ config, sleep: async () => {}, fetch: async () => sse([
    chunk({ role: 'assistant', content: '' }),
    chunk({ tool_calls: [{ id: 'call_1', index: 0, type: 'function', function: { name: 'T05', arguments: '' } }] }),
    chunk({ tool_calls: [{ id: null, index: 0, type: null, function: { name: null, arguments: args } }] }),
    chunk({}, 'tool_calls'),
    { id: 'c1', model: 'glm_for_coding', choices: [], usage: { prompt_tokens: 5933, completion_tokens: 20, prompt_tokens_details: null, total_tokens: 5953, reasoning_tokens: 1 } },
  ]) });
  const result = await model(messages, error => errors.push(error.error_class));
  assert.deepEqual(errors, []);
  assert.deepEqual(result, { model: 'glm_for_coding', message: { role: 'assistant', content: '', tool_calls: [
    { id: 'call_1', type: 'function', function: { name: 'T05', arguments: args } }] } });
});

test('非 assistant 的 role、非 function 的工具类型仍判为无效回复', async () => {
  const deltas = [
    { role: 'user', content: '好的' },
    { role: 'assistant', tool_calls: [{ id: 'c', index: 0, type: 'custom', function: { name: 'T05', arguments: args } }] },
  ];
  for (const delta of deltas) {
    const errors: string[] = [];
    const model = createQwenModel({ config, sleep: async () => {}, fetch: async () => sse([{ model: 'm', choices: [{ delta, finish_reason: 'stop' }] }]) });
    await assert.rejects(model(messages, error => errors.push(error.error_class)), { message: 'MODEL_CALL_FAILED' });
    assert.deepEqual(errors, ['invalid_response', 'invalid_response', 'invalid_response']);
  }
});

test('deepseek、glm profile：请求体只多出各自的参数；环境变量、默认模型、超时按方案与 3a 探针', async () => {
  const expected = {
    deepseek: { temperature: 0.2, max_tokens: 8192 },
    glm: { temperature: 0.2, max_tokens: 4096, thinking: { type: 'disabled' } },
  };
  for (const [id, params] of Object.entries(expected)) {
    let body;
    const model = createQwenModel({ profile: getModelProfile(id), config, fetch: async (_url, init) => {
      body = init?.body;
      return sse([{ model: 'relay-model', choices: [{ delta: { role: 'assistant', content: '好的' }, finish_reason: 'stop' }] }]);
    } });
    await model(messages, () => {});
    assert.equal(body, JSON.stringify({ model: config.model, messages, tools: TOOL_SCHEMAS, tool_choice: 'auto',
      stream: true, stream_options: { include_usage: true }, ...params }), id);
  }
  assert.deepEqual(Object.keys(MODEL_PROFILES), ['qwen', 'deepseek', 'glm']);
  const { deepseek, glm } = MODEL_PROFILES;
  assert.deepEqual([deepseek.id, deepseek.baseUrlEnv, deepseek.apiKeyEnv, deepseek.modelEnv, deepseek.defaultModel, deepseek.viaRelay],
    ['deepseek', 'RELAY_BASE_URL', 'RELAY_API_KEY', 'DEEPSEEK_MODEL', 'deepseek-v4.1-flash', true]);
  assert.deepEqual([glm.id, glm.baseUrlEnv, glm.apiKeyEnv, glm.modelEnv, glm.defaultModel, glm.viaRelay],
    ['glm', 'GLM_BASE_URL', 'GLM_API_KEY', 'GLM_MODEL', 'glm-5.3-flash', true]);
  assert.deepEqual(deepseek.timeouts, { request_ms: 45_000, backend_step_ms: 180_000, runner_step_ms: 210_000 });
  assert.deepEqual(glm.timeouts, { request_ms: 60_000, backend_step_ms: 180_000, runner_step_ms: 210_000 });
});
