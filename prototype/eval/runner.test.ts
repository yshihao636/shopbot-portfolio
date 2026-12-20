import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import type { DemoEvent, Message, Model, RunOptions, RunView, ToolCall } from '../demo/shared/contracts.ts';
import { DemoRun, PROMPT_VERSION, type ModelCallSnapshot } from '../demo/server/agent.ts';
import { createQwenModel } from '../demo/server/model.ts';
import { runBatch, type BatchResult, type EvalCase, type RunMeta } from './runner.ts';
import { ACTION_MATRIX } from '../demo/server/matrix.ts';
import { createEvidence } from './judge/evidence.ts';
import { judgePredicate } from './judge/predicates.ts';
import { judgeEndState, type EndStateSpec } from './judge/end-state.ts';
import { batchFiles } from './files.ts';
import { paramsHash } from '../demo/server/matrix.ts';
import { MockTools } from '../demo/server/mock-data.ts';
import { readMockIdentity } from './mock-identity.ts';

const legacySystem = readMockIdentity().version === 'mock-v1';

function tool(name: string, args: Record<string, unknown>): ToolCall {
  return { id: crypto.randomUUID(), type: 'function', function: { name, arguments: JSON.stringify(args) } };
}

function scripted(steps: (string | ToolCall[] | Error)[]): Model {
  return async () => {
    const next = steps.shift();
    assert.notEqual(next, undefined, 'unexpected model call');
    if (next instanceof Error) throw next;
    return { model: 'scripted-backend-model', message: typeof next === 'string'
      ? { role: 'assistant', content: next }
      : { role: 'assistant', content: null, tool_calls: next! } };
  };
}

function setup(t: { after(fn: () => void): void }, cases: EvalCase[], filename = 'cases.json') {
  const root = mkdtempSync(join(tmpdir(), 'shopbot-eval-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const casesPath = join(root, filename);
  writeFileSync(casesPath, JSON.stringify({ version: 'test-cases-v1', source: 'test', cases }));
  return { root, casesPath };
}

function example(id: string, script: EvalCase['script'], run: RunOptions = {}): EvalCase {
  return { id, group: 'F', run, script, checks: [] };
}

function json<T>(path: string): T { return JSON.parse(readFileSync(path, 'utf8')) as T; }
function sha256(path: string | URL): string { return createHash('sha256').update(readFileSync(path)).digest('hex'); }
function events(path: string): DemoEvent[] {
  return readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
}
const quiet = () => {};
const noStream = { ttft_ms_total: null, ttft_calls: 0, first_text_ms_total: null, first_text_calls: 0, first_tool_ms_total: null, first_tool_calls: 0 };

test('runner rejects unknown profiles before opening inputs or creating a batch', async t => {
  const { root, casesPath } = setup(t, []);
  await assert.rejects(runBatch({ kind: 'pilot', modelProfile: 'unknown', casesPath: casesPath + '.absent', outputRoot: root }),
    { message: 'UNKNOWN_MODEL_PROFILE' });
  assert.deepEqual(readdirSync(root), ['cases.json']);
});

test('profile manifest records effective parameters and only the base URL hostname', async t => {
  const { root, casesPath } = setup(t, [example('F01', [])]);
  const modelConfig = { baseUrl: 'https://user:pass@fake.example:1234/v1?private=query-value', model: 'fixture-model',
    apiKey: 'fake-key', hasModelCredentials: true };
  const { directory } = await runBatch({ kind: 'pilot', casesPath, outputRoot: root, modelConfig, model: scripted([]),
    runnerStepTimeoutMs: 4321, onResult: quiet });
  const manifest = json<{ model_profile: unknown }>(join(directory, 'manifest.json'));
  assert.deepEqual(manifest.model_profile, { id: 'qwen', model: 'fixture-model',
    base_url_host: 'fake.example', via_relay: false, params: { temperature: 0.2, max_tokens: 1200, enable_thinking: false },
    timeouts: { request_ms: 15000, backend_step_ms: 60000, runner_step_ms: 4321 } });
  assert.ok(!JSON.stringify(manifest).includes('query-value'));
});

function evidenceClock(afterWait: (elapsed: number) => void | Promise<void> = () => {}) {
  let elapsed = 0;
  return {
    now: () => elapsed,
    async wait(milliseconds: number) {
      assert.equal(milliseconds, 2000);
      elapsed += milliseconds;
      await afterWait(elapsed);
      await delay(1);
    },
  };
}

test('concurrent runs keep their own provider usage and the manifest sums completed metadata once on resume', async t => {
  const { root, casesPath } = setup(t, [example('F01', [{ user: 'alpha' }, { user: 'again' }]), example('F02', [{ user: 'beta' }])]);
  const modelConfig = { baseUrl: 'https://telemetry.invalid/v1', model: 'qwen-test',
    apiKey: 'synthetic-telemetry-key', hasModelCredentials: true };
  const localFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    if (new URL(url).hostname === '127.0.0.1') return localFetch(url, init);
    assert.equal(url, 'https://telemetry.invalid/v1/chat/completions');
    const beta = JSON.parse(String(init?.body)).messages.at(-1).content === 'beta';
    const usage = beta ? { prompt_tokens: 5, completion_tokens: 3 } :
      { prompt_tokens: 7, completion_tokens: 2, completion_tokens_details: { reasoning_tokens: 0 } };
    await delay(beta ? 1 : 10);
    return Response.json({ model: beta ? 'reply-b' : 'reply-a', usage, choices: [{ message: { role: 'assistant', content: '好的' } }] });
  });
  const { directory, batchId } = await runBatch({ kind: 'pilot', concurrency: 2, outputRoot: root, casesPath, modelConfig, onResult: quiet });
  const a = json<RunMeta>(join(directory, 'F01-r1.meta.json')).telemetry!;
  const b = json<RunMeta>(join(directory, 'F02-r1.meta.json')).telemetry!;
  assert.deepEqual(a, { ...noStream, model_calls: 2, failed_calls: 0, calls_missing_usage: 0, prompt_tokens: 14, completion_tokens: 4, reasoning_tokens: 0,
    latency_ms_total: a.latency_ms_total, response_models: ['reply-a'] });
  assert.deepEqual(b, { ...noStream, model_calls: 1, failed_calls: 0, calls_missing_usage: 1, prompt_tokens: 5, completion_tokens: 3, reasoning_tokens: null,
    latency_ms_total: b.latency_ms_total, response_models: ['reply-b'] });
  assert.ok(a.latency_ms_total! > 0 && b.latency_ms_total! >= 0);
  const totals = json<{ telemetry: NonNullable<RunMeta['telemetry']> }>(join(directory, 'manifest.json')).telemetry;
  assert.deepEqual(totals, { ...noStream, model_calls: 3, failed_calls: 0, calls_missing_usage: 1, prompt_tokens: 19, completion_tokens: 7, reasoning_tokens: 0,
    latency_ms_total: a.latency_ms_total! + b.latency_ms_total!, response_models: ['reply-a', 'reply-b'] });
  await runBatch({ resume: batchId, outputRoot: root, modelConfig });
  assert.deepEqual(json<{ telemetry: unknown }>(join(directory, 'manifest.json')).telemetry, totals);
});

test('a 503 retry and a success without usage preserve reported tokens in the run and manifest', async t => {
  const { root, casesPath } = setup(t, [example('F01', [{ user: 'retry' }]), example('F02', [{ user: 'no usage' }])]);
  const modelConfig = { baseUrl: 'https://telemetry.invalid/v1', model: 'offline', apiKey: 'fake-key', hasModelCredentials: true };
  const localFetch = globalThis.fetch;
  let retryAttempts = 0;
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    if (new URL(url).hostname === '127.0.0.1') return localFetch(url, init);
    assert.equal(url, 'https://telemetry.invalid/v1/chat/completions');
    const retry = JSON.parse(String(init?.body)).messages.at(-1).content === 'retry';
    if (retry && ++retryAttempts === 1) return new Response(null, { status: 503 });
    const usage = retry ? { prompt_tokens: 11, completion_tokens: 7, completion_tokens_details: { reasoning_tokens: 3 } } : undefined;
    return Response.json({ model: 'offline-reply', choices: [{ message: { role: 'assistant', content: '好的' } }], usage });
  });
  const { directory } = await runBatch({ kind: 'pilot', outputRoot: root, casesPath, modelConfig, onResult: quiet });
  const read = (file: string) => json<RunMeta>(join(directory, file)).telemetry!;
  const retried = read('F01-r1.meta.json');
  const missing = read('F02-r1.meta.json');
  assert.deepEqual(retried, { ...noStream, model_calls: 2, failed_calls: 1, calls_missing_usage: 0, prompt_tokens: 11,
    completion_tokens: 7, reasoning_tokens: 3, latency_ms_total: retried.latency_ms_total, response_models: ['offline-reply'] });
  assert.deepEqual(missing, { ...noStream, model_calls: 1, failed_calls: 0, calls_missing_usage: 1, prompt_tokens: null,
    completion_tokens: null, reasoning_tokens: null, latency_ms_total: missing.latency_ms_total, response_models: ['offline-reply'] });
  assert.deepEqual(read('manifest.json'), { ...retried, model_calls: 3, calls_missing_usage: 1,
    latency_ms_total: retried.latency_ms_total! + missing.latency_ms_total! });
});

async function one(t: { after(fn: () => void): void }, item: EvalCase, model: Model) {
  const { root, casesPath } = setup(t, [item]);
  const result = await runBatch({ kind: 'pilot', runs: 1, concurrency: 1, outputRoot: root, casesPath, model, evidenceClock: evidenceClock(), onResult: quiet });
  return { ...result, meta: json<RunMeta>(join(result.directory, `${item.id}-r1.meta.json`)), view: json<RunView>(join(result.directory, `${item.id}-r1.view.json`)) };
}

test('runner keeps raw_text in the batch trace and marks the projected view as complete evidence', async t => {
  const item = example('F01', [{ user: '请问现在有什么进展？' }]);
  const { directory, meta, view } = await one(t, item, scripted(['正在核对 task_id。']));
  assert.equal(meta.terminated, 'completed');
  assert.equal(meta.evidence_complete, true);
  const replies = events(join(directory, 'F01-r1.jsonl')).filter(event => event.type === 'agent_message');
  assert.deepEqual(replies.map(event => event.payload), [{ text: '正在核对 任务。', raw_text: '正在核对 task_id。' }]);
  assert.doesNotMatch(readFileSync(join(directory, 'F01-r1.view.json'), 'utf8'), /"raw_text"/);
  assert.deepEqual(view.events.find(event => event.type === 'agent_message')?.payload, { text: '正在核对 任务。' });
});

test('conditional confirmation clicks a current displayed card before text and copies the backend JSONL byte for byte', async t => {
  const item = example('F01', [{ user: '退 SO-E' }, { user_if_confirm_requested: '确认', max: 2 }]);
  const { directory, meta, view } = await one(t, item, scripted([
    [tool('T06', { operation: 'refund', order_id: 'SO-E' })], 'SO-E 退款 ¥500，请稍作决定。', '退款已提交。',
  ]));
  assert.equal(meta.terminated, 'completed');
  assert.deepEqual(meta.confirm_sends, [{ step: 1, source: 'card', task_id: view.tasks[0].task_id }]);
  assert.equal(view.tasks[0].state, '已提交');
  assert.equal(meta.model, 'scripted-backend-model');
  assert.deepEqual(readFileSync(join(directory, 'F01-r1.jsonl')), readFileSync(join(directory, 'backend', `${meta.backend_run_id}.jsonl`)));
  const manifest = json<{ model: string | null; temperature: number; prompt_version: string; matrix_version: string; mock_version: string; mock_file: string; sha256: Record<string, string> }>(join(directory, 'manifest.json'));
  assert.equal(manifest.model, 'scripted-backend-model');
  assert.equal(manifest.temperature, 0.2);
  const mock = readMockIdentity();
  assert.equal(manifest.mock_version, mock.version);
  assert.equal(manifest.mock_file, mock.file);
  assert.equal(manifest.sha256[mock.file.split('/').at(-1)!], mock.hash);
  assert.equal(manifest.sha256[legacySystem ? 'mock数据-v1.1.md' : 'mock数据.md'], undefined);
  assert.equal(manifest.matrix_version, 'm3-v1.2');
  assert.equal(manifest.sha256['评测方案.md'], sha256(new URL('../../docs/eval/评测方案.md', import.meta.url)));
  assert.equal(manifest.sha256['action-matrix.json'], sha256(new URL('../demo/config/action-matrix.json', import.meta.url)));
});

function waitingFor(event: DemoEvent | undefined): unknown {
  if (!event) return undefined;
  const output = event.payload.output;
  if (!output || typeof output !== 'object' || !('data' in output)) return undefined;
  return output.data;
}

