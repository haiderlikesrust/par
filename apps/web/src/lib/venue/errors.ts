/**
 * Turns whatever a wallet, Orderly or the network threw into one sentence a
 * person can act on. Wallets and Orderly word the same thing in many ways.
 */
export function explainError(e: unknown, fallback = 'Something went wrong. Please try again.'): string {
  const raw =
    e instanceof Error
      ? e.message
      : typeof e === 'string'
        ? e
        : e && typeof e === 'object' && 'message' in e && typeof (e as { message: unknown }).message === 'string'
          ? (e as { message: string }).message
          : '';
  const m = raw.trim();
  if (!m) return fallback;
  if (/reject|denied|declin|cancell?ed|user abort/i.test(m)) return 'You declined the request in your wallet.';
  if (/failed to fetch|network ?error|load failed|timeout|timed out/i.test(m)) {
    return 'Could not reach Orderly. Check your connection and try again.';
  }
  if (/insufficient (funds|lamports)|0x1\b/i.test(m)) {
    return 'Not enough in the wallet to cover this and the network fee.';
  }
  return m.length > 200 ? `${m.slice(0, 200)}…` : m;
}

/** The first message out of the order form's validation result, if any. */
export function firstValidationError(errors: unknown): string | null {
  if (!errors || typeof errors !== 'object') return null;
  for (const v of Object.values(errors as Record<string, unknown>)) {
    if (v && typeof v === 'object' && 'message' in v) {
      const msg = (v as { message?: unknown }).message;
      if (typeof msg === 'string' && msg) return msg;
    }
  }
  return null;
}
