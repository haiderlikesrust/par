import type { VersionedTransaction } from '@solana/web3.js';
import type { SignedTx } from '../ports';

/**
 * The fee collector's view of the outside world, as ports. The engine in
 * `collector.ts` knows only these, so every step of it is tested with no
 * chain, no pool and no exchange.
 *
 * Money here is whole numbers end to end: SOL in lamports (bigint), USDC in
 * micro (integer). Addresses are base58 and are never changed in case.
 */

/**
 * claim: the fees are taken out of the pool, as SOL, into the collector wallet.
 * swap: that SOL is swapped for USDC, one capped swap at a time.
 * forward: the USDC is sent on to the payout wallet. Skipped when the swaps
 * deliver there themselves, which is how the live swapper works.
 */
export type Stage = 'claim' | 'swap' | 'forward' | 'done';
export type BatchStatus = 'active' | 'stuck' | 'done' | 'empty';

export interface CollectorSettings {
  /** The wallet that claims and swaps. The only key that ever signs a transaction somebody else wrote. */
  collectorAddress: string;
  /** The wallet the USDC ends up in. Its key is never used here. */
  payoutAddress: string;
  /** Fees waiting below this are left in the pool. */
  minClaimLamports: bigint;
  /** At most one batch is started in this long. */
  everyMs: number;
  /** The most a swap may fall short of SOL's own price at the venue, in percent. */
  maxSlippagePct: number;
  /** The most one swap may be worth, in dollars. A larger batch goes in several. */
  maxOrderUsd: number;
  /** SOL the collector wallet keeps for fees. No swap may leave it with less. */
  reserveLamports: bigint;
}

/**
 * A transaction that has been built and proven and is not signed yet, with
 * the last block height at which the network will still take it. The engine
 * never looks inside: it hands it to the wallet, and stores what comes back.
 */
export interface UnsignedTx {
  tx: VersionedTransaction;
  lastValidHeight: number;
}

export interface CollectorWallet {
  readonly address: string;
  /** The wallet's SOL, in lamports. */
  solLamports(): Promise<bigint>;
  /** What its own associated USDC account holds, in micro. Nothing when it has none. */
  usdcMicro(): Promise<number>;
  /**
   * Signs, and never sends: the engine stores the signed bytes before anything
   * goes to the network. Throws in a rehearsal, where there is no key.
   */
  sign(tx: UnsignedTx): Promise<SignedTx>;
}

/** What a finalized claim really did to the collector wallet. */
export interface ClaimResult {
  /** True when the transaction succeeded. A failed one moved nothing and still cost its fee. */
  ok: boolean;
  /** SOL the claim paid: what the wallet's balance went up by, with the fee it paid added back. Never negative. */
  lamports: bigint;
  /** The network fee the wallet paid for the transaction. */
  feeLamports: bigint;
}

/** The trading fees of the token's pool (Meteora). */
export interface FeeSource {
  /** Anything that makes claiming unsafe or impossible, in words a person can act on. Null when all is well. */
  problem(): Promise<string | null>;
  /** SOL waiting for the position right now. */
  claimableLamports(): Promise<bigint>;
  /**
   * The claim, built and simulated and found to do exactly what a claim does.
   * Throws `ClaimRefusal` when the simulation does not prove that.
   */
  buildClaim(): Promise<UnsignedTx>;
  /** What a claim really paid, from the finalized transaction's own balances. Null while it cannot be read yet. */
  claimed(sig: string): Promise<ClaimResult | null>;
}

/** The claim was built and will not be signed: its simulation did not show a plain claim. */
export class ClaimRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ClaimRefusal';
  }
}

/** What the engine decides for one swap and the swapper holds the answer to. */
export interface SwapTerms {
  /** The slippage the exchange is told to allow: half of the collector's own, so its tolerance fits under ours. */
  slippageBps: number;
  /**
   * SOL's price in dollars from a source that is NOT the exchange being asked
   * (the venue's mark). The floor and the size limit are both worked out from it.
   */
  solPrice: number;
}

/** The figures of an order that passed the checks. */
export interface SwapQuote {
  /** The SOL the order swaps. */
  lamports: bigint;
  /** How the exchange would route it, for the log. (The endpoint used gives no request id.) */
  route: string;
  /** USDC the exchange expects to deliver, micro. */
  expectedMicro: number;
  /** The least its own order lets it deliver, micro. */
  minimumMicro: number;
  /** The least WE accept: SOL's price at the venue, less the allowed slippage. */
  floorMicro: number;
  /** USDC the simulation delivered, micro. */
  simulatedMicro: number;
  /** The most the transaction can cost the wallet on top of the SOL swapped. */
  feeCeilingLamports: bigint;
}

/** An order that passed every check and may be signed. */
export interface SwapOffer extends UnsignedTx, SwapQuote {}

/** What a finalized swap really did. */
export interface SwapResult {
  ok: boolean;
  /** USDC that reached the account the swap delivers to, micro: that account's own change in the transaction. */
  micro: number;
  /** SOL the collector wallet is down by, fee included. For a failed swap, the fee alone. */
  spentLamports: bigint;
}

/** The exchange that turns SOL into USDC (Jupiter). */
export interface Swapper {
  /**
   * Where a swap's USDC lands: straight in the payout wallet's USDC account,
   * or in the collector wallet's own, from where the engine forwards it.
   */
  readonly deliversTo: 'payout' | 'collector';
  /** Anything that makes swapping unsafe before a single order is asked for. Null when all is well. */
  problem(): Promise<string | null>;
  /** The most one swap can cost the wallet on top of the SOL it swaps: fees at their cap, and the rent of an account it may open. */
  overheadLamports(): Promise<bigint>;
  /**
   * Asks for an order to swap exactly `lamports` and checks it in full.
   * Throws `SwapRefusal` for an answer the collector will not sign, where
   * asking the same thing again will not help; any other error means the
   * exchange or the chain could not be reached.
   */
  quote(lamports: bigint, terms: SwapTerms): Promise<SwapOffer>;
  /**
   * The same question as `quote`, asked before anything is claimed, to learn
   * whether there is a way on for the fees. The order is held to every check
   * but one: it may dip into the wallet's reserve, because it is simulated
   * and thrown away. What comes back has no transaction in it, so it cannot
   * be signed by mistake.
   */
  probe(lamports: bigint, terms: SwapTerms): Promise<SwapQuote>;
  /** What a swap really delivered, from the finalized transaction. Null while it cannot be read yet. */
  delivered(sig: string): Promise<SwapResult | null>;
}

/** The exchange answered, and what it answered is not something the collector will sign. */
export class SwapRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SwapRefusal';
  }
}

/** What a finalized forward really did. */
export interface ForwardResult {
  ok: boolean;
  /** USDC that reached the payout wallet's USDC account, micro. */
  micro: number;
  feeLamports: bigint;
}

/**
 * Sends USDC from the collector wallet's own USDC account to the payout
 * wallet's. Needed only with a swapper that delivers to the collector wallet.
 */
export interface Forwarder {
  /** One transfer of exactly `micro`, built here and simulated. Throws `ForwardRefusal` unless the simulation moved exactly that. */
  build(micro: number): Promise<UnsignedTx>;
  arrived(sig: string): Promise<ForwardResult | null>;
}

export class ForwardRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ForwardRefusal';
  }
}
