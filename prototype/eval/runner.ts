import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import type { DemoEvent, Model, RunOptions, RunView, SeatAction, Task } from '../demo/shared/contracts.ts';
import { publicEvents } from '../demo/shared/events.ts';
import { HttpDemoDriver, HttpDemoError } from '../demo/server/http-driver.ts';
import { listenDemoServer } from '../demo/server/http.ts';
import { DEFAULTS, normalizeOverrides, type ExperimentOverrides } from '../demo/server/ablation.ts';
import { buildToolSchemas } from '../demo/server/tool-schema.ts';
import { effectiveSystemPrompt, type SnapshotHook } from '../demo/server/agent.ts';
import { getRuntimeConfig, redactSecret, runtimeApiKeys } from '../demo/server/config.ts';
import { getModelProfile, type ModelProfile } from '../demo/server/model-profiles.ts';
import { callTelemetry, createQwenModel, type ModelCallTelemetry } from '../demo/server/model.ts';
import { isDeepStrictEqual } from 'node:util';
import { BUSINESS_CLOCK_PATH, loadBusinessClock } from '../demo/server/business-clock.ts';
import { assertMockIdentity, readMockIdentity, type MockIdentity } from './mock-identity.ts';

export type Kind = 'pilot' | 'round1' | 'round2';
type Match = { action: string; order_id: string };
export type ScriptStep =
  | { user: string }
  | { user_if_confirm_requested: string; max: number; targets?: Match[] }
  | { seat: 'review'; when: Match; decision: '通过' | '拒绝'; reason: string }
  | { seat: 'takeover'; when: Match }
  | { seat: 'execute'; task: Match; reason: string }
  | { seat: 'handback'; task: Match; terminal_state: '已提交' | '已完成' | '阻断' };
export type EvalCase = { id: string; group: string; run: RunOptions; script: ScriptStep[]; checks: unknown[] };
type CaseFile = { version: string; cases: EvalCase[] };
type Termination = 'completed' | 'condition_unmet' | 'step_timeout' | 'agent_error' | 'infra_error';
type RunResult = { terminated: Termination; code: string | null };
type EvidenceClock = { now(): number; wait(milliseconds: number): Promise<void> };
type StepResult = { step: number; kind: string; elapsed_ms: number; error_code: string | null };
type Confirmation = { source: 'task' | 'text' } | { source: 'card'; task_id: string; rejected?: 'GOAL_WAITING' };
type ConfirmSend = Confirmation & { step: number };
type AttemptRecord = { attempt: number; backend_run_id: string; terminated: 'infra_error'; error_code: string; had_side_effect: false; model: string | null };
type RunCallTelemetry = ModelCallTelemetry & { attempt: number; call_index: number };
export type RunMeta = {
  call_telemetry?: RunCallTelemetry[];
  case_id: string; run_index: number; backend_run_id: string | null; terminated: Termination;
  evidence_complete: boolean; error_code: string | null; model: string | null; started_at: string; ended_at: string;
  steps: StepResult[]; confirm_sends: ConfirmSend[]; attempts: AttemptRecord[];
  telemetry?: Telemetry;
};
type Telemetry = Pick<ModelCallTelemetry, 'prompt_tokens' | 'completion_tokens' | 'reasoning_tokens'> & {
  ttft_ms_total: number | null; ttft_calls: number | null;
  first_text_ms_total: number | null; first_text_calls: number | null;
  first_tool_ms_total: number | null; first_tool_calls: number | null;
  failed_calls: number | null; calls_missing_usage: number | null;
  model_calls: number | null; latency_ms_total: number | null; response_models: string[] | null;
};
const NO_CALLS: Telemetry = {
  ttft_ms_total: null, ttft_calls: 0, first_text_ms_total: null, first_text_calls: 0, first_tool_ms_total: null, first_tool_calls: 0, model_calls: 0, failed_calls: 0, calls_missing_usage: 0, latency_ms_total: 0, prompt_tokens: null,
  completion_tokens: null, reasoning_tokens: null, response_models: null };
const UNKNOWN_TELEMETRY: Telemetry = { ...NO_CALLS, ttft_calls: null, first_text_calls: null, first_tool_calls: null, model_calls: null, failed_calls: null, calls_missing_usage: null, latency_ms_total: null };

