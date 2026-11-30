import { isIP } from 'node:net';
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Model } from '../shared/contracts.ts';

const SESSION_COOKIE = '__Host-shopbot-session';

type Address = { version: 4 | 6; value: bigint };
type Network = Address & { prefix: number };
export type PublicConfig = { origin: string; host: string; trustedProxies: Network[]; ipDailyMessages: number; globalDailyModelCalls: number; maxConcurrentSteps: number; quotaFile: string };
export type PublicGuardOptions = { env?: NodeJS.ProcessEnv; now?: () => number; randomBytes?: (size: number) => Uint8Array; quotaFile?: string; maxRuns?: number; runIdleMs?: number };
export type PublicRequestContext = { clientIp: string; ipKey: string; sessionId: string };

export class PublicConfigError extends Error {}
type DayUsage = { ips: Map<string, number>; modelCalls: number };
type GuardModel = (messages: Parameters<Model>[0], emit: Parameters<Model>[1], signal?: AbortSignal) => ReturnType<Model>;

function record(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === 'object' && !Array.isArray(value); }
function validCount(value: unknown): value is number { return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0; }

function positiveInteger(value: string | number | undefined, fallback: number, name: string): number {
  const count = value === undefined ? fallback : Number(value);
  if (!Number.isSafeInteger(count) || count < 1) throw new PublicConfigError(`INVALID_${name}`);
  return count;
}

function address(input: string): Address | undefined {
  const version = isIP(input);
  if (!version || input.includes('%')) return undefined;
  if (version === 4) {
    return { version, value: input.split('.').reduce((value, part) => (value << 8n) | BigInt(part), 0n) };
  }
  let expanded = input;
  if (expanded.includes('.')) {
    const colon = expanded.lastIndexOf(':');
    const ipv4 = address(expanded.slice(colon + 1))!;
    expanded = `${expanded.slice(0, colon)}:${(ipv4.value >> 16n).toString(16)}:${(ipv4.value & 0xffffn).toString(16)}`;
  }
  const halves = expanded.split('::');
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves[1] ? halves[1].split(':') : [];
  const groups = halves.length === 1 ? left : [...left, ...Array(8 - left.length - right.length).fill('0'), ...right];
  return { version: 6, value: groups.reduce((value, part) => (value << 16n) | BigInt(`0x${part}`), 0n) };
}

function normalized(ip: Address): Address {
  return ip.version === 6 && ip.value >> 32n === 0xffffn ? { version: 4, value: ip.value & 0xffffffffn } : ip;
}

function format(ip: Address): string {
  if (ip.version === 4) return [24n, 16n, 8n, 0n].map(shift => String((ip.value >> shift) & 255n)).join('.');
  const groups = Array.from({ length: 8 }, (_, i) => ((ip.value >> BigInt((7 - i) * 16)) & 0xffffn).toString(16));
  return new URL(`http://[${groups.join(':')}]/`).hostname.slice(1, -1);
}

export function visitorIpKey(input: string): string {
  const parsed = address(input);
  if (!parsed) throw new Error('UNTRUSTED_PROXY');
  const ip = normalized(parsed);
  return ip.version === 4 ? format(ip) : `${format({ version: 6, value: (ip.value >> 64n) << 64n })}/64`;
}

function network(input: string): Network {
  const [host, prefixText, extra] = input.trim().split('/');
  const ip = address(host);
  const prefix = Number(prefixText);
  if (!ip || extra !== undefined || !/^\d+$/.test(prefixText ?? '') || prefix < 0 || prefix > (ip.version === 4 ? 32 : 128)) {
    throw new PublicConfigError('INVALID_SHOPBOT_TRUSTED_PROXY_CIDRS');
  }
  const mapped = normalized(ip);
  return mapped.version !== ip.version && prefix >= 96 ? { ...mapped, prefix: prefix - 96 } : { ...ip, prefix };
}

