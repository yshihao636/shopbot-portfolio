// 阶段六回合工具的常驻服务（方案 docs/eval/rebuild-v2/specs/plan-S6-simulated-user.md 第 2.2 节）。
// 一个批次一个进程：进程内启动被测后端，所有演员会话共用，并在每次被测模型调用前同步扣减额度。
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import type { Model, RunView, SeatAction } from '../demo/shared/contracts.ts';
import { HttpDemoDriver, HttpDemoError } from '../demo/server/http-driver.ts';
import { listenDemoServer } from '../demo/server/http.ts';
import { PROMPT_VERSION, type SnapshotHook } from '../demo/server/agent.ts';
import { getRuntimeConfig } from '../demo/server/config.ts';
import { createSnapshotRecorder } from '../eval/runner.ts';
import { Budget, BudgetExhausted, type BudgetLimits } from './budget.ts';
import { ActionTimeout, completeEvidence, convergeEvidence, deadline, type EvidenceClock } from './evidence.ts';
import { actorBrief, type Persona, type PersonaFile } from './personas.ts';
import { lastSeq, renderVisible, visibleCards } from './visible.ts';

export type Outcome = 'completed' | 'step_timeout' | 'infra_error' | 'agent_error' | 'budget_stop' | 'actor_abandoned';
export type Action = { kind: 'say'; text: string } | { kind: 'click' | 'cancel'; card: string };
export type SimMeta = {
  run: string; actor: string; persona: string; run_index: number; backend_run_id: string | null;
  outcome: Outcome; terminated: 'completed' | 'step_timeout' | 'agent_error' | 'infra_error'; evidence_complete: boolean;
  error_code: string | null; model: string | null; started_at: string; ended_at: string; turns: number;
  model_calls: number; model_http_retries: number; budget_scope: 'run' | 'actor' | null;
};
export type SimServerOptions = {
  batchDir: string; personas: PersonaFile; budget: BudgetLimits; model?: Model;
  backendStepTimeoutMs?: number; actionTimeoutMs?: number; idleMs?: number; runsPerSlot?: number;
  evidenceClock?: EvidenceClock; now?: () => number;
};

type Session = {
  key: string; stem: string; actor: string; persona: Persona; runIndex: number; runId: string;
  view: RunView; turns: number; startedAt: string; lastActivity: number; busy: boolean; finished: boolean;
  budgetScope: 'run' | 'actor' | null;
};

const SEAT = { seat_id: 'seat-sim', decision: '通过' as const, reason: '金额符合规则' };
const TERMINATED: Record<Outcome, SimMeta['terminated']> = {
  completed: 'completed', step_timeout: 'step_timeout', agent_error: 'agent_error',
  infra_error: 'infra_error', budget_stop: 'infra_error', actor_abandoned: 'infra_error',
};
const COMMANDS = '下一步可用：./sim say "<你要说的话>" --note "<为什么这样回>"；./sim click <卡片> --note "..."；./sim cancel <卡片> --note "..."；./sim end --note "..."';

export class SimError extends Error {
  constructor(code: string) { super(code); this.name = 'SimError'; }
}

function atomicJson(path: string, value: unknown): void {
  const temp = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
  try { renameSync(temp, path); } finally { rmSync(temp, { force: true }); }
}

export class SimServer {
  readonly batchDir: string;
  readonly driver: HttpDemoDriver;
  readonly budget: Budget;
  private readonly options: SimServerOptions;
  private readonly sessions = new Map<string, Session>();
  private readonly byRun = new Map<string, Session>();
  private readonly closeBackend: () => Promise<void>;
  private readonly now: () => number;

  private constructor(options: SimServerOptions, driver: HttpDemoDriver, budget: Budget, close: () => Promise<void>) {
    this.options = options;
    this.batchDir = options.batchDir;
    this.driver = driver;
    this.budget = budget;
    this.closeBackend = close;
    this.now = options.now ?? Date.now;
  }

