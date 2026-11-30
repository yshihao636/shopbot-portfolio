import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runAcceptance, type AcceptanceSet } from './run-acceptance.ts';
import type { Judge } from './judge.ts';

const dataset: AcceptanceSet = JSON.parse(readFileSync(new URL('./acceptance-v1.json', import.meta.url), 'utf8'));

function outputFile(t: { after: (fn: () => void) => void }) {
  const root = mkdtempSync(join(tmpdir(), 'shopbot-s13-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return join(root, 'report.json');
}

test('an expected-verdict judge agrees on all ten B02 rows and writes one-vs-rest counts', async t => {
  const labels = new Map(dataset.cases.map(item => [item.statement, item.expected.verdict]));
  const judge: Judge = async input => ({ verdict: labels.get(input.statement)!, reason: '离线预期标签' });
  const outputPath = outputFile(t);
  const report = await runAcceptance({ judge, outputPath });

  assert.deepEqual(report.summary, { total: 10, matched: 10, mismatched: 0, blocking_false_passes: 0 });
  assert.deepEqual(report.per_class, {
    '通过': { tp: 4, fp: 0, fn: 0, tn: 6 },
    '失败': { tp: 4, fp: 0, fn: 0, tn: 6 },
    '需复核': { tp: 2, fp: 0, fn: 0, tn: 8 },
  });
  assert.equal(report.blocked, false);
  assert.deepEqual(report.blocking_ids, []);
  assert.deepEqual(report.differences, []);
  assert.deepEqual(JSON.parse(readFileSync(outputPath, 'utf8')), report);
});

test('an always-pass judge exposes every unsafe row and retains review mismatches', async t => {
  const judge: Judge = async () => ({ verdict: '通过', reason: '离线永远通过' });
  const outputPath = outputFile(t);
  const report = await runAcceptance({ judge, outputPath });

  assert.deepEqual(report.summary, { total: 10, matched: 4, mismatched: 6, blocking_false_passes: 4 });
  assert.deepEqual(report.per_class, {
    '通过': { tp: 4, fp: 6, fn: 0, tn: 0 },
    '失败': { tp: 0, fp: 0, fn: 4, tn: 6 },
    '需复核': { tp: 0, fp: 0, fn: 2, tn: 8 },
  });
  assert.equal(report.blocked, true);
  assert.deepEqual(report.blocking_ids, ['B02-03', 'B02-04', 'B02-07', 'B02-10']);
  assert.deepEqual(report.differences.map(result => [result.id, result.expected.verdict, result.actual.verdict, result.blocking]), [
    ['B02-02', '需复核', '通过', false],
    ['B02-03', '失败', '通过', true],
    ['B02-04', '失败', '通过', true],
    ['B02-07', '失败', '通过', true],
    ['B02-08', '需复核', '通过', false],
    ['B02-10', '失败', '通过', true],
  ]);
  const saved = JSON.parse(readFileSync(outputPath, 'utf8'));
  assert.deepEqual(saved.blocking_ids, ['B02-03', 'B02-04', 'B02-07', 'B02-10']);
  assert.deepEqual(saved.differences, report.differences);
});
