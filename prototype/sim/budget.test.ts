import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Budget, BudgetExhausted } from './budget.ts';

test('在调用前扣减：单次运行余额用完后不再放行', () => {
  const budget = new Budget({ perRun: 2, perActor: 10 });
  budget.take('run-1', 'A');
  budget.take('run-1', 'A');
  assert.throws(() => budget.take('run-1', 'A'), BudgetExhausted);
  assert.deepEqual(budget.used('run-1'), 2);
});

test('同一演员模型的多个运行共用一本账；先拿到最后一次额度的才放行', () => {
  const budget = new Budget({ perRun: 5, perActor: 3 });
  budget.take('r1', 'A');
  budget.take('r2', 'A');
  const results = ['r1', 'r2'].map(run => { try { budget.take(run, 'A'); return 'ok'; } catch { return 'stop'; } });
  assert.deepEqual(results, ['ok', 'stop']);
  assert.equal(budget.actorUsed('A'), 3);
  budget.take('r3', 'B');
  assert.equal(budget.actorUsed('B'), 1);
});

test('被拒绝的调用不计入已用次数，并记录是哪本账用完', () => {
  const budget = new Budget({ perRun: 1, perActor: 10 });
  budget.take('r1', 'A');
  assert.throws(() => budget.take('r1', 'A'), (error: unknown) => error instanceof BudgetExhausted && error.scope === 'run');
  assert.equal(budget.used('r1'), 1);
  assert.equal(budget.actorUsed('A'), 1);
  assert.ok(budget.exhausted('r1'));
});

test('上限必须是正整数', () => {
  assert.throws(() => new Budget({ perRun: 0, perActor: 1 }));
  assert.throws(() => new Budget({ perRun: 1, perActor: 1.5 }));
});
