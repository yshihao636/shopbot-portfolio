import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as mockData from '../demo/server/mock-data.ts';

export type MockIdentity = { version: string; file: string; hash: string };
const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const FILES: Record<string, string> = {
  'mock-v1': 'docs/eval/mock数据.md',
  'mock-v1.1': 'docs/eval/mock数据-v1.1.md',
};

/** Read the loaded system, including the pre-version-export control system. */
export function readMockIdentity(module: object = mockData, root = ROOT): MockIdentity {
  const exports = module as Record<string, unknown>;
  const legacy = !Object.hasOwn(exports, 'MOCK_VERSION') && !Object.hasOwn(exports, 'MOCK_DATA_PATH');
  const version = legacy ? 'mock-v1' : exports.MOCK_VERSION;
  const file = legacy ? FILES['mock-v1'] : exports.MOCK_DATA_PATH;
  if (typeof version !== 'string' || typeof file !== 'string' || !Object.hasOwn(FILES, version)
    || FILES[version] !== file || !existsSync(join(root, file))) throw new Error('INVALID_MOCK_IDENTITY');
  return { version, file, hash: createHash('sha256').update(readFileSync(join(root, file))).digest('hex') };
}

export function assertMockIdentity(manifest: { mock_version?: string; mock_file?: string; sha256: Record<string, string> },
  current: MockIdentity): void {
  const legacy = !Object.hasOwn(manifest, 'mock_version') && !Object.hasOwn(manifest, 'mock_file');
  if ((legacy ? current.version !== 'mock-v1' || current.file !== FILES['mock-v1']
    : manifest.mock_version !== current.version || manifest.mock_file !== current.file)
    || manifest.sha256[basename(current.file)] !== current.hash) throw new Error('RESUME_BASELINE_CHANGED');
}
