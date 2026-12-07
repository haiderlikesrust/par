import type { TokenFacts, TokenFeed } from '../../ports';

export const SAMPLE_FACTS: TokenFacts = {
  address: '',
  name: 'Mayday',
  symbol: 'MAYDAY',
  priceUsd: 0.0058,
  marketCapUsd: 5_800_000,
  liquidityUsd: 640_000,
  volume24hUsd: 412_000,
  change24hPct: 3.4,
  holders: 1_283,
  // The 3% fee the pool is planned with.
  feeBps: 300,
};

/** A token feed that answers from memory. */
export class FakeTokenFeed implements TokenFeed {
  factsNow: TokenFacts;
  avg: number | null;
  fail = false;

  constructor(facts: TokenFacts = { ...SAMPLE_FACTS }, avg: number | null = facts.priceUsd) {
    this.factsNow = facts;
    this.avg = avg;
  }

  async facts(): Promise<TokenFacts> {
    if (this.fail) throw new Error('token feed unavailable');
    return { ...this.factsNow };
  }

  async avgPrice24h(): Promise<number | null> {
    if (this.fail) throw new Error('token feed unavailable');
    return this.avg;
  }
}
