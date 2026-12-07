import { errMsg } from '../../util';

/**
 * The little of `fetch` the live adapters use. They are handed one instead of
 * reaching for the global, so tests answer with recorded replies and never
 * touch a network.
 */
export type FetchLike = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal },
) => Promise<{ status: number; headers: { get(name: string): string | null }; text(): Promise<string> }>;

/** The real thing. */
export const systemFetch: FetchLike = (url, init) => fetch(url, init);

/** A request that took too long. Told apart from other failures so a caller can say which it was. */
export class TimeoutError extends Error {
  constructor(what: string, ms: number) {
    super(`${what}: no answer within ${ms} ms`);
    this.name = 'TimeoutError';
  }
}

/**
 * Gives up on a promise after `ms`. The work behind it is not stopped (the
 * request carries its own abort for that): this only makes sure the caller is
 * never left waiting, which matters where a decision has two seconds to live.
 */
export function deadline<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new TimeoutError(what, ms)), ms);
    work.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(timer);
        reject(e instanceof Error ? e : new Error(String(e)));
      },
    );
  });
}

/** Thrown when a node refuses a log query as covering too many blocks. */
export class RangeTooLargeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RangeTooLargeError';
  }
}

/**
 * One JSON-RPC call to an Ethereum-style node (Orderly's own chain). Throws
 * on anything but a result: an answer that could not be had is never read as
 * "nothing there".
 */
export async function evmRpc<T>(fetchImpl: FetchLike, url: string, method: string, params: unknown[], timeoutMs: number): Promise<T> {
  let status: number;
  let text: string;
  try {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    status = res.status;
    text = await res.text();
  } catch (e) {
    throw new Error(`${method}: ${errMsg(e)}`);
  }
  let body: { result?: T; error?: { code?: number; message?: string } };
  try {
    body = JSON.parse(text) as typeof body;
  } catch {
    throw new Error(`${method}: HTTP ${status}, not JSON`);
  }
  if (body.error) {
    const message = String(body.error.message ?? 'error');
    // Nodes word this in many ways; all of them mean "ask for fewer blocks".
    if (/range|too many|limit|exceed|response size/i.test(message)) throw new RangeTooLargeError(`${method}: ${message}`);
    throw new Error(`${method}: ${message}`);
  }
  if (status < 200 || status >= 300 || body.result === undefined) throw new Error(`${method}: HTTP ${status}, no result`);
  return body.result;
}
