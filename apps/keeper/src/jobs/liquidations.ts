import { coinOf, fromMicro, refundOwedUsd, toMicro, type ReasonCode } from '@app/shared';
import { VENUE_WEIGHT } from '../adapters/weight-limiter';
import type { Ctx } from '../core/context';
import { walletCoverage } from '../core/coverage';
import { emitEvent, type PositionLookRow, type Store, type WalletRow } from '../db';
import type { VenueLiquidation } from '../ports';
import { DAY, HOUR, MINUTE, errMsg, sleep } from '../util';
import { isCoveredCoin, isCoveredSymbol } from './rescue';

/** History is re-read from this far before the cursor: the venue can list a liquidation a little after it happened. */
const CURSOR_OVERLAP_MS = 2 * MINUTE;
/**
 * The liquidations of a market our wallets trade are read this often. One read
 * costs 2 of the 1200 a minute the venue allows, and all reads of this kind
 * share 100 of them: up to eight such markets keep this pace, and beyond that
 * they take turns, the one read longest ago first.
 */
export const LIQUIDATIONS_EVERY_MS = 10_000;
/** A market that has just been read is not read again sooner than this, however often it is asked for. */
export const PROMPT_GAP_MS = 2_000;
/** A market one of our wallets has just left is still read this often for this long: the venue can list a liquidation late. */
const JUST_LEFT_MS = 10 * MINUTE;
/** The slow pass re-reads this far back, in case the venue listed something later than the overlap allows for. */
const SWEEP_LOOKBACK_MS = 6 * HOUR;
/** The slow pass goes over every market. It leaves this much of the budget to the markets our wallets are in... */
const SWEEP_LEAVES_WEIGHT = 40;
/** ...but waits no longer than this for any one of them, so that it always gets round. */
const SWEEP_MAX_WAIT_MS = 30_000;
/**
 * A look counts as "before the liquidation" when it is at least this much
 * older. The venue's clock and ours are not the same clock, and a look taken
 * in the same second as the liquidation may already show the position after it.
 */
export const LOOK_MARGIN_MS = 2_000;
/** Keys of liquidations already dealt with are remembered, so the overlap is not worked through again every ten seconds. */
const HANDLED_MAX = 20_000;

/** Part of one rescue transfer, set against a refund. */
export interface TopUpOffset {
  sendId: number;
  micro: number;
}

/**
 * The top-ups to take off a refund for a loss of `lossMicro` at time `at`.
 *
 * Money the pool sent as a rescue is part of what the holder then lost, so
 * without this the refund would pay it a second time. Every rescue that
 * reached the wallet in the `windowDays` before the liquidation counts,
 * oldest first, and only the part of it no earlier liquidation has used.
 *
 * The window is by time, not by position, on purpose: closing and reopening
 * a position cannot be used to wash a top-up into "own" margin.
 *
 * Only transfers that definitely arrived are counted. One still in flight is
 * left out: if it then failed, the holder would have been docked for money
 * they never received.
 */
export function topUpOffsets(db: Store, address: string, at: number, windowDays: number, lossMicro: number): TopUpOffset[] {
  if (!(lossMicro > 0) || !(windowDays > 0)) return [];
  const rows = db.all<{ id: number; free: number }>(
    `SELECT s.id AS id,
            s.amount - COALESCE((SELECT SUM(o.amount) FROM refund_offsets o WHERE o.send_id = s.id), 0) AS free
     FROM sends s
     WHERE s.kind = 'rescue' AND s.destination = ? AND s.status IN ('confirmed', 'dry')
       AND s.ts_created > ? AND s.ts_created <= ?
     ORDER BY s.ts_created, s.id`,
    address,
    at - windowDays * DAY,
    at,
  );
  const out: TopUpOffset[] = [];
  let left = lossMicro;
  for (const r of rows) {
    if (left <= 0) break;
    const take = Math.min(r.free, left);
    if (take <= 0) continue;
    out.push({ sendId: r.id, micro: take });
    left -= take;
  }
  return out;
}

