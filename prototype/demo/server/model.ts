import type { Model as PiModel } from '@earendil-works/pi-ai';
import { setTimeout as delay } from 'node:timers/promises';
import type { Message, Model, ToolCall } from '../shared/contracts.ts';
import { getRuntimeConfig, redactSecret } from './config.ts';
import { getModelProfile, type ModelProfile } from './model-profiles.ts';
import { TOOL_SCHEMAS, type NativeTool } from './tool-schema.ts';

const RETRY_DELAYS_MS = [2000, 5000] as const;


export type QwenModelConfig = {
  baseUrl: string;
  model: string;
  apiKey: string;
  hasModelCredentials: boolean;
};

export type QwenModelOptions = {
  tools?: NativeTool[];
  profile?: ModelProfile;
  config?: QwenModelConfig | (() => QwenModelConfig);
  fetch?: typeof globalThis.fetch;
  sleep?: (milliseconds: number) => Promise<void>;
  timeoutMs?: number;
  onTelemetry?: (sample: ModelCallTelemetry) => void;
};

type StreamTiming = { ttft_ms: number | null; first_text_ms: number | null; first_tool_ms: number | null };
const NO_TIMING: StreamTiming = { ttft_ms: null, first_text_ms: null, first_tool_ms: null };
const elapsed = (start: number) => Math.max(0, Math.round(performance.now() - start));

export type ModelCallTelemetry = StreamTiming & {
  retry_seq: number; ok: boolean; error_class: string | null;
  failed_calls: number; calls_missing_usage: number;
  prompt_tokens: number | null; completion_tokens: number | null; reasoning_tokens: number | null;
  latency_ms: number; response_model: string | null;
};

function object(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : {};
}

