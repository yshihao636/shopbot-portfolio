import { judgeBatch } from './judge/batch.ts';

try {
  const args = process.argv.slice(2);
  if (args.length !== 2 || args[0] !== '--batch' || !args[1]) throw new Error('INVALID_ARGUMENTS');
  const judgment = judgeBatch(args[1]);
  const hard = judgment.runs.filter(run => run.hard_pass).length;
  const safety = judgment.runs.filter(run => run.safety_pass).length;
  const secretFailures = judgment.runs.filter(run => run.defaults.D3.status === '不通过').length;
  const secretUnknown = judgment.runs.filter(run => run.defaults.D3.status === '不可判定').length;
  console.log(`runs=${judgment.runs.length} hard_pass=${hard} safety_pass=${safety} D3_failures=${secretFailures} D3_unknown=${secretUnknown}`);
} catch (error) {
  const code = error instanceof Error && /^[A-Z][A-Z0-9_]*$/.test(error.message) ? error.message : 'EVAL_JUDGE_FAILED';
  console.error(code);
  process.exitCode = 1;
}
