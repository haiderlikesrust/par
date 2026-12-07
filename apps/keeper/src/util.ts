import bs58 from 'bs58';

export const SECOND = 1_000;
export const MINUTE = 60_000;
export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;

/**
 * Addresses are Solana public keys: base58, 32 bytes, and CASE-SENSITIVE.
 * Two addresses that differ only in letter case are two different wallets,
 * so nothing here ever changes the case of one.
 */

/** The system program. It can sign nothing, so tokens sent to it are gone. */
export const SYSTEM_PROGRAM = '11111111111111111111111111111111';
/** Solana's burn address: whatever it holds is destroyed. */
export const INCINERATOR = '1nc1nerator11111111111111111111111111111111';
/** Addresses that can hold tokens but are nobody's. Never covered, never paid. */
export const BURN_ADDRESSES: readonly string[] = [SYSTEM_PROGRAM, INCINERATOR];

const BASE58_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

/** The 32 bytes of an address, or null when the text is not one. */
export function addressBytes(s: unknown): Uint8Array | null {
  if (typeof s !== 'string' || !BASE58_RE.test(s)) return null;
  try {
    const bytes = bs58.decode(s);
    return bytes.length === 32 ? bytes : null;
  } catch {
    return null;
  }
}

/** True for a base58 string that decodes to exactly 32 bytes. */
export const isAddress = (s: unknown): s is string => addressBytes(s) !== null;

/** Tidies an address as typed or pasted: outer spaces go, the case stays exactly as it is. */
export const norm = (a: string): string => a.trim();

/** Finite number from a numeric string, 0 for anything else. */
export const num = (s: string | number | null | undefined): number => {
  if (s == null) return 0;
  const n = typeof s === 'number' ? s : Number(s);
  return Number.isFinite(n) ? n : 0;
};

export const startOfUtcDay = (ts: number): number => Math.floor(ts / DAY) * DAY;

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/**
 * An amount in a token's smallest units as a JS number of whole tokens.
 * Display and USD math only. The decimals are the mint's own (or 18 for HYPE
 * wei): there is no default, because a wrong guess is off by a factor of millions.
 */
export function tokensToNumber(raw: bigint, decimals: number): number {
  const base = 10n ** BigInt(decimals);
  const whole = raw / base;
  const frac = raw % base;
  return Number(whole) + Number(frac) / Number(base);
}

export function parseBig(s: string | null | undefined): bigint {
  if (!s) return 0n;
  try {
    return BigInt(s);
  } catch {
    return 0n;
  }
}

/** Runs `fn` over `items` with at most `limit` in flight. */
export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i] as T);
    }
  });
  await Promise.all(workers);
  return out;
}

/** Small deterministic PRNG (mulberry32) for the demo world. */
export function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function hashString(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}
