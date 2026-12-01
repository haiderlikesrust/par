import { fromMicro, refundOwedUsd, toMicro, type ReasonCode } from '@parry/shared';
import type { Ctx } from '../core/context';
import { walletCoverage } from '../core/coverage';
import { modeSupported, parseMode, storedMode, type AccountMode } from '../core/snapshot';
import { emitEvent, type Store, type WalletRow } from '../db';
import type { HlFill, HlLedgerUpdate, Lane } from '../ports';
import { DAY, HOUR, MINUTE, errMsg, norm, num, sleep } from '../util';
import { isCoveredCoin } from './rescue';

/** History is re-read from this far before the cursor: the history API can lag a block or two. */
const CURSOR_OVERLAP_MS = 2 * MINUTE;
/** A wallet seen for the first time is searched this far back. */
const INITIAL_LOOKBACK_MS = DAY;
/** A full ledger page means there may be more. */
const LEDGER_PAGE = 500;
const MAX_PAGES = 10;
/** Fills are read this far either side of a liquidation's ledger time. */
const FILL_WINDOW_MS = 1_000;
export const CHECK_DEBOUNCE_MS = 20_000;
const SWEEP_SKIP_FRESH_MS = 30 * MINUTE;
const SWEEP_MAX_WAIT_MS = 5 * MINUTE;
const ZERO_HASH = `0x${'0'.repeat(64)}`;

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

export interface LiquidationEpisode {
  hash: string;
  /** Time of the first fill. */
  ts: number;
  levType: 'cross' | 'isolated';
  fills: HlFill[];
  /** Coin with the largest loss, for display. */
  coin: string;
  lossByCoin: Map<string, number>;
  lossUsd: number;
}

/**
 * True for a fill that liquidated `address` itself. The counterparty's
 * fills carry the same `liquidation` object naming the liquidated user, so
 * both the name and the direction are checked.
 */
export function isOwnLiquidationFill(fill: HlFill, address: string): boolean {
  if (!fill.liquidation || typeof fill.dir !== 'string') return false;
  if (!fill.dir.startsWith('Liquidated ')) return false;
  return norm(String(fill.liquidation.liquidatedUser ?? '')) === norm(address);
}

/**
 * What one liquidation fill cost the holder.
 *
 * Backstop: the realised loss. Market: the realised loss, but never more
 * than it would have been at the mark price, so slippage on a thin book
 * (which a counterparty could be on the other side of) is not refunded.
 */
export function fillLossUsd(fill: HlFill): number {
  const realised = -num(fill.closedPnl);
  if (fill.liquidation?.method !== 'market') return Math.max(0, realised);
  const px = num(fill.px);
  const mark = num(fill.liquidation.markPx);
  const sz = Math.abs(num(fill.sz));
  // Side "A" sells out a long, side "B" buys back a short.
  const atMark = fill.side === 'A' ? realised + (px - mark) * sz : realised + (mark - px) * sz;
  return Math.max(0, Math.min(realised, atMark));
}

/** Groups a wallet's own liquidation fills into one episode per transaction hash. */
export function liquidationEpisodes(fills: HlFill[], address: string): LiquidationEpisode[] {
  const byHash = new Map<string, HlFill[]>();
  const seen = new Set<string>();
  for (const f of fills) {
    if (!isOwnLiquidationFill(f, address)) continue;
    const id = f.tid !== undefined ? `tid:${f.tid}` : `${f.hash}|${f.coin}|${f.time}|${f.px}|${f.sz}`;
    if (seen.has(id)) continue;
    seen.add(id);
    // The zero hash is not a transaction, so such fills are grouped by time instead.
    const key = f.hash === ZERO_HASH ? `${f.hash}:${f.time}` : f.hash;
    const list = byHash.get(key);
    if (list) list.push(f);
    else byHash.set(key, [f]);
  }
  const episodes: LiquidationEpisode[] = [];
  for (const [hash, group] of byHash) {
    const lossByCoin = new Map<string, number>();
    let ts = Number.POSITIVE_INFINITY;
    let isolated = 0;
    for (const f of group) {
      lossByCoin.set(f.coin, (lossByCoin.get(f.coin) ?? 0) + fillLossUsd(f));
      if (f.time < ts) ts = f.time;
      if (f.dir.includes('Isolated')) isolated++;
    }
    let coin = group[0]?.coin ?? '';
    let top = -1;
    let lossUsd = 0;
    for (const [c, loss] of lossByCoin) {
      lossUsd += loss;
      if (loss > top) {
        top = loss;
        coin = c;
      }
    }
    episodes.push({
      hash,
      ts,
      levType: isolated === group.length ? 'isolated' : 'cross',
      fills: group,
      coin,
      lossByCoin,
      lossUsd,
    });
  }
  return episodes.sort((a, b) => a.ts - b.ts);
}

