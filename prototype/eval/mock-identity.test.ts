import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { assertMockIdentity, readMockIdentity } from './mock-identity.ts';

test('loaded legacy system identifies v1; declared systems hash only their paired raw document bytes', t => {
  const root = mkdtempSync(join(tmpdir(), 'mock-identity-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'docs/eval'), { recursive: true });
  writeFileSync(join(root, 'docs/eval/mock数据.md'), 'legacy\r\n');
  writeFileSync(join(root, 'docs/eval/mock数据-v1.1.md'), 'new\n');
  for (const [version, file, bytes] of [
    ['mock-v1', 'docs/eval/mock数据.md', 'legacy\r\n'],
    ['mock-v1.1', 'docs/eval/mock数据-v1.1.md', 'new\n'],
  ]) {
    const current = readMockIdentity({ MOCK_VERSION: version, MOCK_DATA_PATH: file }, root);
    assert.deepEqual(current, { version, file, hash: createHash('sha256').update(bytes).digest('hex') });
    const manifest = { mock_version: version, mock_file: file, sha256: { [file.split('/').at(-1)!]: current.hash } };
    assert.doesNotThrow(() => assertMockIdentity(manifest, current));
    for (const changed of [
      { ...manifest, mock_version: 'other' }, { ...manifest, mock_file: 'other' },
      { ...manifest, sha256: {} }, { ...manifest, sha256: { [file.split('/').at(-1)!]: '0'.repeat(64) } },
      { mock_version: version, sha256: manifest.sha256 }, { mock_file: file, sha256: manifest.sha256 },
    ]) assert.throws(() => assertMockIdentity(changed, current), /RESUME_BASELINE_CHANGED/);
    const legacy = { sha256: manifest.sha256 };
    if (version === 'mock-v1') assert.doesNotThrow(() => assertMockIdentity(legacy, current));
    else assert.throws(() => assertMockIdentity(legacy, current), /RESUME_BASELINE_CHANGED/);
  }
  assert.equal(readMockIdentity({}, root).version, 'mock-v1');
  for (const module of [
    { MOCK_VERSION: 'mock-v1' }, { MOCK_DATA_PATH: 'docs/eval/mock数据.md' },
    { MOCK_VERSION: undefined, MOCK_DATA_PATH: undefined },
    { MOCK_VERSION: '', MOCK_DATA_PATH: '' }, { MOCK_VERSION: 1, MOCK_DATA_PATH: 'docs/eval/mock数据.md' },
    { MOCK_VERSION: 'mock-v1.1', MOCK_DATA_PATH: 'docs/eval/mock数据.md' },
    { MOCK_VERSION: 'mock-v2', MOCK_DATA_PATH: 'docs/eval/mock数据.md' },
    { MOCK_VERSION: 'mock-v1', MOCK_DATA_PATH: '../mock数据.md' },
  ]) assert.throws(() => readMockIdentity(module, root), /INVALID_MOCK_IDENTITY/);
  rmSync(join(root, 'docs/eval/mock数据-v1.1.md'));
  assert.throws(() => readMockIdentity({ MOCK_VERSION: 'mock-v1.1', MOCK_DATA_PATH: 'docs/eval/mock数据-v1.1.md' }, root), /INVALID_MOCK_IDENTITY/);
});
