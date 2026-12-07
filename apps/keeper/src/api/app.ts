import { Hono, type Context } from 'hono';
import { cors } from 'hono/cors';
import type { KeeperConfig } from '../config';
import type { Store } from '../db';
import type { Clock } from '../ports';
import { isAddress, norm } from '../util';
import {
  activityView,
  configView,
  healthView,
  poolView,
  positionsView,
  queueView,
  rescuesView,
  tokenView,
  walletView,
  type ViewEnv,
} from './views';

export interface ApiDeps {
  cfg: KeeperConfig;
  /** The read-only database handle, or null while the keeper has not created it yet. */
  db: () => Store | null;
  /** Leaves a "read this wallet's account sooner" note for the keeper. The API's only write. */
  hint: (address: string, ts: number) => void;
  clock?: Clock;
}

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
const HINTS_PER_MINUTE = 10;

class HttpError extends Error {
  readonly status: 400 | 404 | 429 | 503;
  readonly code: string;

  constructor(status: 400 | 404 | 429 | 503, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function parseLimit(raw: string | undefined, fallback = DEFAULT_LIMIT): number {
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) throw new HttpError(400, 'bad_request', 'limit must be a positive integer');
  return Math.min(MAX_LIMIT, n);
}

function parseCursor(raw: string | undefined): number | null {
  if (raw === undefined || raw === '') return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) throw new HttpError(400, 'bad_request', 'cursor must be a non-negative integer');
  return n;
}

function clientIp(c: Context): string {
  const fwd = c.req.header('x-forwarded-for');
  if (fwd) return fwd.split(',')[0]?.trim() || 'unknown';
  const incoming = (c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined)?.incoming;
  return incoming?.socket?.remoteAddress ?? 'local';
}

/**
 * The read API. It serves what the keeper has written to the database and
 * nothing else: no request here can reach the venue or the chain, and no
 * request can make the keeper send money.
 */
export function createApp(deps: ApiDeps): Hono {
  const { cfg } = deps;
  const clock = deps.clock ?? { now: () => Date.now() };
  const app = new Hono();
  const cache = new Map<string, { exp: number; body: string }>();
  const hintBuckets = new Map<string, { count: number; resetAt: number }>();

  app.use(
    '*',
    cors({
      origin: (origin) => (cfg.corsOrigins.includes(origin.replace(/\/$/, '')) ? origin : null),
      allowMethods: ['GET', 'POST', 'OPTIONS'],
      allowHeaders: ['Content-Type'],
      maxAge: 600,
    }),
  );

  app.onError((err, c) => {
    if (err instanceof HttpError) return c.json({ error: { code: err.code, message: err.message } }, err.status);
    console.error(`${new Date().toISOString()} ERROR [api] ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
    return c.json({ error: { code: 'internal', message: 'internal error' } }, 500);
  });
  app.notFound((c) => c.json({ error: { code: 'not_found', message: 'no such endpoint' } }, 404));

  const env = (): ViewEnv => {
    const db = deps.db();
    if (!db) throw new HttpError(503, 'unavailable', 'the keeper has not started yet');
    return { db, cfg };
  };

  /** Serves a JSON view, reusing the last answer for a few seconds. */
  const cached = (c: Context, ttlMs: number, build: (now: number) => unknown): Response => {
    const key = `${c.req.path}?${new URL(c.req.url).searchParams.toString()}`;
    const now = clock.now();
    const hit = cache.get(key);
    let body: string;
    if (hit && hit.exp > now) {
      body = hit.body;
    } else {
      body = JSON.stringify(build(now));
      cache.set(key, { exp: now + ttlMs, body });
      if (cache.size > 2_000) {
        for (const [k, v] of cache) if (v.exp <= now) cache.delete(k);
        if (cache.size > 2_000) cache.clear();
      }
    }
    return c.body(body, 200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  };

  app.get('/v1/health', (c) => cached(c, 2_000, (now) => healthView(env(), now)));
  app.get('/v1/config', (c) => cached(c, 5_000, (now) => configView(env(), now)));
  app.get('/v1/pool', (c) => cached(c, 3_000, (now) => poolView(env(), now)));
  app.get('/v1/token', (c) => cached(c, 5_000, (now) => tokenView(env(), now)));

  app.get('/v1/wallet/:address', (c) => {
    const raw = c.req.param('address');
    if (!isAddress(raw)) throw new HttpError(400, 'bad_address', 'address must be a Solana address: base58, 32 bytes');
    const address = norm(raw);
    return cached(c, 3_000, (now) => walletView(env(), now, address));
  });

  app.get('/v1/rescues', (c) => {
    const limit = parseLimit(c.req.query('limit'));
    const cursor = parseCursor(c.req.query('cursor'));
    return cached(c, 3_000, (now) => rescuesView(env(), now, cursor, limit));
  });

  app.get('/v1/queue', (c) => {
    const limit = parseLimit(c.req.query('limit'));
    const cursor = parseCursor(c.req.query('cursor'));
    return cached(c, 3_000, (now) => queueView(env(), now, cursor, limit));
  });

  app.get('/v1/positions', (c) => {
    const limit = parseLimit(c.req.query('limit'), 100);
    return cached(c, 3_000, (now) => positionsView(env(), now, limit));
  });

  app.get('/v1/activity', (c) => {
    const limit = parseLimit(c.req.query('limit'));
    return cached(c, 2_000, (now) => activityView(env(), now, limit));
  });

  app.post('/v1/hint', async (c) => {
    const now = clock.now();
    const ip = clientIp(c);
    let bucket = hintBuckets.get(ip);
    if (!bucket || bucket.resetAt <= now) {
      bucket = { count: 0, resetAt: now + 60_000 };
      hintBuckets.set(ip, bucket);
      if (hintBuckets.size > 10_000) {
        for (const [k, v] of hintBuckets) if (v.resetAt <= now) hintBuckets.delete(k);
      }
    }
    bucket.count++;
    if (bucket.count > HINTS_PER_MINUTE) throw new HttpError(429, 'rate_limited', 'too many hints; try again in a minute');

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      throw new HttpError(400, 'bad_request', 'body must be JSON');
    }
    const raw = typeof body === 'object' && body !== null ? (body as { address?: unknown }).address : undefined;
    if (!isAddress(raw)) throw new HttpError(400, 'bad_address', 'address must be a Solana address: base58, 32 bytes');
    const address = norm(raw);

    // Only a wallet cover applies to can be hinted: those are the accounts the keeper reads.
    // The answer is the same either way, so this cannot be used to probe who holds what.
    const { db } = env();
    const known = db.get<{ x: number }>('SELECT 1 AS x FROM wallets WHERE address = ? AND watched = 1', address);
    if (known) {
      try {
        deps.hint(address, now);
      } catch {
        // A missed hint only means the account is read on its normal schedule.
      }
    }
    return c.body(null, 204);
  });

  return app;
}
