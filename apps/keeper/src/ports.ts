import type { MarketSpec, OpenPosition } from '@app/shared';

/**
 * Ports. Everything the keeper needs from the outside world goes through
 * one of these, so every job can run against in-memory fakes.
 *
 * The keeper reads the perp venue (Orderly) through `Venue`, moves money on
 * Solana through `Signer` and `Settlement`, and learns who holds the token
 * from `HolderSource`. `TokenFeed` is the token's market data for the site.
 * The fee collector has ports of its own, in `collector/types.ts`.
 */

/**
 * Priority lane of a request to the venue. `critical` is served first (the
 * scan of every position, accounts near the trigger, the check before a
 * payment), `state` is ordinary account reads, `ledger` is the history of
 * liquidations, `misc` is everything else.
 */
export type Lane = 'critical' | 'state' | 'ledger' | 'misc';

export interface CallOpts {
  lane?: Lane;
}

/* ------------------------------- the token's market ------------------------------ */

/** What the site shows about the token. Every figure is null when its source did not give one. */
export interface TokenFacts {
  /** The mint. */
  address: string;
  name: string;
  symbol: string;
  priceUsd: number | null;
  marketCapUsd: number | null;
  /** What sits in the token's pools, both sides, in USD. */
  liquidityUsd: number | null;
  volume24hUsd: number | null;
  change24hPct: number | null;
  holders: number | null;
  /** pump.fun's creator fee right now, in basis points (30 is 0.3%): the share of every trade that funds the pools. */
  feeBps: number | null;
}

export interface TokenFeed {
  facts(): Promise<TokenFacts>;
  /** Volume-agnostic mean of hourly closes over 24 h, in USD. Null when there are no candles. */
  avgPrice24h(): Promise<number | null>;
}

/* ----------------------------- Venue (Orderly) ---------------------------- */

/** One open position of one of our broker's users. */
export interface VenuePosition extends OpenPosition {
  accountId: string;
  /** The holder's Solana wallet, base58. */
  owner: string;
  /**
   * The venue's own liquidation price estimate, when it gives one. It is shown
   * to people and used to guess how close an account is, which only decides
   * how soon the account itself is read. No money is ever sized from it.
   */
  liqPx: number | null;
  /** When the position was opened, ms. Null when the venue does not say. */
  openedAt: number | null;
}

export interface VenueAccount {
  accountId: string;
  owner: string;
  /** False when the venue has no such account. */
  exists: boolean;
  /** Collateral that counts towards margin, USD: the venue's margin ratio times total notional; the plain balance with no positions. */
  marginValue: number;
  /** The venue's own margin ratio, null with no positions. */
  marginRatio: number | null;
  /** USDC balance held at the venue, before unrealised PnL. */
  balance: number;
  positions: VenuePosition[];
  /**
   * A moment at which these figures can be vouched for, ms, by OUR clock:
   * never later than the venue worked them out. Orderly stamps an answer with
   * the time it was sent, which says nothing of how old the figures are, so
   * its adapter gives the moment just before the request left.
   */
  time: number;
}

export interface VenueLiquidation {
  /**
   * Names this liquidation for all time: the same on every read, and never
   * shared by two. Orderly gives no id, so its adapter builds one from all the
   * venue says about the row (account, market, time, side, size, mark) and
   * the row's place among rows that say exactly the same.
   */
  key: string;
  accountId: string;
  owner: string;
  symbol: string;
  /** The side of the position that was liquidated. */
  side: 'long' | 'short';
  /** Size taken away, in the coin, unsigned. */
  qty: number;
  notional: number;
  markPx: number;
  time: number;
}

export interface Venue {
  /** The venue's account id for a wallet. Pure: keccak256(32-byte public key, then keccak256 of the broker id) as 0x hex. */
  accountId(owner: string): string;
  markets(): Promise<MarketSpec[]>;
  /** Every open position of our broker's users. */
  positions(opts?: CallOpts): Promise<VenuePosition[]>;
  /** The account this exact address has under OUR broker id, and no other account of the same wallet. */
  account(owner: string, opts?: CallOpts): Promise<VenueAccount>;
  /**
   * Liquidations in one market from `sinceMs` on (the venue's clock), oldest
   * first, and ONLY of accounts under our broker id: a wallet liquidated on
   * another front end has another account there, and that is none of the
   * pool's business. Only the account that LOST the position is listed, never
   * whoever took it over. `side` is the side of the position that was lost.
   * Throws when any part of the list could not be read.
   */
  liquidations(symbol: string, sinceMs: number, opts?: CallOpts): Promise<VenueLiquidation[]>;
  /**
   * Whether the venue's ledger has credited the deposit with this nonce to
   * this account. The nonce is the one the vault wrote into the logs of our
   * own deposit transaction (see `Settlement.depositNonce`).
   */
  depositCredited(accountId: string, nonce: string): Promise<boolean>;
  /** Mark prices by symbol, over REST. */
  marks(): Promise<Record<string, number>>;
  /** Streams mark prices; returns an unsubscribe function. */
  subscribeMarks(on: (marks: Record<string, number>) => void): () => void;
  /** REST weight spent in the last 60 s. */
  weightPerMin(): number;
  /** Whether a lane's budget can take `weight` now. A scheduling aid, not a reservation. */
  hasBudget(lane: Lane, weight: number): boolean;
  close(): void;
}

