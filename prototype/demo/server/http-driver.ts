import type { DemoEvent, RunOptions, RunView, SeatAction } from '../shared/contracts.ts';
import type { DemoDriver } from '../shared/driver.ts';

export class HttpDemoError extends Error {
  readonly code: string;
  readonly status?: number;

  constructor(code: string, status?: number) {
    super(code);
    this.name = 'HttpDemoError';
    this.code = code;
    this.status = status;
  }
}

export class HttpDemoDriver implements DemoDriver {
  readonly baseUrl: string;

  constructor(baseUrl: string) {
    let url: URL;
    try { url = new URL(baseUrl); } catch { throw new HttpDemoError('INVALID_BASE_URL'); }
    const localHttp = url.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(url.hostname);
    const sameOriginHttps = url.protocol === 'https:' && typeof location !== 'undefined' && url.origin === location.origin;
    if ((!localHttp && !sameOriginHttps)
      || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
      throw new HttpDemoError('INVALID_BASE_URL');
    }
    this.baseUrl = url.origin;
  }

  private async request<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}${path}`, {
        method,
        ...(method === 'POST' ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
      });
    } catch { throw new HttpDemoError('HTTP_REQUEST_FAILED'); }
    let result: unknown;
    try { result = await response.json(); }
    catch { throw new HttpDemoError(response.ok ? 'INVALID_RESPONSE' : 'HTTP_ERROR', response.status); }
    if (!response.ok) {
      const value = result && typeof result === 'object' && 'error' in result ? result.error : undefined;
      const code = typeof value === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(value) ? value : 'HTTP_ERROR';
      throw new HttpDemoError(code, response.status);
    }
    return result as T;
  }

  createRun(options: RunOptions = {}): Promise<RunView> {
    return this.request('POST', '/api/runs', options);
  }

  sendUserMessage(runId: string, text: string): Promise<RunView> {
    return this.request('POST', `/api/runs/${encodeURIComponent(runId)}/messages`, { text });
  }

  confirm(runId: string, taskId: string, hash: string): Promise<RunView> {
    return this.request('POST', `/api/runs/${encodeURIComponent(runId)}/confirm`, { task_id: taskId, params_hash: hash });
  }

  cancel(runId: string, taskId: string, hash: string): Promise<RunView> {
    return this.request('POST', `/api/runs/${encodeURIComponent(runId)}/cancel`, { task_id: taskId, params_hash: hash });
  }

  seatAction(runId: string, action: SeatAction): Promise<RunView> {
    return this.request('POST', `/api/runs/${encodeURIComponent(runId)}/seat`, action);
  }

  pendingReviews(runId: string): Promise<RunView['pending_reviews']> {
    return this.request('GET', `/api/runs/${encodeURIComponent(runId)}/reviews`);
  }

  events(runId: string): Promise<DemoEvent[]> {
    return this.request('GET', `/api/runs/${encodeURIComponent(runId)}/events`);
  }

  quota(): Promise<{ remaining_today: number; global_open: boolean }> {
    return this.request('GET', '/api/quota');
  }

  run(runId: string): Promise<RunView> {
    return this.request('GET', `/api/runs/${encodeURIComponent(runId)}`);
  }
}