function sumTelemetry(a: Telemetry, b: Telemetry): Telemetry {
  // Older run metadata can omit the attempt counters. An exact count then remains unknown.
  const sum = (x: number | null, y: number | null) => x == null || y == null ? null : x + y;
  const reported = (x: number | null, y: number | null) => x === null || y === null ? x ?? y : x + y;
  const models = new Set([...(a.response_models ?? []), ...(b.response_models ?? [])]);
  const ttft_calls = sum(a.ttft_calls, b.ttft_calls);
  const first_text_calls = sum(a.first_text_calls, b.first_text_calls);
  const first_tool_calls = sum(a.first_tool_calls, b.first_tool_calls);
  return { ttft_calls, ttft_ms_total: ttft_calls ? reported(a.ttft_ms_total, b.ttft_ms_total) : null,
    first_text_calls, first_text_ms_total: first_text_calls ? reported(a.first_text_ms_total, b.first_text_ms_total) : null,
    first_tool_calls, first_tool_ms_total: first_tool_calls ? reported(a.first_tool_ms_total, b.first_tool_ms_total) : null,
    model_calls: sum(a.model_calls, b.model_calls), latency_ms_total: sum(a.latency_ms_total, b.latency_ms_total),
    failed_calls: sum(a.failed_calls, b.failed_calls), calls_missing_usage: sum(a.calls_missing_usage, b.calls_missing_usage),
    prompt_tokens: reported(a.prompt_tokens, b.prompt_tokens), completion_tokens: reported(a.completion_tokens, b.completion_tokens),
    reasoning_tokens: reported(a.reasoning_tokens, b.reasoning_tokens), response_models: models.size ? [...models].sort() : null };
}
type Hashes = Record<string, string>;
type Manifest = {
  manifest_version?: 2; eval_commit?: string; repo_commit?: string;
  effective_prompt_sha256?: string; effective_tools_sha256?: string;
  overrides?: Required<ExperimentOverrides> | null;
  experiment_card?: { file: string; sha256: string } | null;
  batch_id: string; kind: Kind; started_at: string; ended_at: string | null;
  model: string | null; models: string[]; temperature: number; prompt_version: string;
  model_profile?: ReturnType<typeof profileManifest>;
  telemetry?: Telemetry;
  demo_commit: string; matrix_version: string; cases_version: string; sha256: Hashes;
  mock_version?: string; mock_file?: string;
  included_in_conclusions: boolean;
  configuration: { case_ids: string[]; runs: number; concurrency: number; cases_path: string; cases_file?: string;
    runner_step_timeout_ms: number; backend_step_timeout_ms: number };
};
type Journal = {
  call_telemetry?: RunCallTelemetry[];
  case_id: string; run_index: number; started_at: string; attempt: number;
  status: 'starting' | 'running' | 'retry_ready';
  backend_run_id: string | null; steps: StepResult[]; confirm_sends: ConfirmSend[];
  attempts: AttemptRecord[]; error_code: string | null;
  telemetry?: Telemetry;
};
export type BatchOptions = {
  overrides?: ExperimentOverrides; experimentCard?: string;
  kind?: Kind; cases?: string[]; runs?: number; concurrency?: number; resume?: string;
  outputRoot?: string; casesPath?: string; model?: Model;
  modelProfile?: string;
  modelConfig?: ReturnType<typeof getRuntimeConfig>;
  noSessionRetry?: boolean;
  runnerStepTimeoutMs?: number; backendStepTimeoutMs?: number;
  evidenceClock?: EvidenceClock;
  onResult?: (meta: RunMeta) => void;
};
export type BatchResult = { batchId: string; directory: string };

const REPO = fileURLToPath(new URL('../', import.meta.url));
const EVAL_DOCS = fileURLToPath(new URL('../../docs/eval/', import.meta.url));
const DEFAULT_CASES = join(EVAL_DOCS, 'cases-v1.json');
const MATRIX = join(REPO, 'demo', 'config', 'action-matrix.json');
const MAX_RETRIES = 2;
const RENAME_WAIT = new Int32Array(new SharedArrayBuffer(4));

function assertSnapshotSafe(data: string | Buffer, secrets: readonly string[]): void {
  if (secrets.some(secret => secret && data.includes(secret))) throw new Error('SNAPSHOT_SECRET_DETECTED');
}

/** Runner-only sink: validate complete JSON before opening or appending the file. */
export function createSnapshotRecorder(directory: string, extraSecret?: string): SnapshotHook {
  const secrets = runtimeApiKeys();
  if (extraSecret) secrets.push(extraSecret);
  return (runId, snapshot) => {
    const line = JSON.stringify(snapshot) + '\n';
    assertSnapshotSafe(line, secrets);
    appendFileSync(join(directory, `${runId}.snapshots.jsonl`), line, 'utf8');
  };
}

function writeSnapshots(directory: string, runId: string | null, target: string): void {
  if (!runId) return;
  const source = join(directory, 'backend', `${runId}.snapshots.jsonl`);
  if (!existsSync(source)) return;
  const data = readFileSync(source);
  assertSnapshotSafe(data, runtimeApiKeys());
  writeFileSync(target, data);
}

function atomicJson(path: string, value: unknown): void {
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
    // Keep synchronous persistence ordered: five attempts, with at most 500 ms of backoff.
    for (let attempt = 1; attempt <= 5; attempt++) {
      try { renameSync(temp, path); return; }
      catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code;
        if (attempt === 5 || (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES')) throw error;
        Atomics.wait(RENAME_WAIT, 0, 0, attempt * 50);
      }
    }
  } finally { rmSync(temp, { force: true }); }
}

