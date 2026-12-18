import { Hono, type Context } from 'hono';
import { cors } from 'hono/cors';
import { coinMessage, isCoinDetails, isProfileDetails, profileMessage, usernameKey, usernameProblem } from '@app/shared';
import { COIN_KV, COIN_MAX_AGE_MS, MAX_COIN_WAITING, SIGNER_KV, signedBy } from '../coin';
import type { KeeperConfig } from '../config';
import type { Store } from '../db';
import type { Clock } from '../ports';
import { MAX_PROFILE_WAITING, PROFILE_KV, PROFILE_MAX_AGE_MS } from '../profile';
import { isAddress, norm } from '../util';
import { profileView, profilesView, resolveId, searchView, tradesView } from './explorer';
import {
  activityView,
  coinView,
  configView,
  dailyView,
  healthView,
  leadersView,
  poolView,
  positionsView,
  proofView,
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
  /** Leaves a "read this wallet's account sooner" note for the keeper. */
  hint: (address: string, ts: number) => void;
  /** Leaves the coin's description and links for the keeper to check. It decides nothing either. */
  coinTry?: (id: string, value: string) => void;
  /** Leaves a wallet's profile for the keeper to check. It decides nothing either: the keeper keeps it on the wallet's own signature. */
  profileTry?: (address: string, value: string) => void;
  clock?: Clock;
}

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
const HINTS_PER_MINUTE = 10;
const SAVES_PER_MINUTE = 6;
const PROFILE_SAVES_PER_MINUTE = 6;
/** A name is 3 to 20 characters and an address at most 44: nothing longer can be either. */
const MAX_ID = 44;

class HttpError extends Error {
  readonly status: 400 | 404 | 409 | 429 | 503;
  readonly code: string;

