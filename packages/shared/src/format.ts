/**
 * Hyperliquid order formatting. The exchange rejects prices and sizes that
 * break these rules, so every order goes through here.
 *
 *  - Size: at most `szDecimals` decimals.
 *  - Price: at most 5 significant figures and at most `6 - szDecimals`
 *    decimals for perps. Whole-number prices are always valid.
 */

const PERP_MAX_DECIMALS = 6;

/** Plain decimal string with no exponent and no trailing zeros. */
export function plain(n: number, decimals: number): string {
  if (!Number.isFinite(n)) throw new Error(`not a finite number: ${n}`);
  const s = n.toFixed(Math.max(0, Math.min(20, decimals)));
  if (!s.includes('.')) return s;
  const trimmed = s.replace(/0+$/, '').replace(/\.$/, '');
  return trimmed === '-0' ? '0' : trimmed;
}

/** Truncates (never rounds up) so a close can never exceed the position. */
export function formatSize(size: number, szDecimals: number): string {
  if (!(size >= 0)) throw new Error(`size must be non-negative: ${size}`);
  const f = 10 ** szDecimals;
  const truncated = Math.floor(size * f + 1e-9) / f;
  return plain(truncated, szDecimals);
}

export function formatPrice(price: number, szDecimals: number): string {
  if (!(price > 0)) throw new Error(`price must be positive: ${price}`);
  const maxDecimals = Math.max(0, PERP_MAX_DECIMALS - szDecimals);
  // Five significant figures already leaves no decimals at 10,000 and above.
  if (price >= 100_000) return plain(Math.round(price), 0);
  const sig = Number(price.toPrecision(5));
  return plain(sig, maxDecimals);
}

/** Number of decimals a valid price near `price` can carry. For inputs and book grouping. */
export function priceDecimals(price: number, szDecimals: number): number {
  const maxDecimals = Math.max(0, PERP_MAX_DECIMALS - szDecimals);
  if (!(price > 0)) return maxDecimals;
  const intDigits = Math.max(1, Math.floor(Math.log10(price)) + 1);
  return Math.max(0, Math.min(maxDecimals, 5 - intDigits));
}

/**
 * Limit price for a market order: Hyperliquid has no market type, so it is
 * an immediate-or-cancel limit placed through the book by `slippage`.
 */
export function marketPrice(
  refPrice: number,
  isBuy: boolean,
  slippage: number,
  szDecimals: number,
): string {
  const px = refPrice * (isBuy ? 1 + slippage : 1 - slippage);
  return formatPrice(px, szDecimals);
}

export const MIN_ORDER_NOTIONAL_USD = 10;

/**
 * Rough liquidation price for a new isolated-style estimate shown in the
 * order form before a trade. `side` is 1 for long, -1 for short.
 * From Hyperliquid's docs: liq = price - side * marginAvailable / size / (1 - l * side),
 * with l = 1 / maintenanceLeverage and maintenanceLeverage = 2 * maxLeverage.
 */
export function estimateLiquidationPrice(args: {
  entryPrice: number;
  size: number;
  side: 1 | -1;
  /** Margin backing the position beyond maintenance: accountValue - maintenanceMargin. */
  marginAvailable: number;
  maxLeverage: number;
}): number | null {
  const { entryPrice, size, side, marginAvailable, maxLeverage } = args;
  if (!(size > 0) || !(entryPrice > 0)) return null;
  const l = 1 / (2 * maxLeverage);
  const px = entryPrice - (side * marginAvailable) / size / (1 - l * side);
  return px > 0 && Number.isFinite(px) ? px : null;
}
