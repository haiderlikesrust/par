import { fromMicro, splitDeposit, toMicro } from '@app/shared';
import type { Ctx } from '../core/context';
import { clearPaused, emitEvent, ledgerAdd, openSendsTotal, poolBalance, poolsTotal, setPaused } from '../db';
import type { Sender } from './sender';

/** Float readings older than this are not trusted for sizing a transfer. */
export const FLOAT_STALE_MS = 90_000;
/** Consecutive mismatches before sends are paused (one can be a deposit landing mid-read). */
const STRIKES_TO_PAUSE = 2;
const PAUSE_SOURCE = 'pool-mismatch';
const FEE_PAUSE_SOURCE = 'fee-reserve';
const LAMPORTS_PER_SOL = 1_000_000_000;

/** Lamports written as SOL, exactly: a balance one lamport under 0.1 reads "0.099999999", never a rounded "0.1". */
function solText(lamports: bigint): string {
  const per = BigInt(LAMPORTS_PER_SOL);
  const rest = (lamports % per).toString().padStart(9, '0').replace(/0+$/, '');
  return rest === '' ? (lamports / per).toString() : `${lamports / per}.${rest}`;
}

/** Where the treasury keeps its place and its last readings in `meta_kv`. */
export const TREASURY_KV = {
  /** Signature of the last move of the payout wallet that was booked. */
  cursorSig: 'treasury_cursor_sig',
  /** Slot of that move. A balance read at an earlier slot cannot be compared with the pools. */
  cursorSlot: 'treasury_cursor_slot',
  balance: 'payout_usdc_micro',
  balanceSlot: 'payout_usdc_slot',
  checkedAt: 'payout_checked_at',
  feeLamports: 'payout_fee_lamports',
} as const;

export interface TreasuryResult {
  deposits: number;
  ownerOutflows: number;
  /** The payout wallet's USDC, micro. Null when it was not read, or was read at a slot older than the last move. */
  balanceMicro: number | null;
  mismatch: boolean;
  /** True when the wallet's SOL is under the reserve kept for transaction fees. */
  feeLow: boolean;
}

/**
 * Keeps the two pools equal to the money that is really in the payout
 * wallet, to the micro.
 *
 * The wallet's own history is the source: every transaction that changed its
 * USDC, by signature. Money in is a deposit, split between the pools. Money
 * out is either one of our own sends, known by its signature and by nothing
 * else, or the owner moving funds, which comes off both pools. Each
 * signature is booked once, however often it is read.
 */
export class Treasury {
  private strikes = 0;
  /** What the last comparison found wrong, or null while the pools and the wallet agree. */
  private mismatch: string | null = null;
  private feeWarned = false;
  private readonly ctx: Ctx;
  private readonly sender: Sender;

  constructor(ctx: Ctx, sender: Sender) {
    this.ctx = ctx;
    this.sender = sender;
  }

  /** In dry-run with no payout wallet to read, a virtual pool stands in so sizing has something to size against. */
  private ensureVirtualPool(): void {
    const { db, cfg, clock } = this.ctx;
    if (cfg.mode !== 'dry-run' || cfg.dryRunPoolUsd <= 0 || db.kvGet('virtual_pool_seeded') === '1') return;
    const now = clock.now();
    const amount = toMicro(cfg.dryRunPoolUsd);
    const split = splitDeposit(amount, cfg.rules.protectionShare);
    db.tx(() => {
      ledgerAdd(db, { ts: now, bucket: 'protection', delta: split.protection, reason: 'deposit', ref: 'dry-run-virtual' });
      ledgerAdd(db, { ts: now, bucket: 'refund', delta: split.refund, reason: 'deposit', ref: 'dry-run-virtual' });
      emitEvent(db, { ts: now, type: 'deposit', amount, note: 'dry-run: virtual pool, no real funds' });
      db.kvSet('virtual_pool_seeded', '1');
    });
    this.ctx.log.info('dry-run virtual pool created', { usd: cfg.dryRunPoolUsd });
  }

