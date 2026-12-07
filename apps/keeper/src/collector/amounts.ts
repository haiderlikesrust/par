/**
 * The collector's arithmetic, in one place so the engine that sizes a swap
 * and the adapter that checks it cannot disagree.
 *
 * SOL is lamports as bigint, USDC is micro as an integer. A price is the only
 * number with a fraction, and whatever is worked out from one is rounded
 * AGAINST the collector: the floor up, the size limit down.
 */

export const LAMPORTS_PER_SOL = 1_000_000_000n;

/** Lamports as SOL, for logs and for the site. Never fed back into a sum. */
export const sol = (lamports: bigint): number => Number(lamports) / 1e9;

/** SOL as lamports, for a setting written in SOL. */
export const lamportsOf = (solAmount: number): bigint => BigInt(Math.round(solAmount * 1e9));

/** A price in whole millionths of a dollar. Null for anything that is not a usable price. */
function priceMicro(solPrice: number): bigint | null {
  if (!Number.isFinite(solPrice) || solPrice <= 0 || solPrice > 1e9) return null;
  const micro = BigInt(Math.round(solPrice * 1e6));
  return micro > 0n ? micro : null;
}

/** Dollars of SOL as lamports at a price, rounded down. Null without a usable price. */
export function usdToLamports(usd: number, solPrice: number): bigint | null {
  const px = priceMicro(solPrice);
  if (px === null || !Number.isFinite(usd) || usd < 0) return null;
  return (BigInt(Math.round(usd * 1e6)) * LAMPORTS_PER_SOL) / px;
}

/**
 * The least USDC, in micro, a swap of `lamports` may deliver: SOL's price at
 * the venue, less the slippage the collector allows. Rounded up. Null without
 * a usable price: no price, no swap.
 */
export function floorMicro(lamports: bigint, solPrice: number, maxSlippagePct: number): number | null {
  const px = priceMicro(solPrice);
  if (px === null || lamports <= 0n) return null;
  if (!Number.isFinite(maxSlippagePct) || maxSlippagePct < 0 || maxSlippagePct >= 100) return null;
  // The slippage in whole hundredths of a basis point, so 1.25% is exact.
  const keep = 1_000_000n - BigInt(Math.round(maxSlippagePct * 10_000));
  const den = LAMPORTS_PER_SOL * 1_000_000n;
  const floor = (lamports * px * keep + den - 1n) / den;
  return floor <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(floor) : null;
}

/**
 * The slippage the exchange is told to allow, in basis points: half of what
 * the collector itself allows, so that the exchange's own tolerance, and any
 * fee it takes, still fit under the collector's limit.
 */
export const exchangeSlippageBps = (maxSlippagePct: number): number => Math.max(10, Math.round(maxSlippagePct * 50));
