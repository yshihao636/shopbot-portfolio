// 证据收敛与完整性核对。逻辑照冻结运行器 eval/runner.ts 的 deadline / completeEvidence / convergeEvidence
// （runner.ts:150-243）复制，因 eval/ 不能修改、这些函数也未导出。口径见 docs/eval/W6-接口.md 第 125、128 行。
import type { DemoEvent, RunView } from '../demo/shared/contracts.ts';
import { publicEvents } from '../demo/shared/events.ts';
import type { HttpDemoDriver } from '../demo/server/http-driver.ts';

export type EvidenceClock = { now(): number; wait(milliseconds: number): Promise<void> };

export class ActionTimeout extends Error {
  constructor() { super('ACTION_TIMEOUT'); this.name = 'ActionTimeout'; }
}

export async function deadline<T>(work: (check: () => void) => Promise<T>, milliseconds: number): Promise<T> {
  let expired = false;
  const check = () => { if (expired) throw new ActionTimeout(); };
  const operation = Promise.resolve().then(() => work(check));
  const timeout = Promise.withResolvers<never>();
  const timer = setTimeout(() => { expired = true; timeout.reject(new ActionTimeout()); }, milliseconds);
  try { return await Promise.race([operation, timeout.promise]); }
  finally { clearTimeout(timer); }
}

export function completeEvidence(raw: Buffer | null, view: RunView | null): boolean {
  if (!raw || !view) return false;
  try {
    const text = raw.toString('utf8');
    if (text && !text.endsWith('\n')) return false;
    const records: DemoEvent[] = text ? text.slice(0, -1).split('\n').map(line => JSON.parse(line) as DemoEvent) : [];
    return records.every((event, index) => event.run_id === view.run_id && event.seq === index + 1)
      && JSON.stringify(publicEvents(records)) === JSON.stringify(view.events);
  } catch { return false; }
}

// 每 2 秒取一次，连续 10 秒没有新事件就停，最长 30 秒。
export async function convergeEvidence(driver: HttpDemoDriver, id: string,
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
