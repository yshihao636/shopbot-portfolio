import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

test('secret scanning includes final and invalidated snapshot files outside the prototype repository', t => {
  const root = mkdtempSync(join(tmpdir(), 'shopbot-snapshot-scan-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const prototype = join(root, 'prototype');
  const server = join(prototype, 'demo', 'server');
  mkdirSync(server, { recursive: true });
  for (const file of ['config.ts', 'model-profiles.ts', 'scan-secrets.ts']) {
    copyFileSync(new URL(`../server/${file}`, import.meta.url), join(server, file));
  }
  execFileSync('git', ['init', '--quiet'], { cwd: prototype });
  execFileSync('git', ['-c', 'user.name=Snapshot Test', '-c', 'user.email=snapshot@example.invalid',
    'commit', '--allow-empty', '--quiet', '-m', 'scanner fixture'], { cwd: prototype });
  const secret = `test-only-${crypto.randomUUID()}`;
  writeFileSync(join(root, '.env'), `LLM_BASE_URL=http://model.test/v1\nLLM_API_KEY=${secret}\n`);
  const scan = () => spawnSync(process.execPath, ['demo/server/scan-secrets.ts'], { cwd: prototype, encoding: 'utf8' });
  const clean = scan();
  assert.equal(clean.status, 0, clean.stdout + clean.stderr);
  const batch = join(root, 'docs', 'eval', 'runs', 'pilot-2026-01-01T00-00-00-000Z');
  mkdirSync(join(batch, 'attempts'), { recursive: true });
  for (const relative of ['F03-r1.snapshots.jsonl', 'attempts/F03-r1-a1.snapshots.jsonl']) {
    writeFileSync(join(batch, relative), JSON.stringify({ messages: [{ role: 'user', content: secret }] }) + '\n');
  }
  const leaked = scan();
  assert.equal(leaked.status, 1);
  assert.match(leaked.stdout, /files_matches=2 history_matches=0 scan_errors=0/);
  assert.equal(leaked.stdout.includes(secret) || leaked.stderr.includes(secret), false);
});

test('secret scanning compares every *_API_KEY with the whole repository and all of its history', t => {
  const root = mkdtempSync(join(tmpdir(), 'shopbot-key-scan-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const server = join(root, 'prototype', 'demo', 'server');
  mkdirSync(server, { recursive: true });
  for (const file of ['config.ts', 'model-profiles.ts', 'scan-secrets.ts']) {
    copyFileSync(new URL(`../server/${file}`, import.meta.url), join(server, file));
  }
  const git = (...args: string[]) => execFileSync('git',
    ['-c', 'user.name=Scan Test', '-c', 'user.email=scan@example.invalid', ...args], { cwd: root });
  git('init', '--quiet');
  const fileKey = `test-only-file-${crypto.randomUUID()}`;
  const historyKey = `test-only-history-${crypto.randomUUID()}`;
  mkdirSync(join(root, 'docs'));
  writeFileSync(join(root, 'docs', 'old-notes.md'), `relay key ${historyKey}\n`);
  git('add', '--all');
  git('commit', '--quiet', '-m', 'notes');
  git('rm', '--quiet', 'docs/old-notes.md');
  git('commit', '--quiet', '-m', 'drop notes');
  mkdirSync(join(root, 'docs'), { recursive: true }); // git rm removed the emptied directory
  writeFileSync(join(root, 'docs', 'notes.md'), `pasted ${fileKey}\n`);
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.endsWith('_API_KEY')));
  const scan = () => spawnSync(process.execPath, ['prototype/demo/server/scan-secrets.ts'], { cwd: root, env, encoding: 'utf8' });

  const keyless = scan();
  assert.equal(keyless.status, 1);
  assert.match(keyless.stdout, /^files_matches=0 history_matches=0 scan_errors=1$/m);

  const credentials = `GLM_API_KEY=${fileKey}\nRELAY_API_KEY=${historyKey}\n`;
  writeFileSync(join(root, '.env'), credentials);
  writeFileSync(join(root, '.env.local'), credentials);
  const leaked = scan();
  assert.equal(leaked.status, 1);
  assert.match(leaked.stdout, /^files_matches=1 history_matches=1 scan_errors=0$/m);
  for (const key of [fileKey, historyKey]) {
    assert.equal(leaked.stdout.includes(key) || leaked.stderr.includes(key), false);
  }
});

test('SHOPBOT_SCAN_ROOT points the scan at another directory and its history, keeping the keys of this repository', t => {
  const root = mkdtempSync(join(tmpdir(), 'shopbot-scan-root-'));
  const target = mkdtempSync(join(tmpdir(), 'shopbot-scan-target-'));
  t.after(() => { rmSync(root, { recursive: true, force: true }); rmSync(target, { recursive: true, force: true }); });
  const server = join(root, 'prototype', 'demo', 'server');
  mkdirSync(server, { recursive: true });
  for (const file of ['config.ts', 'model-profiles.ts', 'scan-secrets.ts']) {
    copyFileSync(new URL(`../server/${file}`, import.meta.url), join(server, file));
  }
  const key = `test-only-export-${crypto.randomUUID()}`;
  writeFileSync(join(root, '.env'), `LLM_API_KEY=${key}\n`);
  writeFileSync(join(root, 'local-only.md'), `a key in the private tree ${key}\n`);
  const git = (...args: string[]) => execFileSync('git',
    ['-c', 'user.name=Scan Test', '-c', 'user.email=scan@example.invalid', ...args], { cwd: target });
  git('init', '--quiet');
  writeFileSync(join(target, 'README.md'), 'public\n');
  git('add', '--all');
  git('commit', '--quiet', '-m', 'export');
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.endsWith('_API_KEY'))), SHOPBOT_SCAN_ROOT: target };
  const scan = () => spawnSync(process.execPath, ['prototype/demo/server/scan-secrets.ts'], { cwd: root, env, encoding: 'utf8' });

  const clean = scan();
  assert.equal(clean.status, 0, clean.stdout + clean.stderr);
  assert.match(clean.stdout, /^files_matches=0 history_matches=0 scan_errors=0$/m);

  writeFileSync(join(target, 'notes.md'), `copied ${key}\n`);
  git('add', '--all');
  git('commit', '--quiet', '-m', 'leak');
  const leaked = scan();
  assert.equal(leaked.status, 1);
  assert.match(leaked.stdout, /^files_matches=1 history_matches=1 scan_errors=0$/m);
  assert.equal(leaked.stdout.includes(key) || leaked.stderr.includes(key), false);
});
