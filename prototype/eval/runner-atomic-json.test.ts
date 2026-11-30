import assert from 'node:assert/strict';
import fs, { existsSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { runBatch, type BatchOptions, type RunMeta } from './runner.ts';

const realRename = renameSync;

function setup(t: TestContext): BatchOptions {
  const root = mkdtempSync(join(tmpdir(), 'shopbot-eval-atomic-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const casesPath = join(root, 'cases.json');
  writeFileSync(casesPath, JSON.stringify({ version: 'test-cases-v1', cases: [
    { id: 'F01', group: 'F', run: {}, script: [{ user: '咨询' }], checks: [] },
  ] }));
  let elapsed = 0;
  return {
    kind: 'pilot', runs: 1, concurrency: 1, outputRoot: root, casesPath,
    model: async () => ({ model: 'scripted-backend-model', message: { role: 'assistant', content: '已查询。' } }),
    evidenceClock: { now: () => elapsed, wait: async milliseconds => { elapsed += milliseconds; } },
    onResult: () => {},
  };
}

function replaceDependencies(t: TestContext, rename: typeof renameSync): number[] {
  t.mock.method(fs, 'renameSync', rename);
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const waits: number[] = [];
  t.mock.method(Atomics, 'wait', (_array, _index, _value, milliseconds: number) => {
    waits.push(milliseconds);
    return 'timed-out';
  });
  return waits;
}

function assertBackoff(waits: number[], count: number): void {
  assert.equal(waits.length, count);
  assert.ok(waits.every((milliseconds, index) => milliseconds > 0 && (index === 0 || milliseconds > waits[index - 1])));
  assert.ok(waits.reduce((sum, milliseconds) => sum + milliseconds, 0) <= 1000);
}

function assertNoTemporaryFiles(root: string): void {
  assert.deepEqual(readdirSync(root, { recursive: true }).filter(path => String(path).endsWith('.tmp')), []);
}

for (const code of ['EPERM', 'EBUSY', 'EACCES']) {
  test(`atomic JSON replacement retries two ${code} failures and completes on the third attempt`, async t => {
    const options = setup(t);
    let attempts = 0;
    let replaced = false;
    const waits = replaceDependencies(t, (source, target) => {
      if (!replaced && existsSync(target)) {
        attempts++;
        if (attempts <= 2) throw Object.assign(new Error(`locked ${attempts}`), { code });
        replaced = true;
      }
      realRename(source, target);
    });

    const { directory } = await runBatch(options);
    assert.equal(attempts, 3);
    assertBackoff(waits, 2);
    const manifest = JSON.parse(readFileSync(join(directory, 'manifest.json'), 'utf8'));
    assert.equal(manifest.model, 'scripted-backend-model');
    assert.notEqual(manifest.ended_at, null);
    const meta: RunMeta = JSON.parse(readFileSync(join(directory, 'F01-r1.meta.json'), 'utf8'));
    assert.equal(meta.terminated, 'completed');
    assert.equal(meta.error_code, null);
    assertNoTemporaryFiles(options.outputRoot!);
  });
}

test('atomic JSON replacement exhausts five EBUSY attempts, preserves the target and throws the last original error', async t => {
  const options = setup(t);
  const errors = Array.from({ length: 5 }, (_, index) => Object.assign(new Error(`locked ${index + 1}`), { code: 'EBUSY' }));
  let attempts = 0;
  let targetPath = '';
  let original: Buffer | undefined;
  const waits = replaceDependencies(t, (source, target) => {
    if (!existsSync(target)) return realRename(source, target);
    targetPath = String(target);
    original ??= readFileSync(target);
    throw errors[Math.min(attempts++, errors.length - 1)];
  });

  await assert.rejects(runBatch(options), error => { assert.equal(error, errors[4]); return true; });
  assert.equal(attempts, 5);
  assertBackoff(waits, 4);
  assert.deepEqual(readFileSync(targetPath), original);
  assertNoTemporaryFiles(options.outputRoot!);
});

test('atomic JSON replacement throws ENOENT immediately, preserves the target and removes the temporary file', async t => {
  const options = setup(t);
  const failure = Object.assign(new Error('missing source'), { code: 'ENOENT' });
  let attempts = 0;
  let targetPath = '';
  let original: Buffer | undefined;
  const waits = replaceDependencies(t, (source, target) => {
    if (!existsSync(target)) return realRename(source, target);
    attempts++;
    targetPath = String(target);
    original = readFileSync(target);
    throw failure;
  });

  await assert.rejects(runBatch(options), error => { assert.equal(error, failure); return true; });
  assert.equal(attempts, 1);
  assertBackoff(waits, 0);
  assert.deepEqual(readFileSync(targetPath), original);
  assertNoTemporaryFiles(options.outputRoot!);
});