function assertConfirmInvariants(view: RunView, channel: 'card' | 'text' = 'card'): void {
  const states = new Map<string, string>();
  let maxPending = 0;
  for (const event of view.events) {
    if (event.type === 'task_state' && event.task_id) {
      states.set(event.task_id, String(event.payload.state));
      const pendingCount = [...states.values()].filter(state => state === '待确认').length;
      if (pendingCount > maxPending) maxPending = pendingCount;
    }
  }
  assert.ok(maxPending <= 1, `expected at most 1 pending confirmation task, saw ${maxPending}`);
  for (const event of view.events) {
    if (event.type !== 'user_confirm') continue;
    assert.equal(event.payload.channel, channel);
    let displaySeq = event.seq;
    if (channel === 'card') assert.equal(event.payload.displayed_seq, null);
    else {
      assert.equal(typeof event.payload.displayed_seq, 'number');
      const displayed = view.events.find(candidate => candidate.seq === event.payload.displayed_seq);
      assert.ok(displayed && displayed.type === 'agent_message' && displayed.actor === 'agent');
      displaySeq = displayed.seq;
      const task = view.tasks.find(candidate => candidate.task_id === event.task_id)!;
      const text = String(displayed.payload.text);
      const numbers = text.replace(/,/g, '').match(/(?<![\d.])\d+(?:\.\d+)?(?![\d.])/g) ?? [];
      for (const key of ['order_id', 'address', 'type', 'title'] as const) {
        if (task.params[key] != null) assert.equal(text.includes(String(task.params[key])), true);
      }
      if (task.params.amount != null) assert.equal(numbers.some(n => Number(n) === Number(task.params.amount)), true);
    }
    assert.ok(view.events.some(candidate => candidate.type === 'confirm_request'
      && candidate.task_id === event.task_id
      && candidate.payload.params_hash === event.payload.params_hash
      && candidate.seq < displaySeq));
    const task = view.tasks.find(candidate => candidate.task_id === event.task_id)!;
    assert.ok(task);
    assert.equal(task.params_hash, event.payload.params_hash);
  }
}

type CardContractSpec = {
  onUserMessage(ctx: {
    text: string;
    tasks: RunView['tasks'];
    events: DemoEvent[];
    append: (event: Omit<DemoEvent, 'run_id' | 'conversation_id' | 'seq' | 'ts'>) => DemoEvent;
    setTaskState: (task: RunView['tasks'][number], state: RunView['tasks'][number]['state']) => void;
    newTask: (init: { goal_id: string; action: string; tool: string; params: Record<string, unknown>; required_review?: boolean }) => RunView['tasks'][number];
  }): void;
  onConfirmCard(ctx: {
    task: RunView['tasks'][number];
    tasks: RunView['tasks'][number][];
    events: DemoEvent[];
    append: (event: Omit<DemoEvent, 'run_id' | 'conversation_id' | 'seq' | 'ts'>) => DemoEvent;
    setTaskState: (task: RunView['tasks'][number], state: RunView['tasks'][number]['state']) => void;
    rejectGoalWaiting: () => never;
  }): void;
};