function tokenCount(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export function callTelemetry(validResponse: unknown, latencyMs: number, retry_seq = 0,
  error_class: string | null = null, timing: StreamTiming = NO_TIMING): ModelCallTelemetry {
  const response = object(validResponse);
  const usage = object(response.usage);
  const prompt = tokenCount(usage.prompt_tokens);
  const completion = tokenCount(usage.completion_tokens);
  const reasoning = tokenCount(object(usage.completion_tokens_details).reasoning_tokens ?? usage.reasoning_tokens);
  const success = validResponse !== undefined;
  return { ...(success ? timing : NO_TIMING), retry_seq, ok: success, error_class, failed_calls: success ? 0 : 1, calls_missing_usage: Number(success && [prompt, completion, reasoning].includes(null)),
    prompt_tokens: prompt, completion_tokens: completion, reasoning_tokens: reasoning,
    latency_ms: latencyMs, response_model: typeof response.model === 'string' && response.model ? redactSecret(response.model) : null };
}

type ModelFailureClass = 'parse' | 'invalid_response' | 'network' | 'timeout' | 'configuration' | `http_${number}`;
type Completion = { model: string; message: Message };
type CompletionEnvelope = { model?: unknown; choices?: unknown };
type ChoiceEnvelope = { message?: unknown; finish_reason?: unknown };
type AssistantEnvelope = { role?: unknown; content?: unknown; tool_calls?: unknown };
type ToolCallEnvelope = { id?: unknown; type?: unknown; function?: unknown };
type FunctionEnvelope = { name?: unknown; arguments?: unknown };

class ModelFailure extends Error {
  readonly errorClass: ModelFailureClass;

  constructor(errorClass: ModelFailureClass) {
    super(errorClass);
    this.name = 'ModelFailure';
    this.errorClass = errorClass;
  }
}

class RequestTimeout extends Error {
  constructor() {
    super('timeout');
    this.name = 'TimeoutError';
  }
}



function isRetryableError(code: ModelFailureClass): boolean {
  return ['parse', 'invalid_response', 'network', 'timeout', 'http_408', 'http_429'].includes(code) || /^http_5\d\d$/.test(code);
}

function decodeCompletion(value: unknown, toolNames: Set<string>): Completion {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new ModelFailure('invalid_response');
  const completion = value as CompletionEnvelope;
  if (typeof completion.model !== 'string' || !completion.model.trim() || !Array.isArray(completion.choices) || completion.choices.length === 0) {
    throw new ModelFailure('invalid_response');
  }
  const rawChoice = completion.choices[0];
  if (typeof rawChoice !== 'object' || rawChoice === null || Array.isArray(rawChoice)) throw new ModelFailure('invalid_response');
  const choice = rawChoice as ChoiceEnvelope;
  if (typeof choice.message !== 'object' || choice.message === null || Array.isArray(choice.message)) throw new ModelFailure('invalid_response');
  const source = choice.message as AssistantEnvelope;
  if (source.role !== 'assistant' || (source.content !== undefined && source.content !== null && typeof source.content !== 'string')) {
    throw new ModelFailure('invalid_response');
  }

  let toolCalls: ToolCall[] | undefined;
  if (source.tool_calls !== undefined && source.tool_calls !== null) {
    if (!Array.isArray(source.tool_calls) || source.tool_calls.length === 0) throw new ModelFailure('invalid_response');
    const callIds = new Set<string>();
    toolCalls = source.tool_calls.map((rawCall: unknown): ToolCall => {
      if (typeof rawCall !== 'object' || rawCall === null || Array.isArray(rawCall)) throw new ModelFailure('invalid_response');
      const call = rawCall as ToolCallEnvelope;
      if (typeof call.id !== 'string' || !call.id.trim() || callIds.has(call.id) || call.type !== 'function' || typeof call.function !== 'object' || call.function === null || Array.isArray(call.function)) {
        throw new ModelFailure('invalid_response');
      }
      callIds.add(call.id);
      const fn = call.function as FunctionEnvelope;
      if (typeof fn.name !== 'string' || !toolNames.has(fn.name) || typeof fn.arguments !== 'string') throw new ModelFailure('invalid_response');
      let args: unknown;
      try {
        args = JSON.parse(fn.arguments);
      } catch {
        throw new ModelFailure('parse');
      }
      if (typeof args !== 'object' || args === null || Array.isArray(args)) throw new ModelFailure('invalid_response');
      return { id: call.id, type: 'function', function: { name: fn.name, arguments: fn.arguments } };
    });
  }

  if (choice.finish_reason === 'tool_calls' && !toolCalls) throw new ModelFailure('invalid_response');
  const content = typeof source.content === 'string' ? source.content : null;
  if (!toolCalls && !content?.trim()) throw new ModelFailure('invalid_response');
  return { model: completion.model, message: { role: 'assistant', content, ...(toolCalls ? { tool_calls: toolCalls } : {}) } };
}

async function streamCompletion(config: QwenModelConfig, profile: ModelProfile, messages: Message[], requestFetch: typeof fetch,
  signal: AbortSignal, tools: NativeTool[], started: number, observed: { status?: number }) {
  const toolNames = new Set(tools.map(t => t.function.name));
  const timing = { ...NO_TIMING };
  let streaming = false;
  const { normalizeContext } = await import('@earendil-works/pi-ai');
  const { stream } = await import('@earendil-works/pi-ai/api/openai-completions');
  const model: PiModel<'openai-completions'> = {
    api: 'openai-completions', provider: 'qwen', name: config.model, id: config.model,
    baseUrl: config.baseUrl.replace(/\/+$/, '').replace(/\/chat\/completions$/, ''),
    input: ['text'], reasoning: false, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 0, maxTokens: profile.params.max_tokens, compat: { supportsUsageInStreaming: true },
  };
  let responseModel: unknown;
  let usage: unknown;
  let protocolFailure: ModelFailure | undefined;
  let hasText = false;
  const events = stream(model, normalizeContext({ messages: [] }), {
    apiKey: config.apiKey, signal, maxRetries: 0,
    fetch: async (url, init) => {
      const response = await requestFetch(url, init);
      observed.status = response.status;
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        throw new ModelFailure(`http_${response.status}`);
      }
      streaming = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() === 'text/event-stream';
      // Some OpenAI-compatible endpoints return a complete JSON reply even to a stream request.
      if (response.headers.get('content-type')?.split(';')[0].trim() === 'application/json') {
        try {
          const body = await response.json();
          const { model, message } = decodeCompletion(body, toolNames);
          const delta = { ...message, ...(message.tool_calls && {
            tool_calls: message.tool_calls.map((call, index) => ({ ...call, index })),
          }) };
          const chunk = { model, usage: body.usage, choices: [{ delta, finish_reason: message.tool_calls ? 'tool_calls' : 'stop' }] };
          return new Response('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } });
        } catch (error) {
          protocolFailure = error instanceof ModelFailure ? error : new ModelFailure('parse');
          throw error;
        }
      }
      return response;
    },
    // The run owns an exact OpenAI transcript (including raw argument strings).
    // Pi's default conversion would reserialize those strings and rewrite tool schemas.
    onPayload: payload => ({
      model: config.model, messages, tools, tool_choice: 'auto',
      stream: object(payload).stream, stream_options: object(payload).stream_options, ...profile.params,
    }),
    onProviderStreamEvent: raw => {
      const chunk = object(raw);
      if (chunk.model) responseModel ??= chunk.model;
      if (chunk.usage) usage = chunk.usage;
      const choice = Array.isArray(chunk.choices) ? object(chunk.choices[0]) : {};
      const delta = object(choice.delta);
      if (typeof delta.content === 'string') hasText = true;
      if (streaming) {
        const ms = elapsed(started);
        const text = typeof delta.content === 'string' && delta.content.length > 0;
        const tool = Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0;
        if (text) timing.first_text_ms ??= ms;
        if (tool) timing.first_tool_ms ??= ms;
        if (text || tool || (typeof delta.reasoning_content === 'string' && delta.reasoning_content.length)) timing.ttft_ms ??= ms;
      }
      // Some servers (e.g. SGLang) write every delta field and use null for absent ones.
      if ((delta.role != null && delta.role !== 'assistant') ||
          (delta.content != null && typeof delta.content !== 'string') ||
          (delta.tool_calls != null && (!Array.isArray(delta.tool_calls) || delta.tool_calls.some(call => {
            const type = object(call).type;
            return type != null && type !== 'function';
          })))) protocolFailure = new ModelFailure('invalid_response');
    },
  });
  const argumentsByBlock = new Map<number, string>();
  for await (const event of events) {
    if (event.type === 'toolcall_delta') {
      argumentsByBlock.set(event.contentIndex, (argumentsByBlock.get(event.contentIndex) ?? '') + event.delta);
    }
  }
  const reply = await events.result();
  if (signal.aborted) throw new RequestTimeout();
  if (protocolFailure) throw protocolFailure;
  if (reply.stopReason === 'error' || reply.stopReason === 'aborted') {
    if (reply.errorMessage?.includes('malformed server-sent event JSON')) throw new ModelFailure('parse');
    throw new ModelFailure(observed.status === undefined ? 'network' : 'invalid_response');
  }
  const tool_calls = reply.content.flatMap((block, index) => block.type === 'toolCall' ? [{
    id: block.id, type: 'function', function: { name: block.name, arguments: argumentsByBlock.get(index) ?? '' },
  }] : []);
  const content = hasText ? reply.content.filter(block => block.type === 'text').map(block => block.text).join('') : null;
  const completion = decodeCompletion({ model: responseModel, choices: [{ finish_reason: reply.rawStopReason,
    message: { role: 'assistant', content, ...(tool_calls.length ? { tool_calls } : {}) } }] }, toolNames);
  return { completion, timing, telemetry: { model: responseModel, usage } };
}

function failureClass(error: unknown): ModelFailureClass {
  if (error instanceof ModelFailure) return error.errorClass;
  if (error instanceof RequestTimeout || (error instanceof Error && ['TimeoutError', 'AbortError'].includes(error.name))) return 'timeout';
  return 'network';
}

async function withTimeout<T>(operation: Promise<T>, controller: AbortController, timeoutMs: number): Promise<T> {
  const { promise, resolve, reject } = Promise.withResolvers<T>();
  const timer = setTimeout(() => {
    controller.abort();
    reject(new RequestTimeout());
  }, timeoutMs);
  void operation.then(resolve, reject);
  try {
    return await promise;
  } finally {
    clearTimeout(timer);
  }
}

function boundedTimeout(value: number | undefined, maximum: number): number {
  if (value === undefined || !Number.isFinite(value)) return maximum;
  return Math.min(maximum, Math.max(1, Math.floor(value)));
}


export function createQwenModel(options: QwenModelOptions = {}): Model {
  const profile = options.profile ?? getModelProfile();
  const readConfig = options.config ?? (() => getRuntimeConfig(profile));
  const requestFetch = options.fetch ?? globalThis.fetch;
  const sleep = options.sleep ?? (milliseconds => delay(milliseconds).then(() => undefined));
  const timeoutMs = boundedTimeout(options.timeoutMs, profile.timeouts.request_ms);

  return async (messages, emit, stepSignal?: AbortSignal) => {
    let config: QwenModelConfig;
    try {
      config = typeof readConfig === 'function' ? readConfig() : readConfig;
    } catch {
      emit({ error_class: 'configuration', elapsed_ms: 0, retry_seq: 0 });
      throw new Error('MODEL_CONFIG_MISSING');
    }
    if (!config.hasModelCredentials || !config.baseUrl || !config.apiKey || !config.model) {
      emit({ error_class: 'configuration', elapsed_ms: 0, retry_seq: 0 });
      throw new Error('MODEL_CONFIG_MISSING');
    }

    for (let retry_seq = 0; retry_seq <= RETRY_DELAYS_MS.length; retry_seq++) {
      stepSignal?.throwIfAborted();
      if (retry_seq > 0) await sleep(RETRY_DELAYS_MS[retry_seq - 1]);
      stepSignal?.throwIfAborted();
      const startedAt = performance.now();
      let timing = NO_TIMING;
      let failure: ModelFailureClass | null = null;
      const controller = new AbortController();
      const observed: { status?: number } = {};
      let validResponse: unknown;
      try {
        const signal = stepSignal ? AbortSignal.any([stepSignal, controller.signal]) : controller.signal;
        const request = streamCompletion(config, profile, messages, requestFetch, signal, options.tools ?? TOOL_SCHEMAS, startedAt, observed);
        const { completion, telemetry, timing: measured } = await withTimeout(request, controller, timeoutMs);
        validResponse = telemetry;
        timing = measured;
        return completion;
      } catch (error) {
        // The SDK may wrap fetch failures, or the timeout may win after headers arrived.
        const { status } = observed;
        const error_class: ModelFailureClass = status !== undefined && (status < 200 || status >= 300)
          ? `http_${status}` : failureClass(error);
        failure = error_class;
        const elapsed_ms = elapsed(startedAt);
        emit({ error_class, elapsed_ms, retry_seq });
        if (!isRetryableError(error_class) && /^http_4\d\d$/.test(error_class)) throw new Error('MODEL_REQUEST_REJECTED');
        if (retry_seq === RETRY_DELAYS_MS.length || !isRetryableError(error_class)) throw new Error('MODEL_CALL_FAILED');
      } finally {
        options.onTelemetry?.(callTelemetry(validResponse, elapsed(startedAt), retry_seq, failure, timing));
      }
    }
    throw new Error('MODEL_CALL_FAILED');
  };
}
