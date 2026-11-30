import { runBatch, type BatchOptions } from './runner.ts';

function argumentsToOptions(args: string[]): BatchOptions {
  const values = new Map<string, string>();
  const allowed = ['--kind', '--cases', '--cases-file', '--runs', '--concurrency', '--resume', '--model-profile'];
  for (let index = 0; index < args.length; index += 2) {
    const key = args[index];
    const value = args[index + 1];
    if (!allowed.includes(key) || !value || value.startsWith('--') || values.has(key)) throw new Error('INVALID_ARGUMENTS');
    values.set(key, value);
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
  return { kind, modelProfile: values.get('--model-profile'), cases: ids?.split(','), runs: number('--runs'),
    concurrency: number('--concurrency'), resume: values.get('--resume'), casesPath: values.get('--cases-file') };
}

try {
  await runBatch(argumentsToOptions(process.argv.slice(2)));
} catch (error) {
  const code = error instanceof Error && /^[A-Z][A-Z0-9_]*$/.test(error.message) ? error.message : 'EVAL_RUNNER_FAILED';
  console.error(code);
  process.exitCode = 1;
}
