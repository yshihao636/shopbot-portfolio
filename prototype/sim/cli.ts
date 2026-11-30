// 回合工具的命令行入口。演员通过演员目录里的 ./sim（或 .\sim.cmd）包装命令调用，包装命令已带上 --url、--actor、--persona、--run。
// 用法：node sim/cli.ts --url <控制地址> --actor <A> --persona <P1> --run <n> <命令> [参数] [--note "<说明>"]
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const HELP = [
  '可用命令：',
  '  ./sim start                                   开始对话（会显示你扮演的顾客设定；只能开始一次）',
  '  ./sim say "<你要说的话>" --note "<为什么这样回>"  以顾客身份发一句话',
  '  ./sim click <卡片> --note "<为什么>"            点界面上某张确认卡片的“确认”',
  '  ./sim cancel <卡片> --note "<为什么>"           点界面上某张确认卡片的“取消”',
  '  ./sim end --note "<为什么结束>"                 结束这次对话',
  '  ./sim help                                    显示本说明',
  '每条命令（help、start 除外）都必须带 --note，说明你为什么这样做；note 不会发给客服。',
  'PowerShell 或 cmd 里把 ./sim 换成 .\\sim.cmd。',
].join('\n');

const MESSAGES: Record<string, string> = {
  NOTE_REQUIRED: '缺少 --note。请说明你为什么这样做，再发一次。',
  NO_OPEN_SESSION: '现在没有进行中的对话。请先运行 ./sim start。',
  SESSION_BUSY: '上一步还在处理，请等它返回后再发。',
  RUN_ALREADY_USED: '这次对话已经开始过，不能再开始。你的任务已经完成，回报完成即可。',
  INVALID_RUN: '演员目录的包装命令缺少有效的运行序号，请回报这个错误。',
  MESSAGE_REQUIRED: '要说的话不能为空。',
};

export function parse(argv: string[]): { url: string; actor: string; persona: string; run: number; command: string; rest: string[]; note: string | undefined } {
  const options: Record<string, string> = {};
  const positional: string[] = [];
  for (let index = 0; index < argv.length; index++) {
    const value = argv[index];
    if (['--url', '--actor', '--persona', '--run', '--note'].includes(value)) options[value.slice(2)] = argv[++index] ?? '';
    else positional.push(value);
  }
  return { url: options.url ?? '', actor: options.actor ?? '', persona: options.persona ?? '', run: Number(options.run), command: positional[0] ?? 'help', rest: positional.slice(1), note: options.note };
}

export async function run(argv: string[], fetcher: typeof fetch = fetch): Promise<{ code: number; text: string }> {
  const args = parse(argv);
  const post = async (path: string, body: Record<string, unknown>) => {
    const response = await fetcher(`${args.url}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ actor: args.actor, persona: args.persona, run: args.run, ...body }) });
    const value = await response.json() as { text?: string; error?: string; sessions?: unknown };
    if (!response.ok) return { code: 1, text: MESSAGES[value.error ?? ''] ?? `出错：${value.error ?? response.status}${value.sessions ? ` ${JSON.stringify(value.sessions)}` : ''}` };
    return { code: 0, text: value.text ?? '' };
  };
  switch (args.command) {
    case 'help': return { code: 0, text: HELP };
    case 'start': return post('/start', {});
    case 'say': return post('/act', { kind: 'say', text: args.rest.join(' '), note: args.note });
    case 'click': case 'cancel': return post('/act', { kind: args.command, card: args.rest[0] ?? '', note: args.note });
    case 'end': return post('/end', { note: args.note });
    case 'abandon': return post('/abandon', {});
    case 'shutdown': return post('/shutdown', {});
    case 'status': {
      const response = await fetcher(`${args.url}/status`);
      return { code: 0, text: JSON.stringify(await response.json(), null, 2) };
    }
    default: return { code: 1, text: `不认识的命令：${args.command}\n${HELP}` };
  }
}

if (process.argv[1] && resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1])) {
  run(process.argv.slice(2)).then(result => { console.log(result.text); process.exitCode = result.code; },
    error => { console.log(`连接不上回合工具服务：${error instanceof Error ? error.message : error}`); process.exitCode = 1; });
}
