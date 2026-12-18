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
  /**
   * A rescue is sent only where it can restore at least this much room, in percent of notional.
   * Above the leverage setting where that stops being possible a position is refund only. 0: no such rule,
   * and a rescue is sent at every leverage setting.
   */
  minRestoredBufferPct: number;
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
  /** Withdrawing, or raising a rescued position's leverage, inside this window after a rescue suspends cover… */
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
  /**
   * The payout wallet's own hard caps, in USD, enforced where payments are signed whatever the rules say:
   * the most in one payment, the most one wallet is sent in 24 hours, and the most sent to everyone in
   * 24 hours (null: no such cap). A rescue or refund larger than these is trimmed or waits.
   */
  limits: { maxSendUsd: number; maxDestDailyUsd: number; maxAllDailyUsd: number | null };
  network: 'mainnet' | 'testnet';
  /**
   * The front-end id the keeper watches on the exchange. Cover applies to accounts opened under it and
   * to no others, so a site built for another id would show cover that never arrives.
   */
  brokerId: string;
  /** The payout wallet on Solana, public so anyone can audit it. */
  payoutAddress: string | null;
  /** The token's mint. */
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
  /** Trading fees waiting in the token's pool, not yet claimed into this one. */
  unclaimedFees: { sol: number; usd: number | null } | null;
  inflowDaily: SeriesPoint[];
  spendDaily: SeriesPoint[];
  paused: boolean;
  pauseReason: string | null;
}

export type CoverStatus = 'covered' | 'warming-up' | 'not-holder' | 'suspended' | 'unknown';

/**
 * What the pool can do for a position or an account as it stands.
 * `rescue`: a top-up can reach it, and a refund follows if it is liquidated anyway.
 * `refund`: no top-up (isolated margin, or a leverage setting that leaves no room for one), a refund if liquidated.
 * `none`: neither (no tier, cover suspended, or a market that is not covered).
 */
export type Reach = 'rescue' | 'refund' | 'none';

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
  /** The Solana transaction that carried it. */
  txHash: string | null;
  /** When the exchange showed the money in the holder's account, ms. Null until it has, and for a rehearsal. */
  arrivedAt: number | null;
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
  status: CoverStatus;
  reason: ReasonCode;
  /** Whether the wallet has a trading account on this terminal. Null until the keeper has looked. */
  hasAccount: boolean | null;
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
    /** Room before liquidation, in percent of notional. */
    bufferPct: number | null;
    /** The most room a top-up could restore at the account's leverage settings, in percent of notional. */
    restorablePct: number | null;
    /** What the pool can do for the cross account as it stands. */
    reach: Reach;
    crossPositions: number;
    isolatedPositions: number;
    lastChecked: number | null;
  } | null;
  rescues: RescueView[];
  queue: QueueEntryView[];
  /** The wallet's own open positions as the keeper last saw them, largest first. Public at the exchange. */
  positions: PositionView[];
  /**
   * Everything the pool has done for this wallet so far: rescues sent and their sum, refunds paid, and what
   * is still owed to it in the line. In a rehearsal the "sent" and "paid" figures are what would have moved.
   */
  totals: { rescues: number; rescuedUsd: number; refundedUsd: number; owedUsd: number };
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

/** One open position on this terminal, as it stood at the keeper's last look. Holders and everyone else alike. */
export interface PositionView {
  address: string;
  /** Tier whose cover applies to the wallet now. Null for a wallet that holds none. */
  tier: TierId | null;
  coin: string;
  side: 'long' | 'short';
  /** Size in the coin, always positive. */
  size: number;
  /** Notional at the keeper's last look, in USD. */
  valueUsd: number;
  entryPx: number | null;
  /** Mark price at the last look. */
  markPx: number | null;
  /** The exchange's own liquidation price at the last look; null when it gave none. */
  liqPx: number | null;
  /** How far the mark is from that price, in percent of the mark. Null when there is no such price. */
  distancePct: number | null;
  leverage: number | null;
  margin: 'cross' | 'isolated';
  reach: Reach;
  /** When the keeper first saw the position at this size or smaller, ms. */
  openedAt: number;
  /** When the keeper last read it, ms. */
  checkedAt: number;
}

