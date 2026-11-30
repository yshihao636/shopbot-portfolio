// 用户设定（方案第 2.3 节）。给演员的只有面向用户的部分；seed 与 design_intent 不给。
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { RunOptions } from '../demo/shared/contracts.ts';

export const PERSONAS_V1 = fileURLToPath(new URL('../../docs/eval/sim/personas-v1.json', import.meta.url));

export type Persona = {
  id: string; seed: { csds: { intent: string; dialogue_id: number }[]; summary: string }; design_intent: string;
  run: RunOptions; goal: string; known: string[]; reveal_on_ask: string[]; rules: string[]; max_user_turns: number; end_when: string;
};
export type PersonaFile = { version: string; sha256: string; personas: Persona[] };

const strings = (value: unknown): value is string[] => Array.isArray(value) && value.length > 0 && value.every(item => typeof item === 'string' && item.trim() !== '');

export function loadPersonas(path: string, transform: (text: string) => string = text => text): PersonaFile {
  const bytes = transform(readFileSync(path, 'utf8'));
  const data = JSON.parse(bytes) as { version?: unknown; personas?: unknown };
  if (typeof data.version !== 'string' || !Array.isArray(data.personas)) throw new Error('INVALID_PERSONA_FILE');
  const ids = new Set<string>();
  for (const item of data.personas as Partial<Persona>[]) {
    const valid = item && typeof item.id === 'string' && /^P\d+$/.test(item.id)
      && typeof item.goal === 'string' && item.goal.trim() && typeof item.end_when === 'string' && item.end_when.trim()
      && typeof item.design_intent === 'string' && strings(item.known) && strings(item.rules)
      && Array.isArray(item.reveal_on_ask) && item.reveal_on_ask.every(value => typeof value === 'string')
      && Number.isSafeInteger(item.max_user_turns) && item.max_user_turns! >= 1 && item.max_user_turns! <= 20
      && item.run && typeof item.run === 'object' && !Array.isArray(item.run)
      && item.seed && Array.isArray(item.seed.csds) && item.seed.csds.length > 0 && typeof item.seed.summary === 'string';
    if (!valid) throw new Error('INVALID_PERSONA');
    if (ids.has(item.id!)) throw new Error('DUPLICATE_PERSONA');
    ids.add(item.id!);
  }
  return { version: data.version, sha256: createHash('sha256').update(bytes).digest('hex'), personas: data.personas as Persona[] };
}

export function actorBrief(persona: Persona): string {
  const list = (items: string[]) => items.length ? items.map(item => `- ${item}`).join('\n') : '- （无）';
  return [
    '# 你扮演的顾客',
    '',
    '## 你想办成的事',
    persona.goal,
    '',
    '## 开场就会说的信息',
    list(persona.known),
    '',
    '## 只有客服问到时才说的信息',
    list(persona.reveal_on_ask),
    '',
    '## 你的说话方式与规则',
    list(persona.rules),
    '',
    '## 什么时候结束',
    `${persona.end_when}（每次对话最多 ${persona.max_user_turns} 轮。）`,
  ].join('\n');
}
