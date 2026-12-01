export const SECOND = 1_000;
export const MINUTE = 60_000;
export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;

export const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';
export const DEAD_ADDRESS = '0x000000000000000000000000000000000000dead';
export const ONE_ADDRESS = '0x0000000000000000000000000000000000000001';

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;

export const isAddress = (s: unknown): s is string => typeof s === 'string' && ADDRESS_RE.test(s);

/** Addresses are stored and compared lowercase everywhere. */
export const norm = (a: string): string => a.toLowerCase();

/** Finite number from a Hyperliquid numeric string, 0 for anything else. */
export const num = (s: string | number | null | undefined): number => {
  if (s == null) return 0;
  const n = typeof s === 'number' ? s : Number(s);
  return Number.isFinite(n) ? n : 0;
};

export const startOfUtcDay = (ts: number): number => Math.floor(ts / DAY) * DAY;

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** Token amount (18 decimals) as a JS number of whole tokens. Display and USD math only. */
export function tokensToNumber(raw: bigint, decimals = 18): number {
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
