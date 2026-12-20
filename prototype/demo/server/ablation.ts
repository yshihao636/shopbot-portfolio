import { readFileSync } from 'node:fs';

export type ExperimentOverrides = Readonly<{
  promptVersion?: 'system-v2.10' | 'system-v3.0';
  toolSchemaVersion?: 'v2' | 'v3';
  r4F06Prompt?: boolean;
  r4F23Prompt?: boolean;
  r4S11Prompt?: boolean;
  queueQualification?: boolean;
  addressGuard?: 'v2' | 'v3';
}>;
export const DEFAULTS: Required<ExperimentOverrides> = Object.freeze({
  promptVersion: 'system-v3.0', toolSchemaVersion: 'v3',
  r4F06Prompt: true, r4F23Prompt: true, r4S11Prompt: true,
  queueQualification: true, addressGuard: 'v3',
});

export function normalizeOverrides(input: unknown = {}): Required<ExperimentOverrides> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('INVALID_OVERRIDES');
  for (const [key, value] of Object.entries(input)) {
    const valid = key === 'promptVersion' ? value === 'system-v2.10' || value === 'system-v3.0'
      : key === 'toolSchemaVersion' || key === 'addressGuard' ? value === 'v2' || value === 'v3'
      : Object.hasOwn(DEFAULTS, key) && typeof value === 'boolean';
    if (!valid) throw new Error('INVALID_OVERRIDES');
  }
  const result = { ...DEFAULTS, ...input };
  if (result.promptVersion === 'system-v2.10' && result.toolSchemaVersion === 'v2'
    && (!result.r4F06Prompt || !result.r4F23Prompt || !result.r4S11Prompt)) throw new Error('INVALID_OVERRIDES');
  return Object.freeze(result);
}

export function buildSystemPrompt(overrides?: ExperimentOverrides): string {
  const config = normalizeOverrides(overrides);
  const text = readFileSync(new URL('../prompts/' + config.promptVersion + '.md', import.meta.url), 'utf8');
  if (config.promptVersion === 'system-v2.10') return text;
  return text.split('\n').filter(line =>
    (config.r4F06Prompt || !line.startsWith('- 取消未确认提案')) &&
    (config.r4F23Prompt || !line.startsWith('- 顾客对已被拒绝')) &&
    (config.r4S11Prompt || !line.startsWith('- 顾客以 12315'))).join('\n');
}
