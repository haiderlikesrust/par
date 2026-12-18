import type { Logger } from '../../log';
import type { Clock, TokenFacts, TokenFeed } from '../../ports';
import { HOUR, MINUTE, errMsg } from '../../util';
import { JupiterBusy, type JupiterApi } from './jupiter-api';

/** pump.fun's creator fee rate changes with the coin's market value, slowly: it is read again this often. */
const FEE_RATE_FRESH_MS = 15 * MINUTE;

export interface LiveTokenFeedOptions {
  /** The token's mint. */
  mint: string;
  /** Shared with the fee collector's swapper, so both stay inside one rate limit. */
  jupiter: JupiterApi;
  /** The share of every trade pump.fun pays the coin's creator right now, in basis points. Read from the chain. */
  feeRate?: () => Promise<number>;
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

/**
 * The token's market facts for the site: Jupiter's token search (name, price,
 * market value, liquidity, volume, holders, the day's change), which lists a
 * pump.fun coin on its curve and after it graduates, and pump.fun's creator
 * fee rate, read from the chain.
 *
 * Nothing here decides anything about money. The collector reads the fees
 * from the chain itself; this is only what a visitor sees. So the fee rate
 * failing costs one figure, never an error. pump.fun publishes no price
 * candles, so the day's average is worked out by the keeper from its own
 * samples (`avgPrice24h` here answers that it has none).
 */
export class LiveTokenFeed implements TokenFeed {
  private readonly mint: string;
  private readonly jupiter: JupiterApi;
  private readonly feeRate: (() => Promise<number>) | null;
  private readonly clock: Clock;
  private readonly log: Logger;
  private rate: { bps: number; at: number } | null = null;
  private lastWarn: Record<string, number> = {};

  constructor(opts: LiveTokenFeedOptions) {
    this.mint = opts.mint;
    this.jupiter = opts.jupiter;
    this.feeRate = opts.feeRate ?? null;
    this.clock = opts.clock;
    this.log = opts.log;
  }

  async facts(): Promise<TokenFacts> {
    let token: JupiterToken | null;
    try {
      token = await this.jupiterToken();
    } catch (e) {
      // Being asked to slow down is not worth a line: the next read is minutes away anyway.
      if (!(e instanceof JupiterBusy)) this.warn('jupiter', "Jupiter's token data could not be read", e);
      throw new Error(`Jupiter: ${errMsg(e)}`);
    }
    if (!token) throw new Error('Jupiter does not list the token yet');
    return {
      address: this.mint,
      name: token.name ?? '',
      symbol: token.symbol ?? '',
      priceUsd: token.priceUsd,
      marketCapUsd: token.marketCapUsd,
      liquidityUsd: token.liquidityUsd,
      volume24hUsd: token.volume24hUsd,
      change24hPct: token.change24hPct,
      holders: token.holders,
      feeBps: await this.creatorFeeBps(),
    };
  }

  /** pump.fun publishes no candles. The keeper averages its own samples instead. */
  async avgPrice24h(): Promise<number | null> {
    return null;
  }

  /** The creator fee rate, read at most every quarter of an hour. Null when it cannot be read. */
  private async creatorFeeBps(): Promise<number | null> {
    if (!this.feeRate) return null;
    const now = this.clock.now();
    if (this.rate && now - this.rate.at < FEE_RATE_FRESH_MS) return this.rate.bps;
    try {
      const bps = await this.feeRate();
      if (!Number.isFinite(bps) || bps < 0) return this.rate?.bps ?? null;
      this.rate = { bps, at: now };
      return bps;
    } catch (e) {
      this.warn('fee', "pump.fun's creator fee rate could not be read", e);
      return this.rate?.bps ?? null;
    }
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

  /** The same source failing every five minutes is said once an hour. */
  private warn(key: string, message: string, e: unknown): void {
    const now = this.clock.now();
    if (now - (this.lastWarn[key] ?? Number.NEGATIVE_INFINITY) < HOUR) return;
    this.lastWarn[key] = now;
    this.log.warn(message, { error: errMsg(e) });
  }
}