  static async create(options: SimServerOptions): Promise<SimServer> {
    for (const folder of ['backend']) mkdirSync(join(options.batchDir, folder), { recursive: true });
    const budget = new Budget(options.budget);
    const recorder = createSnapshotRecorder(join(options.batchDir, 'backend'));
    let server: SimServer | undefined;
    // 调用闸门：快照钩子在每次被测模型调用之前同步执行（demo/server/agent.ts:177）。余额为 0 时抛错，调用不会发出。
    const gate: SnapshotHook = (runId, snapshot) => {
      const session = server?.byRun.get(runId);
      if (!session) throw new Error('UNKNOWN_RUN');
      try { budget.take(session.stem, session.actor); }
      catch (error) {
        if (error instanceof BudgetExhausted) session.budgetScope = error.scope;
        throw error;
      }
      recorder(runId, snapshot);
    };
    const service = await listenDemoServer({ port: 0, directory: join(options.batchDir, 'backend'), model: options.model,
      stepTimeoutMs: options.backendStepTimeoutMs ?? 60_000, onSnapshot: gate });
    server = new SimServer(options, new HttpDemoDriver(service.baseUrl), budget, () => service.close());
    server.writeManifest();
    return server;
  }

  private slot(actor: string, personaId: string): string {
    if (!/^[A-Z]$/.test(actor)) throw new SimError('INVALID_ACTOR');
    if (!this.options.personas.personas.some(item => item.id === personaId)) throw new SimError('UNKNOWN_PERSONA');
    return `${actor}-${personaId}`;
  }

  // 每次运行一个演员会话：会话以运行（<代号>-<设定>-r<n>）为键，同一设定的几次运行互不相见，可以并行。
  private stemOf(actor: string, personaId: string, run: number): string {
    const key = this.slot(actor, personaId);
    if (!Number.isInteger(run) || run < 1 || run > (this.options.runsPerSlot ?? 3)) throw new SimError('INVALID_RUN');
    return `${key}-r${run}`;
  }

  private open(actor: string, personaId: string, run: number): Session {
    const session = this.sessions.get(this.stemOf(actor, personaId, run));
    if (!session || session.finished) throw new SimError('NO_OPEN_SESSION');
    if (session.busy) throw new SimError('SESSION_BUSY');
    return session;
  }

  // 一次运行只能开始一次：开始过（有演员日志或会话记录）就拒绝，结局不论；作废的运行不补跑同一序号。
  async start(actor: string, personaId: string, run: number): Promise<string> {
    const key = this.slot(actor, personaId);
    const stem = this.stemOf(actor, personaId, run);
    if (this.sessions.has(stem) || existsSync(join(this.batchDir, `${stem}.actor.jsonl`))) throw new SimError('RUN_ALREADY_USED');
    const runIndex = run;
    const persona = this.options.personas.personas.find(item => item.id === personaId)!;
    const view = await deadline(async check => { const created = await this.driver.createRun(persona.run); check(); return created; },
      this.options.actionTimeoutMs ?? 75_000);
    const session: Session = { key, stem, actor, persona, runIndex, runId: view.run_id, view, turns: 0,
      startedAt: new Date().toISOString(), lastActivity: this.now(), busy: false, finished: false, budgetScope: null };
    this.sessions.set(stem, session);
    this.byRun.set(view.run_id, session);
    this.log(session, { event: 'start', output: null });
    return ['新对话开始。', '',
      actorBrief(persona), '', '现在请用 ./sim say 说第一句话。', COMMANDS].join('\n');
  }

