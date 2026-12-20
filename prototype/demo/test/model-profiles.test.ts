import { completionSse, sse } from './fixtures/sse.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { getModelProfile } from '../server/model-profiles.ts';
import { createQwenModel, type ModelCallTelemetry } from '../server/model.ts';
import { TOOL_SCHEMAS } from '../server/tool-schema.ts';
import type { Message } from '../shared/contracts.ts';

test('qwen profile sends the exact pre-profile request bytes', async () => {
  const config = { model: 'test-qwen', apiKey: 'fake-key', baseUrl: 'https://example.invalid/v1', hasModelCredentials: true };
  const messages: Message[] = [{ role: 'user', content: '请查询订单。' }];
  const expected = JSON.stringify({ model: config.model, messages, tools: TOOL_SCHEMAS, tool_choice: 'auto',
    stream: true, stream_options: { include_usage: true }, temperature: 0.2, max_tokens: 1200, enable_thinking: false });
  let body;
  const model = createQwenModel({ profile: getModelProfile('qwen'), config, fetch: async (_url, init) => {
    body = init?.body;
    return completionSse('reply-qwen', { role: 'assistant', content: '好的' });
  } });
  await model(messages, () => {});
  assert.equal(body, expected);
  assert.throws(() => getModelProfile('toString'), { message: 'UNKNOWN_MODEL_PROFILE' });
});

test('invalid completions count as failed attempts even when the provider sends usage', async () => {
  const attempts: ModelCallTelemetry[] = [];
  const model = createQwenModel({
    config: { model: 'offline', apiKey: 'fake-key', baseUrl: 'https://example.invalid', hasModelCredentials: true },
    sleep: async () => {},
    fetch: async () => sse([{ model: 'invalid-reply', choices: [], usage: { prompt_tokens: 10, completion_tokens: 8 } }]),
    onTelemetry: sample => attempts.push(sample),
  });
  await assert.rejects(model([], () => {}), { message: 'MODEL_CALL_FAILED' });
  assert.equal(attempts.length, 3);
  for (const [retry_seq, sample] of attempts.entries()) assert.deepEqual(sample, { retry_seq, ok: false, error_class: 'invalid_response',
    ttft_ms: null, first_text_ms: null, first_tool_ms: null, failed_calls: 1, calls_missing_usage: 0, prompt_tokens: null,
    completion_tokens: null, reasoning_tokens: null, response_model: null, latency_ms: sample.latency_ms });
});
