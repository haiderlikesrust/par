/**
 * Protection rules. Every number that decides who gets paid, and how much,
 * lives here so it can be tuned in one place once the token's supply, price
 * and volume are known.
 */

export type TierId = 'bronze' | 'silver' | 'gold';

export interface TierDef {
  id: TierId;
  name: string;
  /** Minimum bag as a percent of circulating supply (0.1 means 0.1%). */
  minSupplyPct: number;
  /**
   * How many times one position can be rescued before it is left to the
   * refund queue. null means no limit. This is what sets the tiers apart.
   */
  rescuesPerPosition: number | null;
  /** Optional: most the pool will spend on one wallet per budget window, in USD. 0 means no cap. */
  weeklyCapUsd: number;
}

export interface ProtectionConfig {
  tiers: TierDef[];
  /** Optional: a wallet's budget never exceeds this percent of its bag's USD value. 0 means no cap. */
  bagValueCapPct: number;
  /** Tokens must be held this long before any coverage starts. 0 means cover starts at once. */
  minHoldHours: number;
  /** Budget ramps linearly from 0 to full over this many days of holding. 0 means no ramp. */
  rampDays: number;
  /**
   * Length of the rolling window over which what a wallet has received is
   * counted: its dollar budget, and the top-ups taken off a refund when it
   * is liquidated.
   */
  budgetWindowDays: number;

  /** Rescue fires when the price buffer falls to this percent of notional… */
  triggerBufferPct: number;
  /** …or when maintenance margin / account value reaches this ratio. */
  triggerRatio: number;
  /** A rescue restores at least this price buffer (percent of notional)… */
  targetBufferPct: number;
  /** …and brings the ratio down to at most this. */
  targetRatio: number;
  /** Smallest transfer worth sending, in USD. */
  minTopUpUsd: number;

  /** Markets the pool covers, by coin. `*` covers every market the terminal lists. */
  coveredCoins: string[];
  /** Share of cross notional that must sit in covered coins for a rescue. */
  minCoveredNotionalShare: number;
  /** A position must have been seen this many times, and gone this many minutes (0: no wait), without growing. */
  seasoningPolls: number;
  seasoningMinutes: number;

  /** Collateral withdrawn from the exchange within this window is subtracted from a top-up. */
  outflowLookbackHours: number;
  /**
   * Taking the money out within this window after a rescue suspends coverage:
   * a withdrawal, or a higher leverage setting on a cross position, which
   * frees the same margin.
   */
  postRescueWatchHours: number;
  /** …for this long. */
  suspensionDays: number;

  /** Share of each deposit that funds live protection; the rest funds refunds. */
  protectionShare: number;
  /**
   * Pacing: each pool may spend at most this percent of its balance per day.
   * 100 means no daily limit: a pool pays out whatever it holds, as it arrives.
   */
  dailyPoolSpendCapPct: number;
  /**
   * Pacing: one rescue may take at most this percent of the protection pool.
   * A rescue this cap would leave too small to help is not sent at all.
   */
  maxRescuePoolPct: number;
  /**
   * A rescue is sent only where the account's own margin rules leave room to
   * restore at least this much, in percent of notional. A top-up may not
   * lift an account past the margin its positions require, and at high
   * leverage that is barely above the liquidation level: less room than this
   * and the account is left to the refund queue. 0 switches the check off:
   * a rescue is then sent at every setting, and where a top-up can restore
   * little it fires closer to liquidation (`triggerBufferOf`).
   */
  minRestoredBufferPct: number;
  /**
   * A rescue that a limit has trimmed is sent only if it is still at least
   * this percent of the full top-up. Less than that would not do enough of
   * the job to be worth the money, so nothing is sent and the position is
   * left to the refund queue. This is why a position much larger than the
   * pool is not rescued until the pool grows. 0 switches the check off.
   */
  minRescueSharePct: number;

  /** Smallest refund payment worth sending, in USD. */
  minRefundPaymentUsd: number;
  /** A queue entry skipped for this long (wallet no longer holds its tier) expires. */
  pausedExpiryDays: number;
  /** Whether liquidations of isolated positions enter the refund queue. */
  refundIsolated: boolean;
}