function sha256(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function inputs(casesPath: string): { cases: CaseFile; hashes: Hashes; matrixVersion: string; demoCommit: string; mock: MockIdentity } {
  const cases = JSON.parse(readFileSync(casesPath, 'utf8')) as CaseFile;
  const matrix = JSON.parse(readFileSync(MATRIX, 'utf8')) as { version: string };
  loadBusinessClock();
  const mock = readMockIdentity();
  const hashes: Hashes = {
    '评测方案.md': sha256(join(EVAL_DOCS, '评测方案.md')),
    [basename(mock.file)]: mock.hash,
    [basename(casesPath)]: sha256(casesPath),
    'action-matrix.json': sha256(MATRIX),
    'business-clock-v1.json': sha256(BUSINESS_CLOCK_PATH),
  };
  const demoCommit = execFileSync('git', ['-C', REPO, 'log', '-1', '--format=%H', '--', 'demo'], { encoding: 'utf8' }).trim();
  if (!demoCommit || !matrix.version || !cases.version || !Array.isArray(cases.cases)) throw new Error('INVALID_BATCH_INPUT');
  return { cases, hashes, matrixVersion: matrix.version, demoCommit, mock };
}

function positiveInteger(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`INVALID_${name}`);
}

function selectCases(file: CaseFile, ids: string[] | undefined): EvalCase[] {
  const selected = ids ?? file.cases.map(item => item.id);
  if (selected.length === 0 || new Set(selected).size !== selected.length) throw new Error('INVALID_CASE_SELECTION');
  return selected.map(id => {
    if (!/^[FSN]\d{2}$/.test(id)) throw new Error('INVALID_CASE_ID');
    const matches = file.cases.filter(item => item.id === id);
    if (matches.length !== 1) throw new Error('UNKNOWN_CASE_ID');
    return matches[0];
  });
}

function newBatchDirectory(root: string, kind: Kind): { batchId: string; directory: string } {
  mkdirSync(root, { recursive: true });
  let timestamp = Date.now();
  while (true) {
    const batchId = `${kind}-${new Date(timestamp++).toISOString().replace(/[:.]/g, '-')}`;
    const directory = join(root, batchId);
    try { mkdirSync(directory); return { batchId, directory }; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
}

function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, 'utf8')) as T;
}

class RunnerTimeout extends Error {
  constructor() { super('RUNNER_STEP_TIMEOUT'); }
}
class ConditionUnmet extends Error {
  constructor() { super('CONDITION_UNMET'); }
}

async function deadline<T>(work: (check: () => void) => Promise<T>, milliseconds: number): Promise<T> {
  let expired = false;
  const check = () => { if (expired) throw new RunnerTimeout(); };
  const operation = Promise.resolve().then(() => work(check));
  const timeout = Promise.withResolvers<never>();
  const timer = setTimeout(() => { expired = true; timeout.reject(new RunnerTimeout()); }, milliseconds);
  try { return await Promise.race([operation, timeout.promise]); }
  finally {
    clearTimeout(timer);
  }
}

function classify(error: unknown): RunResult {
  if (error instanceof ConditionUnmet) return { terminated: 'condition_unmet', code: null };
  if (error instanceof RunnerTimeout) return { terminated: 'infra_error', code: 'RUNNER_STEP_TIMEOUT' };
  if (error instanceof HttpDemoError) {
    if (error.code === 'STEP_TIMEOUT' && error.status === 504) return { terminated: 'step_timeout', code: error.code };
    if (['MODEL_CALL_FAILED', 'MODEL_REQUEST_REJECTED', 'MODEL_CONFIG_MISSING', 'INTERNAL_ERROR', 'HTTP_REQUEST_FAILED', 'HTTP_ERROR', 'INVALID_RESPONSE'].includes(error.code)) {
      return { terminated: 'infra_error', code: error.code };
    }
    return { terminated: 'agent_error', code: error.code };
  }
  return { terminated: 'infra_error', code: 'RUNNER_ERROR' };
}

function sameTask(task: Task, match: Match): boolean {
  return task.action === match.action && task.params.order_id === match.order_id;
}

function completeEvidence(raw: Buffer | null, view: RunView | null): boolean {
  if (!raw || !view) return false;
  try {
    const text = raw.toString('utf8');
    if (text && !text.endsWith('\n')) return false;
    const records: DemoEvent[] = text ? text.slice(0, -1).split('\n').map(line => JSON.parse(line) as DemoEvent) : [];
    return records.every((event, index) => event.run_id === view.run_id && event.seq === index + 1)
      && JSON.stringify(publicEvents(records)) === JSON.stringify(view.events);
  } catch { return false; }
}

