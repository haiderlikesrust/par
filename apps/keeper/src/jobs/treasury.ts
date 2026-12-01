import { fromMicro, splitDeposit, toMicro } from '@parry/shared';
import type { Ctx } from '../core/context';
import { classifyTreasury } from '../core/ledger';
import { parseMode } from '../core/snapshot';
import { emitEvent, ledgerAdd, openSendsTotal, poolBalance, poolsTotal, setPaused } from '../db';
import type { HlLedgerUpdate } from '../ports';
import { HOUR, MINUTE, errMsg, num } from '../util';
import type { Sender } from './sender';

/** Re-read this much history every pass; booking is idempotent, so overlap is free. */
const OVERLAP_MS = 10 * MINUTE;
/** A full page means there may be more. */
const PAGE_SIZE = 500;
const MAX_PAGES = 40;
/** Float readings older than this are not trusted for sizing a transfer. */
export const FLOAT_STALE_MS = 90_000;
/** Pools and wallet may differ by this much before it counts as a mismatch. */
const TOLERANCE_MICRO = 10_000;
/** Consecutive mismatches before sends are paused (one can be a deposit landing mid-read). */
const STRIKES_TO_PAUSE = 2;
const PAUSE_SOURCE = 'pool-mismatch';

export interface TreasuryResult {
  deposits: number;
  ownerOutflows: number;
  withdrawableMicro: number | null;
  mismatch: boolean;
}

/**
 * Keeps the two pools equal to the money that is really in the payout
 * wallet. Every inbound USDC entry is a deposit split between the pools;
 * outbound entries are either our own sends or the owner moving funds.
 */
export class Treasury {
  private strikes = 0;
  private readonly warned = new Set<string>();
  private modeCheckedAt = 0;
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
    const w = db.kvNum('payout_withdrawable_micro');
    const at = db.kvNum('payout_checked_at');
    if (w === null || at === null || now - at > FLOAT_STALE_MS) return 0;
    return Math.max(0, w - this.drySendsTotal() - openSendsTotal(db));
  }

  private async readLedger(payout: string, start: number): Promise<HlLedgerUpdate[]> {
    const { exchange } = this.ctx;
    const seen = new Set<string>();
    const out: HlLedgerUpdate[] = [];
    let from = start;
    for (let page = 0; page < MAX_PAGES; page++) {
      const batch = await exchange.ledgerUpdates(payout, from, undefined, { lane: 'critical' });
      let last = from;
      for (const u of batch) {
        const key = `${u.hash}|${u.time}|${JSON.stringify(u.delta)}`;
        if (u.time > last) last = u.time;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(u);
      }
      if (batch.length < PAGE_SIZE || last <= from) break;
      from = last;
    }
    return out.sort((a, b) => a.time - b.time);
  }

  private bookDeposit(ref: string, ts: number, usd: number): boolean {
    const { db, rules } = this.ctx;
    const amount = toMicro(usd);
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
  private bookOwnerOutflow(ref: string, ts: number, usd: number): boolean {
    const { db, log } = this.ctx;
    const amount = toMicro(usd);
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
    const { db, cfg, clock, exchange, log, signer } = this.ctx;
    const result: TreasuryResult = { deposits: 0, ownerOutflows: 0, withdrawableMicro: null, mismatch: false };
    const payout = cfg.payoutAddress;
    if (!payout) {
      this.ensureVirtualPool();
      return result;
    }

    /* 1. replay the ledger */
    const cursor = db.kvNum('treasury_cursor_ms') ?? 0;
    const updates = await this.readLedger(payout, Math.max(0, cursor - OVERLAP_MS));
    const notOurs = new Set(this.sender.reconcileWithLedger(updates));
    const ordinals = new Map<string, number>();
    let maxTime = cursor;
    for (const u of updates) {
      if (u.time > maxTime) maxTime = u.time;
      const n = ordinals.get(u.hash) ?? 0;
      ordinals.set(u.hash, n + 1);
      const ref = n === 0 ? u.hash : `${u.hash}#${n}`;
      const move = classifyTreasury(u, payout);
      if (move.kind === 'in') {
        if (this.bookDeposit(ref, u.time, move.usd)) {
          result.deposits++;
          log.info('deposit', { usd: move.usd, hash: u.hash });
        }
      } else if (move.kind === 'out') {
        if (notOurs.has(u) && this.bookOwnerOutflow(ref, u.time, move.usd + move.feeUsd)) result.ownerOutflows++;
      } else if (move.kind === 'unknown' && !this.warned.has(u.hash)) {
        this.warned.add(u.hash);
        log.warn('unknown ledger entry on the payout wallet', { type: u.delta.type, hash: u.hash });
      }
    }
    if (maxTime > cursor) db.kvSet('treasury_cursor_ms', maxTime);

    /* 2. read the wallet */
    const state = await exchange.clearinghouseState(payout, { lane: 'critical' });
    const now = clock.now();
    const withdrawable = toMicro(num(state.withdrawable));
    result.withdrawableMicro = withdrawable;
    db.kvSet('payout_withdrawable_micro', withdrawable);
    db.kvSet('payout_checked_at', now);
    if (state.assetPositions.some((p) => num(p.position.szi) !== 0) && !this.warned.has('positions')) {
      this.warned.add('positions');
      log.warn('the payout wallet holds positions; it must hold only idle USDC');
    }
    if (now - this.modeCheckedAt > HOUR) {
      this.modeCheckedAt = now;
      try {
        const mode = parseMode(await exchange.userAbstraction(payout, { lane: 'misc' }));
        db.kvSet('payout_mode', mode ?? 'unknown');
        if (mode !== 'standard') log.warn('the payout wallet is not a standard account', { mode });
      } catch (e) {
        log.warn('could not read the payout wallet mode', { error: errMsg(e) });
      }
    }

    /* 3. pools must equal the wallet */
    const pools = poolsTotal(db) + (signer.dryRun ? this.drySendsTotal() : 0);
    const open = openSendsTotal(db);
    const ok = withdrawable >= pools - TOLERANCE_MICRO && withdrawable <= pools + open + TOLERANCE_MICRO;
    if (ok) {
      this.strikes = 0;
    } else {
      this.strikes++;
      result.mismatch = true;
      const reason = `pools hold ${fromMicro(pools).toFixed(2)} but the payout wallet has ${fromMicro(withdrawable).toFixed(2)} USDC`;
      log.error('pool mismatch', { reason, strikes: this.strikes });
      if (this.strikes >= STRIKES_TO_PAUSE && setPaused(db, now, PAUSE_SOURCE, reason)) log.error('paused', { reason });
    }
    return result;
  }
}
