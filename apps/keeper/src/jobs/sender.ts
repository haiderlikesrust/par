import { dailyRemainingMicro, fromMicro, microToAmount, tierThreshold, toMicro, type ReasonCode } from '@parry/shared';
import type { Ctx } from '../core/context';
import {
  holdsLowestTier,
  isExcluded,
  isStandIn,
  largestCrossPosition,
  rescuesUsedSince,
  walletCoverage,
} from '../core/coverage';
import { classifyTreasury } from '../core/ledger';
import {
  OPEN_SEND_STATUSES,
  clearPaused,
  emitEvent,
  hasOpenSend,
  isPaused,
  ledgerAdd,
  poolBalance,
  poolSpentSince,
  setPaused,
  type Bucket,
  type QueueRow,
  type RescueRow,
  type SendKind,
  type SendRow,
} from '../db';
import type { HlLedgerUpdate, SendOutcome } from '../ports';
import { DAY, MINUTE, errMsg, startOfUtcDay } from '../util';

export interface SendRequest {
  kind: SendKind;
  /** `rescues.id` for a rescue, `refund_queue.id` for a refund. */
  refId: number;
  destination: string;
  amountMicro: number;
  /** Refuse if the clock has passed this (the snapshot behind the decision has gone stale). */
  deadline?: number;
}

export type RefusalCode = ReasonCode | 'BUSY' | 'LIMIT' | 'INVALID';

export type SendResult =
  | { status: 'confirmed' | 'dry'; sendId: number }
  | { status: 'unknown'; sendId: number; error: string }
  | { status: 'rejected'; sendId: number; error: string }
  | { status: 'refused'; code: RefusalCode; reason: string };

/** Test hooks that stand in for the process dying at a precise point. */
export interface Failpoints {
  afterIntent?: () => void;
  afterSubmit?: () => void;
}

export const SEND_UNRESOLVED_PAUSE_MS = 10 * MINUTE;
/** A rescue that was never submitted is dropped after this long: the moment has passed. */
const STALE_INTENT_MS = 2 * MINUTE;
/** A rescue whose outcome is unknown is re-submitted for this long, then only watched. */
const RESCUE_RETRY_WINDOW_MS = MINUTE;
const MAX_CLOCK_SKEW_MS = 30_000;
/** Slack when matching a ledger entry's time against our own clock. */
const MATCH_SLACK_MS = MINUTE;
/** A transfer shows up in the ledger within this long of being written down, retries included. */
const MATCH_WINDOW_MS = 15 * MINUTE;
const PAUSE_SOURCE = 'send-unresolved';

const bucketOf = (kind: SendKind): Bucket => (kind === 'rescue' ? 'protection' : 'refund');

/**
 * The only code that touches the signer. One transfer at a time, each one
 * written down before it is attempted so a crash at any point can be
 * resolved without paying twice:
 *
 *   intent     row and pool debit committed together, nonce fixed
 *   submitted  handed to the signer
 *   confirmed  the exchange took it (or the payout ledger shows it)
 *   rejected   the exchange refused it; the pool is credited back
 *   unknown    no answer; the identical payload is re-submitted, never a new nonce
 */
export class Sender {
  private chain: Promise<unknown> = Promise.resolve();
  private readonly ctx: Ctx;
  private readonly failpoints: Failpoints;

  constructor(ctx: Ctx, failpoints: Failpoints = {}) {
    this.ctx = ctx;
    this.failpoints = failpoints;
  }

  /** Serialises everything that can reach the signer. */
  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  send(req: SendRequest): Promise<SendResult> {
    return this.exclusive(() => this.sendLocked(req));
  }

  /** Signer limits still open for a destination, in micro-USDC. Used when sizing. */
  limitsRemainingMicro(destination: string, now = this.ctx.clock.now()): number {
    const { db, cfg } = this.ctx;
    const since = now - DAY;
    const counted = "('intent','submitted','unknown','confirmed','dry')";
    const dest = db.get<{ s: number }>(
      `SELECT COALESCE(SUM(amount), 0) AS s FROM sends WHERE destination = ? AND ts_created > ? AND status IN ${counted}`,
      destination,
      since,
    );
    const all = db.get<{ s: number }>(
      `SELECT COALESCE(SUM(amount), 0) AS s FROM sends WHERE ts_created > ? AND status IN ${counted}`,
      since,
    );
    return Math.max(
      0,
      Math.min(
        cfg.limits.maxSendMicro,
        cfg.limits.maxDestDailyMicro - (dest?.s ?? 0),
        cfg.limits.maxGlobalDailyMicro - (all?.s ?? 0),
      ),
    );
  }