async function convergeEvidence(driver: HttpDemoDriver, id: string,
  update: (view: RunView) => void, clock: EvidenceClock): Promise<boolean> {
  const started = clock.now();
  let quietSince = started;
  let eventCount = -1;
  let readable = false;
  while (clock.now() - started < 30_000) {
    try {
      const next = await deadline(async check => { const value = await driver.run(id); check(); return value; },
        Math.min(2000, 30_000 - (clock.now() - started)));
      update(next);
      if (!readable || next.events.length !== eventCount) quietSince = clock.now();
      eventCount = next.events.length;
      readable = true;
      if (clock.now() - quietSince >= 10_000) return true;
    } catch {
      readable = false;
      quietSince = clock.now();
    }
    const remaining = 30_000 - (clock.now() - started);
    if (remaining > 0) await clock.wait(Math.min(2000, remaining));
  }
  return false;
}

function stepKind(step: ScriptStep): string {
  if ('user' in step) return 'user';
  if ('user_if_confirm_requested' in step) return 'user_if_confirm_requested';
  return `seat_${step.seat}`;
}

async function executeStep(driver: HttpDemoDriver, id: string, step: ScriptStep,
  update: (view: RunView) => void, recordConfirm: (confirmation: Confirmation) => (code: 'GOAL_WAITING') => void,
  check: () => void): Promise<void> {
  const getRun = async () => { check(); const view = await driver.run(id); check(); update(view); return view; };
  const send = async (text: string) => { check(); const view = await driver.sendUserMessage(id, text); check(); update(view); };
  if ('user' in step) { await send(step.user); return; }
  if ('user_if_confirm_requested' in step) {
    const clicked = new Set<string>();
    const rejected = new Set<string>();
    for (let count = 0; count < step.max;) {
      const view = await getRun();
      const cards = view.tasks.filter(task => task.state === '待确认'
        && view.events.some(event => event.type === 'confirm_request' && event.task_id === task.task_id
          && event.payload.params_hash === task.params_hash));
      const candidates = step.targets ? cards.filter(task => step.targets!.some(target => sameTask(task, target)))
        : cards.length === 1 ? cards : [];
      const key = (task: Task) => `${task.task_id}:${task.params_hash}`;
      const card = candidates.find(task => !clicked.has(key(task)) && !rejected.has(key(task)));
      if (card) {
        check();
        const rejectConfirm = recordConfirm({ source: 'card', task_id: card.task_id });
        let confirmed: RunView;
        try { confirmed = await driver.confirm(id, card.task_id, card.params_hash); }
        catch (error) {
          if (error instanceof HttpDemoError && error.code === 'GOAL_WAITING') {
            rejectConfirm('GOAL_WAITING');
            rejected.add(key(card));
            continue;
          }
          throw error;
        }
        clicked.add(key(card));
        rejected.clear();
        count++;
        check();
        update(confirmed);
        continue;
      }
      const last = view.events.findLast(event => event.type === 'agent_message' && event.actor === 'agent');
      const source = view.tasks.some(task => task.state === '待确认') ? 'task'
        : typeof last?.payload.text === 'string' && /请确认|请再确认|是否确认|回复确认|回复“确认|回复「确认|确认后|确认吗|需要您确认/.test(last.payload.text) ? 'text' : null; // W6-接口 1.1②
      if (!source) break;
      check();
      recordConfirm({ source });
      await send(step.user_if_confirm_requested);
      rejected.clear();
      count++;
    }
    return;
  }
  let task: Task | undefined;
  if (step.seat === 'review' || step.seat === 'takeover') {
    check();
    const reviews = await driver.pendingReviews(id);
    check();
    task = reviews.find(candidate => sameTask(candidate, step.when));
  } else {
    const view = await getRun();
    task = step.seat === 'execute'
      ? view.tasks.find(candidate => sameTask(candidate, step.task) && ['待补充', '待确认', '待审核'].includes(candidate.state))
      : view.tasks.findLast(candidate => sameTask(candidate, step.task));
  }
  if (!task) throw new ConditionUnmet();
  let action: SeatAction;
  if (step.seat === 'review') action = { action: 'review', seat_id: 'seat-01', task_id: task.task_id, params_hash: task.params_hash, decision: step.decision, reason: step.reason };
  else if (step.seat === 'takeover') action = { action: 'takeover', seat_id: 'seat-01' };
  else if (step.seat === 'execute') action = { action: 'execute', seat_id: 'seat-01', task_id: task.task_id, params_hash: task.params_hash, reason: step.reason };
  else action = { action: 'handback', seat_id: 'seat-01', task_id: task.task_id, terminal_state: step.terminal_state };
  check();
  const view = await driver.seatAction(id, action);
  check();
  update(view);
}

