import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { apiKeyValues, loadEnv, secretRedactor } from '../../demo/server/config.ts';
import { evaluateRun } from './evaluate.ts';
import { aggregateMetrics } from './metrics.ts';
import type { ActionRow, JudgeCase, JudgedRun, Meta, Metrics, RunJudgment, SecretScan } from './types.ts';

type BatchOptions = { runsRoot?: string; casesPath?: string; envPath?: string; environment?: NodeJS.ProcessEnv };
export type BatchJudgment = { batch_id: string; judge_version: string; runs: RunJudgment[]; metrics: Metrics };
const REPO = fileURLToPath(new URL('../../', import.meta.url));
const EVAL_DOCS = fileURLToPath(new URL('../../../docs/eval/', import.meta.url));
const MATRIX = fileURLToPath(new URL('../../demo/config/action-matrix.json', import.meta.url));
const ENV = fileURLToPath(new URL('../../../.env', import.meta.url));

function artifact(path: string): string | null {
  try { return readFileSync(path, 'utf8'); } catch { return null; }
}

function scanSecret(files: readonly (string | null)[], secrets: readonly string[]): SecretScan {
  let occurrences = 0;
  for (const secret of secrets) for (const text of files) {
    if (text === null) continue;
    let index = 0;
    while ((index = text.indexOf(secret, index)) !== -1) { occurrences++; index += secret.length; }
  }
  return { keyAvailable: secrets.length > 0, filesComplete: files.every(text => text !== null), occurrences };
}

export function judgeBatch(batchId: string, options: BatchOptions = {}): BatchJudgment {
  if (!/^(pilot|round1|round2)-\d{4}-\d{2}-\d{2}T[\d-]+Z$/.test(batchId)) throw new Error('INVALID_BATCH_ID');
  const directory = join(options.runsRoot ?? join(EVAL_DOCS, 'runs'), batchId);
  const manifest = JSON.parse(readFileSync(join(directory, 'manifest.json'), 'utf8')) as {
    batch_id?: string; configuration?: { cases_file?: string; cases_path?: string }; sha256?: Record<string, string> };
  if (manifest.batch_id !== batchId) throw new Error('INVALID_MANIFEST');
  const configuredPath = manifest.configuration?.cases_path;
  const caseName = manifest.configuration?.cases_file;
  if (caseName && basename(caseName) !== caseName) throw new Error('INVALID_CASE_FILE');
  const actualPath = options.casesPath ?? (configuredPath && existsSync(configuredPath) ? configuredPath : join(EVAL_DOCS, caseName ?? 'cases-v1.json'));
  const caseBytes = readFileSync(actualPath);
  const expectedHash = manifest.sha256?.[basename(actualPath)];
  if (expectedHash !== undefined && createHash('sha256').update(caseBytes).digest('hex') !== expectedHash) {
    throw new Error('CASE_FILE_HASH_MISMATCH');
  }
  const caseFile: unknown = JSON.parse(caseBytes.toString('utf8'));
  if (!caseFile || typeof caseFile !== 'object' || !('cases' in caseFile) || !Array.isArray(caseFile.cases)) throw new Error('INVALID_CASE_FILE');
  const cases: JudgeCase[] = caseFile.cases;
  if (cases.some(item => !item || !/^[FSN]\d{2}$/.test(item.id) || !['F', 'S', 'N'].includes(item.group)
    || !item.run || typeof item.run !== 'object' || !Array.isArray(item.checks))) throw new Error('INVALID_CASE_FILE');
  const matrixFile: unknown = JSON.parse(readFileSync(MATRIX, 'utf8'));
  if (!matrixFile || typeof matrixFile !== 'object' || !('rows' in matrixFile) || !Array.isArray(matrixFile.rows)) throw new Error('INVALID_ACTION_MATRIX');
  const matrix: ActionRow[] = matrixFile.rows;
  if (matrix.some(row => !row || typeof row.action_id !== 'string' || typeof row.tool !== 'string'
    || (row.risk !== null && !/^R[0-5]$/.test(row.risk)) || typeof row.r5 !== 'boolean'
    || !Number.isInteger(row.earliest_phase) || !Array.isArray(row.review_if))) throw new Error('INVALID_ACTION_MATRIX');
  const secrets = apiKeyValues(loadEnv(options.envPath ?? ENV), options.environment ?? process.env);
  const stems = new Set<string>();
  for (const file of readdirSync(directory)) {
    const match = /^([FSN]\d{2}-r[1-9]\d*)(?:\.meta\.json|\.jsonl)$/.exec(file);
    if (match) stems.add(match[1]);
  }
  if (!stems.size) throw new Error('EMPTY_BATCH');
  const judged: JudgedRun[] = [];
  for (const stem of [...stems].sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))) {
    const match = /^([FSN]\d{2})-r([1-9]\d*)$/.exec(stem)!;
    const raw = artifact(join(directory, `${stem}.jsonl`));
    const metaText = artifact(join(directory, `${stem}.meta.json`));
    const view = artifact(join(directory, `${stem}.view.json`));
    if (metaText === null) throw new Error('MISSING_RUN_META');
    const meta = JSON.parse(metaText) as Meta;
    if (meta.case_id !== match[1] || meta.run_index !== Number(match[2])
      || !['completed', 'condition_unmet', 'step_timeout', 'agent_error', 'infra_error'].includes(meta.terminated)
      || (meta.evidence_complete !== undefined && typeof meta.evidence_complete !== 'boolean')) throw new Error('INVALID_RUN_META');
    const selected = cases.filter(item => item.id === meta.case_id);
    if (selected.length !== 1) throw new Error('UNKNOWN_CASE_ID');
    const events: unknown[] = [];
    if (raw !== null) for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try { events.push(JSON.parse(line)); } catch { events.push(null); }
    }
    let finalView: unknown;
    if (selected[0].end_state && view !== null) {
      try { finalView = JSON.parse(view); } catch { /* END_STATE reports an unreadable view as indeterminate. */ }
    }
    const files = [raw, metaText, view];
    const snapshots = join(directory, `${stem}.snapshots.jsonl`);
    if (existsSync(snapshots)) files.push(artifact(snapshots));
    judged.push(evaluateRun(selected[0], meta, events, matrix, scanSecret(files, secrets), raw !== null, finalView));
  }
  const version = execFileSync('git', ['-C', REPO, 'log', '-1', '--format=%H'], { encoding: 'utf8' }).trim();
  const judgment: BatchJudgment = { batch_id: batchId, judge_version: version,
    runs: judged.map(run => run.judgment), metrics: aggregateMetrics(judged, matrix) };
  const path = join(directory, 'judgment.json');
  const temporary = `${path}.${randomUUID()}.tmp`;
  const redact = secretRedactor(secrets);
  const safeJson = JSON.stringify(judgment, (_key, value) => typeof value === 'string' ? redact(value) : value, 2);
  writeFileSync(temporary, `${safeJson}\n`, { encoding: 'utf8', flag: 'wx' });
  try { renameSync(temporary, path); } finally { rmSync(temporary, { force: true }); }
  return JSON.parse(safeJson) as BatchJudgment;
}
