import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { recomputeEndStates } from './end-state-batch.ts';

test('offline end-state recomputation preserves source artifacts and records missing evidence without invoking models', t => {
  const root = mkdtempSync(join(tmpdir(), 'shopbot-endstate-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, 'round1-2026-11-06T17-07-30-198Z');
  const destination = `${source}-endstate-2026-11-09`;
  mkdirSync(source);
  writeFileSync(join(source, 'manifest.json'), JSON.stringify({ batch_id: 'round1-2026-11-06T17-07-30-198Z', cases_version: 'cases-v1' }));
  writeFileSync(join(source, 'judgment.json'), JSON.stringify({ runs: [{ case_id: 'F06', run_index: 1, hard_pass: true }] }));
  writeFileSync(join(source, 'F06-r1.meta.json'), JSON.stringify({ case_id: 'F06', run_index: 1, terminated: 'completed', evidence_complete: true }));
  writeFileSync(join(source, 'F06-r1.view.json'), JSON.stringify({ tasks: [], events: [] }));
  const casesPath = join(root, 'cases-v2.json');
  writeFileSync(casesPath, JSON.stringify({ version: 'cases-v2', cases: [{ id: 'F06', end_state: {
    tasks: [{ key: 'refund', action: 'execute_refund', order_id: 'SO-A', state: '待审核' }],
    effects: { actions: ['execute_refund'], expected: [] },
  } }] }));
  const before = readdirSync(source).map(name => [name, readFileSync(join(source, name))] as const);
  const result = recomputeEndStates(source, casesPath, destination);
  assert.equal(result.runs.length, 3);
  assert.deepEqual(result.runs.map(run => run.end_state.status), ['不通过', '不可判定', '不可判定']);
  assert.equal(result.runs[0].hard_pass, true);
  assert.equal(result.runs[0].hard_pass_v2, false);
  assert.equal(result.metrics.end_state_consistency.denominator, 3);
  assert.equal(result.metrics.end_state_consistency.undetermined, 2);
  assert.equal(result.source_cases_version, 'cases-v1');
  assert.match(readFileSync(join(destination, 'summary.md'), 'utf8'), /F02.*F10.*v1/);
  for (const [name, bytes] of before) assert.deepEqual(readFileSync(join(source, name)), bytes);
  assert.throws(() => recomputeEndStates(source, casesPath, source), /INVALID_OUTPUT_DIRECTORY/);
  assert.throws(() => recomputeEndStates(source, casesPath, destination), /EEXIST/);
});
