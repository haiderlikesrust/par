import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { RpcFetch } from '../src/adapters/live/solana';
import type { FetchLike } from '../src/adapters/live/transport';
import type { LogLevel, Logger } from '../src/log';

/**
 * Helpers for the tests of the real adapters. Nothing here reaches a network:
 * every answer is one that Orderly or a Solana RPC really gave, recorded once
 * into `test/fixtures` and played back, or one a test spells out itself.
 */

/** A recorded file. Each says in its `about` where it is from and what was cut. */
export function fixture<T = unknown>(name: string): T {
  return JSON.parse(readFileSync(join(__dirname, 'fixtures', name), 'utf8')) as T;
}

export const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

/** JSON with the keys of every object in order, so two requests that say the same thing compare equal. */
const canon = (v: unknown): string =>
  JSON.stringify(v, (_k, x: unknown) =>
    x && typeof x === 'object' && !Array.isArray(x)
      ? Object.fromEntries(Object.entries(x as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : x,
  );

/** One JSON-RPC exchange as it was recorded. */
export interface Recorded {
  method: string;
  params: unknown;
  result?: unknown;
  error?: unknown;
}

export interface Asked {
  url: string;
  method: string;
  params: unknown[];
}

export interface Replay {
  fetch: RpcFetch;
  /** Every request made, in order. */
  asked: Asked[];
  /** How many times a method was asked. */
  count(method: string): number;
}

export interface ReplayOptions {
  /**
   * Called with a copy of the recorded exchange before it is answered. It may
   * change the copy (a test that needs the node to say something else), return
   * another, or throw to make the request fail.
   */
  edit?: (call: Recorded, asked: Asked) => Recorded | undefined;
  /**
   * Methods answered by name alone, in recorded order: for a test that changes
   * something upstream, so that the request no longer matches byte for byte.
   */
  loose?: string[];
}

/**
 * A `fetch` for web3.js that answers from recorded exchanges. A request is
 * matched by its method and its exact parameters, so a test passes only when
 * the adapter asks precisely what it asked when the answers were recorded. A
 * request nobody recorded fails loudly.
 */
export function replay(calls: readonly Recorded[], opts: ReplayOptions = {}): Replay {
  const used = new Set<number>();
  const asked: Asked[] = [];
  const answer = (req: { method: string; params?: unknown[] }, url: string): Record<string, unknown> => {
    const q: Asked = { url, method: req.method, params: req.params ?? [] };
    asked.push(q);
    const loose = opts.loose?.includes(q.method) ?? false;
    const wanted = canon(q.params);
    const matches = calls.map((c, i) => ({ c, i })).filter(({ c }) => c.method === q.method && (loose || canon(c.params ?? []) === wanted));
    // The same question asked again gets the next recorded answer, and the last one from then on.
    const pick = matches.find(({ i }) => !used.has(i)) ?? matches[matches.length - 1];
    if (!pick) throw new Error(`no recorded answer for ${q.method} ${wanted.slice(0, 300)}`);
    used.add(pick.i);
    let call = clone(pick.c);
    call = opts.edit?.(call, q) ?? call;
    return call.error !== undefined ? { error: call.error } : { result: call.result };
  };
  const fetchImpl = async (input: unknown, init?: { body?: unknown }): Promise<Response> => {
    const body = JSON.parse(String(init?.body)) as { id: unknown; method: string; params?: unknown[] };
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, ...answer(body, String(input)) }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  return { fetch: fetchImpl as unknown as RpcFetch, asked, count: (method) => asked.filter((a) => a.method === method).length };
}

/** An RPC that cannot be reached at all. */
export const deadRpc: RpcFetch = (async () => {
  throw new Error('connect ECONNREFUSED');
}) as unknown as RpcFetch;

/** One HTTP answer, as the Orderly adapter's transport sees it. */
export interface Reply {
  status?: number;
  body: unknown;
  headers?: Record<string, string>;
}

export interface HttpAsked {
  url: string;
  method: string;
  body: Record<string, unknown> | null;
}

/**
 * A `fetch` for the Orderly adapter. `route` gets every request (with a POST
 * body already parsed) and says what comes back; throwing is a dead network.
 */
export function http(route: (req: HttpAsked) => Reply | Promise<Reply>): { fetch: FetchLike; asked: HttpAsked[] } {
  const asked: HttpAsked[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    const req: HttpAsked = { url, method: init?.method ?? 'GET', body: init?.body ? (JSON.parse(init.body) as Record<string, unknown>) : null };
    asked.push(req);
    const reply = await route(req);
    const headers = Object.fromEntries(Object.entries(reply.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
    return {
      status: reply.status ?? 200,
      headers: { get: (name: string) => headers[name.toLowerCase()] ?? null },
      text: async () => (typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body)),
    };
  };
  return { fetch: fetchImpl, asked };
}

export interface LogLine {
  level: LogLevel;
  msg: string;
  data: unknown;
}

/** A logger that keeps what it is told, so a test can say what must and must not be written. */
export function recordingLogger(): { log: Logger; lines: LogLine[] } {
  const lines: LogLine[] = [];
  const make = (): Logger => {
    const at =
      (level: LogLevel) =>
      (msg: string, data?: unknown): void => {
        lines.push({ level, msg, data });
      };
    return { debug: at('debug'), info: at('info'), warn: at('warn'), error: at('error'), child: () => make() } as unknown as Logger;
  };
  return { log: make(), lines };
}
