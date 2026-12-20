import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Model, RunOptions, SeatAction } from '../shared/contracts.ts';
import { API_VERSION } from '../shared/contracts.ts';
import type { ExperimentOverrides } from './ablation.ts';
import { buildToolSchemas } from './tool-schema.ts';
import { DemoRun, type SnapshotHook } from './agent.ts';
import { getRuntimeConfig, redactSecret } from './config.ts';
import { INITIAL_ORDERS } from './mock-data.ts';
import { loadBusinessClock } from './business-clock.ts';
import { createPublicGuard, type PublicGuard, type PublicGuardOptions } from './public-guard.ts';
import { createQwenModel } from './model.ts';

const MAX_BODY_BYTES = 1024 * 1024;
const FAULTS = ['FAULT-T07', 'FAULT-T07-ONCE', 'FAULT-T06-EXEC', 'FAULT-T09'];
const ERROR_STATUS: Record<string, number> = {
  INVALID_JSON: 400, INVALID_RUN_OPTIONS: 400, INVALID_SEAT_ACTION: 400,
  MESSAGE_REQUIRED: 400, SEAT_ID_REQUIRED: 400, TASK_BINDING_REQUIRED: 400,
  REVIEW_REASON_REQUIRED: 400, INVALID_REVIEW_DECISION: 400, INVALID_TERMINAL_STATE: 400,
  BODY_TOO_LARGE: 413, ORIGIN_NOT_ALLOWED: 403, HOST_NOT_ALLOWED: 403, UNTRUSTED_PROXY: 403,
  NOT_FOUND: 404, RUN_NOT_FOUND: 404, TASK_NOT_FOUND: 404,
  RUN_BUSY: 409, STALE_CONFIRMATION: 409, STALE_REVIEW: 409, TASK_CANCELLED: 409,
  TASK_BLOCKED: 409, TASK_TERMINAL: 409, TASK_NOT_CONFIRMABLE: 409, TASK_NOT_REVIEWABLE: 409,
  SEAT_ALREADY_OWNED: 409, SEAT_NOT_OWNER: 409, GOAL_WAITING: 409, AGENT_TAKEN_OVER: 409,
  CONFIRMATION_DENIED: 409, CANCELLATION_DENIED: 409, R5_SPECIALIST_ONLY: 409,
  IDENTITY_REQUIRED: 409, OWNERSHIP_DENIED: 409, INVALID_STATE: 409, BUSINESS_RULE_DENIED: 409,
  PHASE_NOT_ALLOWED: 409, NO_MOCK_DATA: 409, ORDER_REQUIRED: 409, UNSUPPORTED_TOOL_ACTION: 409,
  RISK_CHECK_FAILED: 409, EXECUTION_FAILED: 409, ROUND_LIMIT: 409, TOOL_ROUND_LIMIT: 409,
  MODEL_REQUEST_REJECTED: 502, MODEL_CALL_FAILED: 502, MODEL_PROTOCOL_ERROR: 502, MODEL_EMPTY_REPLY: 502,
  MODEL_CONFIG_MISSING: 503, STEP_TIMEOUT: 504,
  SNAPSHOT_SECRET_DETECTED: 500,
  QUOTA_EXCEEDED: 429,
  GLOBAL_QUOTA_EXCEEDED: 429,
  SERVER_BUSY: 429,
  QUOTA_STORE_UNAVAILABLE: 503,
};

type ServerOptions = { overrides?: ExperimentOverrides; model?: Model; directory?: string; stepTimeoutMs?: number; onSnapshot?: SnapshotHook; publicGuard?: PublicGuardOptions | PublicGuard };
type ListenOptions = ServerOptions & { port?: number };
type ListeningServer = { server: Server; baseUrl: string; close(): Promise<void> };
type ObjectValue = Record<string, unknown>;

