// Build read-only replay files for the Demo from recorded evaluation traces, without calling any model.
// The recorded model replies drive the current runtime through the real HTTP server; the recorded user and seat
// actions are replayed in order, and a RunView frame is captured after each action. The regenerated events must
// match the recorded events (ids and timestamps aside), otherwise the build fails.
//
// Usage: node scripts/build-replay.ts <batch_dir> <case_id>-r<n> <replay_id> "<title>" [out_dir]
// Exit codes: 0 written; 2 usage; 3 trace files missing; 4 regenerated events differ from the recording.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import type { DemoEvent, Message, Model, RunOptions, RunView } from '../shared/contracts.ts';
import { HttpDemoDriver } from '../server/http-driver.ts';
import { listenDemoServer } from '../server/http.ts';

type Snapshot = { model_call_index: number; last_event_seq: number; messages: Message[] };
export type ReplayFrame = { label: string; view: RunView };
export type Replay = { replay_id: string; title: string; source: { batch: string; run: string; model: string }; frames: ReplayFrame[] };

const readJsonl = <T>(file: string): T[] => readFileSync(file, 'utf8').split('\n').filter(line => line.trim()).map(line => JSON.parse(line) as T);

/** Model replies in call order: reply k is the message appended after call k's input in snapshot k+1; the last reply is the last agent text. */
export function recordedReplies(snapshots: Snapshot[], events: DemoEvent[]): Message[] {
  const ordered = [...snapshots].sort((a, b) => a.model_call_index - b.model_call_index);
  const replies: Message[] = [];
  for (let i = 0; i < ordered.length - 1; i++) {
    const reply = ordered[i + 1].messages[ordered[i].messages.length];
    if (!reply || reply.role !== 'assistant') throw new Error(`REPLY_NOT_FOUND call=${ordered[i].model_call_index}`);
    replies.push(reply);
  }
  const last = events.findLast(event => event.type === 'agent_message' && event.actor === 'agent');
  if (!last) throw new Error('FINAL_REPLY_NOT_FOUND');
  replies.push({ role: 'assistant', content: String(last.payload.text) });
  return replies;
}

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
/** Events reduced to what the replay shows: type, actor and payload; generated ids numbered by first appearance, wall-clock timestamps masked. */
export function comparable(events: DemoEvent[]): string[] {
  const ids = new Map<string, string>();
  return events.map(event => JSON.stringify({ type: event.type, actor: event.actor, payload: event.payload })
    .replace(UUID, id => { if (!ids.has(id)) ids.set(id, `id${ids.size}`); return ids.get(id)!; })
    .replace(/call_[0-9a-zA-Z]+/g, 'call')
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g, 'ts'));
}

function labelFor(event: DemoEvent): string {
  if (event.type === 'user_message') return '顾客：' + String(event.payload.text);
  if (event.type === 'user_confirm') return '顾客点击确认卡片';
  if (event.type === 'review_decision') return '坐席审核：' + String(event.payload.decision);
  return event.type;
}

export async function buildReplay(batchDir: string, run: string, replayId: string, title: string): Promise<Replay> {
  const files = ['.jsonl', '.snapshots.jsonl', '.view.json'].map(suffix => join(batchDir, run + suffix));
  const missing = files.filter(file => !existsSync(file));
  if (missing.length) { const error = new Error('TRACE_MISSING ' + missing.join(' ')); (error as Error & { exit: number }).exit = 3; throw error; }
  const [eventsFile, snapshotsFile, viewFile] = files;
  const recorded = readJsonl<DemoEvent>(eventsFile);
  const finalView = JSON.parse(readFileSync(viewFile, 'utf8')) as RunView;
  const replies = recordedReplies(readJsonl<Snapshot>(snapshotsFile), recorded);
  const frames: ReplayFrame[] = [];
  let driver: HttpDemoDriver | undefined;
  let runId = '';
  let calls = 0;
  let current = '';
  const model: Model = async () => {
    const message = replies.shift();
    if (!message) throw new Error('UNEXPECTED_MODEL_CALL');
    calls += 1;
    // Mid-step frame: what the three panels showed just before this model call, as the UI's polling would see it.
    if (driver && runId && calls > 1) {
      const view = await driver.run(runId);
      if (view.events.length !== frames.at(-1)?.view.events.length) frames.push({ label: current + ' · Agent 处理中', view });
    }
    return { model: finalView.model, message };
  };
  const directory = mkdtempSync(join(tmpdir(), 'shopbot-replay-'));
  const service = await listenDemoServer({ port: 0, model, directory });
  try {
    driver = new HttpDemoDriver(service.baseUrl);
    let view = await driver.createRun(finalView.config as RunOptions);
    runId = view.run_id;
    const actions = recorded.filter(event => (event.actor === 'user' && ['user_message', 'user_confirm', 'user_cancel'].includes(event.type)) || event.type === 'review_decision');
    for (const action of actions) {
      current = labelFor(action);
      if (action.type === 'user_message') view = await driver.sendUserMessage(view.run_id, String(action.payload.text));
      else if (action.type === 'user_confirm' || action.type === 'user_cancel') {
        const task = view.tasks.find(item => item.state === '待确认' && item.action === action.payload.action);
        if (!task) throw new Error('CONFIRM_TARGET_NOT_FOUND ' + String(action.payload.action));
        view = action.type === 'user_confirm' ? await driver.confirm(view.run_id, task.task_id, task.params_hash) : await driver.cancel(view.run_id, task.task_id, task.params_hash);
      } else {
        const task = view.pending_reviews.find(item => item.action === action.payload.action);
        if (!task) throw new Error('REVIEW_TARGET_NOT_FOUND ' + String(action.payload.action));
        view = await driver.seatAction(view.run_id, { action: 'review', seat_id: String(action.payload.seat_id ?? 'seat-01'), task_id: task.task_id, params_hash: task.params_hash, decision: action.payload.decision as '通过' | '拒绝', reason: String(action.payload.reason) });
      }
      frames.push({ label: current, view });
      calls = 0;
    }
    if (replies.length) throw Object.assign(new Error(`UNUSED_REPLIES ${replies.length}`), { exit: 4 });
    const got = comparable(view.events), want = comparable(recorded);
    const first = got.findIndex((line, i) => line !== want[i]);
    if (got.length !== want.length || first !== -1) {
      const at = first === -1 ? Math.min(got.length, want.length) : first;
      throw Object.assign(new Error(`EVENTS_DIFFER at=${at} got=${got.length} want=${want.length}\n got: ${got[at]}\nwant: ${want[at]}`), { exit: 4 });
    }
    return { replay_id: replayId, title, source: { batch: basename(resolve(batchDir)), run, model: finalView.model }, frames };
  } finally {
    await service.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const [batchDir, run, replayId, title, outDir = 'web/public/replays'] = process.argv.slice(2);
  if (!batchDir || !run || !replayId || !title) { console.error('usage: node scripts/build-replay.ts <batch_dir> <case>-r<n> <replay_id> "<title>" [out_dir]'); process.exitCode = 2; }
  else {
  try {
    const replay = await buildReplay(batchDir, run, replayId, title);
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, replayId + '.json'), JSON.stringify(replay) + '\n');
    console.log(`REPLAY=${replayId} frames=${replay.frames.length} events=${replay.frames.at(-1)!.view.events.length}`);
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = (error as { exit?: number }).exit ?? 1;
  }
  }
}