/** What a liquidation cost, as far as the keeper can price it. */
export interface PricedLiquidation {
  /** The size the loss is counted on: never more than the keeper saw the wallet hold. */
  qty: number;
  entryPx: number;
  /** The loss on that size from the average entry price to the mark price it was taken at, USD. */
  moveUsd: number;
  /** The venue's liquidation fee on that size, USD. */
  feeUsd: number;
}

/**
 * The loss on `qty` of a position taken away at `markPx`: the move against it
 * from the average entry price, never less than nothing, plus the liquidation
 * fee, which is a share of the notional taken. A market that names no fee
 * counts none.
 */
export function liquidationLoss(side: 'long' | 'short', qty: number, entryPx: number, markPx: number, feeRate: number | undefined): PricedLiquidation {
  const adverse = side === 'long' ? entryPx - markPx : markPx - entryPx;
  return { qty, entryPx, moveUsd: qty * Math.max(0, adverse), feeUsd: qty * markPx * (feeRate ?? 0) };
}

/**
 * Finds liquidations of our wallets and puts the eligible ones in the refund
 * queue. Eligibility is judged as of the liquidation's own time.
 *
 * The venue lists the liquidations of one market in one call. It says who was
 * liquidated, on which side, how much was taken and at what mark price; it
 * gives no loss. The loss is worked out here, from the average entry price in
 * the keeper's own last look at that position before the liquidation. A
 * liquidation is usually partial (enough is taken to restore the margin the
 * rest requires), and each one is a row of its own, counted on the size taken.
 */
export class LiquidationDetector {
  private readonly lastCheck = new Map<string, number>();
  private readonly inFlight = new Set<string>();
  /** Markets the scan asked to have read as soon as possible. */
  private readonly prompted = new Set<string>();
  private readonly handled = new Set<string>();
  private running = false;
  private readonly ctx: Ctx;

  constructor(ctx: Ctx) {
    this.ctx = ctx;
  }

  /** Every covered market. The slow pass reads them all. */
  coveredSymbols(): string[] {
    const { markets, rules } = this.ctx;
    return markets
      .all()
      .map((m) => m.symbol)
      .filter((symbol) => isCoveredSymbol(rules, symbol));
  }

  /**
   * The covered markets in which a wallet of ours has a position, or had one a
   * moment ago. Only these can hold a liquidation the pool owes anything for:
   * without a look at the position there is nothing to price a loss from.
   */
  heldSymbols(): string[] {
    const { db, clock } = this.ctx;
    const held = new Set(
      db
        .all<{ symbol: string }>(
          `SELECT symbol FROM positions WHERE address IN (SELECT address FROM wallets)
           UNION
           SELECT symbol FROM position_looks WHERE ts > ?`,
          clock.now() - JUST_LEFT_MS,
        )
        .map((r) => r.symbol),
    );
    return this.coveredSymbols().filter((symbol) => held.has(symbol));
  }

  /** When the keeper first saw one of our wallets in this market, within the reach of the slow pass; `now` if it has not. */
  private firstLookAt(symbol: string, now: number): number {
    const first = this.ctx.db.get<{ ts: number | null }>('SELECT MIN(ts) AS ts FROM position_looks WHERE symbol = ? AND ts > ?', symbol, now - SWEEP_LOOKBACK_MS);
    return first?.ts ?? now;
  }

  private remember(key: string): void {
    if (this.handled.size >= HANDLED_MAX) this.handled.clear();
    this.handled.add(key);
  }

