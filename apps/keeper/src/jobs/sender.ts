import { dailyRemainingMicro, fromMicro, microToAmount, tierThreshold, toMicro, type ReasonCode } from '@app/shared';
import type { Ctx } from '../core/context';
import {
  holdsLowestTier,
  isExcluded,
  isStandIn,
  largestCrossPosition,
  rescuesUsedSince,
  walletCoverage,
} from '../core/coverage';
import {
  OPEN_SEND_STATUSES,
  awaitingCredit,
  clearPaused,
  clearRescueHold,
  emitEvent,
  hasOpenSend,
  isPaused,
  ledgerAdd,
  poolBalance,
  poolSpentSince,
  rescueHold,
  setPaused,
  setRescueHold,
  type Bucket,
  type QueueRow,
  type RescueRow,
  type SendKind,
  type SendRow,
} from '../db';
import { Refused, type Payment, type SignedTx, type TxOutcome } from '../ports';
import { DAY, MINUTE, errMsg, isAddress, startOfUtcDay } from '../util';

export interface SendRequest {
  kind: SendKind;
  /** `rescues.id` for a rescue, `refund_queue.id` for a refund. */
  refId: number;
  /** The holder's wallet. A rescue goes to that wallet's account at the venue, a refund to the wallet itself. */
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
  /** The intent row and its pool debit are committed; nothing is signed. */
  afterIntent?: () => void;
  /** The signature and the signed bytes are stored; nothing is broadcast. */
  afterSigned?: () => void;
  /** The bytes were handed to the network; the outcome has not been read. */
  afterBroadcast?: () => void;
}

export const SEND_UNRESOLVED_PAUSE_MS = 10 * MINUTE;
/** A rescue that landed and that the venue still has not credited after this long puts every rescue on hold. */
export const CREDIT_PAUSE_MS = 5 * MINUTE;
/** A rescue that was never signed is dropped after this long: the moment has passed. */
const STALE_INTENT_MS = 2 * MINUTE;
/** A rescue that is not in a block yet is broadcast again for this long, then only watched until it lands or expires. */
const RESCUE_RETRY_WINDOW_MS = MINUTE;
const PAUSE_SOURCE = 'send-unresolved';

const bucketOf = (kind: SendKind): Bucket => (kind === 'rescue' ? 'protection' : 'refund');

/** What the signer is asked to sign for a send. */
function paymentOf(row: SendRow): Payment {
  if (row.kind === 'refund') return { kind: 'transfer', owner: row.destination, amountMicro: row.amount };
  if (!row.account_id) throw new Error(`rescue send ${row.id} has no venue account`);
  return { kind: 'margin', owner: row.destination, accountId: row.account_id, amountMicro: row.amount };
}

type Settled = { state: 'final' | 'pending' | 'unreadable'; result: SendResult };