export interface PositionsResponse extends Envelope {
  /** Largest first. */
  items: PositionView[];
  /** Over every open position, not only the ones listed. `covered` counts positions the pool can do something for. */
  summary: { positions: number; wallets: number; longUsd: number; shortUsd: number; covered: number };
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
  /** What sits in the token's pools, both sides, in USD. Null when unknown. */
  liquidityUsd: number | null;
  volume24hUsd: number | null;
  change24hPct: number | null;
  holders: number | null;
  /** The share of every trade that funds the pools: pump.fun's creator fee right now, in percent. */
  feePct: number;
  buyUrl: string | null;
  tiers: TierView[];
}

export interface HealthResponse extends Envelope {
  ok: boolean;
  keeperHeartbeat: number | null;
  /** The Solana slot of the last holder scan. */
  indexerSlot: number | null;
  /** When the keeper last read every open position on the terminal, ms. */
  lastScanAt: number | null;
  weightPerMin: number | null;
  paused: boolean;
  /** Why payouts are paused, in the keeper's own words. Null when they are not. */
  pauseReason: string | null;
  /** True while rescues alone are on hold: refunds still go out. */
  rescuesHeld: boolean;
}

/** One payment out of the payout wallet. */
export interface PaymentView {
  id: number;
  /** When it landed, or when it was signed if it has not yet, ms. */
  ts: number;
  kind: 'rescue' | 'refund';
  address: string;
  amountUsd: number;
  coin: string | null;
  /** `sent`: confirmed on Solana. `pending`: signed and on its way. `rehearsal`: a dry run, no money moved. */
  status: 'sent' | 'pending' | 'rehearsal';
  /** The Solana transaction, for anyone to look up. Null for a rehearsal. */
  txHash: string | null;
}

/** Fees that reached the payout wallet in one transaction. */
export interface FeeInView {
  ts: number;
  amountUsd: number;
  /** The Solana transaction that brought them. Null where there is none (a rehearsal's stand-in pool). */
  txHash: string | null;
}

/**
 * The money, end to end: what came in, what went out and to whom, what is
 * still owed. Every figure is a sum over rows that carry a transaction.
 */
export interface ProofResponse extends Envelope {
  totals: {
    feesInUsd: number;
    rescuedUsd: number;
    refundedUsd: number;
    /** Still owed to wallets in the refund line, and how many of them. */
    owedUsd: number;
    waiting: number;
    /** What the two pools hold now. */
    poolUsd: number;
    /** Payments that left the wallet (or, in a rehearsal, would have). */
    payments: number;
  };
  payoutAddress: string | null;
  /** Newest first. */
  payments: PaymentView[];
  nextCursor: number | null;
  /** The latest fee arrivals, newest first. */
  feesIn: FeeInView[];
}

/** One UTC day of the pool's work. */
export interface DayView {
  /** Start of the day, ms. */
  ts: number;
  feesInUsd: number;
  /** Top-ups the keeper decided to send, whether or not they landed. */
  rescuesTried: number;
  /** Top-ups that landed (in a rehearsal: would have been sent). */
  rescuesSent: number;
  rescuedUsd: number;
  /** Liquidations that joined the refund line. */
  liquidations: number;
  /** Refund payments that landed, and their sum. */
  refundsPaid: number;
  refundedUsd: number;
}

export interface DailyResponse extends Envelope {
  /** Newest day first, today included. */
  days: DayView[];
}

/** One wallet's place on a board. */
export interface LeaderRow {
  address: string;
  /** Tier whose cover applies to the wallet now. */
  tier: TierId | null;
  amountUsd: number;
  /** How many rescues or refund payments make up the amount. */
  count: number;
}

export interface LeadersResponse extends Envelope {
  /** The start of the window the boards cover, ms. Null: since the beginning. */
  since: number | null;
  /** The largest single top-ups, largest first. */
  biggestRescues: RescueView[];
  /** Wallets by everything they were sent in rescues. */
  mostRescued: LeaderRow[];
  /** Wallets by everything they were refunded. */
  mostRefunded: LeaderRow[];
}