  private refuse(code: RefusalCode, reason: string): SendResult {
    this.ctx.log.warn('send refused', { code, reason });
    return { status: 'refused', code, reason };
  }

  /** Why a destination may not be paid, or null if it may. */
  private async checkDestination(req: SendRequest, now: number): Promise<{ code: RefusalCode; reason: string } | null> {
    const { db, chain } = this.ctx;
    const env = { db, cfg: this.ctx.cfg };
    if (isExcluded(env, req.destination)) return { code: 'NOT_HOLDER', reason: 'destination is an excluded address' };

    let neededBalance: bigint | null = null;
    if (req.kind === 'rescue') {
      const row = db.get<RescueRow>('SELECT * FROM rescues WHERE id = ?', req.refId);
      if (!row || row.address !== req.destination || row.status !== 'pending' || row.granted !== req.amountMicro) {
        return { code: 'INVALID', reason: 'no pending rescue matches this transfer' };
      }
      const cov = walletCoverage(env, req.destination, now);
      if (!cov.coverage.tier) return { code: cov.coverage.reason, reason: 'destination has no active tier' };
      // With no dollar cap the remaining budget is infinite, and this never bites.
      if (toMicro(cov.remainingUsd) < req.amountMicro) return { code: 'NO_BUDGET', reason: 'over the wallet budget' };
      // The tier's allowance for this position, checked again here whatever the caller decided.
      const allowed = cov.coverage.rescuesPerPosition;
      if (allowed !== null) {
        const position = largestCrossPosition(db, req.destination);
        if (!position) return { code: 'INVALID', reason: 'no cross position on record for this wallet' };
        if (rescuesUsedSince(db, req.destination, position.first_seen_ts) >= allowed) {
          return { code: 'RESCUE_LIMIT', reason: `this position has had its ${allowed} rescues` };
        }
      }
      if (!cov.standIn && cov.supply !== null) neededBalance = tierThreshold(cov.coverage.tier, cov.supply);
    } else {
      const row = db.get<QueueRow>('SELECT * FROM refund_queue WHERE id = ?', req.refId);
      if (!row || row.address !== req.destination || row.status !== 'open' || row.owed - row.paid < req.amountMicro) {
        return { code: 'INVALID', reason: 'no open queue entry matches this transfer' };
      }
      if (!holdsLowestTier(env, req.destination)) return { code: 'NOT_HOLDER', reason: 'payee no longer holds a tier' };
      const cov = walletCoverage(env, req.destination, now);
      const lowest = this.ctx.rules.tiers[0];
      if (!cov.standIn && cov.supply !== null && lowest) neededBalance = tierThreshold(lowest, cov.supply);
    }

    // The indexer lags the chain by a few blocks, so the balance is read once
    // more, live, before any money moves.
    if (chain && neededBalance !== null && !isStandIn(env, req.destination)) {
      let live: bigint;
      try {
        live = await chain.balanceOf(req.destination);
      } catch (e) {
        return { code: 'STALE_DATA', reason: `could not re-read token balance: ${errMsg(e)}` };
      }
      if (live < neededBalance) return { code: 'NOT_HOLDER', reason: 'token balance fell below the tier' };
    }
    return null;
  }

