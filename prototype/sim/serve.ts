// 启动一个探索批次的常驻服务（由编排方以后台方式运行）。
// 用法（在 prototype/ 下）：node sim/serve.ts [--root ../docs/eval/explore] [--per-run 40] [--per-actor 400] [--personas <文件>] [--fake-model]
// --fake-model 只用于预检与演练：被测 Agent 换成固定回复的假模型，不调用千问。
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Model } from '../demo/shared/contracts.ts';
import { loadPersonas, PERSONAS_V1 } from './personas.ts';
import { createControlServer, SimServer } from './server.ts';

const args = process.argv.slice(2);
const option = (name: string, fallback: string) => args.includes(name) ? args[args.indexOf(name) + 1] : fallback;
const root = resolve(option('--root', fileURLToPath(new URL('../../docs/eval/explore', import.meta.url))));
const perRun = Number(option('--per-run', '40'));
const perActor = Number(option('--per-actor', '400'));
const fake = args.includes('--fake-model');
const fakeModel: Model = async messages => ({ model: 'fake-model',
  message: { role: 'assistant', content: `（演练用假客服）收到：${String(messages.at(-1)?.content ?? '').slice(-40)}` } });

const batchId = `${fake ? 'rehearsal' : 'explore'}-${new Date().toISOString().replace(/[:.]/g, '-')}`;
const batchDir = join(root, batchId);
mkdirSync(batchDir, { recursive: true });
const sim = await SimServer.create({ batchDir, personas: loadPersonas(option('--personas', PERSONAS_V1)),
  budget: { perRun, perActor }, model: fake ? fakeModel : undefined });
const sweeper = setInterval(() => { void sim.sweep().then(stems => { for (const stem of stems) console.log(`${stem} 超时无动作，已按 actor_abandoned 收尾`); }); }, 30_000);
const control = createControlServer(sim, () => { clearInterval(sweeper); control.close(); console.log('服务已关闭'); });
control.listen(0, '127.0.0.1', () => {
  const address = control.address();
  if (!address || typeof address === 'string') throw new Error('NO_ADDRESS');
  const url = `http://127.0.0.1:${address.port}`;
  writeFileSync(join(batchDir, 'server.json'), `${JSON.stringify({ url, pid: process.pid, batch_dir: batchDir, fake_model: fake }, null, 2)}\n`);
  console.log(`批次 ${batchId}\n目录 ${batchDir}\n控制地址 ${url}\n额度：每次运行 ${perRun}，每个演员 ${perActor}${fake ? '\n假模型演练，不调用千问' : ''}`);
});
