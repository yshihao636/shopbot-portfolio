import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getModelProfile } from './model-profiles.ts';

export const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
export const DEMO_ROOT = resolve(SERVER_DIR, '..');
export const PROTOTYPE_ROOT = resolve(DEMO_ROOT, '..');
export const SHOPBOT_ROOT = resolve(PROTOTYPE_ROOT, '..');

export function loadEnv(path = resolve(SHOPBOT_ROOT, '.env')): Record<string, string> {
  if (!existsSync(path)) return {};
  const result: Record<string, string> = {};
  for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const separator = trimmed.indexOf('=');
    if (separator < 1) continue;
    const key = trimmed.slice(0, separator).trim();
    const value = trimmed.slice(separator + 1).trim().replace(/^['"]|['"]$/g, '');
    result[key] = value;
  }
  return result;
}

export function apiKeyValues(...sources: NodeJS.ProcessEnv[]): string[] {
  const keys = new Set<string>();
  for (const source of sources) for (const [name, value] of Object.entries(source)) {
    if (name.endsWith('_API_KEY') && value) keys.add(value);
  }
  return [...keys].sort((a, b) => b.length - a.length);
}

type RuntimeConfig = {
  baseUrl: string;
  model: string;
  apiKey: string;
  hasModelCredentials: boolean;
};

let fileEnv: Record<string, string> | undefined;
let runtimeRedactor: ((text: string) => string) | undefined;

function configuredEnv(): Record<string, string> {
  if (!fileEnv) {
    fileEnv = loadEnv();
    runtimeRedactor = secretRedactor(apiKeyValues(process.env, fileEnv));
  }
  return fileEnv;
}

export function runtimeApiKeys(): string[] {
  return apiKeyValues(process.env, configuredEnv());
}

export function getRuntimeConfig(profile = getModelProfile()): RuntimeConfig {
  const env = configuredEnv();
  const read = (name: string) => env[name] ?? process.env[name];
  const baseUrl = read(profile.baseUrlEnv) ?? '';
  const model = read(profile.modelEnv) ?? profile.defaultModel;
  const apiKey = read(profile.apiKeyEnv) ?? '';
  return { baseUrl, model, apiKey, hasModelCredentials: Boolean(baseUrl && apiKey) };
}

export function modelEndpoint(): string {
  const base = getRuntimeConfig().baseUrl.replace(/\/+$/, '');
  return base.endsWith('/chat/completions') ? base : `${base}/chat/completions`;
}

export function secretRedactor(keys: readonly string[]): (text: string) => string {
  const pattern = keys.length ? new RegExp(keys.map(key => RegExp.escape(key)).join('|'), 'g') : null;
  return text => pattern ? text.replace(pattern, '[REDACTED_API_KEY]') : text;
}

export function redactSecret(text: string): string {
  runtimeRedactor ??= secretRedactor(apiKeyValues(process.env));
  return runtimeRedactor(text);
}
