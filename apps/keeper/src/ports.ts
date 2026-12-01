import type { HlClearinghouseState } from '@parry/shared';

/**
 * Ports. Everything the keeper needs from the outside world goes through
 * one of these, so every job can run against in-memory fakes.
 */

/* ------------------------------- Hyperliquid ------------------------------ */

export interface HlSpotBalance {
  coin: string;
  token?: number;
  total: string;
  hold: string;
  entryNtl?: string;
}

export interface HlSpotState {
  balances: HlSpotBalance[];
}

/** Raw answer of `userAbstraction`. */
export type HlAbstraction = 'disabled' | 'default' | 'unifiedAccount' | 'portfolioMargin' | 'dexAbstraction';

export interface HlFill {
  coin: string;
  px: string;
  sz: string;
  /** "A" sells (ask), "B" buys (bid). */
  side: 'A' | 'B';
  time: number;
  startPosition?: string;
  dir: string;
  closedPnl: string;
  hash: string;
  oid?: number;
  crossed?: boolean;
  fee?: string;
  tid?: number;
  feeToken?: string;
  liquidation?: { liquidatedUser: string; markPx: string; method: 'market' | 'backstop' };
}

/** Ledger delta. Only `type` is guaranteed; the rest depends on it. */
export interface HlLedgerDelta {
  type: string;
  usdc?: string;
  amount?: string;
  usdcValue?: string;
  token?: string;
  user?: string;
  destination?: string;
  sourceDex?: string;
  destinationDex?: string;
  toPerp?: boolean;
  fee?: string;
  nonce?: number;
  vault?: string;
  liquidatedNtlPos?: string;
  accountValue?: string;
  leverageType?: string;
  liquidatedPositions?: { coin: string; szi: string }[];
  [key: string]: unknown;
}

export interface HlLedgerUpdate {
  time: number;
  hash: string;
  delta: HlLedgerDelta;
}

/**
 * Priority lane of a request. `critical` is served first (wallets at the
 * trigger, the payout wallet), `state` is ordinary polling, `ledger` is
 * fills and ledger history, `misc` is everything else.
 */
export type Lane = 'critical' | 'state' | 'ledger' | 'misc';

export interface CallOpts {
  lane?: Lane;
}

export interface Exchange {
  clearinghouseState(user: string, opts?: CallOpts): Promise<HlClearinghouseState>;
  spotState(user: string, opts?: CallOpts): Promise<HlSpotState>;
  userAbstraction(user: string, opts?: CallOpts): Promise<HlAbstraction>;
  ledgerUpdates(user: string, startTime: number, endTime?: number, opts?: CallOpts): Promise<HlLedgerUpdate[]>;
  fills(user: string, startTime: number, endTime?: number, opts?: CallOpts): Promise<HlFill[]>;
  /** REST mids, used when the stream is down. */
  mids(): Promise<Record<string, number>>;
  /** Streams mids; returns an unsubscribe function. */
  subscribeMids(onMids: (mids: Record<string, number>) => void): () => void;
  /** REST weight spent in the last 60 s. */
  weightPerMin(): number;
  /** Whether a lane's budget can take `weight` now. A scheduling aid, not a reservation. */
  hasBudget(lane: Lane, weight: number): boolean;
  /** Local clock minus exchange clock, ms, from the last account read. Null if unknown. */
  serverTimeSkewMs(): number | null;
  close(): void;
}

/* --------------------------------- Elysium -------------------------------- */

export interface TransferLog {
  block: number;
  logIndex: number;
  txHash: string;
  from: string;
  to: string;
  value: bigint;
  /** Block time in ms, when the node includes it in the log (Elysium does). Saves a block read per log. */
  timestamp?: number;
}

/**
 * The node refused a log query as too large. The indexer shrinks the range:
 * to `maxRange` blocks if the node said what its limit is, by half otherwise.
 */
export class LogRangeError extends Error {
  readonly maxRange: number | null;

  constructor(message = 'log range too large', maxRange: number | null = null) {
    super(message);
    this.name = 'LogRangeError';
    this.maxRange = maxRange;
  }
}

export interface Chain {
  blockNumber(): Promise<number>;
  /** `Transfer` logs of the token, inclusive range, sorted by block then log index. */
  transferLogs(fromBlock: number, toBlock: number): Promise<TransferLog[]>;
  /** Block time in ms. */
  blockTimestamp(block: number): Promise<number>;
  totalSupply(atBlock?: number): Promise<bigint>;
  balanceOf(address: string): Promise<bigint>;
  /** Unclaimed creator fees in HYPE wei, null when not configured. Display only. */
  creatorClaimable(): Promise<bigint | null>;
}

/* ---------------------------------- Montra -------------------------------- */

export interface TokenCard {
  address: string;
  name: string;
  symbol: string;
  /** Smallest units. */
  supply: string;
  burned: string;
  priceUsd: number | null;
  marketCapUsd: number | null;
  volume24hUsd: number | null;
  change24hPct: number | null;
  holders: number | null;
  totalFeePips: number;
  recipient: string | null;
  poolId: string | null;
  hook: string | null;
  launchBlock: number | null;
  /** True when the pool is paired with native HYPE, false for an ERC-20, absent or null if unknown. */
  quoteNative?: boolean | null;
}

export interface TokenFeed {
  card(): Promise<TokenCard>;
  /** Volume-agnostic mean of hourly closes over 24 h, in USD. Null when there are no candles. */
  avgPrice24h(): Promise<number | null>;
  topHolders(limit: number): Promise<{ address: string; balance: bigint }[]>;
  /** Launchpad contracts that hold tokens but are not people (pool manager, hooks, vault…). */
  protocolAddresses(): Promise<string[]>;
}

/* ---------------------------------- Signer -------------------------------- */

export interface UsdSendRequest {
  destination: string;
  amountMicro: number;
  /** Millisecond nonce, allocated and persisted by the sender before this is called. */
  nonce: number;
}

/**
 * `definite: true` means the exchange answered and refused: nothing moved.
 * `definite: false` means we do not know (timeout, dropped connection, 5xx).
 */
export type SendOutcome = { ok: true } | { ok: false; error: string; definite: boolean };

export interface Signer {
  readonly address: string;
  /** True for the dry-run signer: it records and never signs. */
  readonly dryRun: boolean;
  usdSend(req: UsdSendRequest): Promise<SendOutcome>;
}

/* ---------------------------------- Clock --------------------------------- */

export interface Clock {
  now(): number;
}

export const systemClock: Clock = { now: () => Date.now() };