  /**
   * The keeper's look at a position that a liquidation at `at` is priced
   * from: the last one clearly before it. If there is none, or the position
   * was gone then, the first look at it open within a moment either side of
   * the liquidation is taken: a position seen just as it was liquidated. Such
   * a look may already show what was left afterwards, which can only make the
   * loss counted smaller, never larger.
   */
  private lookBefore(address: string, symbol: string, at: number): PositionLookRow | null {
    const { db } = this.ctx;
    const before = db.get<PositionLookRow>(
      'SELECT * FROM position_looks WHERE address = ? AND symbol = ? AND ts <= ? ORDER BY ts DESC, id DESC LIMIT 1',
      address,
      symbol,
      at - LOOK_MARGIN_MS,
    );
    if (before && before.qty !== 0) return before;
    return (
      db.get<PositionLookRow>(
        'SELECT * FROM position_looks WHERE address = ? AND symbol = ? AND ts > ? AND ts <= ? AND qty != 0 ORDER BY ts, id LIMIT 1',
        address,
        symbol,
        at - LOOK_MARGIN_MS,
        at + LOOK_MARGIN_MS,
      ) ?? null
    );
  }

  /** Writes one liquidation. Returns true if it was new and one of ours. */
  private record(l: VenueLiquidation): boolean {
    const { db, cfg, rules, markets, log } = this.ctx;
    if (this.handled.has(l.key)) return false;
    const address = l.owner;
    const fresh = db.tx(() => {
      // The venue's own key identifies the liquidation, for all time.
      if (db.get<{ x: number }>('SELECT 1 AS x FROM liquidations WHERE venue_key = ?', l.key)) return false;

      const wallet = db.get<WalletRow>('SELECT * FROM wallets WHERE address = ?', address);
      const cov = walletCoverage({ db, cfg }, address, l.time);
      // Ours: a wallet that held a tier's worth at that moment, or one cover applies to now. Anyone else's is not recorded.
      if (!cov.coverage.balanceTier && wallet?.watched !== 1) return false;

      const coin = coinOf(l.symbol);
      const look = this.lookBefore(address, l.symbol, l.time);
      // The keeper refunds no more size than it saw the wallet hold. What liquidations clearly
      // after that look already took is taken off first, so the same size is never counted twice.
      let priced: PricedLiquidation | null = null;
      let unpriced: string | null = null;
      if (!look) unpriced = 'the keeper never saw this position';
      else if (look.entry_px === null || !(look.entry_px > 0)) unpriced = 'no entry price on record for this position';
      else if ((look.qty > 0 ? 'long' : 'short') !== l.side) {
        unpriced = `the venue says a ${l.side} was liquidated and the keeper last saw a ${look.qty > 0 ? 'long' : 'short'}`;
      } else {
        const taken =
          db.get<{ s: number }>(
            'SELECT COALESCE(SUM(qty), 0) AS s FROM liquidations WHERE address = ? AND symbol = ? AND ts > ? AND ts <= ?',
            address,
            l.symbol,
            look.ts + LOOK_MARGIN_MS,
            l.time,
          )?.s ?? 0;
        const qty = Math.min(l.qty, Math.max(0, Math.abs(look.qty) - taken));
        if (qty > 0) priced = liquidationLoss(l.side, qty, look.entry_px, l.markPx, markets.specOf(l.symbol)?.liquidationFee);
        else unpriced = 'earlier liquidations already account for all the size the keeper saw';
      }
      const lossUsd = priced ? priced.moveUsd + priced.feeUsd : 0;
      const lossMicro = toMicro(lossUsd);

      // Suspended at that moment: the liquidation falls inside a suspension, which runs for a fixed time up to its end.
      const until = wallet?.suspended_until ?? null;
      const suspendedThen = until !== null && l.time < until && l.time >= until - rules.suspensionDays * DAY;

      let eligible = false;
      let reason: ReasonCode = 'OK';
      let owedUsd = 0;
      let offsets: TopUpOffset[] = [];
      let offsetMicro = 0;
      if (!cov.coverage.tier) reason = cov.coverage.reason === 'OK' ? 'NOT_HOLDER' : cov.coverage.reason;
      else if (suspendedThen) reason = 'SUSPENDED';
      else if (!isCoveredCoin(rules, coin)) reason = 'UNCOVERED_MARKETS';
      // A loss the keeper cannot price is not guessed at.
      else if (!priced || !look) reason = 'STALE_DATA';
      else if (look.margin_mode === 'isolated' && !rules.refundIsolated) reason = 'ISOLATED_ONLY';
      else {
        eligible = true;
        // What the pool already put into this account is not refunded as if it were the holder's own money.
        // A top-up lands in the cross account and cannot reach isolated margin, so only
        // what was lost on cross margin can have been the pool's money.
        offsets = look.margin_mode === 'cross' ? topUpOffsets(db, address, l.time, rules.budgetWindowDays, lossMicro) : [];
        offsetMicro = offsets.reduce((s, o) => s + o.micro, 0);
        const ownLossMicro = lossMicro - offsetMicro;
        owedUsd = refundOwedUsd(fromMicro(ownLossMicro), cov.remainingUsd);
        if (owedUsd <= 0) reason = lossMicro <= 0 ? 'TOO_SMALL' : ownLossMicro <= 0 ? 'ALREADY_TOPPED_UP' : 'NO_BUDGET';
      }

      const tier = cov.coverage.tier?.id ?? null;
      const liqId = db.run(
        `INSERT INTO liquidations (address, venue_key, ts, symbol, coin, margin_mode, qty, mark_px, entry_px, fee, loss,
                                   tier_at_event, eligible, reason_code)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        address,
        l.key,
        l.time,
        l.symbol,
        coin,
        look?.margin_mode ?? null,
        l.qty,
        l.markPx,
        priced?.entryPx ?? null,
        toMicro(priced?.feeUsd ?? 0),
        lossMicro,
        tier,
        eligible,
        reason,
      ).lastId;

      for (const o of offsets) {
        db.run(
          'INSERT INTO refund_offsets (send_id, liquidation_id, address, amount, ts) VALUES (?, ?, ?, ?, ?)',
          o.sendId,
          liqId,
          address,
          o.micro,
          l.time,
        );
      }

      let note: string = reason;
      if (eligible && owedUsd > 0) {
        const seq = db.get<{ s: number }>('SELECT COALESCE(MAX(seq), 0) + 1 AS s FROM refund_queue')?.s ?? 1;
        const queueId = db.run(
          `INSERT INTO refund_queue (seq, address, tier, coin, loss, owed, paid, status, ts)
           VALUES (?, ?, ?, ?, ?, ?, 0, 'open', ?)`,
          seq,
          address,
          tier,
          coin,
          lossMicro,
          toMicro(owedUsd),
          l.time,
        ).lastId;
        db.run('UPDATE liquidations SET queue_id = ? WHERE id = ?', queueId, liqId);
        note = `queued #${seq}`;
      }
      emitEvent(db, { ts: l.time, type: 'liquidation', address, amount: lossMicro, coin, note });

      if (unpriced !== null) {
        // Said loudly: this is a liquidation of one of our wallets that the pool could not work out a refund for.
        log.error('a liquidation could not be priced, so no refund was worked out for it', {
          address,
          key: l.key,
          symbol: l.symbol,
          side: l.side,
          qty: l.qty,
          markPx: l.markPx,
          why: unpriced,
        });
      } else if (priced && priced.qty < l.qty) {
        log.warn('a liquidation took more size than the keeper had seen: the loss is counted on what it saw', {
          address,
          key: l.key,
          symbol: l.symbol,
          taken: l.qty,
          counted: priced.qty,
        });
      }
      log.info('liquidation recorded', {
        address,
        key: l.key,
        symbol: l.symbol,
        lossUsd: Number(lossUsd.toFixed(2)),
        toppedUpUsd: fromMicro(offsetMicro),
        eligible,
        reason,
        owedUsd,
      });
      return true;
    });
    this.remember(l.key);
    return fresh;
  }

