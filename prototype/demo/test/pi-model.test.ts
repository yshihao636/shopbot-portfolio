import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import test from 'node:test';
import { createQwenModel, type ModelCallTelemetry } from '../server/model.ts';
import { sse } from './fixtures/sse.ts';
import { DemoRun } from '../server/agent.ts';
import { TOOL_SCHEMAS, type NativeTool } from '../server/tool-schema.ts';

test('step timeout aborts the in-flight provider request before any tool can execute', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'shopbot-pi-timeout-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let requests = 0;
  let signal: AbortSignal | null | undefined;
  const pending = Promise.withResolvers<Response>();
  const model = createQwenModel({
    config: { model: 'offline', apiKey: 'offline', baseUrl: 'http://offline.invalid/v1', hasModelCredentials: true },
    fetch: async (_url, init) => { requests++; signal = init?.signal; return pending.promise; }, sleep: async () => {},
  });
  const run = new DemoRun({}, model, dir, 3000);
  await assert.rejects(run.message('请核对订单。'), { message: 'STEP_TIMEOUT' });
  pending.resolve(sse([{ model: 'offline', choices: [{ finish_reason: 'tool_calls', delta: {
    role: 'assistant', tool_calls: [{ id: 'late', index: 0, type: 'function', function: { name: 'T05', arguments: '{}' } }],
  } }] }]));
  assert.equal(signal?.aborted, true);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(requests, 1);
  assert.equal(run.view().events.filter(event => event.type === 'tool_request').length, 0);
});

test('streamed calls keep raw arguments and usage; only the transport and tool descriptions differ from 9b6acaba', async () => {
  const previous = JSON.parse(readFileSync(new URL('./fixtures/pi-request.json', import.meta.url), 'utf8'));
  const purposeTools = Array.from({ length: 18 }, (_, i) => 'T' + String(i + 1).padStart(2, '0'));
  const tools = previous.tools.map((tool: NativeTool) => purposeTools.includes(tool.function.name)
    ? { ...tool, function: { ...tool.function, description: TOOL_SCHEMAS.find(item => item.function.name === tool.function.name)!.function.description } }
    : tool);
  const config = { baseUrl: 'http://offline.invalid/v1/chat/completions', model: previous.model, apiKey: 'offline', hasModelCredentials: true };
  let requests = 0;
  const delays: number[] = [];
  const samples: ModelCallTelemetry[] = [];
  const errors: unknown[] = [];
  const model = createQwenModel({ config, sleep: async delay => { delays.push(delay); },
    fetch: async (url, init) => {
      requests++;
      assert.equal(String(url), config.baseUrl);
      const actual = JSON.parse(String(init?.body));
      assert.deepEqual(actual, { ...previous, tools, stream: true, stream_options: { include_usage: true } });
      const keys = new Set([...Object.keys(actual), ...Object.keys(previous)]);
      const changed = [...keys].filter(key => !isDeepStrictEqual(actual[key], previous[key]));
      assert.deepEqual(changed.sort(), ['stream', 'stream_options', 'tools']);
      assert.deepEqual(actual.tools.flatMap((tool: NativeTool, index: number) => isDeepStrictEqual(tool, previous.tools[index]) ? [] : [tool.function.name]), purposeTools);
      if (requests === 1) return new Response(null, { status: 503 });
      const chunk = (delta: object, finish_reason: string | null = null) => ({ model: 'reported', choices: [{ delta, finish_reason }] });
      return sse([
        chunk({ role: 'assistant', tool_calls: [{ index: 0, id: 'query', type: 'function', function: { name: 'T05', arguments: '{ "operation":' } }] }),
        chunk({ tool_calls: [{ index: 1, id: 'refund', type: 'function', function: { name: 'T06', arguments: '{' } }] }),
        chunk({ tool_calls: [{ index: 0, function: { arguments: ' "query" }' } }, { index: 1, function: { arguments: '}' } }] }, 'tool_calls'),
        { model: 'reported', choices: [], usage: { prompt_tokens: 27, completion_tokens: 12, completion_tokens_details: { reasoning_tokens: 0 } } },
      ]);
    }, onTelemetry: sample => samples.push(sample) });
  const result = await model(previous.messages, error => errors.push(error.error_class));
  assert.deepEqual(result, { model: 'reported', message: { role: 'assistant', content: null, tool_calls: [
    { id: 'query', type: 'function', function: { name: 'T05', arguments: '{ "operation": "query" }' } },
    { id: 'refund', type: 'function', function: { name: 'T06', arguments: '{}' } },
  ] } });
  assert.equal(requests, 2);
  assert.deepEqual(delays, [2000]);
  assert.deepEqual(errors, ['http_503']);
  assert.equal(samples.length, 2);
  assert.equal(samples[0].failed_calls, 1);
  assert.ok(samples[1].ttft_ms !== null && samples[1].ttft_ms >= 0 && samples[1].ttft_ms <= samples[1].latency_ms);
  assert.deepEqual(samples[1], { retry_seq: 1, ok: true, error_class: null, ttft_ms: samples[1].ttft_ms,
    first_tool_ms: samples[1].ttft_ms, first_text_ms: null, failed_calls: 0, calls_missing_usage: 0, prompt_tokens: 27, completion_tokens: 12,
    reasoning_tokens: 0, latency_ms: samples[1].latency_ms, response_model: 'reported' });
});
