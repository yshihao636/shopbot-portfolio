import type { DemoEvent, RunOptions, RunView, SeatAction } from './contracts.ts';

export interface DemoDriver {
  createRun(options?: RunOptions): Promise<RunView>;
  sendUserMessage(runId: string, text: string): Promise<RunView>;
  seatAction(runId: string, action: SeatAction): Promise<RunView>;
  pendingReviews(runId: string): Promise<RunView['pending_reviews']>;
  events(runId: string): Promise<DemoEvent[]>;
  run(runId: string): Promise<RunView>;
}

export type HttpDriver = DemoDriver & { baseUrl: string };