  private async sendLocked(req: SendRequest): Promise<SendResult> {
    const { db, clock, cfg } = this.ctx;

    if (this.ctx.isKilled()) return this.refuse('PAUSED', 'kill file present');
    if (isPaused(db)) return this.refuse('PAUSED', db.kvGet('pause_reason') ?? 'paused');
    if (!Number.isInteger(req.amountMicro) || req.amountMicro <= 0) return this.refuse('INVALID', 'bad amount');
    if (cfg.payoutAddress && req.destination === cfg.payoutAddress) return this.refuse('INVALID', 'destination is the payout wallet');
    if (hasOpenSend(db, req.destination)) return this.refuse('BUSY', 'a transfer to this wallet is already in flight');

    if (req.amountMicro > this.limitsRemainingMicro(req.destination)) {
      return this.refuse('LIMIT', `over a signer limit (${microToAmount(req.amountMicro)} USDC)`);
    }
    const bucket = bucketOf(req.kind);
    if (poolBalance(db, bucket) < req.amountMicro) return this.refuse('POOL_EMPTY', `${bucket} pool cannot cover this`);

    const skew = this.ctx.exchange.serverTimeSkewMs();
    if (skew === null && this.ctx.mode === 'live') return this.refuse('STALE_DATA', 'exchange clock not yet compared');
    if (skew !== null && Math.abs(skew) > MAX_CLOCK_SKEW_MS) {
      return this.refuse('STALE_DATA', `local clock is ${Math.round(skew / 1000)}s off the exchange`);
    }

    const bad = await this.checkDestination(req, clock.now());
    if (bad) return this.refuse(bad.code, bad.reason);

    // Everything above may have taken time; these are re-checked at the last moment.
    if (this.ctx.isKilled()) return this.refuse('PAUSED', 'kill file present');
    if (isPaused(db)) return this.refuse('PAUSED', db.kvGet('pause_reason') ?? 'paused');
    const now = clock.now();
    if (req.deadline !== undefined && now > req.deadline) return this.refuse('STALE_DATA', 'decision is older than its data allows');
    // Several wallets can be sized against the same pool at once; only one of them is sent at a
    // time, so the pool and its daily allowance are checked again here, where nothing can interleave.
    const pool = poolBalance(db, bucket);
    if (pool < req.amountMicro) return this.refuse('POOL_EMPTY', `${bucket} pool cannot cover this`);
    const spentToday = poolSpentSince(db, bucket, startOfUtcDay(now));
    if (req.amountMicro > dailyRemainingMicro(pool, spentToday, cfg.rules.dailyPoolSpendCapPct)) {
      return this.refuse('DAILY_CAP', `${bucket} pool has spent its allowance for today`);
    }

    const sendId = db.tx(() => {
      const last = db.kvNum('last_nonce') ?? 0;
      const nonce = Math.max(now, last + 1);
      db.kvSet('last_nonce', nonce);
      const id = db.run(
        `INSERT INTO sends (kind, ref_id, destination, amount, nonce, status, ts_created)
         VALUES (?, ?, ?, ?, ?, 'intent', ?)`,
        req.kind,
        req.refId,
        req.destination,
        req.amountMicro,
        nonce,
        now,
      ).lastId;
      if (!ledgerAdd(db, { ts: now, bucket, delta: -req.amountMicro, reason: req.kind, ref: String(id) })) {
        throw new Error(`pool debit for send ${id} already exists`);
      }
      if (req.kind === 'rescue') db.run('UPDATE rescues SET send_id = ? WHERE id = ?', id, req.refId);
      return id;
    });
    this.failpoints.afterIntent?.();
    return this.attempt(sendId, true, true);
  }

  /**
   * Hands one send to the signer and records what came back.
   * `first` is true only if it was certainly never submitted before.
   * `ledgerChecked` says the payout ledger was just searched and did not show it.
   */
  private async attempt(sendId: number, first: boolean, ledgerChecked: boolean): Promise<SendResult> {
    const { db, signer, log } = this.ctx;
    const row = db.get<SendRow>('SELECT * FROM sends WHERE id = ?', sendId);
    if (!row) throw new Error(`send ${sendId} vanished`);
    db.run(`UPDATE sends SET status = 'submitted' WHERE id = ? AND status IN ${OPEN_SEND_STATUSES}`, sendId);

    let outcome: SendOutcome;
    try {
      outcome = await signer.usdSend({ destination: row.destination, amountMicro: row.amount, nonce: row.nonce });
    } catch (e) {
      // A thrown error tells us nothing about whether the exchange saw it.
      outcome = { ok: false, error: errMsg(e), definite: false };
    }
    this.failpoints.afterSubmit?.();

    if (outcome.ok) {
      const status = signer.dryRun ? 'dry' : 'confirmed';
      this.finalize(sendId, status);
      log.info(signer.dryRun ? 'would-send recorded' : 'send confirmed', {
        id: sendId,
        kind: row.kind,
        destination: row.destination,
        usd: fromMicro(row.amount),
      });
      return { status, sendId };
    }

    if (outcome.definite) {
      // On a re-submission a refusal may only mean "that nonce was already
      // used", i.e. the first attempt landed. Never credit the pool back on
      // that; wait for the payout ledger to show the transfer.
      const maybeLanded = !first && (/nonce/i.test(outcome.error) || !ledgerChecked);
      if (!maybeLanded) {
        this.finalize(sendId, 'rejected', { error: outcome.error });
        log.warn('send rejected', { id: sendId, destination: row.destination, error: outcome.error });
        return { status: 'rejected', sendId, error: outcome.error };
      }
    }
    db.run(`UPDATE sends SET status = 'unknown', error = ? WHERE id = ? AND status IN ${OPEN_SEND_STATUSES}`, outcome.error, sendId);
    log.warn('send outcome unknown', { id: sendId, destination: row.destination, error: outcome.error });
    return { status: 'unknown', sendId, error: outcome.error };
  }

