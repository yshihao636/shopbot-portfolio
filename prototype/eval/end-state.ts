import { readFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { judgeEndState } from './judge/end-state.ts';
import { recomputeEndStates } from './judge/end-state-batch.ts';
import type { JudgeCase } from './judge/types.ts';

try {
  const args = process.argv.slice(2);
  const options = new Map<string, string>();
  for (let index = 0; index < args.length; index += 2) {
    const key = args[index]; const value = args[index + 1];
    if (!['--batch', '--cases-file', '--output', '--case', '--view'].includes(key) || !value || value.startsWith('--') || options.has(key)) throw new Error('INVALID_ARGUMENTS');
    options.set(key, value);
  }
  const docs = fileURLToPath(new URL('../../docs/eval/', import.meta.url));
  const casesPath = resolve(options.get('--cases-file') ?? join(docs, 'cases-v2.json'));
  if (options.has('--view')) {
    if (options.has('--batch') || options.has('--output') || !options.has('--case')) throw new Error('INVALID_ARGUMENTS');
    const cases = JSON.parse(readFileSync(casesPath, 'utf8')).cases as JudgeCase[];
    const item = cases.find(item => item.id === options.get('--case'));
    if (!item?.end_state) throw new Error('UNKNOWN_END_STATE_CASE');
    const result = judgeEndState(item.end_state, JSON.parse(readFileSync(options.get('--view')!, 'utf8')));
    console.log(JSON.stringify({ case_id: item.id, end_state: result }, null, 2));
  } else {
    const batch = options.get('--batch');
    if (!batch || !/^round1-\d{4}-\d{2}-\d{2}T[\d-]+Z$/.test(batch) || options.has('--case')) throw new Error('INVALID_ARGUMENTS');
    const source = join(docs, 'runs', batch);
    const destination = resolve(options.get('--output') ?? `${source}-endstate-${new Date().toISOString().slice(0, 10)}`);
    const result = recomputeEndStates(source, casesPath, destination);
    console.log(JSON.stringify({ directory: basename(destination), ...result.metrics }));
  }
} catch (error) {
  console.error(error instanceof Error && /^[A-Z][A-Z0-9_]*$/.test(error.message) ? error.message : 'END_STATE_FAILED');
  process.exitCode = 1;
}
