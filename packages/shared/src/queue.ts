/**
 * Refund queue and pool accounting. All money here is integer micro-USDC
 * (1 USDC = 1_000_000) so nothing drifts.
 */

export const MICRO = 1_000_000;

export const toMicro = (usd: number): number => Math.round(usd * MICRO);
export const fromMicro = (micro: number): number => micro / MICRO;

/** A micro-USDC value as a plain decimal string with no rounding, e.g. 12340000 -> "12.34". */
export function microToAmount(micro: number): string {
  if (!Number.isInteger(micro) || micro < 0) throw new Error(`bad micro amount: ${micro}`);
  const whole = Math.floor(micro / MICRO);
  const frac = String(micro % MICRO).padStart(6, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : String(whole);
}

export type QueueStatus = 'open' | 'paused' | 'paid' | 'expired' | 'void';

export interface QueueItem {
  id: number;
  /** Position in line: lower pays first. */
  seq: number;
  address: string;
  owedMicro: number;
  paidMicro: number;
  status: QueueStatus;
}

export interface RefundPayment {
  id: number;
  address: string;
  amountMicro: number;
}

export interface RefundPlanOptions {
  minPaymentMicro: number;
  /** Wallet still holds its tier. Ineligible entries are skipped, not blocking. */
  isEligible: (address: string) => boolean;
  /** Wallet already has a transfer in flight; one at a time per destination. */
  hasOpenSend: (address: string) => boolean;
  /** Upper bound on payments per pass. */
  maxPayments?: number;
  /**
   * The most a wallet can be sent right now, in micro: the payer's own safety
   * limits on one payment and on one wallet in a day. With none given there
   * is no such limit.
   */
  capFor?: (address: string) => number;
}

/**
 * First in, first out: the oldest payable entry is paid before any later
 * one sees a cent. Partial payments are allowed, so the head of the line
 * takes whatever the pool has.
 *
 * The pool sets money aside for an entry, as much of what it is owed as the
 * pool holds, and only what is left after that goes on down the line. What is
 * set aside is not always what is sent: a wallet that has reached the payer's
 * limit for now is sent less, or nothing, this pass. Its money stays set
 * aside, so nobody behind it is paid with it, and the line does not stand
 * still for everyone because one wallet has to wait for its limit.
 */
export function planRefunds(
  items: QueueItem[],
  availableMicro: number,
  opts: RefundPlanOptions,
): RefundPayment[] {
  const payments: RefundPayment[] = [];
  const sorted = [...items].sort((a, b) => a.seq - b.seq);
  const busy = new Set<string>();
  let available = Math.max(0, Math.floor(availableMicro));
  const max = opts.maxPayments ?? Number.POSITIVE_INFINITY;

  for (const item of sorted) {
    if (payments.length >= max) break;
    if (item.status !== 'open' && item.status !== 'paused') continue;
    const remaining = item.owedMicro - item.paidMicro;
    if (remaining <= 0) continue;
    if (!opts.isEligible(item.address)) continue;
    // A wallet with a transfer in flight keeps its place; later entries wait
    // behind it rather than jump the line.
    if (opts.hasOpenSend(item.address) || busy.has(item.address)) break;

    const setAside = Math.min(remaining, available);
    const cap = opts.capFor ? Math.max(0, Math.floor(opts.capFor(item.address))) : Number.POSITIVE_INFINITY;
    const amount = Math.min(setAside, cap);
    // Too little to be worth a transfer, unless it closes the entry.
    if (amount > 0 && (amount >= opts.minPaymentMicro || amount === remaining)) {
      payments.push({ id: item.id, address: item.address, amountMicro: amount });
      busy.add(item.address);
    }
    available -= setAside;
    // The pool could not cover this entry in full: nobody behind it is paid this pass.
    if (setAside < remaining) break;
  }
  return payments;
}

/**
 * 1-based place among entries that are in line to be paid, or null.
 * A skipped (paused) entry keeps its turn for when it is eligible again, but
 * it has no number while it is being passed over: number 1 is always the
 * entry the next payment goes to.
 */
export function queuePosition(items: QueueItem[], id: number): number | null {
  const waiting = items
    .filter((i) => i.status === 'open' && i.owedMicro > i.paidMicro)
    .sort((a, b) => a.seq - b.seq);
  const idx = waiting.findIndex((i) => i.id === id);
  return idx === -1 ? null : idx + 1;
}

/** Splits a deposit between the two pools without losing a micro. */
export function splitDeposit(
  amountMicro: number,
  protectionShare: number,
): { protection: number; refund: number } {
  if (!Number.isInteger(amountMicro) || amountMicro < 0) {
    throw new Error(`bad deposit amount: ${amountMicro}`);
  }
  const protection = Math.floor(amountMicro * protectionShare);
  return { protection, refund: amountMicro - protection };
}

/** What a pool may still spend today under its daily cap. */
export function dailyRemainingMicro(
  balanceMicro: number,
  spentTodayMicro: number,
  dailyCapPct: number,
): number {
  // The cap is measured against the balance the day started with.
  const startOfDay = balanceMicro + spentTodayMicro;
  const cap = Math.floor((startOfDay * dailyCapPct) / 100);
  return Math.max(0, cap - spentTodayMicro);
}
