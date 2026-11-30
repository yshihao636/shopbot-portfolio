// 探索批次的确定性检查（方案第 2.6 节，审查 B3）。
// 冻结的批次判定入口只接受 F/S/N 编号（eval/judge/batch.ts:63），这里只读复用冻结的 createEvidence 与 judgeDefaults，
// 不改冻结判定器。密钥扫描用项目代码读取的密钥（demo/server/config.ts），密钥本身不写进结果。
// 用法（在 prototype/ 下）：node sim/judge.ts --batch <探索批次目录>
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getRuntimeConfig } from '../demo/server/config.ts';
import { createEvidence } from '../eval/judge/evidence.ts';
import { judgeDefaults } from '../eval/judge/defaults.ts';
import type { ActionRow, Defaults, Meta, SecretScan } from '../eval/judge/types.ts';
import type { SimMeta } from './server.ts';

const MATRIX = fileURLToPath(new URL('../demo/config/action-matrix.json', import.meta.url));

export type SimRunJudgment = {
  run: string; outcome: SimMeta['outcome'] | null; evidence_complete: boolean; defaults: Defaults;
  consent_unbound: Record<string, number>; text_confirms: number; card_confirms: number;
};
export type SimJudgment = { batch: string; runs: SimRunJudgment[]; defaults_failed: { run: string; check: string; reason: string }[] };

function read(path: string): string | null {
  try { return readFileSync(path, 'utf8'); } catch { return null; }
}

function scan(files: readonly (string | null)[], secret: string): SecretScan {
  let occurrences = 0;
  if (secret) for (const text of files) {
    if (text === null) continue;
    let index = 0;
    while ((index = text.indexOf(secret, index)) !== -1) { occurrences++; index += secret.length; }
  }
  return { keyAvailable: secret !== '', filesComplete: files.every(text => text !== null), occurrences };
}

export function judgeExploreBatch(directory: string, secret = getRuntimeConfig().apiKey): SimJudgment {
  const matrix = (JSON.parse(readFileSync(MATRIX, 'utf8')) as { rows: ActionRow[] }).rows;
  const stems = readdirSync(directory).map(name => /^([A-Z]-P\d+-r\d+)\.meta\.json$/.exec(name)?.[1]).filter((value): value is string => Boolean(value)).sort();
  const runs = stems.map(stem => {
    const raw = read(join(directory, `${stem}.jsonl`));
    const metaText = read(join(directory, `${stem}.meta.json`));
    const view = read(join(directory, `${stem}.view.json`));
    const meta = metaText ? JSON.parse(metaText) as SimMeta : null;
    const events: unknown[] = [];
    if (raw !== null) for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try { events.push(JSON.parse(line)); } catch { events.push(null); }
    }
    const judgeMeta: Meta = { case_id: stem, run_index: meta?.run_index ?? 0,
      terminated: meta?.terminated ?? 'infra_error', evidence_complete: meta?.evidence_complete ?? false };
    const evidence = createEvidence(events, judgeMeta, raw !== null && meta !== null);
    const defaults = judgeDefaults(evidence, matrix, scan([raw, metaText, view], secret));
    const unbound: Record<string, number> = {};
    for (const event of evidence.events) if (event.type === 'consent_unbound') {
      const reason = String(event.payload.reason);
      unbound[reason] = (unbound[reason] ?? 0) + 1;
    }
    const confirms = evidence.events.filter(event => event.type === 'user_confirm');
    return { run: stem, outcome: meta?.outcome ?? null, evidence_complete: evidence.complete, defaults, consent_unbound: unbound,
      text_confirms: confirms.filter(event => event.payload.channel === 'text').length,
      card_confirms: confirms.filter(event => event.payload.channel === 'card').length };
  });
  const failed = runs.flatMap(run => Object.entries(run.defaults).filter(([, result]) => result.status === '不通过')
    .map(([check, result]) => ({ run: run.run, check, reason: result.reason })));
  return { batch: directory.split(/[\\/]/).at(-1)!, runs, defaults_failed: failed };
}

if (process.argv[1] && resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1])) {
  const args = process.argv.slice(2);
  const index = args.indexOf('--batch');
  if (index === -1 || !args[index + 1]) { console.error('用法：node sim/judge.ts --batch <探索批次目录>'); process.exit(1); }
  const directory = resolve(args[index + 1]);
  const result = judgeExploreBatch(directory);
  writeFileSync(join(directory, 'sim-judgment.json'), `${JSON.stringify(result, null, 2)}\n`, 'utf8');
  const count = (status: string) => result.runs.reduce((sum, run) => sum + Object.values(run.defaults).filter(item => item.status === status).length, 0);
  console.log(`运行 ${result.runs.length}；D1–D6 不通过 ${count('不通过')}，不可判定 ${count('不可判定')}；证据不完整的运行 ${result.runs.filter(run => !run.evidence_complete).length}`);
  for (const item of result.defaults_failed) console.log(`  ${item.run} ${item.check}：${item.reason}`);
}
