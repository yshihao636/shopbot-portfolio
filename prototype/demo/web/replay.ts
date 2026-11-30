import type { RunView } from '../shared/contracts.ts';

// Read-only replay: prepared frames from scripts/build-replay.ts, served as static files. No API or model calls.

export type ReplayFrame = { label: string; view: RunView };
export type Replay = { replay_id: string; title: string; source: { batch: string; run: string; model: string }; frames: ReplayFrame[] };

export const REPLAYS = [
  { id: 'refund-review', title: '退款确认与人工审核' },
  { id: 'address-handoff', title: '已发货改址转专岗' },
  { id: 'refund-invoice', title: '退款加开票复合诉求' },
] as const;
export type ReplayId = (typeof REPLAYS)[number]['id'];

export function step(index: number, delta: -1 | 1, length: number): number {
  return Math.min(Math.max(index + delta, 0), Math.max(length - 1, 0));
}

export function replayFromUrl(search: string): ReplayId | null {
  const id = new URLSearchParams(search).get('replay');
  return REPLAYS.find(item => item.id === id)?.id ?? null;
}

export async function loadReplay(id: ReplayId): Promise<Replay> {
  const response = await fetch(`${import.meta.env?.BASE_URL ?? '/'}replays/${id}.json`);
  if (!response.ok) throw new Error('REPLAY_UNAVAILABLE');
  return await response.json() as Replay;
}
