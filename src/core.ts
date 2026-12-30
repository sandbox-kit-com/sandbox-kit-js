/** Core: what every kit shares. One HTTP round trip, its errors, and the parts tests replace. */

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type JsonObject = { [key: string]: Json };

/** An answer that is not a success. `status` is 0 when no answer came (network, timeout). */
export class ApiError extends Error {
  /** The HTTP status; 0 when no answer came. */
  readonly status: number;
  /** The error code of the answer, for example `unknown_token`; `network` or `timeout` without one. */
  readonly code: string;
  /** Finds this request in the workspace's request log. */
  readonly requestId: string | null;
  /** Seconds the server asked to wait (Retry-After). */
  readonly retryAfter: number | null;

  constructor(status: number, code: string, message: string, requestId: string | null = null, retryAfter: number | null = null) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.requestId = requestId;
    this.retryAfter = retryAfter;
  }
}

/** Time, timers and chance. Replace them to run a device in virtual time. */
export interface Clock {
  now(): number;
  setTimeout(run: () => void, ms: number): unknown;
  clearTimeout(timer: unknown): void;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  setTimeout: (run, ms) => setTimeout(run, ms),
  clearTimeout: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
};

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

/** Checks the API URL of a workspace, and takes a slash off its end. */
export function workspaceUrl(url: string): string {
  if (!/^https?:\/\/.+\/v1\/w\/[^/<>]+\/?$/.test(url)) throw new TypeError('url is the API URL of a workspace: https://iot.sandbox-kit.com/v1/w/<ID>');
  return url.replace(/\/$/, '');
}

export type FileBody = string | Blob | ArrayBuffer | Uint8Array;

/** How long a file may take, on a slow connection too. */
export const FILE_TIMEOUT_MS = 60_000;

export interface RequestOptions {
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  /** JSON text, unless `headers` says what it is. */
  body?: FileBody;
  headers?: Record<string, string>;
  /** Take the answer as it is, not as JSON. */
  blob?: boolean;
  token?: string | null;
  /** The same key for the same request: sent again after its answer was lost, it is taken once. */
  key?: string;
  timeoutMs: number;
  signal: AbortSignal;
  fetch: Fetch;
  clock: Clock;
}

/** One round trip: returns the answer's JSON. Throws ApiError, also when no answer came. */
export async function request(url: string, o: RequestOptions): Promise<{ status: number; body: JsonObject; blob?: Blob }> {
  const headers: Record<string, string> = o.body === undefined ? {} : { 'Content-Type': 'application/json' };
  Object.assign(headers, o.headers);
  if (o.token) headers.Authorization = 'Bearer ' + o.token;
  if (o.key) headers['Idempotency-Key'] = o.key;
  const abort = new AbortController();
  const stop = () => abort.abort();
  let late = false;
  if (o.signal.aborted) stop();
  o.signal.addEventListener('abort', stop);
  const timer = o.clock.setTimeout(() => { late = true; stop(); }, o.timeoutMs);
  try {
    const response = await o.fetch(url, { method: o.method, headers, body: o.body as BodyInit | undefined, signal: abort.signal });
    if (o.blob && response.ok) return { status: response.status, body: {}, blob: await response.blob() };
    const text = await response.text();
    let json: JsonObject | null = null;
    try {
      const parsed: unknown = JSON.parse(text);
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) json = parsed as JsonObject;
    } catch { /* not JSON: handled below */ }
    if (response.ok && json) return { status: response.status, body: json };
    const after = Number(response.headers.get('Retry-After'));
    throw new ApiError(
      // A success that is not JSON did not come from the API (a captive portal, a proxy).
      response.ok ? 0 : response.status,
      typeof json?.error === 'string' ? json.error : 'not_json',
      typeof json?.message === 'string' ? json.message : `HTTP ${response.status}`,
      response.headers.get('X-Request-Id'),
      after > 0 ? after : null,
    );
  } catch (e) {
    if (e instanceof ApiError) throw e;
    if (late) throw new ApiError(0, 'timeout', `no answer in ${o.timeoutMs / 1000} s`);
    throw new ApiError(0, 'network', e instanceof Error ? e.message : String(e));
  } finally {
    o.clock.clearTimeout(timer);
    o.signal.removeEventListener('abort', stop);
  }
}

/** Up to three times when no answer came or the server failed. Give each try the same key, and it is done once. */
export async function tries<T>(clock: Clock, run: () => Promise<T>): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await run();
    } catch (e) {
      if (!(e instanceof ApiError) || i >= 3 || (e.status !== 0 && e.status < 500) || (e.retryAfter ?? 0) > 5) throw e;
      await new Promise<void>((resolve) => { clock.setTimeout(resolve, (e.retryAfter ?? i) * 1000); });
    }
  }
}

/** A random value for Idempotency-Key. */
export function randomKey(random: () => number): string {
  let s = '';
  for (let i = 0; i < 20; i++) s += Math.floor(random() * 36).toString(36);
  return s;
}