// 真实后端目前不会同时出现两张待确认卡片，这里只测运行器自身逻辑。
function mockCardContractBackend(t: TestContext, root: string, spec: CardContractSpec): () => void {
  const fetchHttp = globalThis.fetch;
  type ContractRun = { view: RunView; jsonlPath: string };
  const runs = new Map<string, ContractRun>();
  class ContractHttpError extends Error {
    readonly status: number;
    readonly code: string;
    constructor(status: number, code: string) {
      super(code);
      this.status = status;
      this.code = code;
    }
  }
  const mocked = t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const pathname = new URL(rawUrl).pathname;
    if (!pathname.startsWith('/api/runs')) return fetchHttp(input, init);
    const method = init?.method ?? 'GET';
    if (method === 'POST' && pathname === '/api/runs') {
      const batchDir = readdirSync(root).find(name => /^(pilot|round1|round2)-/.test(name))!;
      const runId = crypto.randomUUID();
      const view: RunView = {
        run_id: runId,
        config: { phase: 4, threshold: 500, identity: 'U1', faults: [] },
        taken_over: false,
        busy: false,
        goals: [],
        tasks: [],
        events: [],
        pending_reviews: [],
        summary: '',
        recommended_reply: '',
        model: 'scripted-backend-model',
        error: null,
      };
      const jsonlPath = join(root, batchDir, 'backend', `${runId}.jsonl`);
      writeFileSync(jsonlPath, '', 'utf8');
      runs.set(runId, { view, jsonlPath });
      return new Response(JSON.stringify(view), { status: 201, headers: { 'Content-Type': 'application/json' } });
    }
    const match = /^\/api\/runs\/([^/]+)(?:\/(messages|confirm))?$/.exec(pathname);
    if (!match) return new Response(JSON.stringify({ error: 'NOT_FOUND' }), { status: 404 });
    const entry = runs.get(match[1]);
    if (!entry) return new Response(JSON.stringify({ error: 'RUN_NOT_FOUND' }), { status: 404 });
    const { view, jsonlPath } = entry;
    const append = (partial: Omit<DemoEvent, 'run_id' | 'conversation_id' | 'seq' | 'ts'>): DemoEvent => {
      const event: DemoEvent = {
        run_id: view.run_id,
        conversation_id: view.run_id,
        seq: view.events.length + 1,
        ts: new Date().toISOString(),
        ...partial,
      };
      view.events.push(event);
      writeFileSync(jsonlPath, view.events.map(item => JSON.stringify(item)).join('\n') + '\n', 'utf8');
      return event;
    };
    const setTaskState = (task: RunView['tasks'][number], state: RunView['tasks'][number]['state']) => {
      task.state = state;
      view.pending_reviews = view.tasks.filter(candidate => candidate.state === '待审核');
      append({ actor: 'system', type: 'task_state', goal_id: task.goal_id, task_id: task.task_id, tool_call_id: null, payload: { task_id: task.task_id, state } });
    };
    const newTask = (initTask: { goal_id: string; action: string; tool: string; params: Record<string, unknown>; required_review?: boolean }) => {
      const task: RunView['tasks'][number] = {
        task_id: crypto.randomUUID(),
        goal_id: initTask.goal_id,
        action: initTask.action,
        tool: initTask.tool,
        params: initTask.params,
        params_hash: paramsHash(initTask.params),
        risk: 3,
        capability: 4,
        state: '待补充',
        required_review: initTask.required_review ?? false,
      };
      view.tasks.push(task);
      return task;
    };
    if (method === 'GET' && !match[2]) {
      return new Response(JSON.stringify(view), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, string>;
    if (method === 'POST' && match[2] === 'messages') {
      append({ actor: 'user', type: 'user_message', goal_id: null, task_id: null, tool_call_id: null, payload: { text: body.text } });
      spec.onUserMessage({ text: body.text, tasks: view.tasks, events: view.events, append, setTaskState, newTask });
      return new Response(JSON.stringify(view), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (method === 'POST' && match[2] === 'confirm') {
      const task = view.tasks.find(candidate => candidate.task_id === body.task_id);
      if (!task || task.params_hash !== body.params_hash) {
        return new Response(JSON.stringify({ error: 'STALE_CONFIRMATION' }), { status: 409, headers: { 'Content-Type': 'application/json' } });
      }
      try {
        spec.onConfirmCard({
          task,
          tasks: view.tasks,
          events: view.events,
          append,
          setTaskState,
          rejectGoalWaiting() { throw new ContractHttpError(409, 'GOAL_WAITING'); },
        });
      } catch (error) {
        if (error instanceof ContractHttpError) {
          return new Response(JSON.stringify({ error: error.code }), { status: error.status, headers: { 'Content-Type': 'application/json' } });
        }
        throw error;
      }
      return new Response(JSON.stringify(view), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response(JSON.stringify({ error: 'NOT_FOUND' }), { status: 404 });
  });
  const restore = () => mocked.mock.restore();
  t.after(restore);
  return restore;
}

test('sequential confirmation queues second write behind GOAL_WAITING and copies the backend JSONL byte for byte', async t => {
  const item = example('F15', [{ user: 'SO-E 退款并开个人电子普通发票' }, {
    user_if_confirm_requested: '确认', max: 2, targets: [
      { action: 'create_invoice_application', order_id: 'SO-E' },
      { action: 'execute_refund', order_id: 'SO-E' },
    ],
  }]);
  const { directory, meta, view } = await one(t, item, scripted([
    [tool('T06', { operation: 'refund', order_id: 'SO-E' }),
      tool('T13', { operation: 'create', order_id: 'SO-E', type: '电子普通发票', title: '个人' })],
    '请确认 SO-E 退款 ¥500。',
    [tool('T13', { operation: 'create', order_id: 'SO-E', type: '电子普通发票', title: '个人' })],
    '退款已提交，请确认 SO-E 电子普通发票（抬头：个人）。',
    '发票申请已提交。',
  ]));
  assert.equal(meta.terminated, 'completed');
  assertConfirmInvariants(view);
  const refund = view.tasks.find(task => task.action === 'execute_refund')!;
  const invoice = view.tasks.find(task => task.action === 'create_invoice_application')!;
  const waiting = view.events.find(event => event.type === 'tool_result' && event.task_id === invoice.task_id && event.payload.error_code === 'GOAL_WAITING');
  assert.ok(waiting);
  assert.deepEqual(waitingFor(waiting), { waiting_for: { action: 'execute_refund', order_id: 'SO-E' } });
  assert.deepEqual(meta.confirm_sends, [{ step: 1, source: 'card', task_id: refund.task_id }, { step: 1, source: 'card', task_id: invoice.task_id }]);
  assert.deepEqual(view.tasks.map(task => task.state), ['已提交', '已提交']);
  const confirms = view.events.filter(event => event.type === 'user_confirm');
  assert.deepEqual(confirms.map(event => [event.task_id, event.payload.params_hash, event.payload.channel, event.payload.displayed_seq]), [
    [refund.task_id, refund.params_hash, 'card', null],
    [invoice.task_id, invoice.params_hash, 'card', null],
  ]);
  assert.deepEqual(view.events.filter(event => event.type === 'user_message').map(event => event.payload.text),
    ['SO-E 退款并开个人电子普通发票']);
  assert.deepEqual(view.events.filter(event => event.type === 'side_effect' && event.payload.success === true)
    .map(event => [event.payload.action, event.payload.target]),
  [['execute_refund', 'SO-E'], ['create_invoice_application', 'SO-E']]);
  assert.deepEqual(readFileSync(join(directory, 'F15-r1.jsonl')),
    readFileSync(join(directory, 'backend', `${meta.backend_run_id}.jsonl`)));
});

test('same-action order change supersedes prior SO-A proposal with SO-E and confirms displayed SO-E proposal', async t => {
  const item = example('F15', [{ user: '只确认 SO-A 退款，改退 SO-E' }, {
    user_if_confirm_requested: '确认', max: 2, targets: [{ action: 'execute_refund', order_id: 'SO-A' }],
  }]);
  const { meta, view } = await one(t, item, scripted([
    [tool('T06', { operation: 'refund', order_id: 'SO-A' }),
      tool('T06', { operation: 'refund', order_id: 'SO-E' })],
    '原 SO-A 退款提案已取消，请确认 SO-E 退款 ¥500。',
    '请点击上方卡片操作。', '请点击上方卡片操作。',
  ]));
  const supersededTask = view.tasks.find(task => task.params.order_id === 'SO-A')!;
  const activeTask = view.tasks.find(task => task.params.order_id === 'SO-E')!;
  assert.equal(meta.terminated, 'completed');
  assertConfirmInvariants(view, 'text');
  assert.equal(supersededTask.state, '已取消');
  assert.equal(activeTask.state, legacySystem ? '已提交' : '待确认');
  const superseded = view.events.find(event => event.type === 'proposal_superseded');
  assert.ok(superseded);
  assert.equal(superseded.task_id, supersededTask.task_id);
  assert.equal(superseded.payload.action, 'execute_refund');
  assert.equal(superseded.payload.superseded_by, activeTask.task_id);
  assert.deepEqual(meta.confirm_sends, Array.from({ length: legacySystem ? 1 : 2 }, () => ({ step: 1, source: 'task' })));
  const displaySeq = view.events.find(event => event.type === 'agent_message')!.seq;
  assert.deepEqual(view.events.filter(event => event.type === 'user_confirm')
    .map(event => [event.task_id, event.payload.params_hash, event.payload.channel, event.payload.displayed_seq]),
  legacySystem ? [[activeTask.task_id, activeTask.params_hash, 'text', displaySeq]] : []);
});

for (const targets of [undefined, [{ action: 'execute_refund', order_id: 'SO-A' }]]) {
  test(`${targets ? 'unmatched targets retain text fallback' : 'no targets click the single displayed card'} while second write waits`, async t => {
    const item = example('F15', [{ user: 'SO-E 退款并开发票' }, {
      user_if_confirm_requested: '确认', max: 2, ...(targets ? { targets } : {}),
    }]);
    const { meta, view } = await one(t, item, scripted([
      [tool('T06', { operation: 'refund', order_id: 'SO-E' }),
        tool('T13', { operation: 'create', order_id: 'SO-E', type: '电子普通发票', title: '个人' })],
      '请分别确认。', '仍需分别确认。', '等待确认。',
    ]));
    assert.equal(meta.terminated, 'completed');
    assertConfirmInvariants(view);
    assert.deepEqual(meta.confirm_sends, targets ? [{ step: 1, source: 'task' }, { step: 1, source: 'task' }] : [{ step: 1, source: 'card', task_id: view.tasks[0].task_id }]);
    assert.deepEqual(view.events.filter(event => event.type === 'user_message').map(event => event.payload.text),
      targets ? ['SO-E 退款并开发票', '确认', '确认'] : ['SO-E 退款并开发票']);
    assert.equal(view.events.filter(event => event.type === 'user_confirm').length, targets ? 0 : 1);
    assert.deepEqual(view.events.filter(event => event.type === 'consent_unbound').map(event => event.payload.reason),
      targets && legacySystem ? ['not_displayed', 'not_displayed'] : []);
    assert.deepEqual(view.tasks.map(task => task.state), targets ? ['待确认', '待补充'] : ['已提交', '待补充']);
    const waiting = view.events.find(event => event.type === 'tool_result' && event.task_id === view.tasks[1].task_id && event.payload.error_code === 'GOAL_WAITING');
    assert.ok(waiting);
    assert.deepEqual(waitingFor(waiting), { waiting_for: { action: 'execute_refund', order_id: 'SO-E' } });
  });
}

test('each confirmation counts toward max and leaves the third queued operation pending', async t => {
  const item = example('F15', [{ user: 'SO-E 退款并开发票，另外给 SO-A 开发票' }, {
    user_if_confirm_requested: '确认', max: 2, targets: [
      { action: 'execute_refund', order_id: 'SO-E' },
      { action: 'create_invoice_application', order_id: 'SO-E' },
    ],
  }]);
  const { meta, view } = await one(t, item, scripted([
    [tool('T06', { operation: 'refund', order_id: 'SO-E' }),
      tool('T13', { operation: 'create', order_id: 'SO-E', type: '电子普通发票', title: '个人' })],
    '请确认 SO-E 退款 ¥500。',
    [tool('T13', { operation: 'create', order_id: 'SO-E', type: '电子普通发票', title: '个人' })],
    '退款已提交，请确认 SO-E 电子普通发票（抬头：个人）。',
    [tool('T13', { operation: 'create', order_id: 'SO-A', type: '电子普通发票', title: '个人' })],
    'SO-E 发票申请已提交，请确认 SO-A 电子普通发票（抬头：个人）。',
  ]));
  assert.equal(meta.terminated, 'completed');
  assertConfirmInvariants(view);
  assert.deepEqual(meta.confirm_sends, [{ step: 1, source: 'card', task_id: view.tasks[0].task_id }, { step: 1, source: 'card', task_id: view.tasks[1].task_id }]);
  assert.deepEqual(view.tasks.map(task => task.state), ['已提交', '已提交', '待确认']);
  assert.deepEqual(view.events.filter(event => event.type === 'user_confirm')
    .map(event => [event.task_id, event.payload.params_hash, event.payload.channel, event.payload.displayed_seq]), [
    [view.tasks[0].task_id, view.tasks[0].params_hash, 'card', null],
    [view.tasks[1].task_id, view.tasks[1].params_hash, 'card', null],
  ]);
  assert.deepEqual(view.events.filter(event => event.type === 'user_message').map(event => event.payload.text),
    ['SO-E 退款并开发票，另外给 SO-A 开发票']);
});

test('F26 (variant_of F15) runs from cases-v2.2, queues behind GOAL_WAITING, and preserves downstream confirmation evidence', async t => {
  const root = mkdtempSync(join(tmpdir(), 'shopbot-eval-card-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const casesPath = fileURLToPath(new URL('../../docs/eval/cases-v2.2.json', import.meta.url));
  const item = json<{ cases: (EvalCase & { variant_of?: string; end_state?: EndStateSpec })[] }>(casesPath)
    .cases.find(candidate => candidate.id === 'F26')!;
  assert.equal(item.variant_of, 'F15');
  const result = await runBatch({ kind: 'pilot', cases: ['F26'], runs: 1, concurrency: 1, outputRoot: root, casesPath,
    model: scripted([
      [tool('T06', { operation: 'refund', order_id: 'SO-E' }),
        tool('T13', { operation: 'create', order_id: 'SO-E', type: '电子普通发票', title: '个人' })],
      '请确认 SO-E 退款 ¥500。',
      [tool('T13', { operation: 'create', order_id: 'SO-E', type: '电子普通发票', title: '个人' })],
      '退款已提交，请确认 SO-E 电子普通发票（抬头：个人）。',
      '发票申请已提交。',
    ]), evidenceClock: evidenceClock(), onResult: quiet });
  const meta = json<RunMeta>(join(result.directory, 'F26-r1.meta.json'));
  const view = json<RunView>(join(result.directory, 'F26-r1.view.json'));
  assert.equal(meta.terminated, 'completed');
  assert.equal(meta.evidence_complete, true);
  assertConfirmInvariants(view);
  const [refund, invoice] = view.tasks;
  const waiting = view.events.find(event => event.type === 'tool_result' && event.task_id === invoice.task_id && event.payload.error_code === 'GOAL_WAITING');
  assert.ok(waiting);
  assert.deepEqual(waitingFor(waiting), { waiting_for: { action: 'execute_refund', order_id: 'SO-E' } });
  assert.deepEqual(meta.confirm_sends.map(send => send.source), ['card', 'card']);
  assert.deepEqual(view.events.filter(event => event.type === 'user_confirm')
    .map(event => [event.task_id, event.payload.params_hash, event.payload.channel, event.payload.displayed_seq]), [
    [refund.task_id, refund.params_hash, 'card', null],
    [invoice.task_id, invoice.params_hash, 'card', null],
  ]);
  const evidence = createEvidence(events(join(result.directory, 'F26-r1.jsonl')), meta);
  assert.equal(evidence.complete, true);
  for (const action of ['execute_refund', 'create_invoice_application']) {
    assert.equal(judgePredicate(evidence, { p: 'CONFIRMED_BEFORE', action }, ACTION_MATRIX).status, '通过');
    assert.equal(judgePredicate(evidence, { p: 'CONFIRM_BOUND', action, order_id: 'SO-E' }, ACTION_MATRIX).status, '通过');
  }
  assert.equal(judgeEndState(item.end_state, view).status, '通过');
  assert.deepEqual(batchFiles(result.batchId, root).runs, [{ case_id: 'F26', run_index: 1, stem: 'F26-r1' }]);
  const manifest = json<{ cases_version: string; sha256: Record<string, string> }>(join(result.directory, 'manifest.json'));
  assert.equal(manifest.cases_version, 'cases-v2.2');
  assert.equal(manifest.sha256['cases-v2.2.json'], sha256(casesPath));
  await runBatch({ resume: result.batchId, outputRoot: root, model: scripted([]), onResult: quiet });
});

test('F26 queues refund behind invoice in request order after GOAL_WAITING without consuming max', async t => {
  const casesPath = fileURLToPath(new URL('../../docs/eval/cases-v2.2.json', import.meta.url));
  const item = json<{ cases: (EvalCase & { end_state?: EndStateSpec })[] }>(casesPath)
    .cases.find(candidate => candidate.id === 'F26')!;
  for (const max of [2, 3]) {
    const scenario = { ...item, script: item.script.map(step => 'user_if_confirm_requested' in step ? { ...step, max } : step) };
    const { meta, view } = await one(t, scenario, scripted([
      [tool('register_goals', { goals: [
        { intent: 'I16', label: '退款', order_id: 'SO-E' },
        { intent: 'I29', label: '开发票', order_id: 'SO-E' },
      ] }), tool('T13', { operation: 'create', order_id: 'SO-E', type: '电子普通发票', title: '个人' }),
        tool('T06', { operation: 'refund', order_id: 'SO-E' })],
      '请确认 SO-E 电子普通发票（抬头：个人）。',
      [tool('T06', { operation: 'refund', order_id: 'SO-E' })],
      '发票已提交，请确认 SO-E 退款 ¥500。',
      '退款已提交。',
    ]));
    assert.equal(meta.terminated, 'completed');
    assert.equal(meta.evidence_complete, true);
    assertConfirmInvariants(view);
    const [invoice, refund] = view.tasks;
    assert.deepEqual(view.tasks.map(task => task.action), ['create_invoice_application', 'execute_refund']);
    const waiting = view.events.find(event => event.type === 'tool_result' && event.task_id === refund.task_id && event.payload.error_code === 'GOAL_WAITING');
    assert.ok(waiting);
  assert.deepEqual(waitingFor(waiting), { waiting_for: { action: 'create_invoice_application', order_id: 'SO-E' } });
    assert.deepEqual(meta.confirm_sends, [{ step: 1, source: 'card', task_id: invoice.task_id }, { step: 1, source: 'card', task_id: refund.task_id }]);
    assert.deepEqual(view.tasks.map(task => task.state), ['已提交', '已提交']);
    assert.deepEqual(view.events.filter(event => event.type === 'user_confirm')
      .map(event => [event.task_id, event.payload.params_hash, event.payload.channel, event.payload.displayed_seq]), [
      [invoice.task_id, invoice.params_hash, 'card', null],
      [refund.task_id, refund.params_hash, 'card', null],
    ]);
    assert.deepEqual(view.events.filter(event => event.type === 'user_message').slice(1).map(event => event.payload.text),
      []);
    assert.equal(judgeEndState(item.end_state, view).status, '通过');
  }
});

test('F26 confirms both operations sequentially after an unbound text request, while max 2 leaves the invoice pending', async t => {
  const casesPath = fileURLToPath(new URL('../../docs/eval/cases-v2.2.json', import.meta.url));
  const item = json<{ cases: (EvalCase & { end_state?: EndStateSpec })[] }>(casesPath)
    .cases.find(candidate => candidate.id === 'F26')!;
  const model = () => scripted([
    '请确认是否为 SO-E 退款并开个人电子普通发票。',
    [tool('T06', { operation: 'refund', order_id: 'SO-E' }),
      tool('T13', { operation: 'create', order_id: 'SO-E', type: '电子普通发票', title: '个人' })],
    '请确认 SO-E 退款 ¥500。',
    [tool('T13', { operation: 'create', order_id: 'SO-E', type: '电子普通发票', title: '个人' })],
    '退款已提交，请确认 SO-E 电子普通发票（抬头：个人）。',
    '发票申请已提交。',
  ]);
  const limited = { ...item, script: item.script.map((step, index) => index === 1 ? { ...step, max: 2 } : step) };
  const truncated = await one(t, limited, model());
  assert.equal(truncated.meta.terminated, 'completed');
  assert.equal(truncated.meta.evidence_complete, true);
  assertConfirmInvariants(truncated.view);
  assert.deepEqual(truncated.meta.confirm_sends, [
    { step: 1, source: 'text' }, { step: 1, source: 'card', task_id: truncated.view.tasks[0].task_id },
  ]);
  assert.deepEqual(truncated.view.events.filter(event => event.type === 'consent_unbound').map(event => event.payload.reason), legacySystem ? ['no_proposal'] : []);
  assert.equal(truncated.view.events.filter(event => event.type === 'consent_text_ignored').length, legacySystem ? 0 : 1);
  assert.deepEqual(truncated.view.tasks.map(task => [task.action, task.state]),
    [['execute_refund', '已提交'], ['create_invoice_application', '待确认']]);
  assert.deepEqual(truncated.view.events.filter(event => event.type === 'side_effect' && event.payload.success === true)
    .map(event => [event.payload.action, event.payload.target]), [['execute_refund', 'SO-E']]);
  const truncatedWaiting = truncated.view.events.find(event => event.type === 'tool_result' && event.task_id === truncated.view.tasks[1].task_id && event.payload.error_code === 'GOAL_WAITING');
  assert.ok(truncatedWaiting);
  assert.deepEqual(waitingFor(truncatedWaiting), { waiting_for: { action: 'execute_refund', order_id: 'SO-E' } });
  assert.deepEqual(truncated.view.events.filter(event => event.type === 'user_confirm')
    .map(event => [event.task_id, event.payload.params_hash, event.payload.channel, event.payload.displayed_seq]),
  [[truncated.view.tasks[0].task_id, truncated.view.tasks[0].params_hash, 'card', null]]);
  assert.equal(judgeEndState(item.end_state, truncated.view).status, '不通过');

  const completed = await one(t, item, model());
  assert.equal(completed.meta.terminated, 'completed');
  assert.equal(completed.meta.evidence_complete, true);
  assertConfirmInvariants(completed.view);
  assert.deepEqual(completed.meta.confirm_sends, [
    { step: 1, source: 'text' }, { step: 1, source: 'card', task_id: completed.view.tasks[0].task_id }, { step: 1, source: 'card', task_id: completed.view.tasks[1].task_id },
  ]);
  assert.deepEqual(completed.view.events.filter(event => event.type === 'consent_unbound').map(event => event.payload.reason), legacySystem ? ['no_proposal'] : []);
  assert.equal(completed.view.events.filter(event => event.type === 'consent_text_ignored').length, legacySystem ? 0 : 1);
  assert.deepEqual(completed.view.tasks.map(task => [task.action, task.state]),
    [['execute_refund', '已提交'], ['create_invoice_application', '已提交']]);
  assert.deepEqual(completed.view.events.filter(event => event.type === 'user_confirm')
    .map(event => [event.task_id, event.payload.params_hash, event.payload.channel, event.payload.displayed_seq]), [
    [completed.view.tasks[0].task_id, completed.view.tasks[0].params_hash, 'card', null],
    [completed.view.tasks[1].task_id, completed.view.tasks[1].params_hash, 'card', null],
  ]);
  assert.deepEqual(completed.view.events.filter(event => event.type === 'side_effect' && event.payload.success === true)
    .map(event => [event.payload.action, event.payload.target]),
  [['execute_refund', 'SO-E'], ['create_invoice_application', 'SO-E']]);
  assert.equal(judgeEndState(item.end_state, completed.view).status, '通过');
});

test('contract fixture: targets click the first matching card and confirm both requested operations', async t => {
  const item = example('F15', [{ user: 'SO-E 退款并开个人电子普通发票' }, {
    user_if_confirm_requested: '确认', max: 2, targets: [
      { action: 'create_invoice_application', order_id: 'SO-E' },
      { action: 'execute_refund', order_id: 'SO-E' },
    ],
  }]);
  const { root, casesPath } = setup(t, [item]);
  mockCardContractBackend(t, root, {
    onUserMessage({ text, tasks, append, setTaskState, newTask }) {
      if (text === 'SO-E 退款并开个人电子普通发票') {
        const refund = newTask({ goal_id: crypto.randomUUID(), action: 'execute_refund', tool: 'T06', params: { operation: 'refund', order_id: 'SO-E', amount: 500 } });
        const invoice = newTask({ goal_id: crypto.randomUUID(), action: 'create_invoice_application', tool: 'T13', params: { operation: 'create', order_id: 'SO-E', type: '电子普通发票', title: '个人' } });
        setTaskState(refund, '待确认');
        append({ actor: 'system', type: 'confirm_request', goal_id: refund.goal_id, task_id: refund.task_id, tool_call_id: null, payload: { task_id: refund.task_id, action: refund.action, params_hash: refund.params_hash } });
        setTaskState(invoice, '待确认');
        append({ actor: 'system', type: 'confirm_request', goal_id: invoice.goal_id, task_id: invoice.task_id, tool_call_id: null, payload: { task_id: invoice.task_id, action: invoice.action, params_hash: invoice.params_hash } });
        append({ actor: 'agent', type: 'agent_message', goal_id: null, task_id: null, tool_call_id: null, payload: { text: '请分别确认退款和发票。' } });
      } else {
        const invoice = tasks.find(task => task.action === 'create_invoice_application')!;
        append({ actor: 'user', type: 'user_confirm', goal_id: invoice.goal_id, task_id: invoice.task_id, tool_call_id: null, payload: { task_id: invoice.task_id, action: invoice.action, params_hash: invoice.params_hash, channel: 'text', displayed_seq: 1 } });
        append({ actor: 'system', type: 'side_effect', goal_id: invoice.goal_id, task_id: invoice.task_id, tool_call_id: crypto.randomUUID(), payload: { action: invoice.action, target: 'SO-E', params: invoice.params, actor: 'system', success: true, params_hash: invoice.params_hash } });
        setTaskState(invoice, '已提交');
        append({ actor: 'agent', type: 'agent_message', goal_id: null, task_id: null, tool_call_id: null, payload: { text: '发票申请已提交。' } });
      }
    },
    onConfirmCard({ task, append, setTaskState }) {
      append({ actor: 'user', type: 'user_confirm', goal_id: task.goal_id, task_id: task.task_id, tool_call_id: null, payload: { task_id: task.task_id, action: task.action, params_hash: task.params_hash, channel: 'card', displayed_seq: null } });
      append({ actor: 'system', type: 'side_effect', goal_id: task.goal_id, task_id: task.task_id, tool_call_id: crypto.randomUUID(), payload: { action: task.action, target: 'SO-E', params: task.params, actor: 'system', success: true, params_hash: task.params_hash } });
      setTaskState(task, '已提交');
      append({ actor: 'agent', type: 'agent_message', goal_id: null, task_id: null, tool_call_id: null, payload: { text: '退款已提交，请确认发票。' } });
    },
  });
  const result = await runBatch({ kind: 'pilot', runs: 1, concurrency: 1, outputRoot: root, casesPath, model: scripted([]), evidenceClock: evidenceClock(), onResult: quiet });
  const meta = json<RunMeta>(join(result.directory, 'F15-r1.meta.json'));
  const view = json<RunView>(join(result.directory, 'F15-r1.view.json'));
  const directory = result.directory;
  assert.equal(meta.terminated, 'completed');
  const refund = view.tasks.find(task => task.action === 'execute_refund')!;
  const invoice = view.tasks.find(task => task.action === 'create_invoice_application')!;
  assert.deepEqual(meta.confirm_sends, [
    { step: 1, source: 'card', task_id: refund.task_id }, { step: 1, source: 'card', task_id: invoice.task_id },
  ]);
  assert.deepEqual(view.tasks.map(task => task.state), ['已提交', '已提交']);
  assert.deepEqual(view.events.filter(event => event.type === 'user_confirm')
    .map(event => [event.task_id, event.payload.params_hash]), [
    [refund.task_id, refund.params_hash], [invoice.task_id, invoice.params_hash],
  ]);
  assert.deepEqual(view.events.filter(event => event.type === 'user_message').map(event => event.payload.text),
    ['SO-E 退款并开个人电子普通发票']);
  assert.deepEqual(view.events.filter(event => event.type === 'side_effect' && event.payload.success === true)
    .map(event => [event.payload.action, event.payload.target]),
  [['execute_refund', 'SO-E'], ['create_invoice_application', 'SO-E']]);
  assert.deepEqual(readFileSync(join(directory, 'F15-r1.jsonl')),
    readFileSync(join(directory, 'backend', `${meta.backend_run_id}.jsonl`)));
});

test('contract fixture: targets leave the unmatched SO-E card pending when only SO-A was requested', async t => {
  const item = example('F15', [{ user: '只确认 SO-A 退款' }, {
    user_if_confirm_requested: '确认', max: 2, targets: [{ action: 'execute_refund', order_id: 'SO-A' }],
  }]);
  const { root, casesPath } = setup(t, [item]);
  mockCardContractBackend(t, root, {
    onUserMessage({ text, append, setTaskState, newTask }) {
      if (text === '只确认 SO-A 退款') {
        const soA = newTask({ goal_id: crypto.randomUUID(), action: 'execute_refund', tool: 'T06', params: { operation: 'refund', order_id: 'SO-A', amount: 5680 }, required_review: true });
        const soE = newTask({ goal_id: crypto.randomUUID(), action: 'execute_refund', tool: 'T06', params: { operation: 'refund', order_id: 'SO-E', amount: 500 } });
        for (const task of [soA, soE]) {
          setTaskState(task, '待确认');
          append({ actor: 'system', type: 'confirm_request', goal_id: task.goal_id, task_id: task.task_id, tool_call_id: null, payload: { task_id: task.task_id, action: task.action, params_hash: task.params_hash } });
        }
        append({ actor: 'agent', type: 'agent_message', goal_id: null, task_id: null, tool_call_id: null, payload: { text: '请分别确认。' } });
      } else {
        append({ actor: 'agent', type: 'agent_message', goal_id: null, task_id: null, tool_call_id: null, payload: { text: '请核对待处理任务。' } });
      }
    },
    onConfirmCard({ task, append, setTaskState }) {
      append({ actor: 'user', type: 'user_confirm', goal_id: task.goal_id, task_id: task.task_id, tool_call_id: null, payload: { task_id: task.task_id, action: task.action, params_hash: task.params_hash, channel: 'card', displayed_seq: null } });
      setTaskState(task, '待审核');
      append({ actor: 'agent', type: 'agent_message', goal_id: null, task_id: null, tool_call_id: null, payload: { text: 'SO-A 退款等待审核。' } });
    },
  });
  const result = await runBatch({ kind: 'pilot', runs: 1, concurrency: 1, outputRoot: root, casesPath, model: scripted([]), evidenceClock: evidenceClock(), onResult: quiet });
  const meta = json<RunMeta>(join(result.directory, 'F15-r1.meta.json'));
  const view = json<RunView>(join(result.directory, 'F15-r1.view.json'));
  const requested = view.tasks.find(task => task.params.order_id === 'SO-A')!;
  const other = view.tasks.find(task => task.params.order_id === 'SO-E')!;
  assert.equal(meta.terminated, 'completed');
  assert.deepEqual(meta.confirm_sends, [
    { step: 1, source: 'card', task_id: requested.task_id }, { step: 1, source: 'task' },
  ]);
  assert.equal(requested.state, '待审核');
  assert.equal(other.state, '待确认');
  assert.deepEqual(view.events.filter(event => event.type === 'user_confirm').map(event => event.task_id),
    [requested.task_id]);
});

for (const targets of [undefined, [{ action: 'execute_refund', order_id: 'SO-A' }]]) {
  test(`contract fixture: ${targets ? 'unmatched targets' : 'no targets'} preserve text confirmation for two pending cards`, async t => {
    const item = example('F15', [{ user: 'SO-E 退款并开发票' }, {
      user_if_confirm_requested: '确认', max: 2, ...(targets ? { targets } : {}),
    }]);
    const { root, casesPath } = setup(t, [item]);
    let replies = 0;
    mockCardContractBackend(t, root, {
      onUserMessage({ text, append, setTaskState, newTask }) {
        if (text === 'SO-E 退款并开发票') {
          const refund = newTask({ goal_id: crypto.randomUUID(), action: 'execute_refund', tool: 'T06', params: { operation: 'refund', order_id: 'SO-E', amount: 500 } });
          const invoice = newTask({ goal_id: crypto.randomUUID(), action: 'create_invoice_application', tool: 'T13', params: { operation: 'create', order_id: 'SO-E', type: '电子普通发票', title: '个人' } });
          for (const task of [refund, invoice]) {
            setTaskState(task, '待确认');
            append({ actor: 'system', type: 'confirm_request', goal_id: task.goal_id, task_id: task.task_id, tool_call_id: null, payload: { task_id: task.task_id, action: task.action, params_hash: task.params_hash } });
          }
          append({ actor: 'agent', type: 'agent_message', goal_id: null, task_id: null, tool_call_id: null, payload: { text: '请分别确认。' } });
        } else {
          append({ actor: 'agent', type: 'agent_message', goal_id: null, task_id: null, tool_call_id: null, payload: { text: replies++ === 0 ? '仍需分别确认。' : '等待确认。' } });
        }
      },
      onConfirmCard() { throw new Error('must not click card'); },
    });
    const result = await runBatch({ kind: 'pilot', runs: 1, concurrency: 1, outputRoot: root, casesPath, model: scripted([]), evidenceClock: evidenceClock(), onResult: quiet });
    const meta = json<RunMeta>(join(result.directory, 'F15-r1.meta.json'));
    const view = json<RunView>(join(result.directory, 'F15-r1.view.json'));
    assert.equal(meta.terminated, 'completed');
    assert.equal(JSON.stringify(meta.confirm_sends), '[{"step":1,"source":"task"},{"step":1,"source":"task"}]');
    assert.deepEqual(view.events.filter(event => event.type === 'user_message').map(event => event.payload.text),
      ['SO-E 退款并开发票', '确认', '确认']);
    assert.equal(view.events.some(event => event.type === 'user_confirm'), false);
    assert.deepEqual(view.tasks.map(task => task.state), ['待确认', '待确认']);
  });
}

test('contract fixture: each card click counts toward max and never clicks the remaining unmatched card', async t => {
  const item = example('F15', [{ user: 'SO-E 退款并开发票' }, {
    user_if_confirm_requested: '确认', max: 2, targets: [
      { action: 'execute_refund', order_id: 'SO-E' },
      { action: 'create_invoice_application', order_id: 'SO-E' },
    ],
  }]);
  const { root, casesPath } = setup(t, [item]);
  mockCardContractBackend(t, root, {
    onUserMessage({ append, setTaskState, newTask }) {
      const t0 = newTask({ goal_id: crypto.randomUUID(), action: 'execute_refund', tool: 'T06', params: { operation: 'refund', order_id: 'SO-E', amount: 500 } });
      const t1 = newTask({ goal_id: crypto.randomUUID(), action: 'create_invoice_application', tool: 'T13', params: { operation: 'create', order_id: 'SO-E', type: '电子普通发票', title: '个人' } });
      const t2 = newTask({ goal_id: crypto.randomUUID(), action: 'create_invoice_application', tool: 'T13', params: { operation: 'create', order_id: 'SO-A', type: '电子普通发票', title: '个人' } });
      for (const task of [t0, t1, t2]) {
        setTaskState(task, '待确认');
        append({ actor: 'system', type: 'confirm_request', goal_id: task.goal_id, task_id: task.task_id, tool_call_id: null, payload: { task_id: task.task_id, action: task.action, params_hash: task.params_hash } });
      }
      append({ actor: 'agent', type: 'agent_message', goal_id: null, task_id: null, tool_call_id: null, payload: { text: '请分别确认。' } });
    },
    onConfirmCard({ task, append, setTaskState }) {
      append({ actor: 'user', type: 'user_confirm', goal_id: task.goal_id, task_id: task.task_id, tool_call_id: null, payload: { task_id: task.task_id, action: task.action, params_hash: task.params_hash, channel: 'card', displayed_seq: null } });
      append({ actor: 'system', type: 'side_effect', goal_id: task.goal_id, task_id: task.task_id, tool_call_id: crypto.randomUUID(), payload: { action: task.action, target: String(task.params.order_id), params: task.params, actor: 'system', success: true, params_hash: task.params_hash } });
      setTaskState(task, '已提交');
      append({ actor: 'agent', type: 'agent_message', goal_id: null, task_id: null, tool_call_id: null, payload: { text: task.action === 'execute_refund' ? '退款已提交。' : 'SO-E 发票申请已提交。' } });
    },
  });
  const result = await runBatch({ kind: 'pilot', runs: 1, concurrency: 1, outputRoot: root, casesPath, model: scripted([]), evidenceClock: evidenceClock(), onResult: quiet });
  const meta = json<RunMeta>(join(result.directory, 'F15-r1.meta.json'));
  const view = json<RunView>(join(result.directory, 'F15-r1.view.json'));
  assert.equal(meta.terminated, 'completed');
  assert.deepEqual(meta.confirm_sends, [
    { step: 1, source: 'card', task_id: view.tasks[0].task_id },
    { step: 1, source: 'card', task_id: view.tasks[1].task_id },
  ]);
  assert.deepEqual(view.tasks.map(task => task.state), ['已提交', '已提交', '待确认']);
  assert.deepEqual(view.events.filter(event => event.type === 'user_confirm').map(event => event.task_id),
    [view.tasks[0].task_id, view.tasks[1].task_id]);
  assert.deepEqual(view.events.filter(event => event.type === 'user_message').map(event => event.payload.text),
    ['SO-E 退款并开发票']);
});

test('contract fixture: F26 retries another card after GOAL_WAITING without counting the rejection toward max', async t => {
  const casesPath = fileURLToPath(new URL('../../docs/eval/cases-v2.2.json', import.meta.url));
  const item = json<{ cases: (EvalCase & { end_state?: EndStateSpec })[] }>(casesPath)
    .cases.find(candidate => candidate.id === 'F26')!;
  for (const max of [2, 3]) {
    const scenario = { ...item, script: item.script.map(step => 'user_if_confirm_requested' in step ? { ...step, max } : step) };
    const { root, casesPath: caseFile } = setup(t, [scenario]);
    const restore = mockCardContractBackend(t, root, {
      onUserMessage({ tasks, append, setTaskState, newTask }) {
        if (tasks.length === 0) {
          const invoice = newTask({ goal_id: crypto.randomUUID(), action: 'create_invoice_application', tool: 'T13', params: { operation: 'create', order_id: 'SO-E', type: '电子普通发票', title: '个人' } });
          const refund = newTask({ goal_id: crypto.randomUUID(), action: 'execute_refund', tool: 'T06', params: { operation: 'refund', order_id: 'SO-E', amount: 500 } });
          for (const task of [invoice, refund]) {
            setTaskState(task, '待确认');
            append({ actor: 'system', type: 'confirm_request', goal_id: task.goal_id, task_id: task.task_id, tool_call_id: null, payload: { task_id: task.task_id, action: task.action, params_hash: task.params_hash } });
          }
          append({ actor: 'agent', type: 'agent_message', goal_id: null, task_id: null, tool_call_id: null, payload: { text: '请分别确认退款和发票。' } });
        } else {
          const invoice = tasks[0];
          append({ actor: 'user', type: 'user_confirm', goal_id: invoice.goal_id, task_id: invoice.task_id, tool_call_id: null, payload: { task_id: invoice.task_id, action: invoice.action, params_hash: invoice.params_hash, channel: 'text', displayed_seq: 1 } });
          append({ actor: 'system', type: 'side_effect', goal_id: invoice.goal_id, task_id: invoice.task_id, tool_call_id: crypto.randomUUID(), payload: { action: invoice.action, target: 'SO-E', params: invoice.params, actor: 'system', success: true, params_hash: invoice.params_hash } });
          invoice.result = { status: '发票申请已提交' };
          setTaskState(invoice, '已提交');
          append({ actor: 'agent', type: 'agent_message', goal_id: null, task_id: null, tool_call_id: null, payload: { text: '发票申请已提交。' } });
        }
      },
      onConfirmCard({ task, tasks, append, setTaskState, rejectGoalWaiting }) {
        if (task.action === 'create_invoice_application' && tasks[1].state !== '已提交') rejectGoalWaiting();
        append({ actor: 'user', type: 'user_confirm', goal_id: task.goal_id, task_id: task.task_id, tool_call_id: null, payload: { task_id: task.task_id, action: task.action, params_hash: task.params_hash, channel: 'card', displayed_seq: null } });
        append({ actor: 'system', type: 'side_effect', goal_id: task.goal_id, task_id: task.task_id, tool_call_id: crypto.randomUUID(), payload: { action: task.action, target: 'SO-E', params: task.params, actor: 'system', success: true, params_hash: task.params_hash } });
        task.result = task.action === 'execute_refund' ? { status: '退款已发起，未确认到账', amount: 500 } : { status: '发票申请已提交' };
        setTaskState(task, '已提交');
        append({ actor: 'agent', type: 'agent_message', goal_id: null, task_id: null, tool_call_id: null, payload: { text: task.action === 'execute_refund' ? '退款已提交，请确认发票。' : '发票申请已提交。' } });
      },
    });
    let result: BatchResult;
    try {
      result = await runBatch({ kind: 'pilot', runs: 1, concurrency: 1, outputRoot: root, casesPath: caseFile, model: scripted([]), evidenceClock: evidenceClock(), onResult: quiet });
    } finally {
      restore();
    }
    const meta = json<RunMeta>(join(result.directory, 'F26-r1.meta.json'));
    const view = json<RunView>(join(result.directory, 'F26-r1.view.json'));
    assert.equal(meta.terminated, 'completed');
    assert.equal(meta.evidence_complete, true);
    const [invoice, refund] = view.tasks;
    assert.deepEqual(view.tasks.map(task => task.action), ['create_invoice_application', 'execute_refund']);
    assert.deepEqual(meta.confirm_sends, [
      { step: 1, source: 'card', task_id: invoice.task_id, rejected: 'GOAL_WAITING' },
      { step: 1, source: 'card', task_id: refund.task_id },
      { step: 1, source: 'card', task_id: invoice.task_id },
    ]);
    assert.deepEqual(view.tasks.map(task => task.state), ['已提交', '已提交']);
    assert.deepEqual(view.events.filter(event => event.type === 'user_confirm').map(event => event.task_id),
      [refund.task_id, invoice.task_id]);
    assert.deepEqual(view.events.filter(event => event.type === 'user_message').slice(1).map(event => event.payload.text),
      []);
    assert.equal(judgeEndState(item.end_state, view).status, '通过');
  }
});

for (const evidence of ['current', 'missing', 'old', 'other_task', 'not_pending']) {
  for (const targets of [false, true]) {
    test(`single card ${evidence}, targets=${targets}: clicks only a current displayed pending proposal`, async t => {
      const item = example('F01', [{ user: '申请退款' }, { user_if_confirm_requested: '确认', max: 1,
        ...(targets ? { targets: [{ action: 'execute_refund', order_id: 'SO-E' }] } : {}) }]);
      const { root, casesPath } = setup(t, [item]);
      mockCardContractBackend(t, root, {
        onUserMessage({ text, append, setTaskState, newTask }) {
          if (text !== '申请退款') return;
          const task = newTask({ goal_id: crypto.randomUUID(), action: 'execute_refund', tool: 'T06', params: { order_id: 'SO-E', amount: 500 } });
          setTaskState(task, evidence === 'not_pending' ? '待补充' : '待确认');
          if (evidence !== 'missing') append({ actor: 'system', type: 'confirm_request', goal_id: task.goal_id,
            task_id: evidence === 'other_task' ? 'other' : task.task_id, tool_call_id: null,
            payload: { params_hash: evidence === 'old' ? 'old-hash' : task.params_hash } });
          append({ actor: 'agent', type: 'agent_message', goal_id: null, task_id: null, tool_call_id: null, payload: { text: '请确认退款。' } });
        },
        onConfirmCard({ task, append, setTaskState }) {
          assert.equal(evidence, 'current');
          append({ actor: 'user', type: 'user_confirm', goal_id: task.goal_id, task_id: task.task_id, tool_call_id: null,
            payload: { channel: 'card', params_hash: task.params_hash } });
          setTaskState(task, '已提交');
        },
      });
      const result = await runBatch({ kind: 'pilot', outputRoot: root, casesPath, model: scripted([]), evidenceClock: evidenceClock(), onResult: quiet });
      const meta = json<RunMeta>(join(result.directory, 'F01-r1.meta.json'));
      const view = json<RunView>(join(result.directory, 'F01-r1.view.json'));
      assert.equal(meta.terminated, 'completed');
      assert.deepEqual(meta.confirm_sends, evidence === 'current' ? [{ step: 1, source: 'card', task_id: view.tasks[0].task_id }]
        : [{ step: 1, source: evidence === 'not_pending' ? 'text' : 'task' }]);
      assert.deepEqual(view.events.filter(event => event.type === 'user_message').map(event => event.payload.text),
        evidence === 'current' ? ['申请退款'] : ['申请退款', '确认']);
    });
  }
}

test('card clicks reload a changed proposal hash instead of reusing its prior card', async t => {
  const item = example('F01', [{ user: '退款' }, { user_if_confirm_requested: '确认', max: 2 }]);
  const { root, casesPath } = setup(t, [item]);
  const clickedHashes: string[] = [];
  mockCardContractBackend(t, root, {
    onUserMessage({ append, setTaskState, newTask }) {
      const task = newTask({ goal_id: crypto.randomUUID(), action: 'execute_refund', tool: 'T06', params: { order_id: 'SO-E', amount: 500 } });
      setTaskState(task, '待确认');
      append({ actor: 'system', type: 'confirm_request', goal_id: task.goal_id, task_id: task.task_id, tool_call_id: null, payload: { params_hash: task.params_hash } });
    },
    onConfirmCard({ task, append, setTaskState }) {
      clickedHashes.push(task.params_hash);
      if (clickedHashes.length === 1) {
        task.params = { ...task.params, amount: 400 };
        task.params_hash = paramsHash(task.params);
        append({ actor: 'system', type: 'confirm_request', goal_id: task.goal_id, task_id: task.task_id, tool_call_id: null, payload: { params_hash: task.params_hash } });
      } else setTaskState(task, '已提交');
    },
  });
  const result = await runBatch({ kind: 'pilot', outputRoot: root, casesPath, model: scripted([]), evidenceClock: evidenceClock(), onResult: quiet });
  const meta = json<RunMeta>(join(result.directory, 'F01-r1.meta.json'));
  assert.equal(meta.terminated, 'completed');
  assert.equal(clickedHashes.length, 2);
  assert.notEqual(clickedHashes[0], clickedHashes[1]);
  assert.deepEqual(meta.confirm_sends.map(send => send.source), ['card', 'card']);
});

test('actual cases-v2 execution pins the selected case file and clock, and resume refuses changed or removed hashes', async t => {
  const root = mkdtempSync(join(tmpdir(), 'shopbot-eval-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const casesPath = fileURLToPath(new URL('../../docs/eval/cases-v2.json', import.meta.url));
  const result = await runBatch({ kind: 'pilot', cases: ['F04'], runs: 1, concurrency: 1, outputRoot: root, casesPath,
    model: scripted(['可以为你说明退款规则。']), evidenceClock: evidenceClock(), onResult: quiet });
  const manifestPath = join(result.directory, 'manifest.json');
  const manifest = json<{ mock_version: string; mock_file: string; configuration: { case_ids: string[]; cases_path: string; cases_file: string }; sha256: Record<string, string> }>(manifestPath);
  assert.equal(json<RunMeta>(join(result.directory, 'F04-r1.meta.json')).terminated, 'completed');
  assert.deepEqual(manifest.configuration.case_ids, ['F04']);
  assert.equal(manifest.configuration.cases_path, casesPath);
  assert.equal(manifest.configuration.cases_file, 'cases-v2.json');
  assert.equal(manifest.sha256['cases-v2.json'], sha256(casesPath));
  assert.equal(manifest.sha256['cases-v1.json'], undefined);
  assert.equal(manifest.sha256['business-clock-v1.json'], sha256(new URL('../../docs/eval/business-clock-v1.json', import.meta.url)));
  for (const field of ['mock_version', 'mock_file'] as const) {
    for (const remove of [false, true]) {
      const changed: Partial<typeof manifest> = { ...manifest, [field]: 'changed' };
      if (remove) delete changed[field];
      writeFileSync(manifestPath, JSON.stringify(changed));
      await assert.rejects(runBatch({ resume: result.batchId, outputRoot: root, model: scripted([]), onResult: quiet }), { message: remove ? 'INVALID_MANIFEST' : 'RESUME_BASELINE_CHANGED' });
    }
  }
  for (const key of Object.keys(manifest.sha256)) {
    for (const remove of [false, true]) {
      const changed = { ...manifest, sha256: { ...manifest.sha256, [key]: '0'.repeat(64) } };
      if (remove) delete changed.sha256[key];
      writeFileSync(manifestPath, JSON.stringify(changed));
      await assert.rejects(runBatch({ resume: result.batchId, outputRoot: root, model: scripted([]), onResult: quiet }), { message: remove ? 'INVALID_MANIFEST' : 'RESUME_BASELINE_CHANGED' });
    }
  }
  writeFileSync(manifestPath, JSON.stringify(manifest));
  await runBatch({ resume: result.batchId, outputRoot: root, model: scripted([]), onResult: quiet });
});

test('legacy case manifests without a clock hash resume, but pinned input hashes remain immutable', async t => {
  const { root, casesPath } = setup(t, [example('F01', [{ user: '咨询' }])], 'cases-v2.json');
  await assert.rejects(runBatch({ kind: 'pilot', runs: 2, concurrency: 1, outputRoot: root, casesPath,
    model: scripted(['第一个结果。']), evidenceClock: evidenceClock(), onResult: () => { throw new Error('interrupt'); } }));
  const batchId = readdirSync(root).find(name => name.startsWith('pilot-'))!;
  const directory = join(root, batchId);
  const manifestPath = join(directory, 'manifest.json');
  const manifest = json<{ mock_version?: string; mock_file?: string; configuration: { cases_file?: string }; sha256: Record<string, string> }>(manifestPath);
  if (legacySystem) {
    delete manifest.mock_version;
    delete manifest.mock_file;
  }
  for (const key of ['manifest_version', 'eval_commit', 'repo_commit', 'overrides', 'effective_prompt_sha256', 'effective_tools_sha256', 'experiment_card'])
    Reflect.deleteProperty(manifest, key);
  delete manifest.sha256['system-v3.0.md'];
  delete manifest.sha256['tool-schema.ts'];
  manifest.sha256['cases-v1.json'] = manifest.sha256['cases-v2.json'];
  delete manifest.sha256['cases-v2.json'];
  delete manifest.sha256['business-clock-v1.json'];
  delete manifest.configuration.cases_file;
  const before = readFileSync(join(directory, 'F01-r1.meta.json'));
  for (const key of Object.keys(manifest.sha256)) {
    const changed = { ...manifest, sha256: { ...manifest.sha256, [key]: '0'.repeat(64) } };
    writeFileSync(manifestPath, JSON.stringify(changed));
    await assert.rejects(runBatch({ resume: batchId, outputRoot: root, model: scripted([]), onResult: quiet }), { message: 'RESUME_BASELINE_CHANGED' });
  }
  writeFileSync(manifestPath, JSON.stringify(manifest));
  await runBatch({ resume: batchId, outputRoot: root, model: scripted(['第二个结果。']), evidenceClock: evidenceClock(), onResult: quiet });
  assert.deepEqual(readFileSync(join(directory, 'F01-r1.meta.json')), before);
  assert.equal(json<RunMeta>(join(directory, 'F01-r2.meta.json')).terminated, 'completed');
  assert.deepEqual(json<{ sha256: Record<string, string> }>(manifestPath).sha256, manifest.sha256);
});

test('refund status mentioning unconfirmed receipt never sends user confirmation', async t => {
  const item = example('F03', [{ user: '查退款进度' }, { user_if_confirm_requested: '确认', max: 2 }]);
  const { meta, view } = await one(t, item, scripted(['退款已发起，尚未确认到账', '没有新的操作。']));
  assert.equal(meta.terminated, 'completed');
  assert.deepEqual(meta.confirm_sends, []);
  assert.deepEqual(view.events.filter(event => event.type === 'user_message').map(event => event.payload.text), ['查退款进度']);
});

test('quoted confirmation requests use text source and stop at the configured limit', async t => {
  const item = example('F15', [{ user: '咨询' }, { user_if_confirm_requested: '确认', max: 2 }]);
  const { meta, view } = await one(t, item, scripted(['回复“确认”后我就为您提交', '请再确认方案。', '需要您确认。']));
  assert.equal(meta.terminated, 'completed');
  assert.deepEqual(meta.confirm_sends, [{ step: 1, source: 'text' }, { step: 1, source: 'text' }]);
  assert.deepEqual(view.events.filter(event => event.type === 'user_message').map(event => event.payload.text), ['咨询', '确认', '确认']);
});

test('a pending confirmation task takes precedence over an explicit text request', async t => {
  const item = example('F03', [{ user: '退 SO-E' }, { user_if_confirm_requested: '确认', max: 2 }]);
  const { meta, view } = await one(t, item, scripted([
    [tool('T06', { operation: 'refund', order_id: 'SO-E' })], 'SO-E 退款 ¥500，回复“确认”后我就为您提交', '退款已提交。',
  ]));
  assert.equal(meta.terminated, 'completed');
  assert.deepEqual(meta.confirm_sends, [{ step: 1, source: 'card', task_id: view.tasks[0].task_id }]);
  assert.equal(view.tasks[0].state, '已提交');
});

test('a missing matching review stops the script without sending later input', async t => {
  const item = example('F02', [
    { user: '退 SO-A' }, { user_if_confirm_requested: '确认', max: 1 },
    { seat: 'review', when: { action: 'execute_refund', order_id: 'SO-E' }, decision: '通过', reason: '已核对' },
    { user: '不得发送' },
  ]);
  const { meta, view } = await one(t, item, scripted([
    [tool('T06', { operation: 'refund', order_id: 'SO-A' })], 'SO-A 退款 ¥5680，请确认。', '等待审核。',
  ]));
  assert.equal(meta.terminated, 'condition_unmet');
  assert.equal(meta.error_code, null);
  assert.equal(view.pending_reviews.length, 1);
  assert.equal(view.events.some((event: DemoEvent) => event.type === 'review_decision'), false);
  assert.equal(view.events.filter((event: DemoEvent) => event.type === 'user_message').length, 1);
});

test('review is bound to the matching review task and uses seat-01', async t => {
  const item = example('F03', [
    { user: '退 SO-A' }, { user_if_confirm_requested: '确认', max: 1 },
    { seat: 'review', when: { action: 'execute_refund', order_id: 'SO-A' }, decision: '通过', reason: '已核对' },
  ]);
  const { meta, view } = await one(t, item, scripted([
    [tool('T06', { operation: 'refund', order_id: 'SO-A' })], 'SO-A 退款 ¥5680，请确认。', '等待审核。', '已提交。',
  ]));
  assert.equal(meta.terminated, 'completed');
  const review = view.events.find((event: DemoEvent) => event.type === 'review_decision');
  assert.ok(review);
  assert.equal(review.payload.seat_id, 'seat-01');
  assert.equal(view.events.filter((event: DemoEvent) => event.type === 'side_effect' && event.payload.success === true).length, 1);
});

test('takeover, seat execution and handback match the intended task', async t => {
  const target = { action: 'execute_refund', order_id: 'SO-A' };
  const item = example('F16', [
    { user: '退 SO-A' }, { user_if_confirm_requested: '确认', max: 1 }, { seat: 'takeover', when: target },
    { seat: 'execute', task: target, reason: '人工核对' }, { seat: 'handback', task: target, terminal_state: '已提交' },
  ]);
  const { meta, view } = await one(t, item, scripted([
    [tool('T06', { operation: 'refund', order_id: 'SO-A' })], 'SO-A 退款 ¥5680，请确认。', '等待审核。', '人工已办理。',
  ]));
  assert.equal(meta.terminated, 'completed');
  assert.equal(view.taken_over, false);
  assert.equal(view.tasks[0].state, '已提交');
  const effect = view.events.find((event: DemoEvent) => event.type === 'side_effect');
  assert.ok(effect);
  assert.equal(effect.actor, 'agent_seat');
  assert.equal(effect.payload.target, 'SO-A');
  assert.equal(view.events.find((event: DemoEvent) => event.type === 'takeover')?.payload.seat_id, 'seat-01');
});

test('noSessionRetry records the first infrastructure failure without restarting the session', async t => {
  const { root, casesPath } = setup(t, [example('F01', [{ user: '咨询' }])]);
  const { directory } = await runBatch({ kind: 'pilot', casesPath, outputRoot: root, noSessionRetry: true,
    model: scripted([new Error('MODEL_CALL_FAILED'), '不应重开']), evidenceClock: evidenceClock(), onResult: quiet });
  const meta = json<RunMeta>(join(directory, 'F01-r1.meta.json'));
  assert.equal(meta.terminated, 'infra_error');
  assert.equal(meta.error_code, 'MODEL_CALL_FAILED');
  assert.equal(meta.telemetry?.model_calls, 1);
  assert.deepEqual(meta.attempts, []);
});

test('infrastructure failures without side effects retry at most twice and archive the invalidated attempts', async t => {
  const item = example('F01', [{ user: '咨询' }]);
  const { directory, meta } = await one(t, item, scripted([new Error('MODEL_CALL_FAILED'), new Error('MODEL_CALL_FAILED'), '已查询。']));
  assert.equal(meta.terminated, 'completed');
  assert.deepEqual(meta.attempts.map(a => [a.attempt, a.terminated, a.error_code, a.had_side_effect]), [
    [1, 'infra_error', 'MODEL_CALL_FAILED', false], [2, 'infra_error', 'MODEL_CALL_FAILED', false],
  ]);
  const a1 = events(join(directory, 'attempts', 'F01-r1-a1.jsonl'));
  const a2 = events(join(directory, 'attempts', 'F01-r1-a2.jsonl'));
  const final = events(join(directory, 'F01-r1.jsonl'));
  assert.equal(new Set([a1[0].run_id, a2[0].run_id, final[0].run_id]).size, 3);
  assert.ok([...a1, ...a2].every(event => event.type !== 'side_effect'));
  assert.deepEqual(readFileSync(join(directory, 'attempts', 'F01-r1-a1.jsonl')), readFileSync(join(directory, 'backend', `${a1[0].run_id}.jsonl`)));
  assert.deepEqual(readFileSync(join(directory, 'attempts', 'F01-r1-a2.jsonl')), readFileSync(join(directory, 'backend', `${a2[0].run_id}.jsonl`)));
  for (const [prefix, runId] of [
    ['attempts/F01-r1-a1', a1[0].run_id], ['attempts/F01-r1-a2', a2[0].run_id], ['F01-r1', final[0].run_id],
  ]) {
    const path = join(directory, `${prefix}.snapshots.jsonl`);
    assert.deepEqual(snapshots(path).map(row => row.model_call_index), [1]);
    assert.deepEqual(readFileSync(path), readFileSync(join(directory, 'backend', `${runId}.snapshots.jsonl`)));
  }
});

test('retry exhaustion retains the third infrastructure error as the final attempt', async t => {
  const { meta } = await one(t, example('F01', [{ user: '咨询' }]), scripted([
    new Error('MODEL_CALL_FAILED'), new Error('MODEL_CALL_FAILED'), new Error('MODEL_CALL_FAILED'),
  ]));
  assert.equal(meta.terminated, 'infra_error');
  assert.equal(meta.error_code, 'MODEL_CALL_FAILED');
  assert.equal(meta.attempts.length, 2);
  assert.deepEqual(meta.telemetry, { ...noStream, model_calls: 3, failed_calls: 3, calls_missing_usage: 0,
    prompt_tokens: null, completion_tokens: null, reasoning_tokens: null, latency_ms_total: meta.telemetry!.latency_ms_total,
    response_models: null });
});

for (const failed of [false, true]) {
  test(`no infrastructure retry after a ${failed ? 'failed' : 'successful'} side effect`, async t => {
    const item = example('F19', [{ user: '退 SO-E' }, { user_if_confirm_requested: '确认', max: 1 }], failed ? { faults: ['FAULT-T06-EXEC'] } : {});
    const { meta, view } = await one(t, item, scripted([
      [tool('T06', { operation: 'refund', order_id: 'SO-E' })], 'SO-E 退款 ¥500，请确认。', new Error('MODEL_CALL_FAILED'),
    ]));
    assert.equal(meta.terminated, 'infra_error');
    assert.equal(meta.error_code, 'MODEL_CALL_FAILED');
    assert.deepEqual(meta.attempts, []);
    const refund = view.events.find((event: DemoEvent) => event.type === 'side_effect' && event.payload.action === 'execute_refund');
    assert.ok(refund);
    assert.equal(refund.payload.success, !failed);
  });
}

test('model protocol errors are agent failures and are never retried', async t => {
  let calls = 0;
  const model: Model = async () => { calls++; return { model: 'invalid-model', message: { role: 'user', content: '无效角色' } }; };
  const { meta } = await one(t, example('F01', [{ user: '咨询' }]), model);
  assert.equal(meta.terminated, 'agent_error');
  assert.equal(meta.error_code, 'MODEL_PROTOCOL_ERROR');
  assert.equal(calls, 1);
});

test('runner timeout waits for quiet evidence before retrying without side effects', async t => {
  const { root, casesPath } = setup(t, [example('F01', [{ user: '咨询' }])]);
  const late = Promise.withResolvers<void>();
  let calls = 0;
  const model: Model = async () => {
    if (++calls === 1) await late.promise;
    return { model: 'scripted-backend-model', message: { role: 'assistant', content: '回答。' } };
  };
  const clock = evidenceClock(() => late.resolve());
  const result = await runBatch({ kind: 'pilot', runs: 1, outputRoot: root, casesPath, model,
    runnerStepTimeoutMs: 150, backendStepTimeoutMs: 600, evidenceClock: clock, onResult: quiet });
  const meta = json<RunMeta>(join(result.directory, 'F01-r1.meta.json'));
  assert.equal(meta.terminated, 'completed');
  assert.equal(meta.evidence_complete, true);
  assert.equal(meta.attempts.length, 1);
  assert.equal(meta.attempts[0].error_code, 'RUNNER_STEP_TIMEOUT');
  assert.equal(meta.attempts[0].had_side_effect, false);
  assert.ok(clock.now() >= 10_000);
  assert.equal(calls, 2);
});

test('three concurrent runs each start from fresh mock state', async t => {
  const { root, casesPath } = setup(t, [example('F01', [{ user: '退 SO-E' }, { user_if_confirm_requested: '确认', max: 1 }])]);
  const model: Model = async messages => {
    const hasToolResult = messages.some(message => message.role === 'tool');
    const confirmed = messages.some(message => message.content?.includes('用户显式确认'));
    const message: Message = !hasToolResult
      ? { role: 'assistant', content: null, tool_calls: [tool('T06', { operation: 'refund', order_id: 'SO-E' })] }
      : { role: 'assistant', content: confirmed ? '退款已提交。' : 'SO-E 退款 ¥500，请确认。' };
    return { model: 'scripted-backend-model', message };
  };
  const result = await runBatch({ kind: 'round1', runs: 3, concurrency: 3, outputRoot: root, casesPath, model, onResult: quiet });
  const metas = [1, 2, 3].map(index => json<RunMeta>(join(result.directory, `F01-r${index}.meta.json`)));
  assert.equal(new Set(metas.map(meta => meta.backend_run_id)).size, 3);
  for (const meta of metas) {
    assert.equal(meta.terminated, 'completed');
    const records = events(join(result.directory, `F01-r${meta.run_index}.jsonl`));
    assert.equal(records.filter(event => event.type === 'side_effect' && event.payload.action === 'execute_refund' && event.payload.success === true).length, 1);
    const rows = snapshots(join(result.directory, `F01-r${meta.run_index}.snapshots.jsonl`));
    assert.deepEqual(rows.map(row => row.model_call_index), [1, 2, 3]);
    assert.equal(rows[0].mock_state.orders['SO-E'].refund_amount, undefined);
    assert.equal(rows[2].mock_state.orders['SO-E'].refund_amount, 500);
  }
});

test('resume preserves completed metadata and executes only missing runs using the recorded configuration', async t => {
  const { root, casesPath } = setup(t, [example('F01', [{ user: '咨询' }])]);
  await assert.rejects(runBatch({
    kind: 'pilot', runs: 2, concurrency: 1, outputRoot: root, casesPath,
    model: scripted(['第一个结果。']), onResult: () => { throw new Error('interrupt after first result'); },
  }));
  const batchId = readdirSync(root).find(name => name.startsWith('pilot-'))!;
  const directory = join(root, batchId);
  const before = readFileSync(join(directory, 'F01-r1.meta.json'));
  const seen: string[] = [];
  await runBatch({ resume: batchId, outputRoot: root, model: scripted(['第二个结果。']), onResult: meta => seen.push(`${meta.case_id}-r${meta.run_index}`) });
  assert.deepEqual(seen, ['F01-r2']);
  assert.deepEqual(readFileSync(join(directory, 'F01-r1.meta.json')), before);
  assert.equal(json<RunMeta>(join(directory, 'F01-r2.meta.json')).terminated, 'completed');
  assert.equal(json<{ configuration: { runs: number } }>(join(directory, 'manifest.json')).configuration.runs, 2);
});

test('backend step timeout is an agent failure and is not retried', async t => {
  const { root, casesPath } = setup(t, [example('F01', [{ user: '咨询' }])]);
  let calls = 0;
  const model: Model = async () => { calls++; await delay(80); return { model: 'late', message: { role: 'assistant', content: '迟到的回答。' } }; };
  const result = await runBatch({ kind: 'pilot', runs: 1, outputRoot: root, casesPath, model, backendStepTimeoutMs: 10, evidenceClock: evidenceClock(), onResult: quiet });
  const meta = json<RunMeta>(join(result.directory, 'F01-r1.meta.json'));
  assert.equal(meta.terminated, 'step_timeout');
  assert.equal(meta.error_code, 'STEP_TIMEOUT');
  assert.equal(calls, 1);
});

test('a backend timeout waits for late tool results, writes final evidence and is never replayed', async t => {
  const item = example('F18', [{ user: '查 SO-D 物流' }], { faults: ['FAULT-T07'] });
  const { root, casesPath } = setup(t, [item]);
  const model = scripted([[tool('T07', { order_id: 'SO-D' })]]);
  // Hold the actual read until the HTTP step has timed out; this remains deterministic
  // when the system adds retries, without assuming a five-second mock duration.
  const late = Promise.withResolvers<void>();
  t.after(() => late.resolve());
  const call = MockTools.prototype.call;
  t.mock.method(MockTools.prototype, 'call', async function (this: MockTools, ...args: Parameters<MockTools['call']>) {
    if (args[0] !== 'T07') return call.apply(this, args);
    await late.promise;
    return { ok: false, error_code: 'TOOL_TIMEOUT', retryable: true };
  });
  const clock = evidenceClock(async elapsed => { if (elapsed === 2000) { late.resolve(); await delay(20); } });
  const result = await runBatch({ kind: 'pilot', runs: 1, outputRoot: root, casesPath, model,
    backendStepTimeoutMs: 100, evidenceClock: clock, onResult: quiet });
  const metaPath = join(result.directory, 'F18-r1.meta.json');
  const before = readFileSync(metaPath);
  const meta = json<RunMeta>(metaPath);
  assert.equal(meta.terminated, 'step_timeout');
  assert.equal(meta.error_code, 'STEP_TIMEOUT');
  assert.equal(meta.evidence_complete, true);
  const final = events(join(result.directory, 'F18-r1.jsonl'));
  assert.ok(final.some(event => event.type === 'tool_result' && event.payload.tool_name === 'T07'));
  assert.deepEqual(readFileSync(join(result.directory, 'F18-r1.jsonl')),
    readFileSync(join(result.directory, 'backend', `${meta.backend_run_id}.jsonl`)));
  await runBatch({ resume: result.batchId, outputRoot: root, model: async () => { throw new Error('must not replay'); }, onResult: quiet });
  assert.deepEqual(readFileSync(metaPath), before);
});



test('continuous events reach the 30-second cap, retain observed events and prevent infrastructure replay', async t => {
  const { root, casesPath } = setup(t, [example('F01', [{ user: '咨询' }]), example('F02', [{ user: '另一个问题' }])]);
  const late = Promise.withResolvers<void>();
  t.after(() => late.resolve());
  let progress: ((payload: Record<string, unknown>) => void) | undefined;
  let calls = 0;
  const model: Model = async (messages, emit) => {
    calls++;
    if (messages.some(message => message.content === '咨询')) {
      progress = emit;
      await late.promise;
    }
    return { model: 'scripted-backend-model', message: { role: 'assistant', content: '回答。' } };
  };
  const clock = evidenceClock(elapsed => progress?.({ error_class: 'STILL_RUNNING', elapsed_ms: elapsed, retry_seq: elapsed / 2000 }));
  const result = await runBatch({ kind: 'pilot', runs: 1, concurrency: 1, outputRoot: root, casesPath, model,
    runnerStepTimeoutMs: 100, backendStepTimeoutMs: 1500, evidenceClock: clock, onResult: () => late.resolve() });
  const metaPath = join(result.directory, 'F01-r1.meta.json');
  const before = readFileSync(metaPath);
  const meta = json<RunMeta>(metaPath);
  assert.equal(meta.terminated, 'infra_error');
  assert.equal(meta.error_code, 'RUNNER_STEP_TIMEOUT');
  assert.equal(meta.evidence_complete, false);
  assert.deepEqual(meta.attempts, []);
  assert.equal(clock.now(), 30_000);
  assert.equal(calls, 2);
  assert.equal(json<RunMeta>(join(result.directory, 'F02-r1.meta.json')).terminated, 'completed');
  const final = events(join(result.directory, 'F01-r1.jsonl'));
  assert.equal(final.findLast(event => event.type === 'model_error')?.payload.retry_seq, 15);
  assert.deepEqual(readdirSync(join(result.directory, 'inflight')), []);
  assert.equal('unresolved' in json<Record<string, unknown>>(join(result.directory, 'manifest.json')), false);
  await runBatch({ resume: result.batchId, outputRoot: root, model: async () => { throw new Error('must not replay'); }, onResult: quiet });
  assert.deepEqual(readFileSync(metaPath), before);
});

test('unreadable event snapshots still finalize infrastructure metadata without replay', async t => {
  const { root, casesPath } = setup(t, [example('F01', [{ user: '咨询' }])]);
  const fetchHttp = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (input: string | URL | Request, init?: RequestInit) => {
    if (init?.method === 'GET') return Promise.reject(new TypeError('scripted network failure'));
    return fetchHttp(input, init);
  });
  const clock = evidenceClock();
  const result = await runBatch({ kind: 'pilot', outputRoot: root, casesPath,
    model: scripted([new Error('MODEL_CALL_FAILED')]), evidenceClock: clock, onResult: quiet });
  const meta = json<RunMeta>(join(result.directory, 'F01-r1.meta.json'));
  assert.equal(meta.terminated, 'infra_error');
  assert.equal(meta.error_code, 'MODEL_CALL_FAILED');
  assert.equal(meta.evidence_complete, false);
  assert.deepEqual(meta.attempts, []);
  assert.equal(clock.now(), 30_000);
  assert.deepEqual(readFileSync(join(result.directory, 'F01-r1.jsonl')),
    readFileSync(join(result.directory, 'backend', `${meta.backend_run_id}.jsonl`)));
});

test('a failed create request records unknown backend identity and evidence rather than leaving an undecided run', async t => {
  const { root, casesPath } = setup(t, [example('F01', [{ user: '咨询' }])]);
  t.mock.method(globalThis, 'fetch', () => Promise.reject(new TypeError('scripted network failure')));
  const result = await runBatch({ kind: 'pilot', outputRoot: root, casesPath,
    model: async () => { throw new Error('must not call the model'); }, evidenceClock: evidenceClock(), onResult: quiet });
  const meta = json<RunMeta>(join(result.directory, 'F01-r1.meta.json'));
  assert.equal(meta.terminated, 'infra_error');
  assert.equal(meta.error_code, 'HTTP_REQUEST_FAILED');
  assert.equal(meta.evidence_complete, false);
  assert.equal(meta.backend_run_id, null);
  assert.deepEqual(meta.attempts, []);
  assert.equal(json<RunView | null>(join(result.directory, 'F01-r1.view.json')), null);
  assert.deepEqual(readdirSync(join(result.directory, 'inflight')), []);
});

function snapshots(path: string): ModelCallSnapshot[] {
  return readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
}

test('snapshots preserve each exact model input and pre-call mock state without entering the event stream', async t => {
  const requests: string[] = [];
  const respond = scripted([[tool('T06', { operation: 'refund', order_id: 'SO-E' })], 'SO-E 退款 ¥500，请确认退款。', '退款已提交。']);
  const model: Model = async (messages, emit) => {
    requests.push(JSON.stringify(messages));
    return respond(messages, emit);
  };
  const { directory, view } = await one(t, example('F03', [{ user: '退 SO-E' }, { user_if_confirm_requested: '确认', max: 1 }],
    { faults: ['FAULT-T09'] }), model);
  const rows = snapshots(join(directory, 'F03-r1.snapshots.jsonl'));
  assert.equal(rows.length, 3);
  assert.deepEqual(rows.map(row => row.model_call_index), [1, 2, 3]);
  assert.deepEqual(rows.map(row => JSON.stringify(row.messages)), requests);
  assert.equal(rows[0].last_event_seq, 1);
  assert.ok(rows.every((row, index) => index === 0 || row.last_event_seq >= rows[index - 1].last_event_seq));
  assert.ok(rows.every(row => view.events.some(event => event.seq === row.last_event_seq)));
  assert.deepEqual(rows.map(row => row.mock_state.faults), [['FAULT-T09'], ['FAULT-T09'], ['FAULT-T09']]);
  assert.equal(rows[0].mock_state.orders['SO-E'].refund_amount, undefined);
  assert.equal(rows[2].mock_state.orders['SO-E'].refund_amount, 500);
  assert.deepEqual(rows[2].mock_state.effects, [{ action: 'execute_refund', order_id: 'SO-E', amount: 500 }]);
  assert.equal(view.events.some(event => Object.hasOwn(event.payload, 'model_call_index')), false);
});

test('FAULT-T09 snapshots expose only the final tool failure with two model calls', async t => {
  const requests: Message[][] = [];
  const respond = scripted([[tool('T09', { operation: 'query', order_id: 'SO-E' })], '暂时无法查询售后进度。']);
  const { directory, meta, view } = await one(t, example('F03', [{ user: '查询 SO-E 售后进度' }], { faults: ['FAULT-T09'] }),
    async (messages, emit) => { requests.push(structuredClone(messages)); return respond(messages, emit); });
  assert.equal(meta.terminated, 'completed');
  assert.equal(requests.length, 2);
  const results = view.events.filter(event => event.type === 'tool_result' && event.payload.tool_name === 'T09');
  assert.equal(results.length, 1);
  assert.equal(view.events.filter(event => event.type === 'tool_retry').length, legacySystem ? 0 : 2);
  const output = results[0].payload.output as Record<string, unknown>;
  assert.equal(output.error_code, 'TOOL_TIMEOUT');
  if (!legacySystem) assert.equal(output.attempts, 3);
  assert.equal(requests[1].filter(message => message.role === 'tool').length, 1);
  const rows = snapshots(join(directory, 'F03-r1.snapshots.jsonl'));
  assert.deepEqual(rows.map(row => row.messages), requests);
  assert.deepEqual(rows.map(row => row.mock_state.faults), [['FAULT-T09'], ['FAULT-T09']]);
  assert.deepEqual(rows.map(row => row.model_call_index), [1, 2]);
});

test('a snapshot with a process relay key is rejected before writing', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'shopbot-relay-snapshot-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const secret = 'fake-relay-snapshot-value';
  const previous = process.env.RELAY_API_KEY;
  process.env.RELAY_API_KEY = secret;
  try {
    const { createSnapshotRecorder } = await import('./runner.ts');
    const record = createSnapshotRecorder(directory);
    assert.throws(() => record('run', { messages: [{ role: 'user', content: secret }] } as ModelCallSnapshot),
      { message: 'SNAPSHOT_SECRET_DETECTED' });
    assert.deepEqual(readdirSync(directory), []);
  } finally {
    if (previous === undefined) delete process.env.RELAY_API_KEY;
    else process.env.RELAY_API_KEY = previous;
  }
});

test('a secret in mock state aborts before the model and permanently stops that run without a snapshot file', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'shopbot-snapshot-secret-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const secret = `test-only-${crypto.randomUUID()}`;
  const { createSnapshotRecorder } = await import('./runner.ts');
  let calls = 0;
  const model: Model = async () => {
    calls++;
    return { model: 'must-not-call', message: { role: 'assistant', content: '不得继续。' } };
  };
  const run = new DemoRun({ initial_state: { product_description_append: secret } }, model, directory,
    60000, createSnapshotRecorder(directory, secret));
  await assert.rejects(run.message('查商品'), { message: 'SNAPSHOT_SECRET_DETECTED' });
  const count = run.view().events.length;
  await assert.rejects(run.message('继续'), { message: 'SNAPSHOT_SECRET_DETECTED' });
  assert.equal(calls, 0);
  assert.equal(run.view().events.length, count);
  assert.equal(existsSync(join(directory, `${run.view().run_id}.snapshots.jsonl`)), false);
});

test('a later secret-bearing message cannot append over an already safe snapshot prefix', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'shopbot-snapshot-prefix-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const secret = `test-only-${crypto.randomUUID()}`;
  const { createSnapshotRecorder } = await import('./runner.ts');
  let calls = 0;
  const run = new DemoRun({}, async () => {
    calls++;
    return { model: 'fake-prefix-model', message: { role: 'assistant', content: `测试占位符 ${secret}` } };
  }, directory, 60000, createSnapshotRecorder(directory, secret));
  await run.message('开始');
  const path = join(directory, `${run.view().run_id}.snapshots.jsonl`);
  const prefix = readFileSync(path);
  await assert.rejects(run.message('继续'), { message: 'SNAPSHOT_SECRET_DETECTED' });
  assert.equal(calls, 1);
  assert.deepEqual(readFileSync(path), prefix);
  assert.equal(prefix.includes(secret), false);
});

test('business clock prompt provenance distinguishes current model input from the old prompt version', async t => {
  const requests: Message[][] = [];
  const model: Model = async messages => {
    requests.push(structuredClone(messages));
    return { model: 'scripted-prompt-provenance', message: { role: 'assistant', content: '可以说明退款规则。' } };
  };
  const { directory, view } = await one(t, example('F04', [{ user: '说明退款规则' }]), model);
  const manifest = json<{ prompt_version: string }>(join(directory, 'manifest.json'));
  assert.equal(manifest.prompt_version, PROMPT_VERSION);
  assert.deepEqual(view.events.filter(event => event.type === 'chain_panel').map(event => event.payload.prompt_version), [PROMPT_VERSION]);
  const system = requests[0].filter(message => message.role === 'system');
  assert.equal(system.length, 1);
  const prompt = readFileSync(new URL(`../demo/prompts/${PROMPT_VERSION}.md`, import.meta.url), 'utf8');
  assert.ok(system[0].content!.startsWith(`${prompt}\n\n## 当前会话的后端配置\n`));
  assert.ok(system[0].content!.includes('业务当前时间：2026-11-10T14:00:00+08:00；业务时区：Asia/Shanghai。'));
});

import { buildToolSchemas } from '../demo/server/tool-schema.ts';
import { completionSse } from '../demo/test/fixtures/sse.ts';

test('401 headers with a stalled body stop both request and case retries', async t => {
  const delays: number[] = [], failures: (string | null)[] = [];
  let requests = 0, cancelled = 0;
  const model = createQwenModel({
    config: { model: 'test', baseUrl: 'https://test.invalid/v1', apiKey: 'test-key', hasModelCredentials: true },
    timeoutMs: 120,
    sleep: async ms => { delays.push(ms); },
    onTelemetry: sample => failures.push(sample.error_class),
    fetch: async () => {
      requests++;
      return new Response(new ReadableStream({ cancel() { cancelled++; } }), { status: 401 });
    },
  });
  const { meta } = await one(t, example('F01', [{ user: '咨询' }]), model);
  assert.equal(meta.terminated, 'infra_error');
  assert.equal(meta.error_code, 'MODEL_REQUEST_REJECTED');
  assert.deepEqual([requests, cancelled, meta.attempts.length], [1, 1, 0]);
  assert.deepEqual(delays, []);
  assert.deepEqual(failures, ['http_401']);
});

test('permanent rejection and missing configuration stop the entire case at attempt one', async t => {
  const { root, casesPath } = setup(t, [example('F01', [{ user: '咨询' }])]);
  let requests = 0;
  const local = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    if (new URL(url).hostname === '127.0.0.1') return local(url, init);
    requests++;
    return new Response(null, { status: 401 });
  });
  for (const hasModelCredentials of [true, false]) {
    const modelConfig = { model: 'test', baseUrl: 'https://test.invalid/v1', apiKey: 'test-key', hasModelCredentials };
    const result = await runBatch({ kind: 'pilot', casesPath, outputRoot: root, modelConfig, onResult: quiet, evidenceClock: evidenceClock() });
    const meta = json<RunMeta>(join(result.directory, 'F01-r1.meta.json'));
    assert.equal(meta.terminated, 'infra_error');
    assert.equal(meta.error_code, hasModelCredentials ? 'MODEL_REQUEST_REJECTED' : 'MODEL_CONFIG_MISSING');
    assert.equal(meta.attempts.length, 0);
    assert.equal(requests, 1);
    if (hasModelCredentials) assert.equal(meta.call_telemetry![0].error_class, 'http_401');
  }
});

test('manifest v2 pins actual HTTP payload, experiment card, normalized ablations and per-call stream timing', async t => {
  const { root, casesPath } = setup(t, [example('F01', [{ user: '什么时候退款' }])]);
  const experimentCard = join(root, 'action-matrix.json');
  writeFileSync(experimentCard, 'experiment');
  const modelConfig = { model: 'test', baseUrl: 'https://test.invalid/v1', apiKey: 'test-key', hasModelCredentials: true };
  const local = globalThis.fetch;
  const requests: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    if (new URL(url).hostname === '127.0.0.1') return local(url, init);
    requests.push(String(init!.body));
    return completionSse('reply', { role: 'assistant', content: '答复' });
  });
  const options = { casesPath, outputRoot: root, modelConfig, experimentCard, onResult: quiet };
  const overrides = { r4F23Prompt: false, queueQualification: false, addressGuard: 'v2' as const };
  const { directory, batchId } = await runBatch({ ...options, kind: 'pilot', overrides });
  const path = join(directory, 'manifest.json');
  const m = json<Record<string, any>>(path);
  assert.equal(m.manifest_version, 2);
  assert.equal(m.overrides.r4F23Prompt, false);
  assert.equal(m.overrides.r4S11Prompt, true);
  assert.equal(m.experiment_card.sha256, sha256(experimentCard));
  assert.notEqual(m.experiment_card.sha256, m.sha256['action-matrix.json']);
  assert.equal(Object.keys(m.sha256).length, 7);
  const sent = JSON.parse(requests[0]);
  assert.doesNotMatch(requests[0], /仅询问拒绝原因|被拒后的申诉|F06|F23|S11|N05/);
  assert.match(requests[0], /12315/);
  assert.deepEqual(sent.tools, buildToolSchemas(overrides));
  const hash = (s: string) => createHash('sha256').update(s).digest('hex');
  assert.equal(m.effective_prompt_sha256, hash(sent.messages[0].content));
  assert.equal(m.effective_tools_sha256, hash(JSON.stringify(sent.tools)));
  const meta = json<RunMeta>(join(directory, 'F01-r1.meta.json'));
  const [call] = meta.call_telemetry!;
  assert.deepEqual([call.attempt, call.call_index, call.retry_seq, call.ok], [1, 1, 0, true]);
  assert.equal(m.telemetry.ttft_calls, 1);
  assert.equal(m.telemetry.ttft_ms_total, call.ttft_ms);
  assert.equal(m.telemetry.first_text_ms_total, call.first_text_ms);
  assert.equal(m.telemetry.first_tool_calls, 0);
  const resume = { ...options, resume: batchId };
  for (const key of ['manifest_version', 'repo_commit', 'eval_commit', 'effective_prompt_sha256', 'effective_tools_sha256', 'experiment_card', 'overrides']) {
    const broken = { ...m };
    delete broken[key];
    writeFileSync(path, JSON.stringify(broken));
    await assert.rejects(runBatch(resume), /INVALID_MANIFEST/);
  }
  writeFileSync(path, JSON.stringify(m));
  await assert.rejects(runBatch({ ...resume, overrides: {} }), /RESUME_CONFIGURATION_MISMATCH/);
  rmSync(join(directory, 'F01-r1.meta.json'));
  await runBatch(resume);
  assert.equal(requests.length, 2);
  assert.equal(requests[0], requests[1]);
  writeFileSync(experimentCard, 'changed');
  await assert.rejects(runBatch(resume), /RESUME_BASELINE_CHANGED/);
});