  constructor(status: 400 | 404 | 409 | 429 | 503, code: string, message: string) {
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

/** A whole number of days from 1 to `max`, or the fallback when none is given. */
function parseDays<T extends number | null>(raw: string | undefined, max: number, fallback: T): number | T {
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > max) throw new HttpError(400, 'bad_request', `days must be a whole number from 1 to ${max}`);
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
 * request can make the keeper send money. It writes three kinds of note for
 * the keeper to read, and none decides anything: a hint to look at a holder
 * sooner, the coin's description, and a wallet's profile.
 */
export function createApp(deps: ApiDeps): Hono {
  const { cfg } = deps;
  const clock = deps.clock ?? { now: () => Date.now() };
  const app = new Hono();
  const cache = new Map<string, { exp: number; body: string }>();
  const hintBuckets = new Map<string, { count: number; resetAt: number }>();
  const saveBuckets = new Map<string, { count: number; resetAt: number }>();
  const coinBuckets = new Map<string, { count: number; resetAt: number }>();
  const profileBuckets = new Map<string, { count: number; resetAt: number }>();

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

  /**
   * The collector wallet, when it is known: from this process's own settings, or as the keeper wrote
   * it in the database. A request that wallet did not sign is turned away here and never stored, so
   * nobody else can fill the keeper's reading list or write over the owner's request. This is a
   * filter and not the decision: the keeper checks the signature again, and the chain.
   */
  const signerOf = (e: ViewEnv): string | null => {
    const known = cfg.collector.collectorAddress ?? e.db.kvGet(SIGNER_KV);
    return isAddress(known) ? known : null;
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

  /* The books: what came in, every payment out with its transaction, and the same by day and by wallet. */
  app.get('/v1/proof', (c) => {
    const limit = parseLimit(c.req.query('limit'));
    const cursor = parseCursor(c.req.query('cursor'));
    return cached(c, 3_000, (now) => proofView(env(), now, cursor, limit));
  });

  app.get('/v1/daily', (c) => {
    const days = parseDays(c.req.query('days'), 90, 30);
    return cached(c, 5_000, (now) => dailyView(env(), now, days));
  });

  app.get('/v1/leaders', (c) => {
    // No `days`: since the beginning.
    const days = parseDays(c.req.query('days'), 365, null);
    return cached(c, 5_000, (now) => leadersView(env(), now, days));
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

  /*
   * The coin's description and links. Nothing is decided here: the save is left for the keeper, which
   * keeps it only on the collector wallet's signature. The site's token.json
   * reads what was kept from the GET.
   */
  app.get('/v1/coin', (c) => cached(c, 1_000, (now) => coinView(env(), now)));

  app.post('/v1/coin', async (c) => {
    const now = clock.now();
    const ip = clientIp(c);
    let bucket = coinBuckets.get(ip);
    if (!bucket || bucket.resetAt <= now) {
      bucket = { count: 0, resetAt: now + 60_000 };
      coinBuckets.set(ip, bucket);
      if (coinBuckets.size > 10_000) {
        for (const [k, v] of coinBuckets) if (v.resetAt <= now) coinBuckets.delete(k);
      }
    }
    bucket.count++;
    if (bucket.count > SAVES_PER_MINUTE) throw new HttpError(429, 'rate_limited', 'Too many tries. Wait a minute.');

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      throw new HttpError(400, 'bad_request', 'body must be JSON');
    }
    const sent = (typeof body === 'object' && body !== null ? body : {}) as { details?: unknown; at?: unknown; signature?: unknown };
    if (!isCoinDetails(sent.details)) throw new HttpError(400, 'bad_details', 'The description or one of the links is not in the form the page sends.');
    if (typeof sent.at !== 'number' || !Number.isSafeInteger(sent.at) || Math.abs(now - sent.at) > COIN_MAX_AGE_MS) {
      throw new HttpError(400, 'bad_time', 'The save was signed too long ago, or this computer\u2019s clock is wrong. Press save again.');
    }
    if (typeof sent.signature !== 'string' || !/^[A-Za-z0-9+/]{86}==$/.test(sent.signature)) {
      throw new HttpError(400, 'bad_signature', 'signature must be the 64 bytes of a wallet signature, in base64');
    }

    const e = env();
    if (cfg.mode === 'demo') throw new HttpError(409, 'demo_mode', 'The keeper is running the demo. Set KEEPER_MODE to dry-run or live first.');
    const said = e.db.kvGet(COIN_KV.listening);
    if (said !== 'yes') throw new HttpError(409, 'not_listening', said ?? 'The keeper has not said it is ready. Is it running?');
    const d = sent.details;
    const signer = signerOf(e);
    if (signer && !signedBy(signer, coinMessage(cfg.network, { description: d.description, website: d.website, x: d.x, telegram: d.telegram }, sent.at), sent.signature)) {
      throw new HttpError(400, 'not_signed', 'This was not signed by the collector wallet.');
    }
    const waiting = e.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM meta_kv WHERE key LIKE ?', `${COIN_KV.tryPrefix}%`)?.n ?? 0;
    if (waiting >= MAX_COIN_WAITING) throw new HttpError(429, 'busy', 'The keeper is still reading earlier saves. Try again in a moment.');
    if (!deps.coinTry) throw new HttpError(503, 'unavailable', 'this API cannot pass a description on');
    // The key is the start of the signature: a second press of the same save lands on the same row.
    deps.coinTry(sent.signature.slice(0, 24), JSON.stringify({ details: { description: d.description, website: d.website, x: d.x, telegram: d.telegram }, at: sent.at, signature: sent.signature }));
    return c.json({ status: 'checking' }, 202);
  });

  /*
   * The explorer: profiles, the trades the scan recorded, and a search over
   * both. All of it is read from the database. Saving a profile goes the way
   * the coin's description does: left here, kept by the keeper on the
   * wallet's own signature. A profile is a name and a line of text; no
   * request here can make the keeper send money.
   */

  /** The explorer's tables exist once a keeper that keeps profiles has started on this database. */
  const explorer = (): ViewEnv => {
    const e = env();
    if (e.db.kvGet(PROFILE_KV.listening) !== 'yes') {
      throw new HttpError(503, 'unavailable', 'The keeper has not started the explorer yet. Is it running the current version?');
    }
    return e;
  };

  app.get('/v1/profile/:id', (c) => {
    const raw = norm(c.req.param('id'));
    if (raw.length < 3 || raw.length > MAX_ID) throw new HttpError(400, 'bad_request', 'a profile is asked for by its name or by a Solana address');
    return cached(c, 2_000, (now) => {
      const e = explorer();
      const address = resolveId(e, raw);
      if (!address) throw new HttpError(404, 'not_found', 'Nobody has that name.');
      return profileView(e, now, address);
    });
  });

  app.get('/v1/trades', (c) => {
    const limit = parseLimit(c.req.query('limit'));
    const cursor = parseCursor(c.req.query('cursor'));
    const of = c.req.query('address');
    if (of !== undefined && of !== '' && !isAddress(of)) throw new HttpError(400, 'bad_address', 'address must be a Solana address: base58, 32 bytes');
    const address = of ? norm(of) : null;
    return cached(c, 3_000, (now) => tradesView(explorer(), now, address, cursor, limit));
  });

  app.get('/v1/profiles', (c) => {
    const limit = parseLimit(c.req.query('limit'), 20);
    return cached(c, 5_000, (now) => profilesView(explorer(), now, limit));
  });

  app.get('/v1/search', (c) => {
    const q = (c.req.query('q') ?? '').slice(0, 64);
    return cached(c, 3_000, (now) => searchView(explorer(), now, q));
  });

  app.post('/v1/profile', async (c) => {
    const now = clock.now();
    const ip = clientIp(c);
    let bucket = profileBuckets.get(ip);
    if (!bucket || bucket.resetAt <= now) {
      bucket = { count: 0, resetAt: now + 60_000 };
      profileBuckets.set(ip, bucket);
      if (profileBuckets.size > 10_000) {
        for (const [k, v] of profileBuckets) if (v.resetAt <= now) profileBuckets.delete(k);
      }
    }
    bucket.count++;
    if (bucket.count > PROFILE_SAVES_PER_MINUTE) throw new HttpError(429, 'rate_limited', 'Too many tries. Wait a minute.');

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      throw new HttpError(400, 'bad_request', 'body must be JSON');
    }
    const sent = (typeof body === 'object' && body !== null ? body : {}) as { address?: unknown; details?: unknown; at?: unknown; signature?: unknown };
    if (!isAddress(sent.address)) throw new HttpError(400, 'bad_address', 'address must be a Solana address: base58, 32 bytes');
    const address = norm(sent.address);
    if (!isProfileDetails(sent.details)) {
      const name = typeof sent.details === 'object' && sent.details !== null ? (sent.details as { username?: unknown }).username : undefined;
      throw new HttpError(400, 'bad_details', (typeof name === 'string' ? usernameProblem(name) : null) ?? 'The profile is not in the form the page sends.');
    }
    if (typeof sent.at !== 'number' || !Number.isSafeInteger(sent.at) || Math.abs(now - sent.at) > PROFILE_MAX_AGE_MS) {
      throw new HttpError(400, 'bad_time', 'The save was signed too long ago, or this computer\u2019s clock is wrong. Press save again.');
    }
    if (typeof sent.signature !== 'string' || !/^[A-Za-z0-9+/]{86}==$/.test(sent.signature)) {
      throw new HttpError(400, 'bad_signature', 'signature must be the 64 bytes of a wallet signature, in base64');
    }
    const d = sent.details;
    const details = { username: d.username, bio: d.bio, x: d.x };

    const e = explorer();
    // A filter and not the decision: the keeper checks the signature again, and the name.
    if (!signedBy(address, profileMessage(cfg.network, address, details, sent.at), sent.signature)) {
      throw new HttpError(400, 'not_signed', 'This was not signed by that wallet.');
    }
    const holder = e.db.get<{ address: string }>('SELECT address FROM profiles WHERE name_key = ?', usernameKey(details.username));
    if (holder && holder.address !== address) throw new HttpError(409, 'taken', 'That name is taken.');
    const waiting = e.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM meta_kv WHERE key LIKE ?', `${PROFILE_KV.tryPrefix}%`)?.n ?? 0;
    if (waiting >= MAX_PROFILE_WAITING) throw new HttpError(429, 'busy', 'The keeper is still reading earlier saves. Try again in a moment.');
    if (!deps.profileTry) throw new HttpError(503, 'unavailable', 'this API cannot pass a profile on');
    deps.profileTry(address, JSON.stringify({ details, at: sent.at, signature: sent.signature }));
    return c.json({ status: 'checking' }, 202);
  });

  return app;
}