/**
 * Finds liquidations of watched wallets and puts the eligible ones in the
 * refund queue. Eligibility is judged as of the liquidation's own time.
 *
 * A liquidation is located through the wallet's non-funding ledger, which
 * carries one `liquidation` entry per episode with the same hash and time as
 * its fills. Only then are fills read, for that instant alone. An active
 * trader can have thousands of fills a day and the fills endpoint is charged
 * by the item, so reading a week of them for every wallet on every sweep
 * would exhaust the rate limit; the ledger costs a flat 20.
 */
export class LiquidationDetector {
  private readonly lastCheck = new Map<string, number>();
  private readonly inFlight = new Set<string>();
  private readonly ctx: Ctx;

  constructor(ctx: Ctx) {
    this.ctx = ctx;
  }

  private async readLedger(address: string, from: number, to: number, lane: Lane): Promise<HlLedgerUpdate[]> {
    const out: HlLedgerUpdate[] = [];
    let start = from;
    for (let page = 0; page < MAX_PAGES; page++) {
      const batch = await this.ctx.exchange.ledgerUpdates(address, start, to, { lane });
      out.push(...batch);
      if (batch.length < LEDGER_PAGE) break;
      const last = batch.reduce((m, u) => Math.max(m, u.time), start);
      if (last <= start) break;
      start = last;
    }
    return out;
  }

  private async modeOf(address: string, wallet: WalletRow | undefined): Promise<AccountMode | null> {
    const known = storedMode(wallet?.account_mode);
    if (known) return known;
    try {
      const mode = parseMode(await this.ctx.exchange.userAbstraction(address, { lane: 'misc' }));
      this.ctx.db.run('UPDATE wallets SET account_mode = ?, mode_checked_at = ? WHERE address = ?', mode, this.ctx.clock.now(), address);
      return mode;
    } catch (e) {
      this.ctx.log.warn('could not read account mode', { address, error: errMsg(e) });
      return null;
    }
  }