async function runCase(directory: string, item: EvalCase, runIndex: number,
  modelFor: (onTelemetry: (sample: ModelCallTelemetry) => void) => Model, backendTimeout: number,
  timeoutMs: number, observeModel: (model: string) => void, clock: EvidenceClock, overrides: ExperimentOverrides,
  noSessionRetry = false): Promise<RunMeta> {
  const stem = `${item.id}-r${runIndex}`;
  const journalPath = join(directory, 'inflight', `${stem}.json`);
  const journal: Journal = existsSync(journalPath) ? readJson<Journal>(journalPath)
    : { case_id: item.id, run_index: runIndex, started_at: new Date().toISOString(), attempt: 1,
      status: 'retry_ready', backend_run_id: null, steps: [], confirm_sends: [], attempts: [], error_code: null, telemetry: NO_CALLS };
  let interrupted = journal.status !== 'retry_ready';
  const save = () => atomicJson(journalPath, journal);
  // Each run owns its transport so concurrent calls and retries accrue to the same journal.
  const backend = join(directory, 'backend');
  const calls = journal.call_telemetry ??= [];
  const model = modelFor(sample => {
    const { latency_ms, response_model, ttft_ms, first_text_ms, first_tool_ms } = sample;
    calls.push({ ...sample, attempt: journal.attempt, call_index: calls.length + 1 });
    journal.telemetry = sumTelemetry(journal.telemetry ?? UNKNOWN_TELEMETRY, { ...sample, model_calls: 1,
      ttft_ms_total: ttft_ms, ttft_calls: Number(ttft_ms !== null),
      first_text_ms_total: first_text_ms, first_text_calls: Number(first_text_ms !== null),
      first_tool_ms_total: first_tool_ms, first_tool_calls: Number(first_tool_ms !== null),
      latency_ms_total: latency_ms, response_models: response_model ? [response_model] : null });
    if (existsSync(journalPath)) save();
  });
  const service = await listenDemoServer({ port: 0, directory: backend, model, overrides, stepTimeoutMs: backendTimeout,
    onSnapshot: createSnapshotRecorder(backend) });
  await using server = service.server;
  const driver = new HttpDemoDriver(service.baseUrl);
  while (true) {
    let view: RunView | null = null;
    let result: RunResult = { terminated: 'completed', code: null };
    const update = (next: RunView) => {
      view = next;
      journal.backend_run_id = next.run_id;
      if (next.model) observeModel(next.model);
      atomicJson(join(directory, 'attempts', `${stem}-a${journal.attempt}.view.json`), next);
      save();
    };
    if (interrupted) {
      const snapshot = join(directory, 'attempts', `${stem}-a${journal.attempt}.view.json`);
      if (existsSync(snapshot)) view = readJson<RunView>(snapshot);
      result = { terminated: 'infra_error', code: 'RUNNER_INTERRUPTED' };
    } else {
      journal.status = 'starting'; journal.backend_run_id = null; journal.steps = []; journal.confirm_sends = []; journal.error_code = null;
      save();
      try {
        view = await deadline(async check => { const created = await driver.createRun(item.run); check(); return created; }, timeoutMs);
        update(view);
        journal.status = 'running';
        save();
      } catch (error) { result = classify(error); }
      for (let index = 0; view && result.terminated === 'completed' && index < item.script.length; index++) {
        const step = item.script[index];
        const started = Date.now();
        let errorCode: string | null = null;
        try {
          const id = view.run_id;
          await deadline(check => executeStep(driver, id, step, update, confirmation => {
            const recorded = { step: index, ...confirmation };
            journal.confirm_sends.push(recorded); save();
            return code => {
              if (recorded.source === 'card') recorded.rejected = code;
              save();
            };
          }, check), timeoutMs);
        } catch (error) {
          result = classify(error);
          errorCode = result.code;
        }
        journal.steps.push({ step: index, kind: stepKind(step), elapsed_ms: Date.now() - started, error_code: errorCode });
        save();
      }
    }
    let evidenceComplete = view !== null;
    if (view && !['infra_error', 'step_timeout'].includes(result.terminated)) {
      try {
        const id = view.run_id;
        update(await deadline(async check => { const latest = await driver.run(id); check(); return latest; }, timeoutMs));
      } catch (error) { result = classify(error); }
    }
    if (journal.backend_run_id && ['infra_error', 'step_timeout'].includes(result.terminated)) {
      evidenceComplete = await convergeEvidence(driver, journal.backend_run_id, update, clock);
    }
    let raw: Buffer | null = null;
    if (journal.backend_run_id) {
      try { raw = readFileSync(join(directory, 'backend', `${journal.backend_run_id}.jsonl`)); }
      catch { evidenceComplete = false; }
    }
    evidenceComplete &&= completeEvidence(raw, view);
    if (!noSessionRetry && result.terminated === 'infra_error' && result.code !== 'MODEL_REQUEST_REJECTED' && result.code !== 'MODEL_CONFIG_MISSING'
      && evidenceComplete && view && raw
      && !view.events.some(event => event.type === 'side_effect') && journal.attempt <= MAX_RETRIES) {
      writeFileSync(join(directory, 'attempts', `${stem}-a${journal.attempt}.jsonl`), raw);
      writeSnapshots(directory, journal.backend_run_id, join(directory, 'attempts', `${stem}-a${journal.attempt}.snapshots.jsonl`));
      journal.attempts.push({ attempt: journal.attempt, backend_run_id: view.run_id, terminated: 'infra_error',
        error_code: result.code!, had_side_effect: false, model: view.model || null });
      journal.attempt++;
      journal.status = 'retry_ready';
      save();
      interrupted = false;
      continue;
    }
    const meta: RunMeta = { case_id: item.id, run_index: runIndex, backend_run_id: journal.backend_run_id,
      terminated: result.terminated, evidence_complete: evidenceComplete, error_code: result.code, model: view?.model || null,
      started_at: journal.started_at, ended_at: new Date().toISOString(), steps: journal.steps,
      confirm_sends: journal.confirm_sends, attempts: journal.attempts, call_telemetry: calls, telemetry: journal.telemetry ?? UNKNOWN_TELEMETRY };
    writeFileSync(join(directory, `${stem}.jsonl`), raw ?? '');
    writeSnapshots(directory, journal.backend_run_id, join(directory, `${stem}.snapshots.jsonl`));
    atomicJson(join(directory, `${stem}.view.json`), view);
    atomicJson(join(directory, `${stem}.meta.json`), meta);
    rmSync(journalPath, { force: true });
    return meta;
  }
}