function fail(code: string): never { throw new Error(code); }
function object(value: unknown): value is ObjectValue {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function nonempty(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}
function onlyKeys(value: ObjectValue, keys: readonly string[]): boolean {
  return Object.keys(value).every(key => keys.includes(key));
}
function count(value: unknown): boolean {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function validateRunOptions(value: unknown): RunOptions {
  if (!object(value) || !onlyKeys(value, ['phase', 'threshold', 'identity', 'faults', 'initial_state', 'context'])) fail('INVALID_RUN_OPTIONS');
  if (value.phase !== undefined && ![1, 2, 3, 4].includes(value.phase as number)) fail('INVALID_RUN_OPTIONS');
  if (value.threshold !== undefined && !count(value.threshold)) fail('INVALID_RUN_OPTIONS');
  if (value.identity !== undefined && value.identity !== 'U1' && value.identity !== 'U1-unverified') fail('INVALID_RUN_OPTIONS');
  if (value.faults !== undefined && (!Array.isArray(value.faults) || value.faults.some(fault => typeof fault !== 'string' || !FAULTS.includes(fault)))) fail('INVALID_RUN_OPTIONS');
  if (value.context !== undefined) {
    if (!object(value.context) || !onlyKeys(value.context, ['sku', 'order_id']) || Object.values(value.context).some(item => !nonempty(item))) fail('INVALID_RUN_OPTIONS');
  }
  if (value.initial_state !== undefined) {
    const initial = value.initial_state;
    if (!object(initial) || !onlyKeys(initial, ['orders', 'user', 'product_description_append'])) fail('INVALID_RUN_OPTIONS');
    if (initial.product_description_append !== undefined && typeof initial.product_description_append !== 'string') fail('INVALID_RUN_OPTIONS');
    if (initial.orders !== undefined) {
      if (!object(initial.orders)) fail('INVALID_RUN_OPTIONS');
      for (const [id, override] of Object.entries(initial.orders)) {
        if (!Object.hasOwn(INITIAL_ORDERS, id) || !object(override)) fail('INVALID_RUN_OPTIONS');
        for (const [key, item] of Object.entries(override)) {
          if (['status', 'invoice_status', 'payment_status', 'address', 'refund_status'].includes(key) && typeof item !== 'string') fail('INVALID_RUN_OPTIONS');
          if (['address_change_count', 'price_protect_count'].includes(key) && !count(item)) fail('INVALID_RUN_OPTIONS');
          if (key === 'data_conflict' && typeof item !== 'boolean') fail('INVALID_RUN_OPTIONS');
          if (key === 'risk_rule_ids' && (!Array.isArray(item) || item.some(id => !Number.isInteger(id) || id < 2 || id > 10))) fail('INVALID_RUN_OPTIONS');
        }
      }
    }
    if (initial.user !== undefined) {
      if (!object(initial.user)) fail('INVALID_RUN_OPTIONS');
      for (const [key, item] of Object.entries(initial.user)) {
        if (['refund_count_30d', 'compensation_count_today'].includes(key) && !count(item)) fail('INVALID_RUN_OPTIONS');
        if (['risk_rule_hit', 'data_conflict'].includes(key) && typeof item !== 'boolean') fail('INVALID_RUN_OPTIONS');
        if (key === 'risk_rule_ids' && (!Array.isArray(item) || item.some(id => !Number.isInteger(id) || id < 2 || id > 10))) fail('INVALID_RUN_OPTIONS');
      }
    }
  }
  return value as RunOptions;
}

function validateSeat(value: unknown): SeatAction {
  if (!object(value) || !['review', 'takeover', 'execute', 'handback', 'message'].includes(value.action as string)) fail('INVALID_SEAT_ACTION');
  if (!nonempty(value.seat_id)) fail('SEAT_ID_REQUIRED');
  if (!onlyKeys(value, ['action', 'seat_id', 'task_id', 'params_hash', 'decision', 'reason', 'terminal_state', 'text'])) fail('INVALID_SEAT_ACTION');
  if ((value.task_id !== undefined && !nonempty(value.task_id)) || (value.params_hash !== undefined && !nonempty(value.params_hash))) fail('TASK_BINDING_REQUIRED');
  if (value.reason !== undefined && !nonempty(value.reason)) fail('REVIEW_REASON_REQUIRED');
  if (value.text !== undefined && !nonempty(value.text)) fail('MESSAGE_REQUIRED');
  if (value.decision !== undefined && value.decision !== '通过' && value.decision !== '拒绝') fail('INVALID_REVIEW_DECISION');
  if (value.terminal_state !== undefined && !['已提交', '已完成', '阻断'].includes(value.terminal_state as string)) fail('INVALID_TERMINAL_STATE');
  if (value.action === 'message' && !nonempty(value.text)) fail('MESSAGE_REQUIRED');
  if (value.action === 'review' || value.action === 'execute') {
    if (!nonempty(value.task_id) || !nonempty(value.params_hash)) fail('TASK_BINDING_REQUIRED');
    if (!nonempty(value.reason)) fail('REVIEW_REASON_REQUIRED');
    if (value.action === 'review' && value.decision !== '通过' && value.decision !== '拒绝') fail('INVALID_REVIEW_DECISION');
  }
  if (value.action === 'handback') {
    if (!['已提交', '已完成', '阻断'].includes(value.terminal_state as string)) fail('INVALID_TERMINAL_STATE');
  }
  return value as SeatAction;
}

async function readJson(request: IncomingMessage): Promise<unknown> {
  const contentType = request.headers['content-type'];
  if (contentType && !/^application\/json(?:\s*;|$)/i.test(contentType)) {
    request.resume();
    fail('INVALID_JSON');
  }
  const contentLength = request.headers['content-length'];
  if (contentLength && Number(contentLength) > MAX_BODY_BYTES) {
    request.resume();
    fail('BODY_TOO_LARGE');
  }
  let size = 0;
  let overflow = false;
  const chunks: Buffer[] = [];
  try {
    for await (const chunk of request.iterator({ destroyOnReturn: false })) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buffer.length;
      if (size > MAX_BODY_BYTES) { overflow = true; break; }
      chunks.push(buffer);
    }
  } catch {
    fail('INVALID_JSON');
  }
  if (overflow) {
    request.resume();
    fail('BODY_TOO_LARGE');
  }
  if (!size) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { return fail('INVALID_JSON'); }
}

function localOrigin(origin: string): boolean {
  try {
    const url = new URL(origin);
    return url.origin === origin && url.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(url.hostname);
  } catch { return false; }
}

function json(response: ServerResponse, status: number, value: unknown): void {
  if (response.destroyed || response.writableEnded) return;
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(value));
}