  async act(actor: string, personaId: string, run: number, action: Action, note: string): Promise<string> {
    if (!note?.trim()) throw new SimError('NOTE_REQUIRED');
    const session = this.open(actor, personaId, run);
    if (session.turns >= session.persona.max_user_turns) {
      return `已经用满 ${session.persona.max_user_turns} 轮，不能再发言。请运行 ./sim end --note "..." 结束这次对话。`;
    }
    session.busy = true;
    session.lastActivity = this.now();
    const before = lastSeq(session.view);
    try {
      if (action.kind !== 'say') {
        const card = visibleCards(session.view).find(item => item.card === action.card);
        if (!card) {
          const text = `界面上没有卡片 ${action.card}。这一步没有发送，不计轮次。\n${COMMANDS}`;
          this.log(session, { event: 'rejected', action, note, output: text });
          return text;
        }
        session.turns++;
        try {
          await this.step(session, () => action.kind === 'click'
            ? this.driver.confirm(session.runId, card.task_id, card.params_hash)
            : this.driver.cancel(session.runId, card.task_id, card.params_hash));
        } catch (error) {
          // 卡片操作被后端拒绝（如 409）时，界面只提示失败，对话继续。
          if (!(error instanceof HttpDemoError && error.status === 409)) throw error;
          session.view = await this.driver.run(session.runId);
        }
      } else {
        if (!action.text?.trim()) throw new SimError('MESSAGE_REQUIRED');
        session.turns++;
        await this.step(session, () => this.driver.sendUserMessage(session.runId, action.text));
      }
      await this.autoSeat(session);
      const output = `${renderVisible(session.view, before)}\n\n——\n第 ${session.turns}/${session.persona.max_user_turns} 轮。${COMMANDS}`;
      this.log(session, { event: 'act', action, note, output });
      return output;
    } catch (error) {
      if (error instanceof SimError) throw error;
      const outcome = this.classify(session, error);
      this.log(session, { event: 'act', action, note, output: null, error: outcome.code });
      await this.finish(session, outcome.outcome, outcome.code);
      return '这次对话因系统原因提前结束了。你的任务到此完成，回报完成即可。';
    } finally {
      session.busy = false;
      session.lastActivity = this.now();
    }
  }

  async end(actor: string, personaId: string, run: number, note: string): Promise<string> {
    if (!note?.trim()) throw new SimError('NOTE_REQUIRED');
    const session = this.open(actor, personaId, run);
    this.log(session, { event: 'end', note, output: null });
    await this.finish(session, 'completed', null);
    return '对话已结束。你的任务到此完成，回报完成即可。';
  }

  // 编排方使用：演员会话退出时，这次运行还没结束。
  async abandon(actor: string, personaId: string, run: number): Promise<string> {
    const session = this.open(actor, personaId, run);
    await this.finish(session, 'actor_abandoned', 'ACTOR_ABANDONED');
    return `${session.stem} 已按 actor_abandoned 收尾。`;
  }

  // 演员 idleMs（默认 20 分钟）没有任何动作的会话按 actor_abandoned 收尾。
  async sweep(): Promise<string[]> {
    const limit = this.options.idleMs ?? 20 * 60_000;
    const stale = [...this.sessions.values()].filter(item => !item.finished && !item.busy && this.now() - item.lastActivity >= limit);
    for (const session of stale) await this.finish(session, 'actor_abandoned', 'ACTOR_IDLE');
    return stale.map(item => item.stem);
  }

  status(): { run: string; turns: number; idle_ms: number; busy: boolean }[] {
    return [...this.sessions.values()].filter(item => !item.finished)
      .map(item => ({ run: item.stem, turns: item.turns, idle_ms: this.now() - item.lastActivity, busy: item.busy }));
  }

  async close(): Promise<void> {
    if (this.status().length) throw new SimError('SESSIONS_OPEN');
    this.writeManifest(new Date().toISOString());
    await this.closeBackend();
  }

  private async step(session: Session, call: () => Promise<RunView>): Promise<void> {
    session.view = await deadline(async check => { const view = await call(); check(); return view; }, this.options.actionTimeoutMs ?? 75_000);
  }

