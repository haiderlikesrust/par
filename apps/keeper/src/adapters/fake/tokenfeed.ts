import type { TokenCard, TokenFeed } from '../../ports';

export const SAMPLE_CARD: TokenCard = {
  address: '',
  name: 'Parry',
  symbol: 'PARRY',
  supply: (1_000_000_000n * 10n ** 18n).toString(),
  burned: '0',
  priceUsd: 0.0058,
  marketCapUsd: 5_800_000,
  volume24hUsd: 412_000,
  change24hPct: 3.4,
  holders: 1_283,
  // The 3% tier $PARRY launches at.
  totalFeePips: 30_000,
  recipient: null,
  poolId: null,
  hook: null,
  launchBlock: null,
};

/** A token feed that answers from memory. */
export class FakeTokenFeed implements TokenFeed {
  cardNow: TokenCard;
  avg: number | null;
  holders: { address: string; balance: bigint }[] = [];
  protocol: string[] = [];
  fail = false;

  constructor(card: TokenCard = { ...SAMPLE_CARD }, avg: number | null = card.priceUsd) {
    this.cardNow = card;
    this.avg = avg;
  }

  async card(): Promise<TokenCard> {
    if (this.fail) throw new Error('token feed unavailable');
    return { ...this.cardNow };
  }

  async avgPrice24h(): Promise<number | null> {
    if (this.fail) throw new Error('token feed unavailable');
    return this.avg;
  }

  async topHolders(limit: number): Promise<{ address: string; balance: bigint }[]> {
    if (this.fail) throw new Error('token feed unavailable');
    return this.holders.slice(0, limit);
  }

  async protocolAddresses(): Promise<string[]> {
    return [...this.protocol];
  }
}
