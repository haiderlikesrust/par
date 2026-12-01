import type { TierId } from './config';
import type { ReasonCode } from './coverage';
import type { QueueStatus } from './queue';

/**
 * Contract between the keeper's read API and the web app.
 * Every response says which mode produced it, so demo data can never be
 * mistaken for real money.
 */

export type KeeperMode = 'demo' | 'dry-run' | 'live';

export interface Envelope {
  mode: KeeperMode;
  /** When this answer was computed, ms. */
  asOf: number;
}

export interface TierView {
  id: TierId;
  name: string;
  minSupplyPct: number;
  /** Whole tokens needed, null until the token is configured. */
  minTokens: number | null;
  minUsd: number | null;
  /** Rescues one position may receive. null means no limit. */
  rescuesPerPosition: number | null;
  /** Optional dollar cap per window. null means none. */
  weeklyCapUsd: number | null;
  holders: number;
}

export interface ConfigResponse extends Envelope {
  tiers: TierView[];
  bagValueCapPct: number;
  minHoldHours: number;
  rampDays: number;
  budgetWindowDays: number;
  triggerBufferPct: number;
  triggerRatio: number;
  targetBufferPct: number;
  targetRatio: number;
  /** Smallest top-up worth sending, in USD. */
  minTopUpUsd: number;
  coveredCoins: string[];
  /** Share of cross exposure that must sit in covered markets, 0..1. */
  minCoveredNotionalShare: number;
  /** A position must be seen this many times, and this long without growing, before a rescue. */
  seasoningPolls: number;
  seasoningMinutes: number;
  /** Collateral withdrawn inside this window is subtracted from a top-up. */
  outflowLookbackHours: number;
  /** Withdrawing inside this window after a rescue suspends cover… */
  postRescueWatchHours: number;
  /** …for this long. */
  suspensionDays: number;
  protectionShare: number;
  dailyPoolSpendCapPct: number;
  /** Most of the protection pool one rescue may take, in percent. */
  maxRescuePoolPct: number;
  /** A trimmed rescue is sent only if it is at least this percent of the full top-up. */
  minRescueSharePct: number;
  minRefundPaymentUsd: number;
  /** A skipped queue entry expires after this many days. */
  pausedExpiryDays: number;
  refundIsolated: boolean;
  /** Whether Hyperliquid unified accounts are protected. */
  unifiedAccounts: 'cover' | 'exclude';
  network: 'mainnet' | 'testnet';
  /** The payout wallet on Hyperliquid, public so anyone can audit it. */
  payoutAddress: string | null;
  tokenAddress: string | null;
}

export interface SeriesPoint {
  /** Start of the day, ms. */
  ts: number;
  usd: number;
}

export interface PoolResponse extends Envelope {
  protection: { balanceUsd: number; spentTodayUsd: number; dailyRemainingUsd: number };
  /** `owedUsd` is what is still outstanding to wallets in line; `paidUsd` is everything refunded so far. */
  refund: { balanceUsd: number; owedUsd: number; paidUsd: number; waiting: number };
  totals: {
    inflowUsd: number;
    rescues: number;
    rescuedUsd: number;
    refundedUsd: number;
    walletsRescued: number;
    holdersCovered: number;
    holdersWatched: number;
  };
  /** Creator fees waiting on Elysium, not yet in the pool. */
  unclaimedFees: { hype: number; usd: number | null } | null;
  inflowDaily: SeriesPoint[];
  spendDaily: SeriesPoint[];
  paused: boolean;
  pauseReason: string | null;
}

export type ShieldStatus =
  | 'shielded'
  | 'warming-up'
  | 'not-holder'
  | 'suspended'
  | 'unsupported'
  | 'unknown';

export interface RescueView {
  id: number;
  ts: number;
  address: string;
  tier: TierId | null;
  amountUsd: number;
  /** Largest covered position at the time. */
  coin: string | null;
  ratioBefore: number;
  bufferBeforePct: number;
  status: 'sent' | 'pending' | 'would-send';
  txHash: string | null;
}