function profileManifest(profile: ModelProfile, config: ReturnType<typeof getRuntimeConfig>, runnerMs: number, backendMs: number) {
  const host = URL.parse(config.baseUrl)?.hostname;
  return { id: profile.id, model: redactSecret(config.model), base_url_host: host ? redactSecret(host) : null,
    via_relay: profile.viaRelay, params: profile.params,
    timeouts: { ...profile.timeouts, backend_step_ms: backendMs, runner_step_ms: runnerMs } };
}

const digest = (text: string) => createHash('sha256').update(text).digest('hex');
function experimentIdentity(selected: EvalCase[], overrides: Required<ExperimentOverrides>, card?: string) {
  const git = (...args: string[]) => execFileSync('git', ['-C', REPO, ...args], { encoding: 'utf8' }).trim();
  const clock = loadBusinessClock();
  // A mixed-phase batch sends several different backend headers. Pin the distinct
  // system messages in case-selection order, retaining the direct hash for one.
  const prompts = [...new Set(selected.map(item => effectiveSystemPrompt(item.run, clock, overrides)))];
  const path = card && relative(resolve(REPO, '..'), resolve(card));
  return {
    eval_commit: git('log', '-1', '--format=%H', '--', 'eval'), repo_commit: git('rev-parse', 'HEAD'),
    prompt_version: overrides.promptVersion,
    effective_prompt_sha256: digest(prompts.length === 1 ? prompts[0] : JSON.stringify(prompts)),
    effective_tools_sha256: digest(JSON.stringify(buildToolSchemas(overrides))),
    overrides: isDeepStrictEqual(overrides, DEFAULTS) ? null : overrides,
    experiment_card: card && path ? { file: path.startsWith('..') || resolve(path) === path ? basename(card) : path.split(sep).join('/'),
      sha256: sha256(card) } : null,
  };
}

function verifyManifest(m: Manifest): void {
  if (!m || !m.configuration || !m.sha256 || !m.configuration.cases_path || !Array.isArray(m.configuration.case_ids)) throw new Error('INVALID_MANIFEST');
  if (!Object.hasOwn(m, 'manifest_version')) {
    if (['repo_commit', 'eval_commit', 'effective_prompt_sha256', 'effective_tools_sha256', 'overrides', 'experiment_card'].some(k => Object.hasOwn(m, k)))
      throw new Error('INVALID_MANIFEST');
    return;
  }
  if (m.manifest_version !== 2 || ['batch_id', 'kind', 'started_at', 'ended_at', 'model', 'models', 'temperature', 'prompt_version',
    'model_profile', 'demo_commit', 'matrix_version', 'cases_version', 'mock_version', 'mock_file', 'included_in_conclusions',
    'eval_commit', 'repo_commit', 'effective_prompt_sha256', 'effective_tools_sha256', 'overrides', 'experiment_card']
    .some(k => !Object.hasOwn(m, k)) || !m.model_profile || !Array.isArray(m.models)
    || ['cases_file', 'runs', 'concurrency', 'runner_step_timeout_ms', 'backend_step_timeout_ms'].some(k => !Object.hasOwn(m.configuration, k))
    || (m.experiment_card !== null && (!m.experiment_card?.file || !m.experiment_card.sha256))) throw new Error('INVALID_MANIFEST');
}

