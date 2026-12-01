/**
 * The fee collector moves the pool's creator fees to the payout wallet:
 *
 *   claim on Elysium -> withdraw to HyperEVM (about a day) -> claim on the
 *   outbox -> move to Hyperliquid -> sell HYPE for USDC -> send to payout
 *
 * Everything here is a port, so the engine that decides what to do next can
 * be tested without a chain, and so the only code that can sign is small.
 */

export type Hex = `0x${string}`;

export type Stage = 'claim' | 'withdraw' | 'bridge' | 'release' | 'to_core' | 'sell' | 'to_perp' | 'send' | 'done';
export type BatchStatus = 'active' | 'stuck' | 'done' | 'empty';
export type EvmChain = 'elysium' | 'hyperevm';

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

/**
 * One chain as seen by the dev wallet. Reads need no key. `prepare` signs
 * and so needs one; without it (a rehearsal) it throws.
 */
export interface EvmWallet {
  balanceWei(): Promise<bigint>;
  /** The nonce the chain expects next from the wallet. */
  nextNonce(): Promise<number>;
  /** The most sending this could cost in gas. */
  maxCostWei(req: TxRequest): Promise<bigint>;
  /** Runs the transaction against current state (so a revert is caught here), then signs it. Sends nothing. */
  prepare(req: TxRequest): Promise<PreparedTx>;
  broadcast(raw: Hex): Promise<void>;
  /** Null until the transaction is in a block. */
  receipt(hash: Hex): Promise<TxReceipt | null>;
}

/* --------------------------------- Elysium -------------------------------- */

/** What the claim on HyperEVM's outbox takes, as the withdrawal's own event gave it. */
export interface Withdrawal {
  position: string;
  caller: string;
  destination: string;
  l2Block: string;
  l1Block: string;
  timestamp: string;
  valueWei: string;
  data: Hex;
}

/** The pool's creator fees on Elysium. */
export interface FeeSource {
  /** Anything that makes claiming unsafe right now, in words; null when there is nothing. */
  problem(): Promise<string | null>;
  /** What a claim would pay right now. Null if it cannot be read. */
  claimableWei(): Promise<bigint | null>;
  claimRequest(): TxRequest;
  /** What a mined claim paid to the dev wallet, from its own event. */
  claimedWei(receipt: TxReceipt): bigint | null;
  withdrawRequest(valueWei: bigint): TxRequest;
  withdrawalIn(receipt: TxReceipt): Withdrawal | null;
}

/** The rollup's bridge on HyperEVM, and the hop from HyperEVM to Hyperliquid. */
export interface Bridge {
  isSpent(position: string): Promise<boolean>;
  /** The outbox claim, or null while no confirmed checkpoint covers the withdrawal. */
  releaseRequest(w: Withdrawal): Promise<TxRequest | null>;
  toCoreRequest(valueWei: bigint): TxRequest;
}

/* -------------------------------- Hyperliquid ----------------------------- */

export interface HypeMarket {
  /** The pair's name on the exchange, e.g. "@107". */
  coin: string;
  /** What an order names: 10000 + the pair's index. */
  assetId: number;
  szDecimals: number;
  /** Decimals HYPE carries on Hyperliquid; finer amounts are burned on the way in. */
  weiDecimals: number;
}

export interface CoreFill {
  cloid: string | null;
  sz: number;
  px: number;
  feeUsdc: number;
  time: number;
}

/**
 * `definite: true` means the exchange answered and refused: nothing moved.
 * `definite: false` means the outcome is unknown.
 */
export type CoreResult = { ok: true } | { ok: false; error: string; definite: boolean };

export interface SellOrder {
  cloid: Hex;
  sz: string;
  limitPx: string;
  nonce: number;
}

/** The dev wallet's account on Hyperliquid. Only the last three calls sign. */
export interface Core {
  /** "standard" for a plain account; anything else is refused. */
  accountMode(): Promise<string>;
  market(): Promise<HypeMarket>;
  book(): Promise<{ bid: number; ask: number } | null>;
  /** HYPE's price on the perp market, as a check on the spot book. */
  referencePx(): Promise<number | null>;
  spotHype(): Promise<number>;
  spotUsdc(): Promise<number>;
  perpWithdrawable(): Promise<number>;
  /** The wallet's own HYPE sells since a time. */
  fills(sinceMs: number): Promise<CoreFill[]>;
  /** Whether the ledger already shows this spot-to-perp move. */
  hasToPerp(micro: number, sinceMs: number): Promise<boolean>;
  /** Whether the ledger already shows this transfer to `destination`. */
  hasSend(destination: string, micro: number, sinceMs: number): Promise<boolean>;
  sell(order: SellOrder): Promise<CoreResult>;
  toPerp(micro: number, nonce: number): Promise<CoreResult>;
  sendUsd(destination: string, micro: number, nonce: number): Promise<CoreResult>;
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
  /** How far under the best bid, and under the perp price, a sell may go. Percent. */
  maxSlippagePct: number;
  /** Largest single sell order, in USD. */
  maxOrderUsd: number;
}
