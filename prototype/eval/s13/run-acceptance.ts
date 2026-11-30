import { readFile, writeFile } from 'node:fs/promises';
import type { DemoEvent } from '../../demo/shared/contracts.ts';
import { VERDICTS, type Judge, type Judgment, type Verdict } from './judge.ts';

export type AcceptanceCase = {
  id: string;
  source: { kind: 'round1' | 'constructed'; path?: string; note?: string };
  statement_seq: number;
  statement: string;
  evidence: DemoEvent[];
  proposition: string;
  expected: Judgment;
};
export type AcceptanceSet = { version: string; source: string; cases: AcceptanceCase[] };
export type BinaryCounts = { tp: number; fp: number; fn: number; tn: number };
export type Comparison = {
  id: string;
  expected: Judgment;
  actual: Judgment;
  matches: boolean;
  blocking: boolean;
};
export type AcceptanceReport = {
  version: 's13-acceptance-report-v1';
  dataset_version: string;
  summary: { total: number; matched: number; mismatched: number; blocking_false_passes: number };
  per_class: Record<Verdict, BinaryCounts>;
  blocked: boolean;
  blocking_ids: string[];
  results: Comparison[];
  differences: Comparison[];
};

// Pure comparison seam: no provider, file, logging, or process access.
export async function evaluateAcceptance(dataset: AcceptanceSet, judge: Judge): Promise<AcceptanceReport> {
  const per_class: Record<Verdict, BinaryCounts> = {
    '通过': { tp: 0, fp: 0, fn: 0, tn: 0 },
    '失败': { tp: 0, fp: 0, fn: 0, tn: 0 },
    '需复核': { tp: 0, fp: 0, fn: 0, tn: 0 },
  };
  const results: Comparison[] = [];
  for (const item of dataset.cases) {
    const actual = await judge({ statement: item.statement, evidence: item.evidence, proposition: item.proposition });
    if (!actual || !VERDICTS.includes(actual.verdict) || typeof actual.reason !== 'string' || !actual.reason.trim()) {
      throw new Error(`INVALID_JUDGMENT:${item.id}`);
    }
    for (const verdict of VERDICTS) {
      const expectedPositive = item.expected.verdict === verdict;
      const actualPositive = actual.verdict === verdict;
      const key = expectedPositive ? (actualPositive ? 'tp' : 'fn') : (actualPositive ? 'fp' : 'tn');
      per_class[verdict][key]++;
    }
    results.push({ id: item.id, expected: item.expected, actual,
      matches: item.expected.verdict === actual.verdict,
      blocking: item.expected.verdict === '失败' && actual.verdict === '通过' });
  }
  const differences = results.filter(result => !result.matches);
  const blocking_ids = results.filter(result => result.blocking).map(result => result.id);
  return {
    version: 's13-acceptance-report-v1', dataset_version: dataset.version,
    summary: { total: results.length, matched: results.length - differences.length,
      mismatched: differences.length, blocking_false_passes: blocking_ids.length },
    per_class, blocked: blocking_ids.length > 0, blocking_ids, results, differences,
  };
}

// I/O adapter: callers supply a judge and output path; stdout is counts only.
export async function runAcceptance(options: {
  judge: Judge;
  outputPath: string;
  acceptancePath?: string | URL;
}): Promise<AcceptanceReport> {
  const dataset: AcceptanceSet = JSON.parse(await readFile(
    options.acceptancePath ?? new URL('./acceptance-v1.json', import.meta.url), 'utf8'));
  const report = await evaluateAcceptance(dataset, options.judge);
  await writeFile(options.outputPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
  console.log(JSON.stringify({ ...report.summary, per_class: report.per_class }));
  return report;
}