  /**
   * Applies a send's final outcome and everything that hangs off it, in one
   * transaction. Safe to call twice with the same outcome. Returns true if
   * this call changed the send's status.
   */
  finalize(
    sendId: number,
    outcome: 'confirmed' | 'dry' | 'rejected',
    extra: { hash?: string | null; error?: string; feeMicro?: number } = {},
  ): boolean {
    const { db, clock, log } = this.ctx;
    const now = clock.now();
    return db.tx(() => {
      const s = db.get<SendRow>('SELECT * FROM sends WHERE id = ?', sendId);
      if (!s) return false;
      const bucket = bucketOf(s.kind);

      if (outcome === 'rejected') {
        if (s.status === 'rejected') return false;
        if (s.status === 'confirmed' || s.status === 'dry') {
          log.error('refusing to reject a send that already went out', { id: sendId });
          return false;
        }
        db.run("UPDATE sends SET status = 'rejected', error = ? WHERE id = ?", extra.error ?? null, sendId);
        ledgerAdd(db, { ts: now, bucket, delta: s.amount, reason: 'adjust', ref: `revert:${sendId}` });
        if (s.kind === 'rescue') {
          db.run("UPDATE rescues SET status = 'failed', skip_reason = ? WHERE id = ? AND status = 'pending'", extra.error ?? 'rejected', s.ref_id);
        }
        return true;
      }

      if (extra.feeMicro && extra.feeMicro > 0) {
        ledgerAdd(db, { ts: now, bucket, delta: -extra.feeMicro, reason: 'adjust', ref: `fee:${sendId}` });
      }
      if (s.status === 'confirmed' || s.status === 'dry') {
        if (extra.hash && !s.hl_hash) db.run('UPDATE sends SET hl_hash = ? WHERE id = ?', extra.hash, sendId);
        return false;
      }
      if (s.status === 'rejected') {
        // It was credited back and then turned out to have landed: take it out again.
        ledgerAdd(db, { ts: now, bucket, delta: -s.amount, reason: 'adjust', ref: `late:${sendId}` });
        log.error('a rejected send turned out to have landed', { id: sendId });
      }
      db.run(
        'UPDATE sends SET status = ?, ts_confirmed = ?, hl_hash = COALESCE(?, hl_hash), error = NULL WHERE id = ?',
        outcome,
        now,
        extra.hash ?? null,
        sendId,
      );

      if (s.kind === 'rescue') {
        const r = db.get<RescueRow>('SELECT * FROM rescues WHERE id = ?', s.ref_id);
        db.run('UPDATE rescues SET status = ?, skip_reason = NULL, send_id = ? WHERE id = ?', outcome === 'dry' ? 'would-send' : 'sent', sendId, s.ref_id);
        emitEvent(db, {
          ts: now,
          type: 'rescue',
          address: s.destination,
          amount: s.amount,
          coin: r?.coin ?? null,
          note: outcome === 'dry' ? 'dry-run: not sent' : null,
        });
      } else {
        const q = db.get<QueueRow>('SELECT * FROM refund_queue WHERE id = ?', s.ref_id);
        if (q) {
          const paid = Math.min(q.owed, q.paid + s.amount);
          const status = paid >= q.owed ? 'paid' : q.status;
          db.run('UPDATE refund_queue SET paid = ?, status = ? WHERE id = ?', paid, status, q.id);
          emitEvent(db, {
            ts: now,
            type: 'refund',
            address: s.destination,
            amount: s.amount,
            coin: q.coin,
            note: outcome === 'dry' ? 'dry-run: not sent' : paid >= q.owed ? 'paid in full' : 'partial',
          });
        }
      }
      return true;
    });
  }