export interface QueueEntryView {
  id: number;
  /** 1-based place in line, null once settled. */
  position: number | null;
  address: string;
  tier: TierId | null;
  coin: string | null;
  lossUsd: number;
  owedUsd: number;
  paidUsd: number;
  status: QueueStatus;
  ts: number;
}

export interface WalletResponse extends Envelope {
  address: string;
  status: ShieldStatus;
  reason: ReasonCode;
  bag: { tokens: number; sharePct: number; usd: number | null };
  /** Tier the balance meets, whether or not coverage has started. */
  balanceTier: TierId | null;
  /** Tier whose budget applies now. */
  tier: TierId | null;
  heldSince: number | null;
  coverageStartsAt: number | null;
  rampPct: number;
  /** Dollar budget for the window. null in `weeklyUsd` / `remainingUsd` means no limit. */
  budget: { weeklyUsd: number | null; usedUsd: number; remainingUsd: number | null };
  /** Rescues the wallet's largest open position may receive (null: no limit) and has had. */
  rescueAllowance: { perPosition: number | null; used: number };
  suspendedUntil: number | null;
  account: {
    ratio: number;
    bufferPct: number | null;
    crossPositions: number;
    isolatedPositions: number;
    lastChecked: number | null;
  } | null;
  rescues: RescueView[];
  queue: QueueEntryView[];
}

export interface RescuesResponse extends Envelope {
  items: RescueView[];
  nextCursor: number | null;
}

export interface QueueResponse extends Envelope {
  items: QueueEntryView[];
  summary: {
    waiting: number;
    /** Still outstanding to wallets in line. */
    owedUsd: number;
    /** Everything refunded so far, settled entries included. */
    paidUsd: number;
    settled: number;
    refundPoolUsd: number;
    /** Refund-pool inflow over the last 7 days, for a rough pace figure. */
    inflow7dUsd: number;
  };
  nextCursor: number | null;
}

/** One open position of a wallet the keeper watches, as it stood at the keeper's last look. */
export interface PositionView {
  address: string;
  /** Tier whose cover applies to the wallet now. */
  tier: TierId | null;
  coin: string;
  side: 'long' | 'short';
  /** Size in the coin, always positive. */
  size: number;
  /** Notional at the keeper's last look, in USD. */
  valueUsd: number;
  entryPx: number | null;
  /** Hyperliquid's own liquidation price at the last look; null when it gave none. */
  liqPx: number | null;
  leverage: number | null;
  margin: 'cross' | 'isolated';
  /** A rescue can reach it: the wallet holds a tier, the margin is cross and the market is covered. */
  shielded: boolean;
  /** When the keeper first saw the position at this size or smaller, ms. */
  openedAt: number;
  /** When the keeper last read it, ms. */
  checkedAt: number;
}

export interface PositionsResponse extends Envelope {
  /** Largest first. */
  items: PositionView[];
  /** Over every open position, not only the ones listed. */
  summary: { positions: number; wallets: number; longUsd: number; shortUsd: number };
}

export type ActivityType = 'rescue' | 'refund' | 'liquidation' | 'deposit' | 'pause' | 'resume';

export interface ActivityView {
  id: number;
  ts: number;
  type: ActivityType;
  address: string | null;
  amountUsd: number | null;
  coin: string | null;
  note: string | null;
}

export interface ActivityResponse extends Envelope {
  items: ActivityView[];
}

export interface TokenResponse extends Envelope {
  /** False until a token address is configured; fields below are then sample or null. */
  configured: boolean;
  address: string | null;
  symbol: string;
  name: string;
  priceUsd: number | null;
  marketCapUsd: number | null;
  volume24hUsd: number | null;
  change24hPct: number | null;
  holders: number | null;
  feePct: number;
  buyUrl: string | null;
  tiers: TierView[];
}

export interface HealthResponse extends Envelope {
  ok: boolean;
  keeperHeartbeat: number | null;
  indexerBlock: number | null;
  weightPerMin: number | null;
  paused: boolean;
}