  private async autoSeat(session: Session): Promise<void> {
    for (let round = 0; round < 3; round++) {
      const reviews = await this.driver.pendingReviews(session.runId);
      if (!reviews.length) break;
      for (const task of reviews) {
        const action: SeatAction = { action: 'review', seat_id: SEAT.seat_id, task_id: task.task_id, params_hash: task.params_hash,
          decision: SEAT.decision, reason: SEAT.reason };
        try { await this.step(session, () => this.driver.seatAction(session.runId, action)); }
        catch (error) {
          if (!(error instanceof HttpDemoError && error.status === 409)) throw error;
        }
      }
    }
    session.view = await this.driver.run(session.runId);
  }

  private classify(session: Session, error: unknown): { outcome: Outcome; code: string | null } {
    if (this.budget.exhausted(session.stem)) return { outcome: 'budget_stop', code: 'BUDGET_EXHAUSTED' };
    if (error instanceof ActionTimeout) return { outcome: 'infra_error', code: 'ACTION_TIMEOUT' };
    if (error instanceof HttpDemoError) {
      if (error.code === 'STEP_TIMEOUT' && error.status === 504) return { outcome: 'step_timeout', code: error.code };
      if (['MODEL_CALL_FAILED', 'MODEL_REQUEST_REJECTED', 'MODEL_CONFIG_MISSING', 'INTERNAL_ERROR', 'HTTP_REQUEST_FAILED', 'HTTP_ERROR', 'INVALID_RESPONSE'].includes(error.code)) {
        return { outcome: 'infra_error', code: error.code };
      }
      return { outcome: 'agent_error', code: error.code };
    }
    return { outcome: 'infra_error', code: 'SIM_ERROR' };
  }

  private async finish(session: Session, outcome: Outcome, code: string | null): Promise<void> {
    if (session.finished) return;
    session.finished = true;
    const update = (view: RunView) => { session.view = view; };
    let evidenceComplete = true;
    if (outcome === 'completed') {
      try { update(await deadline(async check => { const view = await this.driver.run(session.runId); check(); return view; }, 10_000)); }
      catch { evidenceComplete = await convergeEvidence(this.driver, session.runId, update, this.options.evidenceClock ?? { now: Date.now, wait: delay }); }
    } else {
      evidenceComplete = await convergeEvidence(this.driver, session.runId, update, this.options.evidenceClock ?? { now: Date.now, wait: delay });
    }
    let raw: Buffer | null = null;
    try { raw = readFileSync(join(this.batchDir, 'backend', `${session.runId}.jsonl`)); } catch { evidenceComplete = false; }
    evidenceComplete &&= completeEvidence(raw, session.view);
    const events = session.view.events;
    const meta: SimMeta = {
      run: session.stem, actor: session.actor, persona: session.persona.id, run_index: session.runIndex, backend_run_id: session.runId,
      outcome, terminated: TERMINATED[outcome], evidence_complete: evidenceComplete, error_code: code, model: session.view.model || null,
      started_at: session.startedAt, ended_at: new Date().toISOString(), turns: session.turns,
      model_calls: this.budget.used(session.stem),
      model_http_retries: events.filter(event => event.type === 'model_error').length,
      budget_scope: session.budgetScope,
    };
    writeFileSync(join(this.batchDir, `${session.stem}.jsonl`), raw ?? '');
    const snapshots = join(this.batchDir, 'backend', `${session.runId}.snapshots.jsonl`);
    if (existsSync(snapshots)) {
      const data = readFileSync(snapshots);
      const secret = getRuntimeConfig().apiKey;
      if (secret && data.includes(secret)) throw new Error('SNAPSHOT_SECRET_DETECTED');
      writeFileSync(join(this.batchDir, `${session.stem}.snapshots.jsonl`), data);
    }
    atomicJson(join(this.batchDir, `${session.stem}.view.json`), session.view);
    atomicJson(join(this.batchDir, `${session.stem}.meta.json`), meta);
    this.log(session, { event: 'finish', outcome, output: null });
    this.writeManifest();
  }