  /** Sum of dry-run "transfers": money the simulation spent that the real wallet still holds. */
  private drySendsTotal(): number {
    if (!this.ctx.signer.dryRun) return 0;
    const row = this.ctx.db.get<{ s: number }>("SELECT COALESCE(SUM(amount), 0) AS s FROM sends WHERE status = 'dry'");
    return row?.s ?? 0;
  }

  /**
   * USDC the payout wallet can send right now, in micro. Zero when the last
   * reading is too old to trust.
   */
  floatAvailableMicro(now = this.ctx.clock.now()): number {
    const { db, cfg } = this.ctx;
    if (!cfg.payoutAddress) return cfg.mode === 'dry-run' ? Math.max(0, poolsTotal(db)) : 0;
    const w = db.kvNum(TREASURY_KV.balance);
    const at = db.kvNum(TREASURY_KV.checkedAt);
    if (w === null || at === null || now - at > FLOAT_STALE_MS) return 0;
    return Math.max(0, w - this.drySendsTotal() - openSendsTotal(db));
  }

  private bookDeposit(ref: string, ts: number, amount: number): boolean {
    const { db, rules } = this.ctx;
    if (amount <= 0) return false;
    const split = splitDeposit(amount, rules.protectionShare);
    return db.tx(() => {
      const a = ledgerAdd(db, { ts, bucket: 'protection', delta: split.protection, reason: 'deposit', ref });
      const b = ledgerAdd(db, { ts, bucket: 'refund', delta: split.refund, reason: 'deposit', ref });
      if (!a && !b) return false;
      emitEvent(db, { ts, type: 'deposit', amount });
      return true;
    });
  }

  /** Money that left the wallet and was not one of our sends: taken from both pools in proportion. */
  private bookOwnerOutflow(ref: string, ts: number, amount: number): boolean {
    const { db, log } = this.ctx;
    if (amount <= 0) return false;
    return db.tx(() => {
      const protection = Math.max(0, poolBalance(db, 'protection'));
      const refund = Math.max(0, poolBalance(db, 'refund'));
      const total = protection + refund;
      const fromProtection = total > 0 ? Math.min(amount, Math.round((amount * protection) / total)) : amount;
      const fromRefund = amount - fromProtection;
      const a = ledgerAdd(db, { ts, bucket: 'protection', delta: -fromProtection, reason: 'adjust', ref: `out:${ref}` });
      const b = ledgerAdd(db, { ts, bucket: 'refund', delta: -fromRefund, reason: 'adjust', ref: `out:${ref}` });
      if (a || b) log.warn('payout wallet outflow that is not a keeper transfer', { ref, usd: fromMicro(amount) });
      return a || b;
    });
  }