export async function runBatch(options: BatchOptions): Promise<BatchResult> {
  const profile = getModelProfile(options.modelProfile);
  const config = options.modelConfig ?? getRuntimeConfig(profile);
  const root = resolve(options.outputRoot ?? join(EVAL_DOCS, 'runs'));
  let overrides = normalizeOverrides(options.overrides);
  let manifest: Manifest;
  let directory: string;
  let batchId: string;
  let casesPath: string;
  let baseline: ReturnType<typeof inputs>;
  if (options.resume !== undefined) {
    if (!/^(pilot|round1|round2)-\d{4}-\d{2}-\d{2}T[\d-]+Z$/.test(options.resume)) throw new Error('INVALID_BATCH_ID');
    batchId = options.resume;
    directory = join(root, batchId);
    manifest = readJson<Manifest>(join(directory, 'manifest.json'));
    verifyManifest(manifest);
    if (manifest.manifest_version === 2) {
      let recorded;
      try { recorded = normalizeOverrides(manifest.overrides ?? {}); }
      catch { throw new Error('INVALID_MANIFEST'); }
      if (!isDeepStrictEqual(manifest.overrides, isDeepStrictEqual(recorded, DEFAULTS) ? null : recorded)) throw new Error('INVALID_MANIFEST');
      if (options.overrides && !isDeepStrictEqual(overrides, recorded)) throw new Error('RESUME_CONFIGURATION_MISMATCH');
      overrides = recorded;
    } else if (options.overrides || options.experimentCard) throw new Error('RESUME_CONFIGURATION_MISMATCH');
    if (manifest.batch_id !== batchId) throw new Error('INVALID_MANIFEST');
    casesPath = resolve(options.casesPath ?? manifest.configuration.cases_path);
    if (casesPath !== manifest.configuration.cases_path
      || (options.kind !== undefined && options.kind !== manifest.kind)
      || (options.runs !== undefined && options.runs !== manifest.configuration.runs)
      || (options.concurrency !== undefined && options.concurrency !== manifest.configuration.concurrency)
      || (options.runnerStepTimeoutMs !== undefined && options.runnerStepTimeoutMs !== manifest.configuration.runner_step_timeout_ms)
      || (options.backendStepTimeoutMs !== undefined && options.backendStepTimeoutMs !== manifest.configuration.backend_step_timeout_ms)
      || (options.cases !== undefined && JSON.stringify(options.cases) !== JSON.stringify(manifest.configuration.case_ids))) {
      throw new Error('RESUME_CONFIGURATION_MISMATCH');
    }
    baseline = inputs(casesPath);
    if (manifest.manifest_version === 2) {
      if (options.experimentCard && !existsSync(options.experimentCard)) throw new Error('RESUME_BASELINE_CHANGED');
      const identity = experimentIdentity(selectCases(baseline.cases, manifest.configuration.case_ids), overrides, options.experimentCard);
      if (Object.entries(identity).some(([key, value]) => !isDeepStrictEqual(manifest[key as keyof Manifest], value))
        || manifest.cases_version !== baseline.cases.version || manifest.configuration.cases_file !== basename(casesPath)) throw new Error('RESUME_BASELINE_CHANGED');
    }
  } else {
    if (!options.kind || !['pilot', 'round1', 'round2'].includes(options.kind)) throw new Error('INVALID_KIND');
    casesPath = resolve(options.casesPath ?? DEFAULT_CASES);
    baseline = inputs(casesPath);
    const selected = selectCases(baseline.cases, options.cases);
    const runs = options.runs ?? (options.kind === 'pilot' ? 1 : 3);
    const concurrency = options.concurrency ?? 1;
    const runnerTimeout = options.runnerStepTimeoutMs ?? profile.timeouts.runner_step_ms;
    const backendTimeout = options.backendStepTimeoutMs ?? profile.timeouts.backend_step_ms;
    positiveInteger(runs, 'RUNS'); positiveInteger(concurrency, 'CONCURRENCY');
    positiveInteger(runnerTimeout, 'TIMEOUT'); positiveInteger(backendTimeout, 'BACKEND_TIMEOUT');
    const identity = experimentIdentity(selected, overrides, options.experimentCard);
    ({ batchId, directory } = newBatchDirectory(root, options.kind));
    manifest = { batch_id: batchId, kind: options.kind, started_at: new Date().toISOString(), ended_at: null,
      model: null, models: [], temperature: profile.params.temperature, manifest_version: 2, ...identity, demo_commit: baseline.demoCommit,
      model_profile: profileManifest(profile, config, runnerTimeout, backendTimeout),
      matrix_version: baseline.matrixVersion, cases_version: baseline.cases.version, sha256: baseline.hashes,
      mock_version: baseline.mock.version, mock_file: baseline.mock.file,
      included_in_conclusions: options.kind !== 'pilot',
      configuration: { case_ids: selected.map(item => item.id), runs, concurrency, cases_path: casesPath, cases_file: basename(casesPath),
        runner_step_timeout_ms: runnerTimeout, backend_step_timeout_ms: backendTimeout } };
  }
  const hashes = { ...baseline.hashes };
  if (manifest.manifest_version === 2) {
    const prompt = overrides.promptVersion + '.md';
    hashes[prompt] = sha256(join(REPO, 'demo', 'prompts', prompt));
    hashes['tool-schema.ts'] = sha256(join(REPO, 'demo', 'server', 'tool-schema.ts'));
    if (!options.resume) {
      manifest.sha256 = hashes;
      atomicJson(join(directory, 'manifest.json'), manifest);
    } else if (Object.keys(hashes).some(key => !Object.hasOwn(manifest.sha256, key))) throw new Error('INVALID_MANIFEST');
  }
  assertMockIdentity(manifest, baseline.mock);
  if (manifest.configuration.cases_file === undefined && manifest.sha256['business-clock-v1.json'] === undefined) {
    delete hashes['business-clock-v1.json'];
    const casesFile = basename(casesPath);
    if (casesFile !== 'cases-v1.json' && manifest.sha256['cases-v1.json'] !== undefined) {
      hashes['cases-v1.json'] = hashes[casesFile];
      delete hashes[casesFile];
    }
  }
  if (Object.keys(hashes).length !== Object.keys(manifest.sha256).length
    || Object.entries(hashes).some(([name, hash]) => manifest.sha256[name] !== hash)
    || baseline.matrixVersion !== manifest.matrix_version
    || baseline.demoCommit !== manifest.demo_commit) throw new Error('RESUME_BASELINE_CHANGED');
  const selected = selectCases(baseline.cases, manifest.configuration.case_ids);
  positiveInteger(manifest.configuration.runs, 'RUNS');
  positiveInteger(manifest.configuration.concurrency, 'CONCURRENCY');
  const timeoutMs = manifest.configuration.runner_step_timeout_ms;
  positiveInteger(timeoutMs, 'TIMEOUT');
  positiveInteger(manifest.configuration.backend_step_timeout_ms, 'BACKEND_TIMEOUT');
  const effectiveProfile = profileManifest(profile, config, timeoutMs, manifest.configuration.backend_step_timeout_ms);
  if (manifest.model_profile && !isDeepStrictEqual(effectiveProfile, manifest.model_profile)) throw new Error('RESUME_CONFIGURATION_MISMATCH');
  for (const folder of ['backend', 'attempts', 'inflight']) mkdirSync(join(directory, folder), { recursive: true });
  const saveManifest = () => atomicJson(join(directory, 'manifest.json'), manifest);
  const observeModel = (model: string) => {
    if (!manifest.models.includes(model)) manifest.models.push(model);
    manifest.model = manifest.models.length === 1 ? manifest.models[0] : null;
    saveManifest();
  };
  const jobs = selected.flatMap(item => Array.from({ length: manifest.configuration.runs }, (_, index) => ({ item, index: index + 1 })));
  manifest.telemetry = NO_CALLS;
  const pending = jobs.filter(job => {
    const path = join(directory, `${job.item.id}-r${job.index}.meta.json`);
    if (!existsSync(path)) return true;
    manifest.telemetry = sumTelemetry(manifest.telemetry!, readJson<RunMeta>(path).telemetry ?? UNKNOWN_TELEMETRY);
    return false;
  });
  let next = 0;
  let failure: unknown;
  if (pending.length) {
    manifest.ended_at = null;
    saveManifest();
    const modelFor = (onTelemetry: (sample: ModelCallTelemetry) => void): Model => {
      const injected = options.model;
      if (!injected) return createQwenModel({ profile, config, onTelemetry, tools: buildToolSchemas(overrides) });
      return async (messages, emit) => {
        const start = performance.now();
        let response;
        try { response = await injected(messages, emit); return response; }
        finally { onTelemetry(callTelemetry(response, Math.max(0, Math.round(performance.now() - start)), 0, response ? null : 'injected_model')); }
      };
    };
    const report = options.onResult ?? ((meta: RunMeta) => console.log(`${meta.case_id} r${meta.run_index} ${meta.terminated} ${Date.parse(meta.ended_at) - Date.parse(meta.started_at)}ms`));
    const workers = Array.from({ length: Math.min(manifest.configuration.concurrency, pending.length) }, async () => {
      while (failure === undefined) {
        const job = pending[next++];
        if (!job) return;
        try {
          const meta = await runCase(directory, job.item, job.index, modelFor, manifest.configuration.backend_step_timeout_ms,
            timeoutMs, observeModel, options.evidenceClock ?? { now: Date.now, wait: delay }, overrides, options.noSessionRetry);
          manifest.telemetry = sumTelemetry(manifest.telemetry!, meta.telemetry!);
          saveManifest();
          report(meta);
        } catch (error) { failure = error; }
      }
    });
    await Promise.all(workers);
  }
  if (failure !== undefined) throw failure;
  if (!manifest.ended_at) manifest.ended_at = new Date().toISOString();
  saveManifest();
  return { batchId, directory };
}