/* ---------------------------------- Signer -------------------------------- */

/**
 * The only two ways money leaves the payout wallet.
 *
 * `margin` is a rescue: USDC paid into the holder's own account at the venue,
 * where it can only ever be that holder's margin. `transfer` is a refund: USDC
 * to the holder's own Solana wallet.
 */
export type Payment =
  | { kind: 'margin'; owner: string; accountId: string; amountMicro: number }
  | { kind: 'transfer'; owner: string; amountMicro: number };

/** A transaction that is signed and not yet sent. */
export interface SignedTx {
  /** The transaction's signature, base58. Known before anything is broadcast, and unique for all time. */
  sig: string;
  /** The signed bytes, base64, exactly as they go to the network. */
  raw: string;
  /** The last block height at which the network will still accept it. */
  lastValidHeight: number;
}

/**
 * A definite no from the signer: nothing was signed, so nothing can move.
 * Any other error out of `sign` is treated the same way by the sender, because
 * a signature that was never handed back was never broadcast either.
 */
export class Refused extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'Refused';
  }
}

export interface Signer {
  /** The payout wallet, base58. */
  readonly address: string;
  /** True for the dry-run signer: it records and never signs. */
  readonly dryRun: boolean;
  /** Builds the transaction, checks it against the hard limits, simulates it and signs it. It never sends. */
  sign(payment: Payment): Promise<SignedTx>;
}

/* ---------------------------- Settlement (Solana) ------------------------- */

/**
 * What became of a signed transaction.
 *
 * `landed` is final either way: `ok: false` means it is in a block and failed,
 * so nothing moved. `expired` is final too: its last valid block height has
 * passed and it is not in the chain's history, so it can never land.
 * `pending` is the only answer that may still change.
 */
export type TxOutcome = { state: 'landed'; ok: boolean; slot: number } | { state: 'pending' } | { state: 'expired' };

/** One change of a wallet's USDC balance, by the transaction that caused it. */
export interface UsdcMove {
  sig: string;
  slot: number;
  time: number;
  /** Signed, micro USDC: positive in, negative out. */
  deltaMicro: number;
}

export interface Settlement {
  /** Hands signed bytes to the network. Sending the same bytes twice is harmless: a transaction lands at most once. */
  broadcast(raw: string): Promise<void>;
  /** `expired` is final: the transaction can never land. Throws when the chain cannot be read. */
  outcome(tx: Pick<SignedTx, 'sig' | 'lastValidHeight'>): Promise<TxOutcome>;
  /** A wallet's USDC and the slot the figure was read at. */
  usdcBalance(owner: string): Promise<{ micro: number; slot: number }>;
  /** A wallet's USDC moves after the given signature (all of them for null), oldest first. */
  usdcMoves(owner: string, afterSig: string | null): Promise<UsdcMove[]>;
  /** SOL for transaction fees, in lamports. */
  feeBalance(owner: string): Promise<bigint>;
  /** USDC the venue paid out to a wallet: withdrawals from its account there. */
  venueWithdrawals(owner: string, sinceMs: number): Promise<{ sig: string; time: number; micro: number }[]>;
  /**
   * The deposit nonce the venue's vault wrote into the logs of one of our own
   * landed deposit transactions. It names that deposit for good, so the venue
   * can be asked about exactly this money. Null while it cannot be read yet.
   */
  depositNonce(sig: string): Promise<string | null>;
}

/* ---------------------------------- Holders ------------------------------- */

export interface HolderScan {
  /** The slot the whole scan was read at. */
  slot: number;
  /** Block time of that slot, ms. */
  time: number;
  /** One row per owner, the owner's token accounts already added up. Owners with nothing are left out. */
  rows: { owner: string; balance: bigint; programOwned: boolean }[];
}

export interface HolderSource {
  /** Every holder of the token at one slot. */
  scan(): Promise<HolderScan>;
  /** Total supply in smallest units. */
  supply(): Promise<bigint>;
  /** One owner's balance right now, in smallest units. */
  balanceOf(owner: string): Promise<bigint>;
  /** The mint's decimals. */
  readonly decimals: number;
}

/* ---------------------------------- Clock --------------------------------- */

export interface Clock {
  now(): number;
}

export const systemClock: Clock = { now: () => Date.now() };
