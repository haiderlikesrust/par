/*
 * Amounts typed by a person, as exact whole numbers of the smallest unit.
 * No floating point touches an amount that will be signed.
 */

/**
 * "1,000,000.5" with 6 decimals is 1000000500000n. Null for anything that is
 * not a plain positive number, or that has more decimal places than the unit.
 */
export function parseUnits(text: string, decimals: number): bigint | null {
  const clean = text.replace(/[,_\s]/g, '');
  if (!/^\d+(\.\d*)?$|^\.\d+$/.test(clean)) return null;
  const [whole = '', frac = ''] = clean.split('.');
  if (frac.length > decimals) return null;
  const digits = `${whole}${frac.padEnd(decimals, '0')}`.replace(/^0+(?=\d)/, '');
  return BigInt(digits || '0');
}

/** The exact amount as text, with thousands separators and no trailing zeros. */
export function formatUnits(raw: bigint, decimals: number): string {
  const s = raw.toString().padStart(decimals + 1, '0');
  const whole = s.slice(0, s.length - decimals).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const frac = decimals > 0 ? s.slice(-decimals).replace(/0+$/, '') : '';
  return frac ? `${whole}.${frac}` : whole;
}

export const LAMPORTS = 9;

/**
 * The price a full-range pool opens at: what is put in on one side over what
 * is put in on the other, in SOL per whole token. For showing, not signing.
 */
export function openingPriceSol(tokenRaw: bigint, tokenDecimals: number, lamports: bigint): number | null {
  if (tokenRaw <= 0n || lamports <= 0n) return null;
  const tokens = Number(tokenRaw) / 10 ** tokenDecimals;
  const sol = Number(lamports) / 10 ** LAMPORTS;
  return sol / tokens;
}
