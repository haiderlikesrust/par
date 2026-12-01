import type { TokenCard, TokenFeed } from '../../ports';
import { isAddress, norm } from '../../util';

const TIMEOUT_MS = 10_000;

const numOrNull = (v: unknown): number | null => {
  if (v === null || v === undefined) return null;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : null;
};

const strOrNull = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null);

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * Montra's public launchpad API (GET, no key). Used for display data, the
 * averaged token price and a cross-check of the holder index. Nothing here
 * decides a transfer on its own.
 */
export class MontraFeed implements TokenFeed {
  private readonly base: string;
  private readonly token: string;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: { baseUrl: string; token: string; fetchImpl?: typeof fetch }) {
    this.base = opts.baseUrl.replace(/\/$/, '');
    this.token = norm(opts.token);
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  private async get(path: string): Promise<unknown> {
    const res = await this.fetchImpl(`${this.base}${path}`, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`Montra ${path}: HTTP ${res.status}`);
    return res.json();
  }

  async card(): Promise<TokenCard> {
    const raw = await this.get(`/api/tokens/${this.token}`);
    if (!isObject(raw) || typeof raw['address'] !== 'string') throw new Error('Montra token card: unexpected shape');
    const pool = isObject(raw['pool']) ? raw['pool'] : {};
    const quote = isObject(raw['quote']) ? raw['quote'] : {};
    return {
      address: norm(raw['address']),
      name: strOrNull(raw['name']) ?? '',
      symbol: strOrNull(raw['symbol']) ?? '',
      supply: strOrNull(raw['supply']) ?? '0',
      burned: strOrNull(raw['burned']) ?? '0',
      priceUsd: numOrNull(raw['priceUsd']),
      marketCapUsd: numOrNull(raw['marketCapUsd']),
      volume24hUsd: numOrNull(raw['volume24hUsd']),
      change24hPct: numOrNull(raw['change24hPct']),
      holders: numOrNull(raw['holders']),
      totalFeePips: numOrNull(raw['totalFeePips']) ?? numOrNull(pool['totalFeePips']) ?? 0,
      recipient: strOrNull(raw['recipient']),
      poolId: strOrNull(raw['poolId']),
      hook: strOrNull(pool['hook']),
      launchBlock: numOrNull(raw['launchBlock']),
      quoteNative: typeof quote['native'] === 'boolean' ? quote['native'] : null,
    };
  }

  /** Mean of the last 24 hourly closes, each converted with that hour's quote price. */
  async avgPrice24h(): Promise<number | null> {
    const raw = await this.get(`/api/tokens/${this.token}/candles?interval=1h&limit=24`);
    const candles = isObject(raw) && Array.isArray(raw['candles']) ? raw['candles'] : [];
    let sum = 0;
    let n = 0;
    for (const c of candles) {
      if (!isObject(c)) continue;
      const close = numOrNull(c['close']);
      const quoteUsd = numOrNull(c['quoteUsd']);
      if (close === null || quoteUsd === null || close <= 0 || quoteUsd <= 0) continue;
      sum += close * quoteUsd;
      n++;
    }
    return n > 0 ? sum / n : null;
  }

  async topHolders(limit: number): Promise<{ address: string; balance: bigint }[]> {
    const raw = await this.get(`/api/tokens/${this.token}/holders?limit=${Math.max(1, Math.min(200, Math.floor(limit)))}`);
    const list = isObject(raw) && Array.isArray(raw['holders']) ? raw['holders'] : [];
    const out: { address: string; balance: bigint }[] = [];
    for (const h of list) {
      if (!isObject(h) || !isAddress(h['address']) || typeof h['balance'] !== 'string') continue;
      try {
        out.push({ address: norm(h['address']), balance: BigInt(h['balance']) });
      } catch {
        // Not an integer string: skip it.
      }
    }
    return out;
  }

  async protocolAddresses(): Promise<string[]> {
    const raw = await this.get('/api/config');
    const contracts = isObject(raw) && isObject(raw['contracts']) ? raw['contracts'] : {};
    const out = new Set<string>();
    for (const v of Object.values(contracts)) {
      if (isAddress(v)) out.add(norm(v));
      else if (Array.isArray(v)) for (const x of v) if (isAddress(x)) out.add(norm(x));
    }
    return [...out];
  }
}
