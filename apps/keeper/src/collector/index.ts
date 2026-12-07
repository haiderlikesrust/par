import type { Connection } from '@solana/web3.js';
import type { JupiterApi } from '../adapters/live/jupiter-api';
import { walletKeyFromEnv } from '../adapters/live/signer';
import { SOLANA } from '../adapters/live/solana';
import type { Ctx } from '../core/context';
import type { Settlement } from '../ports';
import { MINUTE } from '../util';
import { lamportsOf } from './amounts';
import { Collector } from './collector';
import { JupiterSwapper } from './live/jupiter';
import { CurveFees, LaunchedFees } from './live/curve';
import { MeteoraFees } from './live/meteora';
import type { FeeSource } from './types';
import { SolanaCollectorWallet } from './live/wallet';

export { Collector } from './collector';

/** The market whose mark is SOL's price at the venue. */
const SOL_MARKET = 'PERP_SOL_USDC';
const KEY_NAME = 'COLLECTOR_PRIVATE_KEY';

/**
 * The reader of the token's fees, or null while there is nothing to read: in
 * the demo, before the token is launched, or with no curve and no pool set.
 *
 * A token launched on a bonding curve (`CURVE_ADDRESS`) has its fees on the
 * curve until it graduates and in its pool afterwards; one put straight into a
 * pool (`POOL_ADDRESS` and `POSITION_ADDRESS`) has them in the pool only.
 *
 * It is built whether or not the collector is switched on, because the site
 * shows the fees waiting either way. With no collector wallet set it can read
 * and cannot claim.
 */
export function buildFeeSource(ctx: Ctx, conn: Connection): FeeSource | null {
  const { cfg } = ctx;
  if (cfg.mode === 'demo' || !cfg.tokenAddress) return null;
  const mint = cfg.tokenAddress;
  const shared = {
    conn,
    mint,
    collector: cfg.collector.collectorAddress,
    priorityFeeCap: cfg.priorityFeeCap,
    reserveLamports: lamportsOf(cfg.feeReserveSol),
    clock: ctx.clock,
    log: ctx.log.child('fees'),
  };
  const poolFees = (pool: string, position: string): MeteoraFees => new MeteoraFees({ ...shared, pool, position });
  if (cfg.curveAddress) {
    return new LaunchedFees({
      conn,
      mint,
      collector: cfg.collector.collectorAddress,
      curve: new CurveFees({ ...shared, curve: cfg.curveAddress }),
      poolFees,
      // Both or neither: one without the other says nothing, and the chain is asked.
      pool: cfg.poolAddress && cfg.positionAddress ? cfg.poolAddress : null,
      position: cfg.poolAddress && cfg.positionAddress ? cfg.positionAddress : null,
      minClaimLamports: lamportsOf(cfg.collector.minClaimSol),
      clock: ctx.clock,
      log: ctx.log.child('fees'),
    });
  }
  if (!cfg.poolAddress || !cfg.positionAddress) return null;
  return poolFees(cfg.poolAddress, cfg.positionAddress);
}

/** What the collector is built from, besides the context: the pieces the runtime already has. */
export interface CollectorParts {
  /** The Solana connection the rest of the keeper uses. */
  conn: Connection;
  /** The one gate every request to Jupiter goes through. */
  jupiter: JupiterApi;
  /** From `buildFeeSource`. */
  fees: FeeSource | null;
  /** Sends and follows the collector's transactions: the same layer the payout wallet's payments use. */
  settlement: Pick<Settlement, 'broadcast' | 'outcome'>;
}

/**
 * Builds the fee collector, or returns null when it is switched off or there
 * is nothing yet to collect from.
 *
 * This is the one place the collector wallet's key is read. It is taken out
 * of the environment before anything else happens, whether or not it is used,
 * so nothing started later can see it. Only live mode turns it into a signer,
 * and a wrong or missing key stops the start there; a dry run is a rehearsal
 * with no key at all, and its wallet throws if it is ever asked to sign.
 */
export function buildCollector(ctx: Ctx, env: NodeJS.ProcessEnv, parts: CollectorParts): Collector | null {
  const { cfg, log } = ctx;
  const c = cfg.collector;
  const live = cfg.mode === 'live';
  const wanted = c.enabled && cfg.mode !== 'demo' && c.collectorAddress !== null && cfg.payoutAddress !== null;
  if (!wanted || !live) delete env[KEY_NAME];
  if (!wanted || !c.collectorAddress || !cfg.payoutAddress) return null;

  // Checked even before the token is launched, so a wrong key is found now and not on launch day.
  const key = live ? walletKeyFromEnv(env, KEY_NAME, 'COLLECTOR_ADDRESS', c.collectorAddress) : null;
  if (!parts.fees) return null;

  const clog = log.child('collector');
  const usdcMint = SOLANA[cfg.network].usdcMint;
  const reserveLamports = lamportsOf(cfg.feeReserveSol);
  return new Collector({
    db: ctx.db,
    clock: ctx.clock,
    log: clog,
    isKilled: ctx.isKilled,
    live,
    settings: {
      collectorAddress: c.collectorAddress,
      payoutAddress: cfg.payoutAddress,
      minClaimLamports: lamportsOf(c.minClaimSol),
      everyMs: c.everyMinutes * MINUTE,
      maxSlippagePct: c.maxSlippagePct,
      maxOrderUsd: c.maxOrderUsd,
      reserveLamports,
    },
    wallet: new SolanaCollectorWallet({ conn: parts.conn, address: c.collectorAddress, usdcMint, sign: key ? key.sign : null }),
    fees: parts.fees,
    swapper: new JupiterSwapper({
      conn: parts.conn,
      api: parts.jupiter,
      collector: c.collectorAddress,
      payout: cfg.payoutAddress,
      usdcMint,
      maxSlippagePct: c.maxSlippagePct,
      maxOrderUsd: c.maxOrderUsd,
      priorityFeeCap: cfg.priorityFeeCap,
      reserveLamports,
      log: clog,
    }),
    // The swaps pay straight into the payout wallet's USDC account, so there is nothing to send on.
    forwarder: null,
    settlement: parts.settlement,
    // What the exchange offers is held against SOL's mark at the venue. A mark that has stopped arriving is no price.
    solPrice: () => {
      if (ctx.marks.isStale()) return null;
      const px = ctx.marks.get()[SOL_MARKET];
      return typeof px === 'number' && px > 0 ? px : null;
    },
  });
}
