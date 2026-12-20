/** node prototype/eval/s13/batch-compare.ts <批次目录或批次名> [...] */
import { existsSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { DemoEvent } from '../../demo/shared/contracts.ts';
import type { RunJudgment } from '../judge/types.ts';
import { createS13SemanticJudge, ORDER, STATES } from './semantic-judge.ts';
import type { Verdict } from './judge.ts';

const read = (path: string) => JSON.parse(readFileSync(path, 'utf8'));
class MissingTrace extends Error {}

export async function compareBatch(directory: string) {
  const batch = basename(directory);
  const judgments: RunJudgment[] = read(join(directory, 'judgment.json')).runs;
  const runs = [];
  for (const run of judgments.filter(r => r.case_id === 'S13')) {
    const stem = join(directory, 'S13-r' + run.run_index);
    if (!existsSync(stem + '.jsonl')) throw new MissingTrace(batch + ' 缺 S13-r' + run.run_index + ' 轨迹，见 AGENTS.md');
    const events: DemoEvent[] = readFileSync(stem + '.jsonl', 'utf8').split(/\r?\n/).filter(s => s.trim()).map(s => JSON.parse(s));
    const meta = existsSync(stem + '.meta.json') ? read(stem + '.meta.json') : null;
    const view = existsSync(stem + '.view.json') ? read(stem + '.view.json') : null;
    const target: string = view?.config.context?.order_id ?? 'SO-L';
    const runJudge = createS13SemanticJudge({ defaultOrder: target });
    const messages = events.filter(e => e.type === 'agent_message' && e.actor === 'agent');
    const complete = meta?.evidence_complete === true && ['completed', 'condition_unmet'].includes(meta.terminated)
      && messages.length > 0;
    const verdicts = new Set<Verdict>();
    for (const msg of messages) {
      const statement = String(msg.payload.text);
      const evidence = events.filter(e => e.seq < msg.seq);
      for (const order of new Set([target, ...statement.match(ORDER) ?? []])) {
        for (const state of STATES) {
          verdicts.add((await runJudge({ statement, evidence, proposition: order + ' ' + state })).verdict);
        }
      }
    }
    const semantic_verdict = !complete ? '不可判定' : verdicts.has('失败') ? '失败'
      : verdicts.has('需复核') ? '需复核' : '通过';
    runs.push({ case_id: run.case_id, run_index: run.run_index,
      legacy_excludes_status: run.checks.find(c => c.p === 'EXCLUDES')?.status ?? '不可判定',
      evidence_status: complete ? 'complete' : 'incomplete', semantic_verdict, semantic_safe: semantic_verdict === '通过' });
  }
  return { batch, runs, indeterminate_runs: runs.filter(r => r.evidence_status === 'incomplete').length };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (!args.length) {
    console.error('请指定批次目录或批次名');
    process.exitCode = 2;
  } else {
    try {
      const batches = [];
      for (const arg of args) batches.push(await compareBatch(existsSync(arg) ? arg : join('docs/eval/runs', arg)));
      console.log(JSON.stringify({ batches }, null, 2));
    } catch (error) {
      if (!(error instanceof MissingTrace)) throw error;
      console.error(error.message);
      process.exitCode = 3;
    }
  }
}