export const DEFAULT_CONFIG: ProtectionConfig = {
  // Tiers differ by how many times a position is rescued. There is no
  // weekly or monthly dollar limit: the pool is the only budget.
  tiers: [
    { id: 'bronze', name: 'Bronze', minSupplyPct: 0.1, rescuesPerPosition: 2, weeklyCapUsd: 0 },
    { id: 'silver', name: 'Silver', minSupplyPct: 1, rescuesPerPosition: 5, weeklyCapUsd: 0 },
    { id: 'gold', name: 'Gold', minSupplyPct: 2, rescuesPerPosition: null, weeklyCapUsd: 0 },
  ],
  bagValueCapPct: 0,
  // Cover starts the moment a wallet holds a tier, at the full budget.
  // Raising either of these is the main defence against a bag being moved
  // between wallets to draw its weekly budget more than once.
  minHoldHours: 0,
  rampDays: 0,
  budgetWindowDays: 7,

  // A top-up takes about half a minute to show in an account on the
  // exchange, and price keeps moving while it is on its way. So the trigger
  // sits well clear of liquidation: 1.2% of room left, not a few tenths.
  triggerBufferPct: 1.2,
  triggerRatio: 0.9,
  // Generous on purpose: a rescue restores real room, up to the most an
  // account can hold without the top-up becoming withdrawable.
  targetBufferPct: 3,
  targetRatio: 0.6,
  minTopUpUsd: 5,

  // Every market the terminal lists, the thin ones too. With no dollar limit
  // per wallet, what bounds a loss there is the size of the pools, and the most
  // one rescue may take. On a thin book two wallets of one person can trade
  // with each other away from the mark price, which is worth watching for.
  coveredCoins: ['*'],
  minCoveredNotionalShare: 0.8,
  // No waiting time (the owner's decision, 2026-12-18; it was 5 minutes): a
  // position can be rescued once the scan has seen it twice at its current
  // size, which takes seconds. What this gives up: the wait is what stopped a
  // position being opened at the edge of liquidation just to draw a top-up.
  // The tier's rescues per position and the pool share per rescue still bound it.
  seasoningPolls: 2,
  seasoningMinutes: 0,

  outflowLookbackHours: 24,
  postRescueWatchHours: 72,
  suspensionDays: 30,

  protectionShare: 0.7,
  // No daily limit: nothing is held back for a later day. Refunds go out as
  // fees come in, and rescues are sent while the pool has the money.
  dailyPoolSpendCapPct: 100,
  // Pacing, so one position cannot take the pool: no single rescue above a
  // quarter of it. It was 5% until 2026-12-18 (the owner's decision): with a
  // pool of a hundred-odd dollars that sent $6 at most, under half of what
  // any 100x position of real size needs, so nothing was sent at all. What a
  // quarter gives up: a few rescues of one large position can take most of
  // the pool, and Gold has no count of rescues per position.
  maxRescuePoolPct: 25,
  // Off: a rescue is sent at every leverage setting, 100x included (the
  // owner's decision, 2026-12-18; it was 2.4, which left settings above 33x
  // on BTC, ETH and SOL to the refund queue). A rescue must still put back at
  // least as much room again as the account had left when it fired, so where
  // a top-up can restore less than twice the trigger, the rescue fires at
  // half of what it can restore: see `triggerBufferOf`. At 100x that is 0.2%
  // from liquidation, and the top-up restores 0.4%.
  minRestoredBufferPct: 0,
  // And never too little: a rescue those limits cut below half of what the
  // position needs is not sent. Very large positions wait for the pool to grow.
  minRescueSharePct: 50,

  minRefundPaymentUsd: 1,
  pausedExpiryDays: 30,
  refundIsolated: true,
};

/**
 * Returns every problem with a config, empty when it is sound. The keeper
 * refuses to start on a config that fails this.
 */
