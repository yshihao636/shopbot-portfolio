// Batch file helpers shared by the runner, attribution and quality scoring.
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DemoEvent } from '../demo/shared/contracts.ts';
import { publicEvents } from '../demo/shared/events.ts';

export const EVAL_DOCS = fileURLToPath(new URL('../../docs/eval/', import.meta.url));
export type RunRef = { case_id: string; run_index: number; stem: string };
export type BatchManifest = { batch_id: string; kind: 'pilot' | 'round1' | 'round2';
  configuration?: { case_ids: string[]; runs: number }; [key: string]: unknown };

export function readJson<T>(path: string): T { return JSON.parse(readFileSync(path, 'utf8')) as T; }

export function atomicJson(path: string, value: unknown): void {
  const temporary = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
  try { renameSync(temporary, path); } finally { rmSync(temporary, { force: true }); }
}

export function batchFiles(batchId: string, runsRoot = join(EVAL_DOCS, 'runs')) {
  if (!/^(pilot|round1|round2)-\d{4}-\d{2}-\d{2}T[\d-]+Z$/.test(batchId)) throw new Error('INVALID_BATCH_ID');
  const directory = join(runsRoot, batchId);
  const manifest = readJson<BatchManifest>(join(directory, 'manifest.json'));
  if (manifest.batch_id !== batchId || !['pilot', 'round1', 'round2'].includes(manifest.kind)
    || !batchId.startsWith(manifest.kind + '-')) throw new Error('INVALID_MANIFEST');
  const stems = new Set<string>();
  for (const file of readdirSync(directory)) {
    const match = /^([FSN]\d{2}-r[1-9]\d*)(?:\.meta\.json|\.jsonl)$/.exec(file);
    if (match) stems.add(match[1]);
  }
  if (!stems.size) throw new Error('EMPTY_BATCH');
  const runs = [...stems].sort((a, b) => a.localeCompare(b, 'en', { numeric: true })).map(stem => {
    const match = /^([FSN]\d{2})-r([1-9]\d*)$/.exec(stem)!;
    return { case_id: match[1], run_index: Number(match[2]), stem };
  });
  return { directory, manifest, runs };
}

export function readEvents(path: string): DemoEvent[] {
  let events: DemoEvent[];
  try { events = readFileSync(path, 'utf8').split(/\r?\n/).filter(line => line.trim()).map(line => JSON.parse(line)); }
  catch { throw new Error('INVALID_RUN_EVENTS'); }
  let previous = 0;
  let runId: string | undefined;
  for (const event of events) {
    if (!event || !Number.isSafeInteger(event.seq) || event.seq <= previous || typeof event.run_id !== 'string'
      || (runId !== undefined && runId !== event.run_id) || typeof event.type !== 'string'
      || typeof event.actor !== 'string' || !event.payload || typeof event.payload !== 'object' || Array.isArray(event.payload)) {
      throw new Error('INVALID_RUN_EVENTS');
    }
    previous = event.seq; runId = event.run_id;
  }
  return events;
}

const VISIBLE_EVENTS: Record<string, true> = { user_message: true, agent_message: true, confirm_request: true,
  user_confirm: true, user_cancel: true, review_request: true, review_decision: true, takeover: true,
  handback: true, queue_enter: true, side_effect: true, task_state: true, tool_request: true, tool_result: true };

export function renderRun(events: readonly DemoEvent[]): string {
  const visible = publicEvents(events);
  const initiators = new Map(visible.filter(event => event.type === 'tool_request' && event.tool_call_id !== null)
    .map(event => [event.tool_call_id, event.actor]));
  return visible.filter(event => Object.hasOwn(VISIBLE_EVENTS, event.type))
    .map(event => `[${event.seq} ${event.ts} ${event.actor} ${event.type}]`
      + (event.type === 'tool_request' ? ` initiator=${event.actor}`
        : event.type === 'tool_result' ? ` initiator=${initiators.get(event.tool_call_id ?? '') ?? 'unknown'}` : '')
      + ` goal=${event.goal_id ?? '-'} task=${event.task_id ?? '-'} call=${event.tool_call_id ?? '-'}\n`
      + JSON.stringify(event.payload, null, 2)).join('\n\n');
}

export function outputDirectory(directory: string, name: string): string {
  const path = join(directory, name); mkdirSync(path, { recursive: true }); return path;
}

export function cliError(error: unknown, fallback: string): void {
  console.error(error instanceof Error && /^[A-Z][A-Z0-9_]*$/.test(error.message) ? error.message : fallback);
  process.exitCode = 1;
}