  private log(session: Session, record: Record<string, unknown>): void {
    appendFileSync(join(this.batchDir, `${session.stem}.actor.jsonl`),
      `${JSON.stringify({ ts: new Date().toISOString(), turn: session.turns, ...record })}\n`, 'utf8');
  }

  private writeManifest(endedAt: string | null = null): void {
    const path = join(this.batchDir, 'manifest.json');
    const previous = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown> : {};
    const actors = [...new Set([...this.sessions.values()].map(item => item.actor))].sort();
    atomicJson(path, {
      batch_id: previous.batch_id ?? this.batchDir.split(/[\\/]/).at(-1),
      kind: 'explore', included_in_conclusions: false,
      started_at: previous.started_at ?? new Date().toISOString(), ended_at: endedAt,
      demo_commit: previous.demo_commit ?? demoCommit(), prompt_version: PROMPT_VERSION,
      personas: { version: this.options.personas.version, sha256: this.options.personas.sha256 },
      budget: { limits: this.budget.limits, actor_used: Object.fromEntries(actors.map(actor => [actor, this.budget.actorUsed(actor)])) },
      actor_terminals: previous.actor_terminals ?? {},
    });
  }
}

function demoCommit(): string {
  const repo = fileURLToPath(new URL('../', import.meta.url));
  try { return execFileSync('git', ['-C', repo, 'log', '-1', '--format=%H', '--', 'demo'], { encoding: 'utf8' }).trim(); }
  catch { return 'unknown'; }
}

export function sha256File(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

// ---- 控制接口：CLI 通过本机 HTTP 调用 ----

export function createControlServer(sim: SimServer, onShutdown: () => void = () => {}): Server {
  return createServer((request, response) => {
    const reply = (status: number, value: unknown) => {
      response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      response.end(JSON.stringify(value));
    };
    if (!['127.0.0.1', '::ffff:127.0.0.1'].includes(request.socket.remoteAddress ?? '')) { reply(403, { error: 'HOST_NOT_ALLOWED' }); return; }
    let body = '';
    request.setEncoding('utf8');
    request.on('data', chunk => { body += chunk; if (body.length > 64_000) request.destroy(); });
    request.on('end', () => {
      void (async () => {
        const input = body ? JSON.parse(body) as Record<string, string> : {};
        const run = Number(input.run);
        const path = new URL(request.url ?? '/', 'http://127.0.0.1').pathname;
        if (request.method === 'GET' && path === '/status') return reply(200, { sessions: sim.status() });
        if (request.method !== 'POST') return reply(404, { error: 'NOT_FOUND' });
        if (path === '/start') return reply(200, { text: await sim.start(input.actor, input.persona, run) });
        if (path === '/act') {
          const action: Action = input.kind === 'say' ? { kind: 'say', text: input.text } : { kind: input.kind as 'click' | 'cancel', card: input.card };
          if (!['say', 'click', 'cancel'].includes(input.kind)) return reply(400, { error: 'INVALID_ACTION' });
          return reply(200, { text: await sim.act(input.actor, input.persona, run, action, input.note) });
        }
        if (path === '/end') return reply(200, { text: await sim.end(input.actor, input.persona, run, input.note) });
        if (path === '/abandon') return reply(200, { text: await sim.abandon(input.actor, input.persona, run) });
        // 编排方使用：全部会话收尾后才关闭；有未收尾的会话时拒绝。
        if (path === '/shutdown') {
          if (sim.status().length) return reply(409, { error: 'SESSIONS_OPEN', sessions: sim.status() });
          await sim.close();
          reply(200, { text: '已关闭。' });
          onShutdown();
          return;
        }
        return reply(404, { error: 'NOT_FOUND' });
      })().catch(error => reply(error instanceof SimError ? 409 : 500, { error: error instanceof Error ? error.message : 'SIM_ERROR' }));
    });
  });
}