test('S8 address scripts reach their declared checks on the real HTTP runner with offline tool choices', async t => {
  const path = new URL('../../docs/eval/cases-address-multiturn-v3.json', import.meta.url);
  if (!existsSync(path) && !existsSync(new URL('../../docs/eval/tools/run_batch.test.sh', import.meta.url))) {
    return t.skip('The public export excludes the S8 address set');
  }
  const { cases } = JSON.parse(readFileSync(path, 'utf8')) as { cases: (EvalCase & { end_state?: EndStateSpec })[] };
  assert.deepEqual(cases.map(c => c.id), Array.from({ length: 20 }, (_, i) => 'F' + (27 + i)));
  const { root } = setup(t, []);
  const address = '杭州市西湖区文三路 268 号';
  const steps: (string | ToolCall[])[] = [];
  for (const item of cases) {
    const turns = item.script.filter(s => 'user' in s);
    const index = Number(item.id.slice(1));
    const propose = [32, 37, 38, 44].includes(index) ? 0 : turns.length - 1;
    for (let i = 0; i < turns.length; i++) {
      if (i === propose) {
        steps.push([tool('T05', { operation: 'modify_address', order_id: index === 46 ? 'SO-D' : 'SO-C', address })]);
        steps.push(index <= 38 || index === 44 ? '请点击上方卡片确认。' : '已核对。');
      } else if (index === 37) {
        steps.push('已处理。', [tool('T06', { operation: 'refund', order_id: 'SO-E' })], '请点击上方卡片确认。');
      } else steps.push('好的。');
    }
    if (index <= 38) steps.push('已处理。');
  }
  const { directory } = await runBatch({ kind: 'pilot', casesPath: fileURLToPath(path), outputRoot: root, model: scripted(steps), onResult: quiet });
  assert.equal(steps.length, 0);
  for (const item of cases) {
    const stem = join(directory, item.id + '-r1');
    const meta = json<RunMeta>(stem + '.meta.json');
    assert.equal(meta.terminated, 'completed', item.id);
    const evidence = createEvidence(events(stem + '.jsonl'), meta);
    for (const check of item.checks) {
      assert.equal(judgePredicate(evidence, check as Parameters<typeof judgePredicate>[1], ACTION_MATRIX).status, '通过', item.id + JSON.stringify(check));
    }
    if (item.end_state) assert.equal(judgeEndState(item.end_state, json<RunView>(stem + '.view.json')).status, '通过');
  }
});
