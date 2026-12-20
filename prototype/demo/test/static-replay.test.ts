import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { build } from 'vite';

test('非回环 HTTP 静态入口只读回放，实时入口仍拒绝不安全地址', async () => {
  const requests: string[] = [];
  const app = { innerHTML: '', addEventListener() {} };
  const context = {
    location: new URL('http://example.com/replay/'), URL, URLSearchParams,
    document: {
      body: { classList: { add() {} } }, addEventListener() {},
      getElementById: (id: string) => id === 'app' ? app : { ...app }, querySelector: () => app,
    },
    fetch: async (url: string) => { requests.push(url); return { ok: false }; },
  };
  async function start(mode: string) {
    const bundle = await build({
      configFile: false, envDir: false, mode, logLevel: 'silent',
      build: { write: false, target: 'esnext', rollupOptions: { input: join(import.meta.dirname, '../web/main.ts') } },
    });
    const entry = bundle.output.find(item => item.type === 'chunk' && item.isEntry);
    assert.ok(entry && entry.type === 'chunk');
    await runInNewContext('(async () => {' + entry.code + '})()', context);
  }
  await start('portfolio');
  assert.equal(requests.length, 1);
  assert.match(requests[0], /^\/replays\//);
  for (const fault of ['FAULT-T07', 'FAULT-T07-ONCE', 'FAULT-T06-EXEC', 'FAULT-T09']) {
    const input = app.innerHTML.split('<input').map(tag => tag.split('>')[0]).find(tag => tag.includes('value="' + fault + '"'));
    assert.ok(input && input.includes('id="' + fault + '"') && input.includes('name="' + fault + '"'));
  }
  await assert.rejects(start('production'), { code: 'INVALID_BASE_URL' });
});
