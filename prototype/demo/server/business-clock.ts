import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { SHOPBOT_ROOT } from './config.ts';

export type BusinessClock = Readonly<{
  now: string;
  timezone: string;
  source: string;
  source_line: number;
  source_sha256: string;
}>;

export const BUSINESS_CLOCK_PATH = resolve(SHOPBOT_ROOT, 'docs/eval/business-clock-v1.json');

/** Business dates are configured facts; operational timestamps and deadlines use real time. */
export function loadBusinessClock(path = BUSINESS_CLOCK_PATH): BusinessClock {
  try {
    const value: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    const clock = value;
    if (!('now' in clock) || !('timezone' in clock) || !('source' in clock) || !('source_line' in clock) || !('source_sha256' in clock)) throw new Error();
    if (typeof clock.now !== 'string' || typeof clock.timezone !== 'string' || !clock.timezone.trim()) throw new Error();
    const time = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.\d{1,3})?(Z|([+-])(\d{2}):(\d{2}))$/.exec(clock.now);
    const instant = Date.parse(clock.now);
    if (!time || !Number.isFinite(instant)) throw new Error();
    const hours = Number(time[4] ?? 0);
    const minutes = Number(time[5] ?? 0);
    if (hours > 23 || minutes > 59) throw new Error();
    const offset = (hours * 60 + minutes) * (time[3] === '-' ? -1 : 1) * 60000;
    if (new Date(instant + offset).toISOString().slice(0, 19) !== time[1]) throw new Error();
    new Intl.DateTimeFormat('en-US', { timeZone: clock.timezone }).format(instant);
    if (clock.source !== 'docs/eval/mock数据.md' || typeof clock.source_line !== 'number' || !Number.isInteger(clock.source_line) || clock.source_line < 1 || typeof clock.source_sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(clock.source_sha256)) throw new Error();
    const source = readFileSync(resolve(SHOPBOT_ROOT, clock.source));
    if (createHash('sha256').update(source).digest('hex') !== clock.source_sha256) throw new Error();
    const sourceLine = source.toString('utf8').split(/\r?\n/)[clock.source_line - 1];
    if (!sourceLine || !/^\|\s*当前时间\s*\|/.test(sourceLine)) throw new Error();
    return Object.freeze({ now: clock.now, timezone: clock.timezone, source: clock.source, source_line: clock.source_line, source_sha256: clock.source_sha256 });
  } catch {
    throw new Error('INVALID_BUSINESS_CLOCK');
  }
}
