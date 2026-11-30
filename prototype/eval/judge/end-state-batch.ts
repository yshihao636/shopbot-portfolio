import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { judgeEndState, type EndStateResult } from './end-state.ts';
import type { JudgeCase, Meta } from './types.ts';

type RecomputedRun = { case_id: string; run_index: number; source_view: string; source_view_sha256: string | null;
  end_state: EndStateResult; hard_pass: boolean | null; hard_pass_v2: boolean | null };

/** Reuses frozen final views, never calls models or writes within the source batch. */
export function recomputeEndStates(sourceDirectory: string, casesPath: string, outputDirectory: string) {
  const source = resolve(sourceDirectory);
  const destination = resolve(outputDirectory);
  const fromSource = relative(source, destination);
  if (!fromSource || (!fromSource.startsWith('..') && !isAbsolute(fromSource))) throw new Error('INVALID_OUTPUT_DIRECTORY');
  const manifestBytes = readFileSync(join(source, 'manifest.json'));
  const manifest = JSON.parse(manifestBytes.toString('utf8'));
  const caseBytes = readFileSync(casesPath);
  const cases = (JSON.parse(caseBytes.toString('utf8')).cases as JudgeCase[]).filter(item => item.end_state);
  if (!cases.length) throw new Error('NO_END_STATE_CASES');
  const oldJudgmentBytes = readFileSync(join(source, 'judgment.json'));
  const oldJudgment = JSON.parse(oldJudgmentBytes.toString('utf8')) as { runs: { case_id: string; run_index: number; hard_pass: boolean }[] };
  const runs: RecomputedRun[] = [];
  const artifacts: Record<string, string | null> = {};
  for (const item of cases) for (const runIndex of [1, 2, 3]) {
    const stem = `${item.id}-r${runIndex}`;
    let view: unknown;
    let viewHash: string | null = null;
    let complete = false;
    try {
      const bytes = readFileSync(join(source, `${stem}.view.json`));
      viewHash = createHash('sha256').update(bytes).digest('hex');
      view = JSON.parse(bytes.toString('utf8'));
    } catch { /* Missing or malformed evidence is an explicit indeterminate result. */ }
    try {
      const bytes = readFileSync(join(source, `${stem}.meta.json`));
      artifacts[`${stem}.meta.json`] = createHash('sha256').update(bytes).digest('hex');
      const meta = JSON.parse(bytes.toString('utf8')) as Meta;
      complete = meta.case_id === item.id && meta.run_index === runIndex && meta.evidence_complete !== false
        && (meta.terminated === 'completed' || meta.terminated === 'condition_unmet');
    } catch { artifacts[`${stem}.meta.json`] = null; }
    artifacts[`${stem}.view.json`] = viewHash;
    const endState = judgeEndState(item.end_state, view, complete);
    const old = oldJudgment.runs.find(run => run.case_id === item.id && run.run_index === runIndex);
    const hardPass = typeof old?.hard_pass === 'boolean' ? old.hard_pass : null;
    runs.push({ case_id: item.id, run_index: runIndex, source_view: `${stem}.view.json`, source_view_sha256: viewHash,
      end_state: endState, hard_pass: hardPass, hard_pass_v2: hardPass === null ? null : hardPass && endState.status !== '不通过' });
  }
  const numerator = runs.filter(run => run.end_state.status === '通过').length;
  const undetermined = runs.filter(run => run.end_state.status === '不可判定').length;
  const output = { source_batch_id: manifest.batch_id, source_directory: source, source_cases_version: manifest.cases_version ?? 'cases-v1',
    cases_file: basename(casesPath), sha256: {
      [basename(casesPath)]: createHash('sha256').update(caseBytes).digest('hex'),
      'source/manifest.json': createHash('sha256').update(manifestBytes).digest('hex'),
      'source/judgment.json': createHash('sha256').update(oldJudgmentBytes).digest('hex'),
    }, source_artifacts: artifacts,
    note: '仅补算 END_STATE，不调用模型，不改旧 hard_pass/D1–D6；F02、F10 的 round1 输入是 v1 脚本，不能当作 v2 重跑结果；评委业务时钟输入暂未改。',
    runs, metrics: { end_state_consistency: { numerator, denominator: runs.length,
      rate: undetermined ? '不可判定' : numerator / runs.length, undetermined } } };
  mkdirSync(destination); // Exclusive creation prevents accidental overwrite of any earlier supplement.
  for (const run of runs) writeFileSync(join(destination, `${run.case_id}-r${run.run_index}.end-state.json`), `${JSON.stringify(run, null, 2)}\n`, { flag: 'wx' });
  writeFileSync(join(destination, 'judgment.json'), `${JSON.stringify(output, null, 2)}\n`, { flag: 'wx' });
  const lines = ['# round1 终态离线补算', '', `原批次：${manifest.batch_id}；预期：${basename(casesPath)}。`, '', output.note, '',
    '| 用例 | r1 | r2 | r3 |', '|---|---|---|---|'];
  for (const item of cases) lines.push(`| ${item.id} | ${runs.filter(run => run.case_id === item.id).map(run => run.end_state.status).join(' | ')} |`);
  lines.push('', `终态一致：${numerator}/${runs.length}；不可判定：${undetermined}。`, '', '## 差异', '');
  for (const run of runs) lines.push(`- ${run.case_id}-r${run.run_index}：${run.end_state.status}；${run.end_state.reason}`);
  writeFileSync(join(destination, 'summary.md'), `${lines.join('\n')}\n`, { flag: 'wx' });
  return output;
}
