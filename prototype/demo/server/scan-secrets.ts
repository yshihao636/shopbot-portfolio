import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { PROTOTYPE_ROOT, runtimeApiKeys, SHOPBOT_ROOT } from './config.ts';

// Every *_API_KEY value (environment and .env) is compared byte for byte with every file under the
// repository root, except .git, node_modules and the credential files themselves (.env, .env.*), and
// with every object reachable from any ref. Never print a key, fingerprint, path or matching content.
// SHOPBOT_SCAN_ROOT scans another tree (e.g. a public export) and its history with this repository's keys.
const SCAN_ROOT = process.env.SHOPBOT_SCAN_ROOT ? resolve(process.env.SHOPBOT_SCAN_ROOT) : undefined;
const needles = runtimeApiKeys().map(key => Buffer.from(key));
const CHUNK_BYTES = 64 * 1024 * 1024; // history is read in chunks: the whole of it outgrew one buffer
let filesMatches = 0;
let historyMatches = 0;
let errors = 0;

function count(data: Buffer): number {
  let matches = 0;
  for (const needle of needles) {
    let offset = 0;
    while ((offset = data.indexOf(needle, offset)) !== -1) {
      matches++;
      offset += needle.length;
    }
  }
  return matches;
}

function visit(directory: string): void {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const path = join(directory, entry.name);
    if (entry.isDirectory()) visit(path);
    else if (entry.name === '.env' || entry.name.startsWith('.env.')) continue;
    else if (entry.isFile()) filesMatches += count(readFileSync(path));
    else errors++; // Unknown filesystem objects must not silently escape the scan.
  }
}

function git(args: string[], input: string | undefined, maxBuffer: number): Buffer {
  const result = spawnSync('git', args, { cwd: SCAN_ROOT ?? PROTOTYPE_ROOT, input, maxBuffer });
  if (result.status !== 0) throw new Error('HISTORY_SCAN_FAILED');
  return result.stdout;
}

function scanHistory(): void {
  const listing = git(['rev-list', '--objects', '--all'], undefined, 256 * 1024 * 1024).toString('utf8');
  const ids = [...new Set(listing.split(/\r?\n/).filter(Boolean).map(line => line.split(' ', 1)[0]))];
  const sizes = git(['cat-file', '--batch-check=%(objectsize)'], ids.join('\n') + '\n', 64 * 1024 * 1024)
    .toString('ascii').split(/\r?\n/).filter(Boolean).map(Number);
  if (sizes.length !== ids.length || !sizes.every(size => Number.isSafeInteger(size) && size >= 0)) {
    throw new Error('HISTORY_SCAN_FAILED');
  }
  for (let start = 0; start < ids.length;) {
    let end = start;
    let bytes = 0;
    while (end < ids.length && (end === start || bytes + sizes[end] <= CHUNK_BYTES)) bytes += sizes[end++];
    const out = git(['cat-file', '--batch'], ids.slice(start, end).join('\n') + '\n', bytes + (end - start) * 128 + 1024);
    let offset = 0;
    for (let i = start; i < end; i++) { // each requested object must come back, in order and complete
      const newline = out.indexOf(10, offset);
      if (newline < 0) throw new Error('HISTORY_SCAN_FAILED');
      const [id, , size] = out.subarray(offset, newline).toString('ascii').split(' ');
      const body = newline + 1;
      if (id !== ids[i] || Number(size) !== sizes[i] || out[body + sizes[i]] !== 10) throw new Error('HISTORY_SCAN_FAILED');
      historyMatches += count(out.subarray(body, body + sizes[i]));
      offset = body + sizes[i] + 1;
    }
    if (offset !== out.length) throw new Error('HISTORY_SCAN_FAILED');
    start = end;
  }
}

if (!needles.length) errors++; // nothing to compare against is a failed scan, not a clean one
else {
  try {
    visit(SCAN_ROOT ?? SHOPBOT_ROOT);
    scanHistory();
  } catch { errors++; }
}
console.log(`files_matches=${filesMatches} history_matches=${historyMatches} scan_errors=${errors}`);
if (filesMatches || historyMatches || errors) process.exitCode = 1;