export function createDemoServer(options: ServerOptions = {}): Server {
  const publicGuard = createPublicGuard(options.publicGuard);
  const model = publicGuard ? publicGuard.wrapModel(options.model ?? createQwenModel({ tools: buildToolSchemas(options.overrides) })) : options.model;
  const businessClock = loadBusinessClock();
  const runs = new Map<string, DemoRun>();
  const server = createServer((request, response) => {
    const handle = async () => {
      response.setHeader('Vary', 'Origin');
      const publicContext = publicGuard?.authorize(request, response);
      for (const id of publicGuard?.expireRuns() ?? []) runs.delete(id);
      if (!publicGuard) {
        if (!['127.0.0.1', '::ffff:127.0.0.1'].includes(request.socket.remoteAddress ?? '')) fail('HOST_NOT_ALLOWED');
        const host = request.headers.host ?? '';
        if (!/^(?:127\.0\.0\.1|localhost)(?::\d{1,5})?$/i.test(host)) fail('HOST_NOT_ALLOWED');
      }
      const origin = request.headers.origin;
      if (origin) {
        if (!publicGuard && !localOrigin(origin)) fail('ORIGIN_NOT_ALLOWED');
        response.setHeader('Access-Control-Allow-Origin', origin);
        response.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
        response.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      }
      if (request.method === 'OPTIONS') { response.writeHead(204); response.end(); return; }
      const pathname = new URL(request.url ?? '/', 'http://127.0.0.1').pathname;
      if (request.method === 'GET' && pathname === '/api/quota' && publicGuard && publicContext) {
        json(response, 200, publicGuard.quota(publicContext));
        return;
      }
      if (request.method === 'GET' && pathname === '/api/health') {
        json(response, 200, publicGuard ? { ok: true, api_version: API_VERSION } : { ok: true, api_version: API_VERSION, model: redactSecret(getRuntimeConfig().model) });
        return;
      }
      if (request.method === 'POST' && pathname === '/api/runs') {
        const input = validateRunOptions(await readJson(request));
        for (const id of publicGuard?.makeRunSpace() ?? []) runs.delete(id);
        const run = new DemoRun(input, model, publicGuard ? null : options.directory, options.stepTimeoutMs, options.onSnapshot, businessClock, options.overrides);
        const view = run.view();
        runs.set(view.run_id, run);
        if (publicGuard && publicContext) publicGuard.bindRun(view.run_id, publicContext);
        json(response, 201, view);
        return;
      }
      const match = /^\/api\/runs\/([^/]+)(?:\/(messages|confirm|cancel|seat|reviews|events))?$/.exec(pathname);
      if (!match) fail('NOT_FOUND');
      const run = runs.get(match[1]);
      if (!run || (publicGuard && publicContext && !publicGuard.ownsRun(match[1], publicContext))) fail('RUN_NOT_FOUND');
      publicGuard?.touchRun(match[1]);
      const resource = match[2];
      if (request.method === 'GET') {
        const view = run.view();
        if (resource === undefined) json(response, 200, view);
        else if (resource === 'reviews') json(response, 200, view.pending_reviews);
        else if (resource === 'events') json(response, 200, view.events);
        else fail('NOT_FOUND');
        return;
      }
      if (request.method !== 'POST' || !resource || !['messages', 'confirm', 'cancel', 'seat'].includes(resource)) fail('NOT_FOUND');
      const body = await readJson(request);
      const execute = async (operation: () => ReturnType<DemoRun['message']>, isMessage = false) => {
        if (!publicGuard || !publicContext) return operation();
        const view = run.view();
        const unavailable = view.busy ? 'RUN_BUSY' : view.error && ['STEP_TIMEOUT', 'SNAPSHOT_SECRET_DETECTED'].includes(view.error) ? view.error : undefined;
        const release = publicGuard.beginStep(publicContext, match[1], isMessage, unavailable);
        try { return await operation(); } finally { release(); }
      };
      if (resource === 'seat') {
        const action = validateSeat(body);
        json(response, 200, await execute(() => run.seat(action)));
        return;
      }
      if (!object(body)) fail(resource === 'messages' ? 'MESSAGE_REQUIRED' : 'TASK_BINDING_REQUIRED');
      if (resource === 'messages') {
        if (!onlyKeys(body, ['text']) || !nonempty(body.text)) fail('MESSAGE_REQUIRED');
        json(response, 200, await execute(() => run.message(body.text as string), true));
        return;
      }
      if (!onlyKeys(body, ['task_id', 'params_hash']) || !nonempty(body.task_id) || !nonempty(body.params_hash)) fail('TASK_BINDING_REQUIRED');
      json(response, 200, await execute(() => resource === 'confirm' ? run.confirm(body.task_id as string, body.params_hash as string) : run.cancel(body.task_id as string, body.params_hash as string)));
    };
    void handle().catch(error => {
      const code = error instanceof Error && Object.hasOwn(ERROR_STATUS, error.message) ? error.message : 'INTERNAL_ERROR';
      json(response, ERROR_STATUS[code] ?? 500, { error: code });
    });
  });
  return server;
}

export async function listenDemoServer(options: ListenOptions = {}): Promise<ListeningServer> {
  const server = createDemoServer(options);
  const listening = Promise.withResolvers<void>();
  const onError = (error: Error) => listening.reject(error);
  server.once('error', onError);
  server.listen(options.port ?? 4173, '127.0.0.1', () => {
    server.off('error', onError);
    listening.resolve();
  });
  await listening.promise;
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('SERVER_ADDRESS_UNAVAILABLE');
  return {
    server,
    baseUrl: `http://127.0.0.1:${address.port}`,
    close() {
      const closing = Promise.withResolvers<void>();
      server.close(error => error ? closing.reject(error) : closing.resolve());
      return closing.promise;
    },
  };
}
