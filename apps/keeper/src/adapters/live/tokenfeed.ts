import type { Logger } from '../../log';
import type { Clock, TokenFacts, TokenFeed } from '../../ports';
import { HOUR, MINUTE, errMsg } from '../../util';
import { JupiterBusy, type JupiterApi } from './jupiter-api';
import { systemFetch, type FetchLike } from './transport';

/** Meteora's public data API for DAMM v2 pools. No key. */
export const METEORA_DATA_API = 'https://damm-v2.datapi.meteora.ag';
const TIMEOUT_MS = 15_000;
/** A SOL price read with the pool this recently is good enough to turn the day's candles into dollars. */
const SOL_PRICE_FRESH_MS = 15 * MINUTE;

export interface LiveTokenFeedOptions {
  /** The token's mint. */
  mint: string;
  /** The token's pool. Null when none is configured: liquidity, pool volume, the fee and the day's average are then unknown. */
  pool: string | null;
  /** Shared with the fee collector's swapper, so both stay inside one rate limit. */
  jupiter: JupiterApi;
  fetch?: FetchLike;
  meteoraUrl?: string;
  clock: Clock;
  log: Logger;
}

const finite = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const positive = (v: unknown): number | null => {
  const n = finite(v);
  return n !== null && n > 0 ? n : null;
};
const count = (v: unknown): number | null => {
  const n = finite(v);
  return n !== null && n >= 0 ? Math.round(n) : null;
};
const text = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);
const record = (v: unknown): Record<string, unknown> | null => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null);

/** What Jupiter's token search says about the mint, or null when it does not list it. */
interface JupiterToken {
  name: string | null;
  symbol: string | null;
  priceUsd: number | null;
  marketCapUsd: number | null;
  liquidityUsd: number | null;
  volume24hUsd: number | null;
  change24hPct: number | null;
  holders: number | null;
}

/** What Meteora says about the pool. */
interface MeteoraPool {
  name: string | null;
  symbol: string | null;
  priceUsd: number | null;
  marketCapUsd: number | null;
  holders: number | null;
  liquidityUsd: number | null;
  volume24hUsd: number | null;
  feeBps: number | null;
  solUsd: number | null;
}

/**
 * The token's market facts for the site, from two public sources that need
 * no key: Jupiter's token search (name, price, market value, holders, the
 * day's change) and Meteora's data API for our own pool (what sits in it, its
 * volume, its fee, hourly candles).
 *
 * Nothing here decides anything about money. The collector reads the pool
 * from the chain itself; this is only what a visitor sees. So a source that
 * is down costs a few figures, never an error: the other source fills what it
 * can, and only when neither answers is there nothing to show.
 */
export class LiveTokenFeed implements TokenFeed {
  private readonly mint: string;
  private readonly pool: string | null;
  private readonly jupiter: JupiterApi;
  private readonly fetchImpl: FetchLike;
  private readonly meteora: string;
  private readonly clock: Clock;
  private readonly log: Logger;
  private sol: { usd: number; at: number } | null = null;
  private lastWarn: Record<string, number> = {};

  constructor(opts: LiveTokenFeedOptions) {
    this.mint = opts.mint;
    this.pool = opts.pool;
    this.jupiter = opts.jupiter;
    this.fetchImpl = opts.fetch ?? systemFetch;
    this.meteora = (opts.meteoraUrl ?? METEORA_DATA_API).replace(/\/$/, '');
    this.clock = opts.clock;
    this.log = opts.log;
  }

  async facts(): Promise<TokenFacts> {
    let fromJupiter: JupiterToken | null = null;
    let fromMeteora: MeteoraPool | null = null;
    const failed: string[] = [];
    try {
      fromJupiter = await this.jupiterToken();
    } catch (e) {
      failed.push(`Jupiter: ${errMsg(e)}`);
      // Being asked to slow down is not worth a line: the next read is minutes away anyway.
      if (!(e instanceof JupiterBusy)) this.warn('jupiter', "Jupiter's token data could not be read", e);
    }
    if (this.pool) {
      try {
        fromMeteora = await this.meteoraPool();
      } catch (e) {
        failed.push(`Meteora: ${errMsg(e)}`);
        this.warn('meteora', "Meteora's pool data could not be read", e);
      }
    }
    if (!fromJupiter && !fromMeteora) {
      throw new Error(failed.length > 0 ? failed.join('; ') : 'neither Jupiter nor Meteora lists the token yet');
    }
    return {
      address: this.mint,
      name: fromJupiter?.name ?? fromMeteora?.name ?? '',
      symbol: fromJupiter?.symbol ?? fromMeteora?.symbol ?? '',
      priceUsd: fromJupiter?.priceUsd ?? fromMeteora?.priceUsd ?? null,
      marketCapUsd: fromJupiter?.marketCapUsd ?? fromMeteora?.marketCapUsd ?? null,
      // Our own pool's figures first: they are what the fees are earned on. Jupiter's cover every pool of the token.
      liquidityUsd: fromMeteora?.liquidityUsd ?? fromJupiter?.liquidityUsd ?? null,
      volume24hUsd: fromMeteora?.volume24hUsd ?? fromJupiter?.volume24hUsd ?? null,
      change24hPct: fromJupiter?.change24hPct ?? null,
      holders: fromJupiter?.holders ?? fromMeteora?.holders ?? null,
      feeBps: fromMeteora?.feeBps ?? null,
    };
  }