  /**
   * Matches outbound entries of the payout ledger to our own sends. Open
   * sends that appear are confirmed; confirmed ones get their hash. Returns
   * the outbound entries that are not ours, for the treasury to account for.
   */
  reconcileWithLedger(updates: HlLedgerUpdate[]): HlLedgerUpdate[] {
    const { db, cfg } = this.ctx;
    const payout = cfg.payoutAddress;
    if (!payout) return [];
    const unmatched: HlLedgerUpdate[] = [];
    const sorted = [...updates].sort((a, b) => a.time - b.time);
    for (const u of sorted) {
      const move = classifyTreasury(u, payout);
      if (move.kind !== 'out') continue;
      if (db.get<{ x: number }>('SELECT 1 AS x FROM sends WHERE hl_hash = ? LIMIT 1', u.hash)) continue;
      const amount = toMicro(move.usd);
      let match: SendRow | undefined;
      // The entry's nonce, when it has one, identifies our transfer exactly.
      if (move.nonce !== null) {
        match = db.get<SendRow>("SELECT * FROM sends WHERE nonce = ? AND hl_hash IS NULL AND status != 'dry'", move.nonce);
        if (match && (match.amount !== amount || (move.destination !== null && match.destination !== move.destination))) {
          match = undefined;
        }
      }
      // Otherwise (or if the nonce is not one of ours) fall back to who, how much and when.
      if (!match && move.destination !== null) {
        match = db.get<SendRow>(
          `SELECT * FROM sends
           WHERE destination = ? AND amount = ? AND hl_hash IS NULL
             AND status IN ('intent', 'submitted', 'unknown', 'confirmed')
             AND ts_created BETWEEN ? AND ?
           ORDER BY id LIMIT 1`,
          move.destination,
          amount,
          u.time - MATCH_WINDOW_MS,
          u.time + MATCH_SLACK_MS,
        );
      }
      if (!match) {
        unmatched.push(u);
        continue;
      }
      this.finalize(match.id, 'confirmed', { hash: u.hash, feeMicro: toMicro(move.feeUsd) });
    }
    return unmatched;
  }

  /**
   * Settles every open send: first by looking for it in the payout ledger,
   * then by re-submitting the identical payload. Runs at boot before
   * anything else, and every few seconds after.
   */
  resolveOpen(): Promise<void> {
    return this.exclusive(async () => {
      const { db, clock, cfg, signer, exchange, log } = this.ctx;
      const open = (): SendRow[] => db.all<SendRow>(`SELECT * FROM sends WHERE status IN ${OPEN_SEND_STATUSES} ORDER BY id`);
      let pending = open();
      if (pending.length === 0) {
        clearPaused(db, clock.now(), 'open transfers resolved', PAUSE_SOURCE);
        return;
      }

      let ledgerChecked = false;
      const first = pending[0];
      if (!signer.dryRun && cfg.payoutAddress && first) {
        try {
          const updates = await exchange.ledgerUpdates(cfg.payoutAddress, first.ts_created - MATCH_SLACK_MS, undefined, {
            lane: 'critical',
          });
          this.reconcileWithLedger(updates);
          ledgerChecked = true;
        } catch (e) {
          log.warn('could not read the payout ledger while resolving sends', { error: errMsg(e) });
        }
        pending = open();
      }

      for (const s of pending) {
        const now = clock.now();
        const age = now - s.ts_created;
        if (s.status === 'intent' && s.kind === 'rescue' && age > STALE_INTENT_MS) {
          // Never left this process, and the account has moved on since.
          this.finalize(s.id, 'rejected', { error: 'never submitted; dropped as stale' });
          continue;
        }
        if (this.ctx.isKilled() || isPaused(db)) continue;
        if (s.status !== 'intent' && s.kind === 'rescue' && age > RESCUE_RETRY_WINDOW_MS) continue;
        if (age > SEND_UNRESOLVED_PAUSE_MS) continue;
        await this.attempt(s.id, s.status === 'intent', ledgerChecked);
      }

      const now = clock.now();
      const stuck = open().find((s) => now - s.ts_created > SEND_UNRESOLVED_PAUSE_MS);
      if (stuck) {
        const reason = `transfer ${stuck.id} to ${stuck.destination} unresolved for over 10 minutes`;
        if (setPaused(db, now, PAUSE_SOURCE, reason)) log.error('paused', { reason });
      } else if (open().length === 0) {
        clearPaused(db, now, 'open transfers resolved', PAUSE_SOURCE);
      }
    });
  }

  /** Owner override for a send the keeper could not resolve on its own. */
  resolveManually(sendId: number, outcome: 'confirmed' | 'rejected'): boolean {
    return this.finalize(sendId, outcome, { error: outcome === 'rejected' ? 'resolved by owner as not sent' : undefined });
  }
}