export function validateConfig(cfg: ProtectionConfig): string[] {
  const problems: string[] = [];
  const t = cfg.tiers;

  if (t.length === 0) problems.push('at least one tier is required');
  for (let i = 0; i < t.length; i++) {
    const tier = t[i]!;
    if (!(tier.minSupplyPct > 0 && tier.minSupplyPct <= 100)) {
      problems.push(`tier ${tier.id}: minSupplyPct must be in (0, 100]`);
    }
    if (!(tier.weeklyCapUsd >= 0)) problems.push(`tier ${tier.id}: weeklyCapUsd cannot be negative`);
    const r = tier.rescuesPerPosition;
    if (r !== null && !(Number.isInteger(r) && r >= 1)) {
      problems.push(`tier ${tier.id}: rescuesPerPosition must be a whole number of at least 1, or null for no limit`);
    }
    const prev = t[i - 1];
    if (prev) {
      if (tier.minSupplyPct <= prev.minSupplyPct) {
        problems.push(`tier ${tier.id}: tiers must be ordered by rising minSupplyPct`);
      }
      // A bigger bag must never be rescued fewer times than a smaller one.
      const pr = prev.rescuesPerPosition;
      if (r !== null && (pr === null || r < pr)) {
        problems.push(`tier ${tier.id}: rescuesPerPosition is lower than ${prev.id}'s`);
      }
      if (tier.weeklyCapUsd > 0 && prev.weeklyCapUsd === 0) {
        problems.push(`tier ${tier.id}: has a dollar cap while the smaller tier ${prev.id} has none`);
      }
      if (tier.weeklyCapUsd > 0 && prev.weeklyCapUsd > 0) {
        // If a smaller tier paid more per token, splitting one bag across
        // many wallets would multiply its coverage.
        const perToken = tier.weeklyCapUsd / tier.minSupplyPct;
        const prevPerToken = prev.weeklyCapUsd / prev.minSupplyPct;
        if (perToken < prevPerToken) {
          problems.push(
            `tier ${tier.id}: cap per token is lower than ${prev.id}'s, which rewards splitting a bag across wallets`,
          );
        }
      }
    }
  }

  if (!(cfg.bagValueCapPct >= 0)) problems.push('bagValueCapPct cannot be negative');
  if (cfg.minHoldHours < 0) problems.push('minHoldHours cannot be negative');
  if (!(cfg.rampDays >= 0)) problems.push('rampDays cannot be negative');
  if (!(cfg.budgetWindowDays > 0)) problems.push('budgetWindowDays must be positive');

  if (!(cfg.triggerBufferPct > 0)) problems.push('triggerBufferPct must be positive');
  if (!(cfg.triggerRatio > 0.5 && cfg.triggerRatio < 1)) {
    problems.push('triggerRatio must be between 0.5 and 1');
  }
  if (!(cfg.targetBufferPct > cfg.triggerBufferPct)) {
    problems.push('targetBufferPct must be above triggerBufferPct, or a rescue re-fires at once');
  }
  // No floor is needed on the target ratio: a top-up is capped at the margin
  // the positions require whatever the target says.
  if (!(cfg.targetRatio > 0 && cfg.targetRatio < cfg.triggerRatio)) {
    problems.push('targetRatio must be above 0 and below triggerRatio');
  }
  if (!(cfg.minTopUpUsd > 0)) problems.push('minTopUpUsd must be positive');
  if (!(cfg.minRestoredBufferPct >= 0)) problems.push('minRestoredBufferPct cannot be negative');
  if (cfg.minRestoredBufferPct > 0) {
    // Room that does not clear the trigger would only buy a rescue that fires again at once.
    if (!(cfg.minRestoredBufferPct > cfg.triggerBufferPct)) {
      problems.push('minRestoredBufferPct must be above triggerBufferPct, or 0 to switch it off');
    }
    if (!(cfg.minRestoredBufferPct <= cfg.targetBufferPct)) {
      problems.push('minRestoredBufferPct cannot be above targetBufferPct');
    }
  }

  if (cfg.coveredCoins.length === 0) problems.push('coveredCoins cannot be empty');
  if (!(cfg.minCoveredNotionalShare > 0 && cfg.minCoveredNotionalShare <= 1)) {
    problems.push('minCoveredNotionalShare must be in (0, 1]');
  }
  if (!(cfg.protectionShare >= 0 && cfg.protectionShare <= 1)) {
    problems.push('protectionShare must be between 0 and 1');
  }
  if (!(cfg.dailyPoolSpendCapPct > 0 && cfg.dailyPoolSpendCapPct <= 100)) {
    problems.push('dailyPoolSpendCapPct must be in (0, 100]');
  }
  if (!(cfg.maxRescuePoolPct > 0 && cfg.maxRescuePoolPct <= 100)) {
    problems.push('maxRescuePoolPct must be in (0, 100]');
  }
  if (!(cfg.minRescueSharePct >= 0 && cfg.minRescueSharePct <= 100)) {
    problems.push('minRescueSharePct must be between 0 and 100');
  }
  if (!(cfg.minRefundPaymentUsd > 0)) problems.push('minRefundPaymentUsd must be positive');

  return problems;
}

export function assertConfig(cfg: ProtectionConfig): ProtectionConfig {
  const problems = validateConfig(cfg);
  if (problems.length > 0) {
    throw new Error(`Invalid protection config:\n- ${problems.join('\n- ')}`);
  }
  return cfg;
}

export function tierById(cfg: ProtectionConfig, id: TierId): TierDef | undefined {
  return cfg.tiers.find((t) => t.id === id);
}
