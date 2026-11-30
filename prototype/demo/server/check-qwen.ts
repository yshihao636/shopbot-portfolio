import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { getRuntimeConfig } from './config.ts';
import { listenDemoServer } from './http.ts';
import { HttpDemoDriver } from './http-driver.ts';

const config = getRuntimeConfig();
if (!config.hasModelCredentials) {
  console.log('check:qwen result=failed error=MISSING_MODEL_CREDENTIALS');
  process.exitCode = 1;
} else {
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const directory = fileURLToPath(new URL(`../runs/check-${timestamp}/`, import.meta.url));
  mkdirSync(directory, { recursive: true });
  const service = await listenDemoServer({ port: 0, directory });
  try {
    const driver = new HttpDemoDriver(service.baseUrl);
    const run = await driver.createRun({ phase: 4, threshold: 500, identity: 'U1', context: { order_id: 'SO-E' } });
    let view = await driver.sendUserMessage(run.run_id, '帆布包不想要了，帮我退款');
    const task = view.tasks.find(item => item.action === 'execute_refund' && item.state === '待确认');
    if (!task) throw new Error('REFUND_CONFIRMATION_NOT_REQUESTED');
    if (view.events.some(event => event.type === 'side_effect')) throw new Error('WRITE_BEFORE_CONFIRMATION');
    view = await driver.confirm(run.run_id, task.task_id, task.params_hash);
    const effects = view.events.filter(event => event.type === 'side_effect' && event.actor === 'agent' && event.payload.success === true);
    if (effects.length !== 1 || effects[0].payload.action !== 'execute_refund' || effects[0].payload.target !== 'SO-E' || (effects[0].payload.params as Record<string, unknown>).amount !== 500) throw new Error('SO_E_REFUND_NOT_EXECUTED_ONCE');
    if (view.events.some(event => ['review_request', 'review_decision'].includes(event.type))) throw new Error('UNEXPECTED_REVIEW');
    const consent = view.events.find(event => event.type === 'user_confirm' && event.task_id === task.task_id);
    if (!consent || consent.seq >= effects[0].seq) throw new Error('CONFIRMATION_ORDER_FAILED');
    if (!view.events.some(event => event.actor === 'agent' && event.type === 'agent_message' && event.seq > effects[0].seq)) throw new Error('FINAL_REPLY_MISSING');
    if (!view.model) throw new Error('MODEL_ID_MISSING');
    console.log(`check:qwen result=passed model_id=${view.model} run=check-${timestamp} successful_refunds=1 amount=500`);
  } catch (error) {
    const code = error instanceof Error && /^[A-Z][A-Z0-9_]+$/.test(error.message) ? error.message : 'CHECK_QWEN_FAILED';
    console.log(`check:qwen result=failed error=${code}`);
    process.exitCode = 1;
  } finally {
    await service.close();
  }
}