  /**
   * Reads one market's liquidations since its cursor and records those of our
   * wallets. Idempotent: a liquidation is keyed by the venue's own id for it.
   *
   * The cursor is the time of the last read that worked, by our clock, and
   * each read starts a little before it. On the very first read there is no
   * cursor, and it starts from the keeper's first look at a position in that
   * market: a liquidation from before that could not be priced.
   */
  async check(symbol: string, opts: { sinceMs?: number } = {}): Promise<number> {
    const { db, clock, venue, log } = this.ctx;
    if (this.inFlight.has(symbol)) return 0;
    this.inFlight.add(symbol);
    this.prompted.delete(symbol);
    const startedAt = clock.now();
    this.lastCheck.set(symbol, startedAt);
    const cursorKey = `liq_cursor:${symbol}`;
    try {
      const cursor = db.kvNum(cursorKey);
      const since = opts.sinceMs ?? Math.max(0, (cursor ?? this.firstLookAt(symbol, startedAt)) - CURSOR_OVERLAP_MS);
      const list = await venue.liquidations(symbol, since, { lane: 'ledger' });
      // Oldest first: what an earlier liquidation took is counted before a later one is priced.
      list.sort((a, b) => a.time - b.time || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
      let fresh = 0;
      for (const l of list) if (l.symbol === symbol && this.record(l)) fresh++;
      if (cursor === null || startedAt > cursor) db.kvSet(cursorKey, startedAt);
      return fresh;
    } catch (e) {
      log.warn('could not read liquidations', { symbol, error: errMsg(e) });
      return 0;
    } finally {
      this.inFlight.delete(symbol);
    }
  }

  /**
   * Called by the scan when a covered holder's position got smaller or was
   * gone: that market's liquidations are read at once instead of at the next
   * turn of the timer.
   */
  prompt(symbol: string): void {
    const { clock, venue, rules } = this.ctx;
    if (!isCoveredSymbol(rules, symbol)) return;
    this.prompted.add(symbol);
    const last = this.lastCheck.get(symbol) ?? Number.NEGATIVE_INFINITY;
    if (clock.now() - last >= PROMPT_GAP_MS && venue.hasBudget('ledger', VENUE_WEIGHT.liquidations)) void this.check(symbol);
  }

  /**
   * One turn of the timer: reads every market our wallets are in that is due,
   * the ones the scan asked for first, for as long as the venue's budget for history
   * has room. Returns how many new liquidations it recorded.
   */
  async run(): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    try {
      const { clock, venue } = this.ctx;
      const now = clock.now();
      const lastOf = (s: string): number => this.lastCheck.get(s) ?? Number.NEGATIVE_INFINITY;
      const wanted = new Set([...this.prompted, ...this.heldSymbols()]);
      const due = [...wanted].filter((s) => now - lastOf(s) >= (this.prompted.has(s) ? PROMPT_GAP_MS : LIQUIDATIONS_EVERY_MS));
      due.sort((a, b) => Number(this.prompted.has(b)) - Number(this.prompted.has(a)) || lastOf(a) - lastOf(b));
      let fresh = 0;
      for (const symbol of due) {
        if (!venue.hasBudget('ledger', VENUE_WEIGHT.liquidations)) break;
        fresh += await this.check(symbol);
      }
      return fresh;
    } finally {
      this.running = false;
    }
  }

  /**
   * The slow pass: every covered market again, from well before its cursor,
   * the ones our wallets are in first.
   * It finds what the venue listed late, and what happened while the keeper
   * was not running (the looks it took before it stopped are still on file).
   * A market that has never been read has nothing before it to catch up on,
   * and gets an ordinary first read.
   */
  async sweep(): Promise<number> {
    const { db, clock, venue } = this.ctx;
    let fresh = 0;
    for (const symbol of new Set([...this.heldSymbols(), ...this.coveredSymbols()])) {
      // The sweep is the least urgent thing the keeper does: it takes budget only when there is some.
      for (let waited = 0; waited < SWEEP_MAX_WAIT_MS && !venue.hasBudget('ledger', SWEEP_LEAVES_WEIGHT); waited += 1_000) await sleep(1_000);
      const everRead = db.kvNum(`liq_cursor:${symbol}`) !== null;
      fresh += await this.check(symbol, everRead ? { sinceMs: Math.max(0, clock.now() - SWEEP_LOOKBACK_MS) } : {});
    }
    return fresh;
  }
}
