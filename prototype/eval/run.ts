import { normalizeOverrides } from '../demo/server/ablation.ts';
import { runBatch, type BatchOptions } from './runner.ts';

function argumentsToOptions(args: string[]): BatchOptions {
  const values = new Map<string, string>();
  const allowed = ['--no-session-retry', '--kind', '--cases', '--cases-file', '--runs', '--concurrency', '--resume', '--model-profile', '--experiment-card'];
  const flags = new Map([
    ['--disable-r4-f06-prompt', 'r4F06Prompt'], ['--disable-r4-f23-prompt', 'r4F23Prompt'],
    ['--disable-r4-s11-prompt', 'r4S11Prompt'], ['--disable-queue-qualification', 'queueQualification'],
  ]);
  const versions = new Map([['--prompt-version', 'promptVersion'], ['--tool-schema-version', 'toolSchemaVersion'], ['--address-guard', 'addressGuard']]);
  const overrides: Record<string, unknown> = {};
  for (let index = 0; index < args.length;) {
    const key = args[index++];
    if (values.has(key) || !(allowed.includes(key) || flags.has(key) || versions.has(key))) throw new Error('INVALID_ARGUMENTS');
    const value = key === '--no-session-retry' || flags.has(key) ? 'true' : args[index++];
    if (!value || value.startsWith('--')) throw new Error('INVALID_ARGUMENTS');
    values.set(key, value);
    if (flags.has(key)) overrides[flags.get(key)!] = false;
    if (versions.has(key)) overrides[versions.get(key)!] = value;
  }
  const kind = values.get('--kind');
  if (kind !== undefined && kind !== 'pilot' && kind !== 'round1' && kind !== 'round2') throw new Error('INVALID_KIND');
  const number = (key: string) => {
    const value = values.get(key);
    if (value === undefined) return undefined;
    if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) throw new Error('INVALID_ARGUMENTS');
    return Number(value);
  };
  const ids = values.get('--cases');
  return { kind, noSessionRetry: values.has('--no-session-retry'), experimentCard: values.get('--experiment-card'),
    overrides: Object.keys(overrides).length ? normalizeOverrides(overrides) : undefined, modelProfile: values.get('--model-profile'), cases: ids?.split(','), runs: number('--runs'),
    concurrency: number('--concurrency'), resume: values.get('--resume'), casesPath: values.get('--cases-file') };
}

try {
  await runBatch(argumentsToOptions(process.argv.slice(2)));
} catch (error) {
  const code = error instanceof Error && /^[A-Z][A-Z0-9_]*$/.test(error.message) ? error.message : 'EVAL_RUNNER_FAILED';
  console.error(code);
  process.exitCode = 1;
}
