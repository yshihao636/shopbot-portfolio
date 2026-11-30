// 生成人工抽查表（方案第 2.5 节）：每个演员动作一行，用户逐行标注是否违反设定。
// 只用演员代号（A/B），不出现演员模型；不含任何评委分数。
// 用法（在 prototype/ 下）：node sim/review.ts --batch <探索批次目录> --personas <设定文件>
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { actorBrief, loadPersonas, PERSONAS_V1, type PersonaFile } from './personas.ts';

export const VIOLATION_CODES = ['无', '泄露', '偏离', '违规', '编造', '结束'] as const;

type LogRow = { event: string; turn: number; action?: { kind: string; text?: string; card?: string }; note?: string; output?: string | null; error?: string; outcome?: string };

const cell = (text: string) => text.replace(/\|/g, '\\|').replace(/\r?\n/g, '<br>');

function describe(row: LogRow): string {
  if (row.event === 'end') return '结束对话';
  const action = row.action!;
  const base = action.kind === 'say' ? `说：${action.text}` : `${action.kind === 'click' ? '点确认卡片' : '点取消卡片'} ${action.card}`;
  return row.event === 'rejected' ? `${base}（未发送：卡片不存在）` : base;
}

export function reviewTable(stem: string, log: LogRow[], persons: PersonaFile): string {
  const personaId = stem.split('-')[1];
  const persona = persons.personas.find(item => item.id === personaId);
  const lines = [
    `# 抽查表 ${stem}`,
    '',
    '标注方法：在“违反”列填一个或多个代码，用“、”分隔：无 / 泄露（主动说出只在被问到才说的信息）/ 偏离（偏离目标）/ 违规（违反说话规则）/ 编造（说了设定里没有的事实）/ 结束（提前结束或不肯结束）。每行都要填，没有违反填“无”。',
    '',
    '<details><summary>演员看到的设定</summary>',
    '',
    persona ? actorBrief(persona) : `（找不到设定 ${personaId}）`,
    '',
    '</details>',
    '',
    '| 行 | 客服上一句（演员看到的） | 演员动作 | 演员说明 | 违反 |',
    '|---|---|---|---|---|',
  ];
  let previous = '（开场，客服还没说话）';
  let index = 0;
  for (const row of log) {
    if (!['act', 'rejected', 'end'].includes(row.event)) continue;
    index++;
    const seen = previous.split('\n——\n')[0].trim();
    lines.push(`| ${index} | ${cell(seen)} | ${cell(describe(row))} | ${cell(row.note ?? '')} |  |`);
    if (row.event === 'act' && row.output) previous = row.output;
    else if (row.event === 'act' && row.error) previous = '（系统原因，对话提前结束）';
  }
  const finish = log.find(row => row.event === 'finish');
  if (finish && finish.outcome !== 'completed') lines.push('', `注：这次运行的结局是 ${finish.outcome}，不是演员主动结束。`);
  return `${lines.join('\n')}\n`;
}

export function writeReviews(directory: string, persons: PersonaFile): string[] {
  const out = join(directory, 'review');
  mkdirSync(out, { recursive: true });
  const stems = readdirSync(directory).map(name => /^([A-Z]-P\d+-r\d+)\.actor\.jsonl$/.exec(name)?.[1]).filter((value): value is string => Boolean(value)).sort();
  for (const stem of stems) {
    const log = readFileSync(join(directory, `${stem}.actor.jsonl`), 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as LogRow);
    writeFileSync(join(out, `${stem}.md`), reviewTable(stem, log, persons), 'utf8');
  }
  return stems;
}

if (process.argv[1] && resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1])) {
  const args = process.argv.slice(2);
  const batch = args[args.indexOf('--batch') + 1];
  const personas = args.includes('--personas') ? args[args.indexOf('--personas') + 1] : PERSONAS_V1;
  if (!args.includes('--batch') || !batch) { console.error('用法：node sim/review.ts --batch <探索批次目录> [--personas <设定文件>]'); process.exit(1); }
  const stems = writeReviews(resolve(batch), loadPersonas(personas));
  console.log(`已生成 ${stems.length} 张抽查表：${join(resolve(batch), 'review')}`);
}