export function loadPublicConfig(env: NodeJS.ProcessEnv = process.env): PublicConfig | undefined {
  if (env.SHOPBOT_PUBLIC_MODE !== '1') return undefined;
  if (!env.DEMO_PUBLIC_ORIGIN) throw new PublicConfigError('DEMO_PUBLIC_ORIGIN_REQUIRED');
  let url: URL;
  try { url = new URL(env.DEMO_PUBLIC_ORIGIN); }
  catch { throw new PublicConfigError('INVALID_DEMO_PUBLIC_ORIGIN'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.origin !== env.DEMO_PUBLIC_ORIGIN) {
    throw new PublicConfigError('INVALID_DEMO_PUBLIC_ORIGIN');
  }
  return {
    origin: env.DEMO_PUBLIC_ORIGIN,
    host: url.host,
    trustedProxies: (env.SHOPBOT_TRUSTED_PROXY_CIDRS ?? '127.0.0.1/32,::1/128').split(',').map(network),
    ipDailyMessages: positiveInteger(env.SHOPBOT_IP_DAILY_MESSAGES, 10, 'SHOPBOT_IP_DAILY_MESSAGES'),
    globalDailyModelCalls: positiveInteger(env.SHOPBOT_GLOBAL_DAILY_MODEL_CALLS, 300, 'SHOPBOT_GLOBAL_DAILY_MODEL_CALLS'),
    maxConcurrentSteps: positiveInteger(env.SHOPBOT_MAX_CONCURRENT_STEPS, 3, 'SHOPBOT_MAX_CONCURRENT_STEPS'),
    quotaFile: env.SHOPBOT_QUOTA_FILE ?? '/var/lib/shopbot/quota.json',
  };
}

export class PublicGuard {
  readonly config: PublicConfig;
  private readonly runOwners = new Map<string, { sessionId: string; lastUsed: number }>();
  private readonly activeSteps = new Set<string>();
  private days = new Map<string, DayUsage>();
  private readonly quotaFile: string;
  private readonly now: () => number;
  private readonly randomBytes: (size: number) => Uint8Array;
  private readonly maxRuns: number;
  private readonly runIdleMs: number;

  constructor(config: PublicConfig, options: PublicGuardOptions = {}) {
    this.config = config;
    this.now = options.now ?? Date.now;
    this.randomBytes = options.randomBytes ?? randomBytes;
    this.maxRuns = positiveInteger(options.maxRuns, 100, 'MAX_RUNS');
    this.runIdleMs = positiveInteger(options.runIdleMs, 30 * 60 * 1000, 'RUN_IDLE_MS');
    this.quotaFile = options.quotaFile ?? config.quotaFile;
    this.loadCounts();
    this.pruneDays();
  }

  authorize(request: IncomingMessage, response: ServerResponse): PublicRequestContext {
    const peer = address(request.socket.remoteAddress ?? '');
    const ip = peer && normalized(peer);
    if (!ip || !this.config.trustedProxies.some(range => {
      const shift = BigInt((ip.version === 4 ? 32 : 128) - range.prefix);
      return range.version === ip.version && ip.value >> shift === range.value >> shift;
    })) throw new Error('UNTRUSTED_PROXY');
    const clientIp = request.headers['x-shopbot-client-ip'];
    if (typeof clientIp !== 'string' || !address(clientIp)) throw new Error('UNTRUSTED_PROXY');
    if (request.headers.host !== this.config.host) throw new Error('HOST_NOT_ALLOWED');
    if (request.headers.origin !== undefined && request.headers.origin !== this.config.origin) throw new Error('ORIGIN_NOT_ALLOWED');
    const cookies = (request.headers.cookie ?? '').split(';').map(cookie => cookie.trim()).filter(cookie => cookie.startsWith(`${SESSION_COOKIE}=`));
    let sessionId = cookies.length === 1 ? cookies[0].slice(SESSION_COOKIE.length + 1) : '';
    if (!/^[a-f0-9]{64}$/.test(sessionId)) {
      sessionId = Buffer.from(this.randomBytes(32)).toString('hex');
      response.setHeader('Set-Cookie', `${SESSION_COOKIE}=${sessionId}; HttpOnly; Secure; SameSite=Lax; Path=/`);
    }
    return { clientIp, ipKey: visitorIpKey(clientIp), sessionId };
  }

  bindRun(runId: string, context: PublicRequestContext): void { this.runOwners.set(runId, { sessionId: context.sessionId, lastUsed: this.now() }); }

  ownsRun(runId: string, context: PublicRequestContext): boolean { return this.runOwners.get(runId)?.sessionId === context.sessionId; }

  touchRun(runId: string): void {
    const run = this.runOwners.get(runId);
    if (run) run.lastUsed = this.now();
  }

  expireRuns(): string[] {
    const expired: string[] = [];
    const now = this.now();
    for (const [id, run] of this.runOwners) {
      if (!this.activeSteps.has(id) && now - run.lastUsed > this.runIdleMs) {
        this.runOwners.delete(id);
        expired.push(id);
      }
    }
    return expired;
  }

  makeRunSpace(): string[] {
    const removed = this.expireRuns();
    if (this.runOwners.size < this.maxRuns) return removed;
    const candidate = [...this.runOwners].filter(([id]) => !this.activeSteps.has(id)).sort((a, b) => a[1].lastUsed - b[1].lastUsed)[0];
    if (!candidate) throw new Error('SERVER_BUSY');
    this.runOwners.delete(candidate[0]);
    return [...removed, candidate[0]];
  }

  private today(): string { return new Date(this.now() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10); }

  quota(context: PublicRequestContext): { remaining_today: number; global_open: boolean } {
    this.pruneDays();
    const usage = this.days.get(this.today());
    return { remaining_today: Math.max(0, this.config.ipDailyMessages - (usage?.ips.get(context.ipKey) ?? 0)), global_open: (usage?.modelCalls ?? 0) < this.config.globalDailyModelCalls };
  }

  beginStep(context: PublicRequestContext, runId: string, isMessage: boolean, unavailable?: string): () => void {
    if (!this.ownsRun(runId, context)) throw new Error('RUN_NOT_FOUND');
    const quota = this.quota(context);
    if (!quota.global_open) throw new Error('GLOBAL_QUOTA_EXCEEDED');
    if (isMessage && !quota.remaining_today) throw new Error('QUOTA_EXCEEDED');
    if (unavailable) throw new Error(unavailable);
    if (this.activeSteps.has(runId)) throw new Error('RUN_BUSY');
    if (this.activeSteps.size >= this.config.maxConcurrentSteps) throw new Error('SERVER_BUSY');
    if (isMessage) this.consumeMessage(context);
    this.activeSteps.add(runId);
    return () => { this.activeSteps.delete(runId); this.touchRun(runId); };
  }

  wrapModel(model: GuardModel): GuardModel {
    return (messages, emit, signal) => {
      this.pruneDays();
      const day = this.today();
      const usage = this.days.get(day) ?? { ips: new Map<string, number>(), modelCalls: 0 };
      this.saveCounts(new Map(this.days).set(day, { ...usage, modelCalls: usage.modelCalls + 1 }));
      return model(messages, emit, signal);
    };
  }

  private consumeMessage(context: PublicRequestContext): void {
    const day = this.today();
    const usage = this.days.get(day) ?? { ips: new Map<string, number>(), modelCalls: 0 };
    const ips = new Map(usage.ips);
    ips.set(context.ipKey, (ips.get(context.ipKey) ?? 0) + 1);
    this.saveCounts(new Map(this.days).set(day, { ...usage, ips }));
  }

  private pruneDays(): void {
    const today = this.today();
    const yesterday = new Date(Date.parse(`${today}T00:00:00Z`) - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const retained = new Map([...this.days].filter(([day]) => day === today || day === yesterday));
    if (retained.size !== this.days.size) this.saveCounts(retained);
  }

  private loadCounts(): void {
    let text: string;
    try { text = readFileSync(this.quotaFile, 'utf8'); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw new PublicConfigError('QUOTA_FILE_UNAVAILABLE');
    }
    try {
      const parsed: unknown = JSON.parse(text);
      if (!record(parsed) || parsed.version !== 1 || !record(parsed.days)) throw new Error();
      for (const [day, value] of Object.entries(parsed.days)) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || new Date(`${day}T00:00:00Z`).toISOString().slice(0, 10) !== day
          || !record(value) || !record(value.ips) || !validCount(value.model_calls)) throw new Error();
        const ips = new Map<string, number>();
        for (const [key, count] of Object.entries(value.ips)) {
          if (!validCount(count) || visitorIpKey(key.endsWith('/64') ? key.slice(0, -3) : key) !== key) throw new Error();
          ips.set(key, count);
        }
        this.days.set(day, { ips, modelCalls: value.model_calls });
      }
    } catch { throw new PublicConfigError('INVALID_QUOTA_FILE'); }
  }

  private saveCounts(days: Map<string, DayUsage>): void {
    const temporary = `${this.quotaFile}.${process.pid}.${Buffer.from(this.randomBytes(8)).toString('hex')}.tmp`;
    try {
      mkdirSync(dirname(this.quotaFile), { recursive: true });
      const data = { version: 1, days: Object.fromEntries([...days].map(([day, value]) => [day, { ips: Object.fromEntries(value.ips), model_calls: value.modelCalls }])) };
      writeFileSync(temporary, JSON.stringify(data), { encoding: 'utf8', flag: 'wx', mode: 0o600 });
      renameSync(temporary, this.quotaFile);
    } catch {
      try { rmSync(temporary, { force: true }); } catch { /* Preserve the storage error. */ }
      throw new Error('QUOTA_STORE_UNAVAILABLE');
    }
    this.days = days;
  }
}

export function createPublicGuard(options: PublicGuardOptions | PublicGuard = {}): PublicGuard | undefined {
  if (options instanceof PublicGuard) return options;
  const config = loadPublicConfig(options.env);
  return config && new PublicGuard(config, options);
}
