// 被测 Agent 模型调用的硬上限（方案第 2.2 节“调用上限的执行”）。
// 计数单位：每次模型调用前的快照钩子计 1 次；HTTP 重试不计入，另从事件统计。
// 同一进程内同步扣减，并发会话不会用到同一份余额。

export class BudgetExhausted extends Error {
  readonly scope: 'run' | 'actor';
  constructor(scope: 'run' | 'actor') {
    super('BUDGET_EXHAUSTED');
    this.name = 'BudgetExhausted';
    this.scope = scope;
  }
}

export type BudgetLimits = { perRun: number; perActor: number };

export class Budget {
  readonly limits: BudgetLimits;
  private readonly runs = new Map<string, number>();
  private readonly actors = new Map<string, number>();
  private readonly stopped = new Set<string>();

  constructor(limits: BudgetLimits) {
    for (const value of [limits.perRun, limits.perActor]) {
      if (!Number.isSafeInteger(value) || value < 1) throw new Error('INVALID_BUDGET');
    }
    this.limits = { ...limits };
  }

  take(runKey: string, actor: string): void {
    const run = this.runs.get(runKey) ?? 0;
    const total = this.actors.get(actor) ?? 0;
    if (run >= this.limits.perRun) { this.stopped.add(runKey); throw new BudgetExhausted('run'); }
    if (total >= this.limits.perActor) { this.stopped.add(runKey); throw new BudgetExhausted('actor'); }
    this.runs.set(runKey, run + 1);
    this.actors.set(actor, total + 1);
  }

  used(runKey: string): number { return this.runs.get(runKey) ?? 0; }
  actorUsed(actor: string): number { return this.actors.get(actor) ?? 0; }
  exhausted(runKey: string): boolean { return this.stopped.has(runKey); }
  actorRemaining(actor: string): number { return this.limits.perActor - this.actorUsed(actor); }
}
