import { dailyRemainingMicro, planRefunds, toMicro, type QueueItem } from '@app/shared';
import type { Ctx } from '../core/context';
import { holdsLowestTier } from '../core/coverage';
import { hasOpenSend, isPaused, poolBalance, poolSpentSince, refundRejectedSince, type QueueRow } from '../db';
import { DAY, MINUTE, startOfUtcDay } from '../util';
import type { Sender } from './sender';
import type { Treasury } from './treasury';

const MAX_PAYMENTS_PER_PASS = 5;
/**
 * A wallet whose refund could not be made (the payment was turned down before
 * anything moved) is left alone for this long, then tried again. Meanwhile its
 * money stays set aside and the wallets behind it are paid: one wallet that
 * cannot be paid for now does not hold the line.
 */
const RETRY_REJECTED_AFTER_MS = 5 * MINUTE;
const CENT_MICRO = 10_000;
const wholeCents = (micro: number): number => Math.floor(micro / CENT_MICRO) * CENT_MICRO;

export interface RefundPassResult {
  paid: number;
  paidMicro: number;
  paused: number;
  reopened: number;
  expired: number;
}

/**
 * Pays the refund queue, oldest first, from the refund pool. A refund is a
 * plain USDC transfer to the holder's own wallet, so nothing about the
 * holder's account at the exchange has to be read before paying.
 *
 * An entry whose wallet no longer holds a tier is paused: it keeps its
 * place, is stepped over, and expires if it stays paused too long.
 */
export class RefundPayer {
  private readonly ctx: Ctx;
  private readonly sender: Sender;
  private readonly treasury: Treasury;

  constructor(ctx: Ctx, sender: Sender, treasury: Treasury) {
    this.ctx = ctx;
    this.sender = sender;
    this.treasury = treasury;
  }

  private waiting(): QueueRow[] {
    return this.ctx.db.all<QueueRow>("SELECT * FROM refund_queue WHERE status IN ('open', 'paused') ORDER BY seq");
  }

  /** Moves entries between open, paused and expired according to who still holds a tier. */
  private refreshStatuses(now: number, eligible: Map<string, boolean>): Pick<RefundPassResult, 'paused' | 'reopened' | 'expired'> {
    const { db, rules } = this.ctx;
    const out = { paused: 0, reopened: 0, expired: 0 };
    db.tx(() => {
      for (const row of this.waiting()) {
        const ok = eligible.get(row.address) === true;
        if (row.status === 'open' && !ok) {
          db.run("UPDATE refund_queue SET status = 'paused', paused_since = ? WHERE id = ?", now, row.id);
          out.paused++;
        } else if (row.status === 'paused' && ok) {
          db.run("UPDATE refund_queue SET status = 'open', paused_since = NULL WHERE id = ?", row.id);
          out.reopened++;
        } else if (row.status === 'paused' && now - (row.paused_since ?? now) > rules.pausedExpiryDays * DAY) {
          db.run("UPDATE refund_queue SET status = 'expired' WHERE id = ?", row.id);
          out.expired++;
        }
      }
    });
    return out;
  }

  async runOnce(): Promise<RefundPassResult> {
    const { db, cfg, clock, rules } = this.ctx;
    const env = { db, cfg };
    const now = clock.now();

    const eligible = new Map<string, boolean>();
    for (const row of this.waiting()) {
      if (!eligible.has(row.address)) eligible.set(row.address, holdsLowestTier(env, row.address));
    }
    const result: RefundPassResult = { paid: 0, paidMicro: 0, ...this.refreshStatuses(now, eligible) };
    if (this.ctx.isKilled() || isPaused(db)) return result;

    const rows = this.waiting();
    if (rows.length === 0) return result;

    const pool = poolBalance(db, 'refund');
    const spentToday = poolSpentSince(db, 'refund', startOfUtcDay(now));
    // Payments are whole cents: what is owed always is, so nothing is ever left a fraction of a cent short.
    const available = wholeCents(
      Math.max(0, Math.min(pool, dailyRemainingMicro(pool, spentToday, rules.dailyPoolSpendCapPct), this.treasury.floatAvailableMicro(now))),
    );
    const items: QueueItem[] = rows.map((r) => ({
      id: r.id,
      seq: r.seq,
      address: r.address,
      owedMicro: r.owed,
      paidMicro: r.paid,
      status: r.status,
    }));
    const minPaymentMicro = toMicro(rules.minRefundPaymentUsd);
    const plan = planRefunds(items, available, {
      minPaymentMicro,
      isEligible: (a) => eligible.get(a) === true,
      hasOpenSend: (a) => hasOpenSend(db, a),
      maxPayments: MAX_PAYMENTS_PER_PASS,
      // The payout wallet's own caps: the most in one payment, and the most one wallet is sent in a day.
      // A wallet at its cap is sent less, or nothing, this pass. Its money stays set aside in the plan,
      // and the wallets behind it are still paid from what is left: one capped wallet does not hold the line.
      // The same goes for a wallet whose last refund was turned down a moment ago: nothing for it this pass.
      capFor: (a) => (refundRejectedSince(db, a, now - RETRY_REJECTED_AFTER_MS) ? 0 : wholeCents(this.sender.limitsRemainingMicro(a, now))),
    });

    for (const payment of plan) {
      const res = await this.sender.send({
        kind: 'refund',
        refId: payment.id,
        destination: payment.address,
        amountMicro: payment.amountMicro,
      });
      // A payment that did not go through stops the pass: nobody behind it is paid before it is settled.
      // If it was turned down outright, the next pass steps over this wallet and pays the ones behind it.
      if (res.status !== 'confirmed' && res.status !== 'dry') break;
      result.paid++;
      result.paidMicro += payment.amountMicro;
    }
    return result;
  }
}