/**
 * The only code that touches the signer and the only code that broadcasts.
 * One payment at a time, each one written down before it is attempted, so a
 * crash at any point can be resolved without paying twice:
 *
 *   intent     row and pool debit committed together; nothing is signed
 *   submitted  signed: the signature and the exact bytes are stored, then broadcast
 *   unknown    broadcast and not in a block yet; the SAME bytes are sent again
 *   confirmed  the transaction landed; the money moved
 *   rejected   the signer refused, or the transaction landed and failed, or it
 *              expired; nothing moved and the pool is credited back
 *
 * A row has one signature for life. A transaction can land only until its
 * last valid block height, so "expired" is as final as "landed": only then
 * may the payment be tried again, and that is a new row with a new signature.
 * A row with no signature never left this process.
 *
 * A rescue pays into the holder's account at the venue, which credits it
 * about half a minute after the transaction lands. The credit is recognised
 * by the deposit itself: the vault gives every deposit a nonce, written in
 * the logs of our own transaction, and the venue is asked whether that nonce
 * has been credited. The holder's balance is not looked at, because it can
 * fall again (a loss, a withdrawal) before the money shows in it. Until the
 * credit is seen, that wallet gets no second rescue; if it has not been after
 * five minutes, every rescue is put on hold. Refunds are not touched by
 * either: they go to the holder's own wallet and never wait on the venue.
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
    const { db, holders } = this.ctx;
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

    // The holder index is as old as its last scan, so the balance is read once
    // more, live, before any money moves.
    if (holders && neededBalance !== null && !isStandIn(env, req.destination)) {
      let live: bigint;
      try {
        live = await holders.balanceOf(req.destination);
      } catch (e) {
        return { code: 'STALE_DATA', reason: `could not re-read token balance: ${errMsg(e)}` };
      }
      if (live < neededBalance) return { code: 'NOT_HOLDER', reason: 'token balance fell below the tier' };
    }
    return null;
  }

  /**
   * The holder's account at the venue, checked before a rescue is written
   * down: the id the deposit will name must be an account the venue has.
   */
  private async venueAccount(owner: string): Promise<{ accountId: string } | { code: RefusalCode; reason: string }> {
    const { venue } = this.ctx;
    let accountId: string;
    try {
      accountId = venue.accountId(owner);
    } catch (e) {
      return { code: 'INVALID', reason: `no venue account can be worked out for this wallet: ${errMsg(e)}` };
    }
    let account;
    try {
      account = await venue.account(owner, { lane: 'critical' });
    } catch (e) {
      return { code: 'STALE_DATA', reason: `could not read the venue account: ${errMsg(e)}` };
    }
    // A deposit naming an account the venue does not have would not reach the holder.
    if (!account.exists) return { code: 'INVALID', reason: 'destination has no account at the venue' };
    if (account.accountId !== accountId) return { code: 'INVALID', reason: 'the venue names another account for this wallet' };
    return { accountId };
  }

  private async sendLocked(req: SendRequest): Promise<SendResult> {
    const { db, clock, cfg } = this.ctx;

    if (this.ctx.isKilled()) return this.refuse('PAUSED', 'kill file present');
    if (isPaused(db)) return this.refuse('PAUSED', db.kvGet('pause_reason') ?? 'paused');
    if (!Number.isInteger(req.amountMicro) || req.amountMicro <= 0) return this.refuse('INVALID', 'bad amount');
    if (!isAddress(req.destination)) return this.refuse('INVALID', 'destination is not a Solana address');
    if (cfg.payoutAddress && req.destination === cfg.payoutAddress) return this.refuse('INVALID', 'destination is the payout wallet');
    if (req.kind === 'rescue') {
      // Rescues only: a refund goes to the holder's own wallet and does not pass through the venue.
      const hold = rescueHold(db);
      if (hold.held) return this.refuse('PAUSED', hold.reason ?? 'rescues are on hold');
    }
    if (hasOpenSend(db, req.destination)) return this.refuse('BUSY', 'a transfer to this wallet is already in flight');
    if (req.kind === 'rescue' && awaitingCredit(db, req.destination)) {
      return this.refuse('BUSY', 'the last rescue to this wallet has not been credited at the venue yet');
    }

    if (req.amountMicro > this.limitsRemainingMicro(req.destination)) {
      return this.refuse('LIMIT', `over a signer limit (${microToAmount(req.amountMicro)} USDC)`);
    }
    const bucket = bucketOf(req.kind);
    if (poolBalance(db, bucket) < req.amountMicro) return this.refuse('POOL_EMPTY', `${bucket} pool cannot cover this`);

    const bad = await this.checkDestination(req, clock.now());
    if (bad) return this.refuse(bad.code, bad.reason);

    let accountId: string | null = null;
    if (req.kind === 'rescue') {
      const got = await this.venueAccount(req.destination);
      if ('code' in got) return this.refuse(got.code, got.reason);
      accountId = got.accountId;
    }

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
      const id = db.run(
        `INSERT INTO sends (kind, ref_id, destination, account_id, amount, status, ts_created)
         VALUES (?, ?, ?, ?, ?, 'intent', ?)`,
        req.kind,
        req.refId,
        req.destination,
        accountId,
        req.amountMicro,
        now,
      ).lastId;
      if (!ledgerAdd(db, { ts: now, bucket, delta: -req.amountMicro, reason: req.kind, ref: String(id) })) {
        throw new Error(`pool debit for send ${id} already exists`);
      }
      if (req.kind === 'rescue') db.run('UPDATE rescues SET send_id = ? WHERE id = ?', id, req.refId);
      return id;
    });
    this.failpoints.afterIntent?.();

    const result = await this.signAndBroadcast(sendId);
    // The venue normally needs about half a minute, so this first look rarely finds the credit;
    // when it does, the wallet is free again at once instead of a pass later.
    if (result.status === 'confirmed' && req.kind === 'rescue') await this.creditArrived(sendId);
    return result;
  }

  /**
   * Signs a send that has never been signed, stores the signature and the
   * bytes, and only then broadcasts them.
   */
  private async signAndBroadcast(sendId: number): Promise<SendResult> {
    const { db, signer, settlement, log } = this.ctx;
    const row = db.get<SendRow>('SELECT * FROM sends WHERE id = ?', sendId);
    if (!row) throw new Error(`send ${sendId} vanished`);
    if (row.status !== 'intent' || row.sig !== null) throw new Error(`send ${sendId} has already been signed`);

    const reject = (error: string): SendResult => {
      this.finalize(sendId, 'rejected', { error });
      log.warn('send rejected', { id: sendId, destination: row.destination, error });
      return { status: 'rejected', sendId, error };
    };

    let tx: SignedTx;
    try {
      tx = await signer.sign(paymentOf(row));
    } catch (e) {
      // The signer hands back a signature or nothing. Without one there are no bytes anyone
      // could broadcast, now or later, so whatever went wrong this is a definite "nothing moved".
      return reject(e instanceof Refused ? e.message : `could not sign: ${errMsg(e)}`);
    }

    if (signer.dryRun) {
      this.finalize(sendId, 'dry');
      log.info('would-send recorded', { id: sendId, kind: row.kind, destination: row.destination, usd: fromMicro(row.amount) });
      return { status: 'dry', sendId };
    }
    if (!tx.sig || !tx.raw || !Number.isSafeInteger(tx.lastValidHeight) || tx.lastValidHeight <= 0) {
      return reject('the signer returned no transaction');
    }

    // Written down before a single byte leaves: from here on a crash can always be resolved by
    // asking the chain about this one signature, and by sending these same bytes again.
    let stored: number;
    try {
      stored = db.run(
        "UPDATE sends SET sig = ?, raw = ?, last_valid_height = ?, status = 'submitted' WHERE id = ? AND status = 'intent' AND sig IS NULL",
        tx.sig,
        tx.raw,
        tx.lastValidHeight,
        sendId,
      ).changes;
    } catch (e) {
      // A signature that is already on record is the very same transaction as an earlier
      // payment. It could never land a second time, and it is not broadcast for this row.
      return reject(`the signature is already on record for another transfer: ${errMsg(e)}`);
    }
    if (stored !== 1) {
      // The row was settled from outside while the signer worked (an owner's verdict). These
      // bytes are not on record, and bytes that are not on record are never broadcast. The
      // caller is told what the row says now, so it acts on the same facts as the books.
      const error = 'settled while it was being signed: the signature was thrown away and nothing was broadcast';
      const settledAs = db.get<{ status: SendRow['status'] }>('SELECT status FROM sends WHERE id = ?', sendId)?.status;
      log.error('send changed while it was being signed', { id: sendId, destination: row.destination, status: settledAs });
      if (settledAs === 'confirmed' || settledAs === 'dry') return { status: settledAs, sendId };
      if (settledAs === 'rejected') return { status: 'rejected', sendId, error };
      return { status: 'unknown', sendId, error };
    }
    this.failpoints.afterSigned?.();

    let sendError: string | null = null;
    try {
      await settlement.broadcast(tx.raw);
    } catch (e) {
      // The network may or may not have it. The chain is asked, never guessed.
      sendError = errMsg(e);
    }
    this.failpoints.afterBroadcast?.();
    return (await this.settle(sendId, sendError)).result;
  }

  /**
   * Asks the chain what became of a signed send and records the answer.
   * Landed and expired are final; anything else leaves the send open.
   */
  private async settle(sendId: number, sendError: string | null = null): Promise<Settled> {
    const { db, settlement, log } = this.ctx;
    const row = db.get<SendRow>('SELECT * FROM sends WHERE id = ?', sendId);
    if (!row) throw new Error(`send ${sendId} vanished`);
    if (!row.sig || row.last_valid_height === null) throw new Error(`send ${sendId} was never signed`);

    const open = (state: 'pending' | 'unreadable', error: string): Settled => {
      db.run(`UPDATE sends SET status = 'unknown', error = ? WHERE id = ? AND status IN ${OPEN_SEND_STATUSES}`, error, sendId);
      log.warn('send outcome unknown', { id: sendId, destination: row.destination, error });
      return { state, result: { status: 'unknown', sendId, error } };
    };
    const rejected = (error: string): Settled => {
      this.finalize(sendId, 'rejected', { error });
      log.warn('send rejected', { id: sendId, destination: row.destination, error });
      return { state: 'final', result: { status: 'rejected', sendId, error } };
    };

    let outcome: TxOutcome;
    try {
      outcome = await settlement.outcome({ sig: row.sig, lastValidHeight: row.last_valid_height });
    } catch (e) {
      return open('unreadable', `could not read the outcome: ${errMsg(e)}`);
    }
    if (outcome.state === 'pending') return open('pending', sendError ?? 'broadcast, not in a block yet');
    if (outcome.state === 'expired') return rejected('the transaction expired before it landed: nothing moved');
    if (!outcome.ok) return rejected('the transaction landed and failed: nothing moved');

    this.finalize(sendId, 'confirmed');
    log.info('send confirmed', { id: sendId, kind: row.kind, destination: row.destination, usd: fromMicro(row.amount), sig: row.sig });
    return { state: 'final', result: { status: 'confirmed', sendId } };
  }

  /**
   * Whether the venue has credited a landed rescue yet. Recorded once.
   *
   * Two reads: the nonce the vault gave our deposit, from our own landed
   * transaction (kept on the row once it is known), and then the venue's
   * ledger for that nonce. Neither depends on what the holder's balance does
   * meanwhile, so a holder who lost the money again before it showed is still
   * seen to have been credited.
   */
  private async creditArrived(sendId: number): Promise<boolean> {
    const { db, venue, settlement, clock, log } = this.ctx;
    const s = db.get<SendRow>('SELECT * FROM sends WHERE id = ?', sendId);
    if (!s || s.kind !== 'rescue' || s.status !== 'confirmed') return false;
    if (s.credited_at !== null) return true;
    if (s.sig && s.account_id) {
      let nonce = s.deposit_nonce;
      if (nonce === null) {
        try {
          nonce = await settlement.depositNonce(s.sig);
        } catch (e) {
          log.warn('could not read the deposit nonce of a landed rescue', { id: s.id, error: errMsg(e) });
          return false;
        }
        if (nonce === null) return false;
        db.run('UPDATE sends SET deposit_nonce = ? WHERE id = ? AND deposit_nonce IS NULL', nonce, s.id);
      }
      let credited: boolean;
      try {
        credited = await venue.depositCredited(s.account_id, nonce);
      } catch (e) {
        log.warn('could not ask the venue about a deposit while waiting for its credit', { id: s.id, error: errMsg(e) });
        return false;
      }
      if (!credited) return false;
    } else {
      // Only an owner's verdict confirms a rescue that was never signed. There is no deposit to wait for.
      log.warn('a confirmed rescue has no transaction to follow: taken as credited', { id: s.id });
    }
    db.run('UPDATE sends SET credited_at = ? WHERE id = ? AND credited_at IS NULL', clock.now(), s.id);
    log.info('rescue credited at the venue', { id: s.id, destination: s.destination, usd: fromMicro(s.amount) });
    return true;
  }

  /**
   * Applies a send's final outcome and everything that hangs off it, in one
   * transaction. Safe to call twice with the same outcome. Returns true if
   * this call changed the send's status.
   */
  finalize(sendId: number, outcome: 'confirmed' | 'dry' | 'rejected', extra: { error?: string } = {}): boolean {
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

      if (s.status === 'confirmed' || s.status === 'dry') return false;
      if (s.status === 'rejected') {
        // It was credited back and then turned out to have landed (only an owner's
        // verdict that was wrong can do this): take it out again.
        ledgerAdd(db, { ts: now, bucket, delta: -s.amount, reason: 'adjust', ref: `late:${sendId}` });
        log.error('a rejected send turned out to have landed', { id: sendId });
      }
      db.run('UPDATE sends SET status = ?, ts_confirmed = ?, error = NULL WHERE id = ?', outcome, now, sendId);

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
   * Called by the treasury for a transaction that took USDC out of the payout
   * wallet. True when it is one of our own sends, matched by its signature and
   * nothing else. The wallet's history only lists what happened, so a send
   * found there has landed and is confirmed here if it was still open.
   */
  ownOutflow(sig: string): boolean {
    const s = this.ctx.db.get<SendRow>('SELECT * FROM sends WHERE sig = ?', sig);
    if (!s) return false;
    this.finalize(s.id, 'confirmed');
    return true;
  }

  /**
   * Settles every open send by asking the chain about its one signature, and
   * broadcasts the same bytes again while it is neither landed nor expired.
   * Then looks for the venue's credit of every rescue that has landed. Runs
   * at boot before anything else, and every few seconds after.
   */
  resolveOpen(): Promise<void> {
    return this.exclusive(async () => {
      const { db, clock, settlement, log } = this.ctx;
      const open = (): SendRow[] => db.all<SendRow>(`SELECT * FROM sends WHERE status IN ${OPEN_SEND_STATUSES} ORDER BY id`);

      for (const listed of open()) {
        // Read again: every step below waits on the network, and an owner's verdict may have
        // settled this one since the list was made.
        const s = db.get<SendRow>(`SELECT * FROM sends WHERE id = ? AND status IN ${OPEN_SEND_STATUSES}`, listed.id);
        if (!s) continue;
        const age = clock.now() - s.ts_created;
        const halted = this.ctx.isKilled() || isPaused(db) || (s.kind === 'rescue' && rescueHold(db).held);

        if (s.sig === null) {
          // Never signed, so it never left this process: dropping it loses nothing.
          // A rescue goes stale quickly; a refund is simply paid by a later pass.
          if (age > (s.kind === 'rescue' ? STALE_INTENT_MS : SEND_UNRESOLVED_PAUSE_MS)) {
            this.finalize(s.id, 'rejected', { error: 'never signed; dropped as stale' });
            continue;
          }
          if (!halted) await this.signAndBroadcast(s.id);
          continue;
        }

        // Reading the outcome moves no money, so it goes on while paused or killed.
        const seen = await this.settle(s.id);
        if (seen.state !== 'pending') continue;
        if (halted) continue;
        if (s.kind === 'rescue' && age > RESCUE_RETRY_WINDOW_MS) continue;
        if (age > SEND_UNRESOLVED_PAUSE_MS) continue;
        if (!s.raw) continue;
        let sendError: string | null = null;
        try {
          // The identical bytes: they can land once, however often they are sent.
          await settlement.broadcast(s.raw);
        } catch (e) {
          sendError = errMsg(e);
        }
        await this.settle(s.id, sendError);
      }

      const now = clock.now();
      const still = open();
      const stuck = still.find((s) => now - s.ts_created > SEND_UNRESOLVED_PAUSE_MS);
      if (stuck) {
        const reason = `transfer ${stuck.id} to ${stuck.destination} unresolved for over 10 minutes`;
        if (setPaused(db, now, PAUSE_SOURCE, reason)) log.error('paused', { reason });
      } else if (still.length === 0) {
        clearPaused(db, now, 'open transfers resolved', PAUSE_SOURCE);
      }

      await this.watchCredits();
    });
  }

  /**
   * Looks for the venue's credit of every rescue that has landed. One that is
   * still not credited five minutes after it landed puts every rescue on hold: the
   * money left the wallet and did not reach the holder, so the way in may be
   * broken and more money is not sent down it. The missing one is never sent
   * a second time. Refunds go on. The hold ends by itself when the credit
   * shows, or when the owner settles the rescue by hand.
   */
  private async watchCredits(): Promise<void> {
    const { db, clock, log } = this.ctx;
    const waiting = db.all<SendRow>("SELECT * FROM sends WHERE kind = 'rescue' AND status = 'confirmed' AND credited_at IS NULL ORDER BY id");
    let overdue: SendRow | null = null;
    for (const s of waiting) {
      if (await this.creditArrived(s.id)) continue;
      if (!overdue && clock.now() - (s.ts_confirmed ?? s.ts_created) > CREDIT_PAUSE_MS) overdue = s;
    }
    const now = clock.now();
    if (overdue) {
      const reason = `rescues on hold: rescue ${overdue.id} to ${overdue.destination} landed and the venue has not credited it after 5 minutes`;
      if (setRescueHold(db, now, reason)) log.error('rescues on hold', { reason });
    } else if (clearRescueHold(db, now, 'rescues resumed: every rescue that landed is accounted for')) {
      // Either the venue shows it now, or the owner looked and said so.
      log.info('rescues resumed: every rescue that landed is accounted for');
    }
  }

  /**
   * Owner override for a send the keeper could not resolve on its own. Calling
   * a landed rescue "confirmed" also ends the wait for the venue's credit: the
   * owner has looked.
   */
  resolveManually(sendId: number, outcome: 'confirmed' | 'rejected'): boolean {
    const changed = this.finalize(sendId, outcome, { error: outcome === 'rejected' ? 'resolved by owner as not sent' : undefined });
    if (outcome !== 'confirmed') return changed;
    const credited = this.ctx.db.run(
      "UPDATE sends SET credited_at = ? WHERE id = ? AND kind = 'rescue' AND status = 'confirmed' AND credited_at IS NULL",
      this.ctx.clock.now(),
      sendId,
    );
    return changed || credited.changes > 0;
  }
}