  /** Writes one episode. Returns true if it was new. */
  private record(address: string, ep: LiquidationEpisode, mode: AccountMode, wallet: WalletRow | undefined): boolean {
    const { db, cfg, rules, log } = this.ctx;
    return db.tx(() => {
      // The exchange hash identifies the liquidation. Guard against the same
      // hash turning up for a second wallet rather than dropping its refund.
      let key = ep.hash;
      const clash = db.get<{ address: string }>('SELECT address FROM liquidations WHERE hl_hash = ?', key);
      if (clash) {
        if (clash.address === address) return false;
        key = `${ep.hash}:${address}`;
        if (db.get<{ x: number }>('SELECT 1 AS x FROM liquidations WHERE hl_hash = ?', key)) return false;
      }

      const cov = walletCoverage({ db, cfg }, address, ep.ts);
      let coveredLoss = 0;
      for (const [coin, loss] of ep.lossByCoin) if (isCoveredCoin(rules, coin)) coveredLoss += loss;
      const coin = isCoveredCoin(rules, ep.coin) ? ep.coin : ([...ep.lossByCoin.keys()].find((c) => isCoveredCoin(rules, c)) ?? ep.coin);

      let eligible = false;
      let reason: ReasonCode = 'OK';
      let owedUsd = 0;
      let offsets: TopUpOffset[] = [];
      let offsetMicro = 0;
      if (!modeSupported(mode, cfg.unifiedAccounts)) reason = 'UNSUPPORTED_ACCOUNT_MODE';
      else if (!cov.coverage.tier) reason = cov.coverage.reason === 'OK' ? 'NOT_HOLDER' : cov.coverage.reason;
      else if (wallet?.suspended_until && wallet.suspended_until > ep.ts) reason = 'SUSPENDED';
      else if (ep.levType === 'isolated' && !rules.refundIsolated) reason = 'ISOLATED_ONLY';
      else if (coveredLoss <= 0 && ep.lossUsd > 0) reason = 'UNCOVERED_MARKETS';
      else {
        eligible = true;
        // What the pool already put into this account is not refunded as if it were the holder's own money.
        const lossMicro = toMicro(coveredLoss);
        // A top-up lands in the cross account and cannot reach isolated margin, so only
        // what was lost on cross margin can have been the pool's money.
        let crossLoss = 0;
        for (const f of ep.fills) if (!f.dir.includes('Isolated') && isCoveredCoin(rules, f.coin)) crossLoss += fillLossUsd(f);
        offsets = topUpOffsets(db, address, ep.ts, rules.budgetWindowDays, Math.min(lossMicro, toMicro(crossLoss)));
        offsetMicro = offsets.reduce((s, o) => s + o.micro, 0);
        const ownLossMicro = lossMicro - offsetMicro;
        owedUsd = refundOwedUsd(fromMicro(ownLossMicro), cov.remainingUsd);
        if (owedUsd <= 0) reason = coveredLoss <= 0 ? 'TOO_SMALL' : ownLossMicro <= 0 ? 'ALREADY_TOPPED_UP' : 'NO_BUDGET';
      }

      const tier = cov.coverage.tier?.id ?? null;
      const liqId = db.run(
        `INSERT INTO liquidations (address, hl_hash, ts, lev_type, coin, loss, tier_at_event, eligible, reason_code)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        address,
        key,
        ep.ts,
        ep.levType,
        coin,
        toMicro(ep.lossUsd),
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
          ep.ts,
        );
      }

      let note: string = reason;
      if (eligible && owedUsd > 0) {
        const seq = (db.get<{ s: number }>('SELECT COALESCE(MAX(seq), 0) + 1 AS s FROM refund_queue')?.s ?? 1);
        const queueId = db.run(
          `INSERT INTO refund_queue (seq, address, tier, coin, loss, owed, paid, status, ts)
           VALUES (?, ?, ?, ?, ?, ?, 0, 'open', ?)`,
          seq,
          address,
          tier,
          coin,
          toMicro(coveredLoss),
          toMicro(owedUsd),
          ep.ts,
        ).lastId;
        db.run('UPDATE liquidations SET queue_id = ? WHERE id = ?', queueId, liqId);
        note = `queued #${seq}`;
      }
      emitEvent(db, { ts: ep.ts, type: 'liquidation', address, amount: toMicro(ep.lossUsd), coin, note });
      log.info('liquidation recorded', {
        address,
        hash: ep.hash,
        lossUsd: Number(ep.lossUsd.toFixed(2)),
        toppedUpUsd: fromMicro(offsetMicro),
        eligible,
        reason,
        owedUsd,
      });
      return true;
    });
  }

