import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';

test('redaction covers distinct file and process keys, including shadowed values', async t => {
  const root = mkdtempSync(join(tmpdir(), 'shopbot-config-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const server = join(root, 'prototype', 'demo', 'server');
  mkdirSync(server, { recursive: true });
  for (const name of ['config.ts', 'model-profiles.ts']) {
    copyFileSync(new URL(`../server/${name}`, import.meta.url), join(server, name));
  }
  writeFileSync(join(root, '.env'), 'LLM_API_KEY=fake.aaa\nRELAY_API_KEY="fake.aaa-bbb"\nGLM_API_KEY=fake-ccc\nTEST_CONFIG_API_KEY=fake-file\n');
  const previous = process.env.TEST_CONFIG_API_KEY;
  process.env.TEST_CONFIG_API_KEY = 'fake-ddd';
  t.after(() => {
    if (previous === undefined) delete process.env.TEST_CONFIG_API_KEY;
    else process.env.TEST_CONFIG_API_KEY = previous;
  });
  const { redactSecret, getRuntimeConfig } = await import(pathToFileURL(join(server, 'config.ts')).href);
  getRuntimeConfig();
  assert.equal(redactSecret('fake.aaa fake.aaa-bbb fake-ccc fake-ddd fake-file'), Array(5).fill('[REDACTED_API_KEY]').join(' '));
});
