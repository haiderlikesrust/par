/**
 * The fee collector moves the pool's creator fees to the payout wallet:
 *
 *   claim HYPE on Elysium -> hand it to Relay on Elysium -> Relay delivers
 *   USDC to the payout wallet on Hyperliquid, usually within seconds
 *
 * Relay is a third party. It is asked for one transaction to sign, and what
 * it answers is checked before anything is signed: where the transaction
 * goes, how much it carries, who is paid and the least they must receive.
 * Each transfer is capped, so a wrong answer can cost one transfer at most.
 *
 * Everything here is a port, so the engine that decides what to do next can
 * be tested without a chain, and so the only code that can sign is small.
 */

export type Hex = `0x${string}`;

export type Stage = 'claim' | 'relay' | 'done';
export type BatchStatus = 'active' | 'stuck' | 'done' | 'empty';

/* ----------------------------------- EVM ---------------------------------- */

export interface TxRequest {
  to: string;
  data: Hex;
  valueWei: bigint;
}

export interface PreparedTx {
  raw: Hex;
  hash: Hex;
  nonce: number;
}

export interface TxLog {
  address: string;
  topics: Hex[];
  data: Hex;
}

export interface TxReceipt {
  ok: boolean;
  gasCostWei: bigint;
  logs: TxLog[];
}

/** Running the transaction against current state showed it would revert. Nothing was signed. */
export class WouldRevert extends Error {}

/**
 * The dev wallet on Elysium. Reads need no key. `prepare` signs and so needs
 * one; without it (a rehearsal) it throws. It throws `WouldRevert` when the
 * transaction would fail on chain.
 */
export interface EvmWallet {
  balanceWei(): Promise<bigint>;
  /** The nonce the chain expects next from the wallet. */
  nextNonce(): Promise<number>;
  /** The most one unit of gas can cost a transaction signed now. */
  maxFeePerGasWei(): Promise<bigint>;
  /** Runs the transaction against current state (so a revert is caught here), then signs it. Sends nothing. */
  prepare(req: TxRequest): Promise<PreparedTx>;
  broadcast(raw: Hex): Promise<void>;
  /** Null until the transaction is in a block. */
  receipt(hash: Hex): Promise<TxReceipt | null>;
}

/* --------------------------------- Elysium -------------------------------- */

/** The pool's creator fees on Elysium. */
export interface FeeSource {
  /** Anything that makes claiming unsafe right now, in words; null when there is nothing. */
  problem(): Promise<string | null>;
  /** What a claim would pay right now. Null if it cannot be read. */
  claimableWei(): Promise<bigint | null>;
  claimRequest(): TxRequest;
  /** What a mined claim paid to the dev wallet, from its own event. */
  claimedWei(receipt: TxReceipt): bigint | null;
}

/* ---------------------------------- Relay --------------------------------- */

/**
 * Relay's offer for one transfer, already checked: the transaction goes to
 * Relay's own contract, carries exactly the amount asked for, and the order
 * it funds pays the payout wallet in USDC on Hyperliquid.
 */
export interface RelayQuote {
  /** Relay's id for the order, used to follow it. */
  requestId: Hex;
  /** The transaction to sign, on Elysium. Its value is the amount asked for. */
  tx: TxRequest;
  /** USDC Relay expects to deliver, in micro. */
  expectedMicro: number;
  /** The least the order may deliver; under this Relay refunds instead. In micro. */
  minimumMicro: number;
}

export type RelayState =
  /** Relay has not seen the deposit yet. */
  | { state: 'waiting' }
  /** Seen, and being delivered. */
  | { state: 'pending' }
  /** Delivered: these are the transfers on Hyperliquid. */
  | { state: 'delivered'; hashes: string[] }
  /** Not delivered, and the deposit was sent back on Elysium. */
  | { state: 'refunded'; reason: string | null }
  /** Not delivered, and Relay says no refund will follow by itself. */
  | { state: 'failed'; reason: string };

/** Relay's API. Nothing here signs: it only asks and reads. */
export interface Relay {
  /**
   * An order to fund. Throws `RelayRefusal` when the answer is not one the
   * collector will sign, and an ordinary error when Relay could not be reached.
   */
  quote(amountWei: bigint, slippageBps: number): Promise<RelayQuote>;
  /**
   * The same question as `quote`, asked the same way and checked the same way,
   * to learn whether Relay would take a transfer right now. The order it
   * answers with is never funded. Asked before fees are claimed, so a wrong
   * key or a closed route is found while the fees are still in the pool.
   */
  probe(amountWei: bigint, slippageBps: number): Promise<RelayQuote>;
  status(requestId: string): Promise<RelayState>;
}

/** Relay answered, and the answer is not one to act on. Retrying the same request will not help. */
export class RelayRefusal extends Error {}

/** USDC that reached the payout wallet on Hyperliquid, as its own ledger shows it. */
export interface PayoutLedger {
  /** Every USDC transfer into the payout wallet since a time. Hashes in lower case, amounts in micro. */
  inbound(sinceMs: number): Promise<{ hash: string; micro: number; time: number }[]>;
}

/* --------------------------------- settings ------------------------------- */

/** What the token's pool looks like, from the token card. */
export interface PoolFacts {
  recipient: string | null;
  /** True when the pool is paired with native HYPE, false for an ERC-20, null if unknown. */
  quoteNative: boolean | null;
}

export interface CollectorSettings {
  devAddress: string;
  payoutAddress: string;
  /** A claim smaller than this is left to grow. */
  minClaimWei: bigint;
  /** At most one new batch per this long. */
  everyMs: number;
  /** How far under HYPE's price on Hyperliquid a transfer may deliver. Percent. */
  maxSlippagePct: number;
  /** Largest single transfer through Relay, in USD. A larger batch goes in several. */
  maxOrderUsd: number;
}