  /**
   * Looks for liquidations of a wallet since its cursor and records them.
   * Idempotent: an episode is keyed by its hash.
   *
   * `minIntervalMs` is how long ago the wallet must last have been checked
   * for this call to do anything; `force` ignores it.
   */
  async check(address: string, opts: { lane?: Lane; force?: boolean; minIntervalMs?: number } = {}): Promise<number> {
    const { db, clock, exchange, log } = this.ctx;
    const now = clock.now();
    if (this.inFlight.has(address)) return 0;
    const last = this.lastCheck.get(address) ?? Number.NEGATIVE_INFINITY;
    if (!opts.force && now - last < (opts.minIntervalMs ?? CHECK_DEBOUNCE_MS)) return 0;
    this.lastCheck.set(address, now);
    this.inFlight.add(address);
    const lane = opts.lane ?? 'ledger';
    try {
      db.run("INSERT OR IGNORE INTO wallets (address, class, next_poll_at) VALUES (?, 'C0', 0)", address);
      const wallet = db.get<WalletRow>('SELECT * FROM wallets WHERE address = ?', address);
      const cursor = wallet?.ledger_cursor_ms ?? now - INITIAL_LOOKBACK_MS;
      const updates = await this.readLedger(address, Math.max(0, cursor - CURSOR_OVERLAP_MS), now, lane);

      // One ledger entry per liquidation, at the time of its fills.
      const times = new Set<number>();
      for (const u of updates) {
        if (u.delta.type !== 'liquidation') continue;
        const known = db.get<{ x: number }>('SELECT 1 AS x FROM liquidations WHERE address = ? AND ts = ? LIMIT 1', address, u.time);
        if (!known) times.add(u.time);
      }
      const fills: HlFill[] = [];
      for (const t of times) fills.push(...(await exchange.fills(address, t - FILL_WINDOW_MS, t + FILL_WINDOW_MS, { lane })));

      const episodes = liquidationEpisodes(fills, address);
      let fresh = 0;
      if (episodes.length > 0) {
        const mode = await this.modeOf(address, wallet);
        // Without the account mode eligibility cannot be judged; leave the cursor and try again later.
        if (mode === null) return 0;
        for (const ep of episodes) if (this.record(address, ep, mode, wallet)) fresh++;
      }
      if (times.size > 0 && episodes.length === 0) {
        log.warn('liquidation in the ledger without matching fills', { address, times: [...times] });
        // Fills can trail the ledger by a moment: leave the cursor so the next check looks again.
        // After an hour they are not coming, and the cursor moves on.
        if ([...times].some((t) => now - t < HOUR)) return 0;
      }
      const hlExists = updates.length > 0 ? 1 : (wallet?.hl_exists ?? null);
      db.run('UPDATE wallets SET ledger_cursor_ms = ?, hl_exists = COALESCE(?, hl_exists) WHERE address = ?', Math.max(cursor, now), hlExists, address);
      return fresh;
    } catch (e) {
      log.warn('liquidation check failed', { address, error: errMsg(e) });
      return 0;
    } finally {
      this.inFlight.delete(address);
    }
  }

  /** The slow pass over every wallet that could be owed a refund, in case a poll missed one. */
  async sweep(): Promise<number> {
    const { db, cfg, clock } = this.ctx;
    const now = clock.now();
    const rows = db.all<{ address: string; ledger_cursor_ms: number | null }>(
      'SELECT address, ledger_cursor_ms FROM wallets WHERE hl_exists IS NULL OR hl_exists != 0',
    );
    let fresh = 0;
    for (const r of rows) {
      // Looked at recently enough (a poll saw a position shrink, or the last sweep): nothing new to find.
      if (r.ledger_cursor_ms !== null && now - r.ledger_cursor_ms < SWEEP_SKIP_FRESH_MS) continue;
      const cov = walletCoverage({ db, cfg }, r.address, now);
      if (!cov.coverage.balanceTier) continue;
      // The sweep is the least urgent thing the keeper does: it takes budget only when there is some.
      for (let waited = 0; waited < SWEEP_MAX_WAIT_MS && !this.ctx.exchange.hasBudget('ledger', 25); waited += 1_000) await sleep(1_000);
      fresh += await this.check(r.address, { lane: 'ledger', force: true });
    }
    return fresh;
  }
}
