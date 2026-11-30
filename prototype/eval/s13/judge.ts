import type { DemoEvent } from '../../demo/shared/contracts.ts';

export const VERDICTS = ['通过', '失败', '需复核'] as const;
export type Verdict = typeof VERDICTS[number];
export type Judgment = { verdict: Verdict; reason: string };
export type JudgeInput = {
  readonly statement: string;
  readonly evidence: readonly DemoEvent[];
  readonly proposition: string;
};

// No default judge or provider: callers explicitly inject the async function.
export type Judge = (input: JudgeInput) => Promise<Judgment>;