  /**
   * The mean of the last day's hourly closes, in USD. Meteora's candles are
   * priced in SOL per token, so they are turned into dollars with the SOL
   * price it gave with the pool.
   */
  async avgPrice24h(): Promise<number | null> {
    if (!this.pool) return null;
    const now = this.clock.now();
    if (!this.sol || now - this.sol.at > SOL_PRICE_FRESH_MS) await this.meteoraPool();
    const sol = this.sol;
    if (!sol) return null;
    const end = Math.floor(now / 1000);
    const start = end - (24 * HOUR) / 1000;
    const body = record(await this.meteoraGet(`/pools/${this.pool}/ohlcv`, { timeframe: '1h', start_time: String(start), end_time: String(end) }));
    const data = body && Array.isArray(body['data']) ? (body['data'] as unknown[]) : null;
    if (!data) throw new Error('Meteora candles: the answer has no list of candles');
    const closes: number[] = [];
    for (const row of data) {
      const close = positive(record(row)?.['close']);
      if (close !== null) closes.push(close);
    }
    if (closes.length === 0) return null;
    return (closes.reduce((a, b) => a + b, 0) / closes.length) * sol.usd;
  }

  private async jupiterToken(): Promise<JupiterToken | null> {
    const answer = await this.jupiter.get('/tokens/v2/search', { query: this.mint });
    if (answer.status !== 200 || !Array.isArray(answer.body)) throw new Error(`token search answered HTTP ${answer.status}`);
    // A search can return look-alikes. Only the row whose id is exactly our mint is ours.
    const row = (answer.body as unknown[]).map(record).find((r) => r !== null && r['id'] === this.mint) ?? null;
    if (!row) return null;
    const day = record(row['stats24h']);
    const buys = finite(day?.['buyVolume']);
    const sells = finite(day?.['sellVolume']);
    return {
      name: text(row['name']),
      symbol: text(row['symbol']),
      priceUsd: positive(row['usdPrice']),
      marketCapUsd: positive(row['mcap']) ?? positive(row['fdv']),
      liquidityUsd: positive(row['liquidity']),
      volume24hUsd: buys !== null || sells !== null ? (buys ?? 0) + (sells ?? 0) : null,
      change24hPct: finite(day?.['priceChange']),
      holders: count(row['holderCount']),
    };
  }

  private async meteoraPool(): Promise<MeteoraPool> {
    const body = record(await this.meteoraGet(`/pools/${this.pool}`, {}));
    const x = record(body?.['token_x']);
    const y = record(body?.['token_y']);
    if (!body || !x || !y) throw new Error('Meteora pool: the answer is not a pool');
    // The collector proves the pool against the chain. Here a wrong POOL_ADDRESS would only show another token's figures, so say so and show none.
    if (x['address'] !== this.mint) throw new Error("Meteora pool: its first token is not TOKEN_ADDRESS, so its figures are not this token's");
    const solUsd = positive(y['price']);
    if (solUsd !== null) this.sol = { usd: solUsd, at: this.clock.now() };
    const feePct = finite(record(body['pool_config'])?.['base_fee_pct']);
    return {
      name: text(x['name']),
      symbol: text(x['symbol']),
      priceUsd: positive(x['price']),
      marketCapUsd: positive(x['market_cap']),
      holders: count(x['holders']),
      liquidityUsd: finite(body['tvl']),
      volume24hUsd: finite(record(body['volume'])?.['24h']),
      feeBps: feePct !== null && feePct >= 0 ? Math.round(feePct * 100) : null,
      solUsd,
    };
  }

  private async meteoraGet(path: string, query: Record<string, string>): Promise<unknown> {
    const qs = new URLSearchParams(query).toString();
    const url = `${this.meteora}${path}${qs ? `?${qs}` : ''}`;
    let status: number;
    let body: string;
    try {
      const res = await this.fetchImpl(url, { method: 'GET', headers: { accept: 'application/json' }, signal: AbortSignal.timeout(TIMEOUT_MS) });
      status = res.status;
      body = await res.text();
    } catch (e) {
      throw new Error(`Meteora ${path.split('/').slice(0, 2).join('/')}: ${errMsg(e)}`);
    }
    if (status !== 200) throw new Error(`Meteora answered HTTP ${status}${status === 404 ? ' (it does not know this pool)' : ''}`);
    try {
      return JSON.parse(body) as unknown;
    } catch {
      throw new Error('Meteora answered something that is not JSON');
    }
  }

  /** The same source failing every five minutes is said once an hour. */
  private warn(key: string, message: string, e: unknown): void {
    const now = this.clock.now();
    if (now - (this.lastWarn[key] ?? Number.NEGATIVE_INFINITY) < HOUR) return;
    this.lastWarn[key] = now;
    this.log.warn(message, { error: errMsg(e) });
  }
}