  async runOnce(): Promise<TreasuryResult> {
    const { db, cfg, clock, settlement, log, signer } = this.ctx;
    const result: TreasuryResult = { deposits: 0, ownerOutflows: 0, balanceMicro: null, mismatch: false, feeLow: false };
    const payout = cfg.payoutAddress;
    if (!payout) {
      this.ensureVirtualPool();
      return result;
    }

    /* 1. book every move of the wallet's USDC since the last one booked */
    const moves = await settlement.usdcMoves(payout, db.kvGet(TREASURY_KV.cursorSig));
    for (const m of moves) {
      db.tx(() => {
        if (m.deltaMicro > 0) {
          if (this.bookDeposit(m.sig, m.time, m.deltaMicro)) {
            result.deposits++;
            log.info('deposit', { usd: fromMicro(m.deltaMicro), sig: m.sig });
          }
        } else if (m.deltaMicro < 0) {
          // Ours only if the signature is one we signed. Who was paid, how much and when prove nothing.
          if (!this.sender.ownOutflow(m.sig) && this.bookOwnerOutflow(m.sig, m.time, -m.deltaMicro)) result.ownerOutflows++;
        }
        // The cursor moves with each booking, so a crash half way resumes after the last move
        // booked. Reading one twice would change nothing anyway: every booking is keyed by signature.
        db.kvSet(TREASURY_KV.cursorSig, m.sig);
        db.kvSet(TREASURY_KV.cursorSlot, Math.max(m.slot, db.kvNum(TREASURY_KV.cursorSlot) ?? 0));
      });
    }

    /* 2. read the wallet */
    const read = await settlement.usdcBalance(payout);
    const now = clock.now();
    const lastMoveSlot = db.kvNum(TREASURY_KV.cursorSlot) ?? 0;
    if (read.slot < lastMoveSlot) {
      // The node that answered is behind the history just booked. Its figure is from before
      // the last move, so comparing it with the pools would prove nothing either way. The
      // float is left to go stale, which stops new transfers being sized on an old reading.
      log.warn('payout balance was read at an older slot than the last move; not compared', { slot: read.slot, lastMoveSlot });
    } else {
      result.balanceMicro = read.micro;
      db.kvSet(TREASURY_KV.balance, read.micro);
      db.kvSet(TREASURY_KV.balanceSlot, read.slot);
      db.kvSet(TREASURY_KV.checkedAt, now);

      /* 3. pools must equal the wallet, to the micro */
      const pools = poolsTotal(db) + (signer.dryRun ? this.drySendsTotal() : 0);
      const open = openSendsTotal(db);
      // An open send is debited from its pool and may or may not have left the wallet yet.
      const ok = read.micro >= pools && read.micro <= pools + open;
      if (ok) {
        this.strikes = 0;
        this.mismatch = null;
      } else {
        this.strikes++;
        result.mismatch = true;
        this.mismatch = `pools hold ${fromMicro(pools).toFixed(2)} but the payout wallet has ${fromMicro(read.micro).toFixed(2)} USDC`;
        log.error('pool mismatch', { reason: this.mismatch, strikes: this.strikes });
        this.pauseOnMismatch(now);
      }
    }

    /* 4. the wallet must keep SOL for fees */
    const lamports = await settlement.feeBalance(payout);
    db.kvSet(TREASURY_KV.feeLamports, lamports.toString());
    const reserve = BigInt(Math.round(cfg.feeReserveSol * LAMPORTS_PER_SOL));
    if (lamports < reserve) {
      result.feeLow = true;
      const reason = `the payout wallet has ${solText(lamports)} SOL for fees, under the reserve of ${solText(reserve)} SOL`;
      if (signer.dryRun) {
        // A rehearsal pays no fees, so it is told and carries on.
        if (!this.feeWarned) log.warn('fee reserve is low', { reason });
        this.feeWarned = true;
      } else if (setPaused(db, now, FEE_PAUSE_SOURCE, reason)) {
        // A transaction the wallet cannot pay the fee for never lands. Better to stop and say so
        // than to find out one rescue at a time.
        log.error('paused', { reason });
      }
    } else {
      this.feeWarned = false;
      // Unlike missing USDC, this explains itself and is put right by topping the wallet up.
      if (clearPaused(db, now, 'the payout wallet has SOL for fees again', FEE_PAUSE_SOURCE)) {
        log.info('fee reserve restored');
        // Only one reason for a pause is kept at a time. If money was also found missing while
        // the fee pause stood, that pause starts now: lifting one must never hide the other.
        this.pauseOnMismatch(now);
      }
    }
    return result;
  }

  /** Pauses sending once the pools and the wallet have disagreed twice in a row. Never lifted here. */
  private pauseOnMismatch(now: number): void {
    const reason = this.mismatch;
    if (reason === null || this.strikes < STRIKES_TO_PAUSE) return;
    if (setPaused(this.ctx.db, now, PAUSE_SOURCE, reason)) this.ctx.log.error('paused', { reason });
  }
}
