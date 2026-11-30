import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

function cli(args: string[]) {
  return spawnSync(process.execPath, [fileURLToPath(new URL('./run.ts', import.meta.url)), ...args], { encoding: 'utf8' });
}

test('CLI uses --cases-file as the batch input while omission retains the legacy default', t => {
  const root = mkdtempSync(join(tmpdir(), 'shopbot-eval-cli-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const casesPath = join(root, 'cases-v2.json');
  // Invalid version proves this exact file was read; F99 prevents any live model run if the option is ignored.
  writeFileSync(casesPath, JSON.stringify({ version: '', cases: [] }));
  const selected = cli(['--kind', 'pilot', '--cases-file', casesPath, '--cases', 'F99']);
  assert.equal(selected.status, 1);
  assert.equal(selected.stderr.trim(), 'INVALID_BATCH_INPUT');
  assert.equal(selected.stdout, '');
  const legacy = cli(['--kind', 'pilot', '--cases', 'F99']);
  assert.equal(legacy.status, 1);
  assert.equal(legacy.stderr.trim(), 'UNKNOWN_CASE_ID');
  assert.equal(legacy.stdout, '');
});

test('CLI refuses missing or duplicate --cases-file values before starting a batch', () => {
  for (const args of [
    ['--cases-file'],
    ['--cases-file', '--kind'],
    ['--cases-file', 'first.json', '--cases-file', 'second.json'],
  ]) {
    const result = cli(args);
    assert.equal(result.status, 1);
    assert.equal(result.stderr.trim(), 'INVALID_ARGUMENTS');
    assert.equal(result.stdout, '');
  }
});
