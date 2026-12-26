import { setTimeout as sleep } from 'node:timers/promises';

const TIMEOUT_MS = 15_000;
const ATTEMPTS = 6;
const RETRY_AFTER_MS = 500;

export interface Reply {
  status: number;
  body: unknown;
  /** More than 1 means an earlier attempt failed, and the server may have acted on it. */
  attempts: number;
}

/** Calls the API like a phone app would: a lost or failed request is sent again. Counts everything that went wrong. */
export class ApiClient {
  readonly latenciesMs: number[] = [];
  readonly refusals = new Map<string, number>();
  serverErrors = 0;
  lostRequests = 0;

  constructor(readonly baseUrl: string) {}

  async call(method: 'GET' | 'POST', path: string, token?: string, body?: object, headers?: Record<string, string>): Promise<Reply> {
    for (let attempts = 1; ; attempts++) {
      const startedAt = performance.now();
      let problem: string;
      try {
        const res = await fetch(this.baseUrl + path, {
          method,
          headers: {
            ...(token && { authorization: `Bearer ${token}` }),
            ...(body && { 'content-type': 'application/json' }),
            ...headers,
          },
          ...(body && { body: JSON.stringify(body) }),
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        const text = await res.text();
        this.latenciesMs.push(performance.now() - startedAt);
        if (res.status < 500) {
          const reply = { status: res.status, body: JSON.parse(text) as unknown, attempts };
          if (res.status >= 400) this.countRefusal(reply);
          return reply;
        }
        this.serverErrors++;
        problem = `status ${res.status}`;
      } catch (error) {
        this.lostRequests++;
        problem = describe(error);
      }
      if (attempts === ATTEMPTS) throw new Error(`${method} ${path} failed ${ATTEMPTS} times, last with: ${problem}`);
      await sleep(RETRY_AFTER_MS * attempts);
    }
  }

  /** Like `call`, but anything other than success is an error. */
  async expect<T>(...args: Parameters<ApiClient['call']>): Promise<T> {
    const reply = await this.call(...args);
    if (reply.status >= 300) throw new Error(`${args[0]} ${args[1]} answered ${reply.status} ${errorCode(reply)}`);
    return reply.body as T;
  }

  private countRefusal(reply: Reply): void {
    const key = `${reply.status} ${errorCode(reply)}`;
    this.refusals.set(key, (this.refusals.get(key) ?? 0) + 1);
  }
}

export const errorCode = (reply: Reply) => (reply.body as { error?: { code?: string } }).error?.code ?? '';

/** fetch hides the useful part, such as ECONNREFUSED, in `cause`. */
export function describe(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  if (!(error.cause instanceof Error)) return error.message;
  const { code } = error.cause as NodeJS.ErrnoException;
  return `${error.message}: ${code ?? error.cause.message}`;
}
