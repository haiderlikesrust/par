import {
  crossSnapshot,
  fromMicro,
  imrFor,
  marginRatio,
  mmrFor,
  positionNotional,
  priceBuffer,
  restorableBuffer,
  tierThreshold,
  toMicro,
  type CrossSnapshot,
  type ProtectionConfig,
  type ReasonCode,
  type TierId,
} from '@app/shared';
import { VENUE_WEIGHT } from '../adapters/weight-limiter';
import { atMarks, buildSnapshot, estimateFromScan, riskMultiple, samePositions, type AccountSnapshot, type Basis } from '../core/account';
import type { Ctx } from '../core/context';
import { getSupply, isExcluded, walletCoverage, type WalletCoverage } from '../core/coverage';
import { tradesBetween, type Leg } from '../core/trades';
import { poolBalance, rescueBusy, type MarginMode, type PositionLookRow, type PositionRow, type WalletRow } from '../db';
import type { Lane, VenuePosition } from '../ports';
import { DAY, HOUR, MINUTE, errMsg, parseBig } from '../util';
import type { LiquidationDetector } from './liquidations';
import { ANSWER_MAX_AGE_MS, hasNoRoom, type AccountShape, type RescueEngine, type RescueOutcome } from './rescue';

export { riskMultiple } from '../core/account';

/** Every open position on the terminal is read this often, in one call. */
export const SCAN_EVERY_MS = 5_000;
/** The venue answers a question about an account from a cache of about this long: asking again sooner gets the same answer. */
export const VENUE_CACHE_MS = 5_000;

/**
 * How closely one account is read.
 *
 *   off     cover does not apply to the wallet: its account is never read
 *   idle    nothing a top-up could do: no cross positions, or no room at its
 *           leverage settings (refund only)
 *   far     more than three times the trigger's distance from it
 *   warm    within three times
 *   urgent  within one and a half times: read as often as the venue's cache allows
 */
export type Band = 'off' | 'idle' | 'far' | 'warm' | 'urgent';

/** How often an account in each band is read. Each read costs 5 of the 1200 a minute the venue allows. */
export const READ_EVERY_MS: Record<Band, number> = {
  off: Number.POSITIVE_INFINITY,
  idle: 30 * MINUTE,
  far: 10 * MINUTE,
  warm: 30_000,
  urgent: 5_000,
};

/** Distance to the trigger, as a multiple of it, at or under which an account is urgent, and warm. */
export const URGENT_MULTIPLE = 1.5;
export const WARM_MULTIPLE = 3;

const RANK: Record<Band, number> = { off: 0, idle: 1, far: 2, warm: 3, urgent: 4 };
const MAX_IN_FLIGHT = 8;
/**
 * Reads of single accounts are paced. The venue counts its limit over a whole
 * minute, so a burst could spend a minute's room in a few seconds and leave
 * none for the account that reaches the trigger next. No more than this many
 * reads are therefore started in any five seconds: eleven of every kind (660
 * a minute, which with the scan's 240 stays inside the 950 kept for accounts),
 * and of those at most five that are not of accounts near the trigger (300 a
 * minute, which with the scan stays inside the ordinary lane's 570).
 */
export const PACE_MS = 5_000;
export const READS_PER_PACE = 11;
export const ORDINARY_READS_PER_PACE = 5;
/**
 * When more accounts are near the trigger than can be read, the closest are
 * read first. So that none is left on an estimate alone for long, up to this
 * many of the reads in every five seconds go instead to the accounts that
 * have waited longest, once they have waited this long.
 */
export const TURNS_PER_PACE = 3;
export const TURN_AFTER_MS = 15_000;
const REESTIMATE_EVERY_MS = 1_000;
/** A read of an account is trusted as a starting point for estimates for this long. */
const READ_BASIS_MAX_AGE_MS = 10 * MINUTE;
/**
 * A position is taken as closed once it is missing from this many scans in a
 * row. One answer that came back short must not wipe what is known of every
 * position in it: when it was first seen decides how many rescues it has had.
 */
const GONE_AFTER_MISSES = 2;
/** First reads after a start are spread out, one every so often, so they do not use the budget all at once. */
const FIRST_READ_STEP_MS = 1_000;
const LOOKS_KEPT_MS = 7 * DAY;
const LOOKS_PRUNE_EVERY_MS = HOUR;
/** After a read found an account at the trigger, the scan leaves the reason that read gave alone for this long. */
const READ_REASON_HOLD_MS = MINUTE;

/**
 * Reasons that a read a few seconds later will not change. An account that
 * cannot be sent anything for one of these is read every half minute at most,
 * however close it gets: there is nothing to send.
 */
const NO_SEND: ReadonlySet<ReasonCode> = new Set<ReasonCode>([
  'RESCUE_LIMIT',
  'UNCOVERED_MARKETS',
  'POOL_EMPTY',
  'NO_BUDGET',
  'DAILY_CAP',
  'SELF_INFLICTED',
  'FUTILE',
  'PAUSED',
]);

const bandOfMultiple = (multiple: number): Band => (multiple <= URGENT_MULTIPLE ? 'urgent' : multiple <= WARM_MULTIPLE ? 'warm' : 'far');

/** The band an account with these figures belongs in, by its distance to the trigger alone. */
export function riskBand(s: CrossSnapshot, rules: ProtectionConfig): Band {
  return bandOfMultiple(riskMultiple(s, rules));
}

const finiteOrNull = (n: number): number | null => (Number.isFinite(n) ? n : null);
const keyOf = (address: string, symbol: string): string => `${address}|${symbol}`;

/** A stored position as the trade record reads it. */
const legOf = (row: PositionRow): Leg => ({ qty: row.qty, entryPx: row.entry_px, markPx: row.mark_px, leverage: row.leverage, margin: row.margin_mode });

interface Look {
  qty: number;
  entryPx: number | null;
  margin: MarginMode;
  leverage: number;
}

interface Watch {
  address: string;
  /** Cover applies now: an active tier, not suspended, budget left. Only such accounts are read. */
  covered: boolean;
  band: Band;
  nextReadAt: number;
  inFlight: boolean;
  failures: number;
  /** The wallet's cover as last worked out, at a sync or at a read. */
  cov: WalletCoverage | null;
  /** Its cross positions as the last scan showed them. */
  cross: VenuePosition[];
  /** The account as the last scan implies it. */
  scanBasis: Basis | null;
  /** The account as the last read of it showed it, for as long as its positions stay the same. */
  readBasis: Basis | null;
  /** Its distance to the trigger by the latest guess. Infinite when there is none. */
  multiple: number;
  /** True while nothing can be sent to it for a standing reason (see NO_SEND). */
  capped: boolean;
  /** The same, as the last read found it. */
  cappedUntil: number;
  /** When the venue produced its last answer about this account. */
  venueTime: number | null;
  /** Until then the reason the last read gave stays on the wallet. */
  readReasonUntil: number;
}

/** What one read of an account led to. */
export interface ReadOutcome {
  snapshot: AccountSnapshot;
  coverage: WalletCoverage;
  rescue: RescueOutcome;
  band: Band;
}

/** What one scan of the terminal's positions found. */
export interface ScanOutcome {
  at: number;
  positions: number;
  owners: number;
  /** Covered wallets with a position that got smaller, or was gone, since the scan before. */
  shrunk: string[];
  /** Covered wallets with a position that was gone. */
  vanished: string[];
  /** Wallets this scan suspended for raising a leverage setting after a rescue. */
  suspended: string[];
}

export interface MonitorStats {
  ts: number;
  tierHolders: Record<TierId, number>;
  holdersCovered: number;
  holdersWatched: number;
}

interface Figures {
  av: number | null;
  mm: number | null;
  im: number | null;
  ntl: number | null;
  ratio: number | null;
  buffer: number | null;
  restorable: number | null;
}

/** A cross account as the columns of `wallets`. `margins` stands in where the account's value is not known. */
function figuresOf(s: CrossSnapshot | null, margins: CrossSnapshot | null = s): Figures {
  const m = s ?? margins;
  if (!m) return { av: null, mm: null, im: null, ntl: null, ratio: null, buffer: null, restorable: null };
  return {
    av: s ? toMicro(s.accountValue) : null,
    mm: toMicro(m.maintenanceMargin),
    im: toMicro(m.initialMargin),
    ntl: toMicro(m.notional),
    ratio: s ? finiteOrNull(marginRatio(s)) : null,
    buffer: s ? finiteOrNull(priceBuffer(s)) : null,
    restorable: m.notional > 0 ? restorableBuffer(m) : null,
  };
}

/**
 * Watches the terminal. The venue lets anyone read every open position of one
 * broker's users in a single call, so that call, the scan, is the heartbeat:
 *
 *   scan      every five seconds, for everyone. Records each position (the
 *             site lists them all), and for each covered wallet works out
 *             roughly where its cross account stands from the liquidation
 *             prices the venue prints.
 *   estimate  between scans, the same accounts are moved with the mark
 *             prices, which arrive every second.
 *   read      an account that looks near the trigger is read on its own, and
 *             that read alone is handed to the rescue engine.
 *
 * A transfer is only ever decided on a fresh read of the account. The scan
 * and the estimates decide how soon that read happens, and they can only
 * bring it forward: only a read puts the next one off.
 *
 * Weights assumed, of the 1200 a minute the venue allows one address: the
 * scan 20 (240 a minute), one account 5, the liquidations of one market 2.
 * A read is started only while there is room left for itself and a scan, so
 * the scan never has to wait behind account reads, and reads are paced (see
 * PACE_MS) so that a minute's room is never spent in a few seconds. When more
 * accounts are near the trigger than can be read at once, the closest are
 * read first and the others wait their turn; the scan still sees them all.
 */
export class Monitor {
  private readonly watch = new Map<string, Watch>();
  /** Scans in a row that a known position has been missing from. */
  private readonly misses = new Map<string, number>();
  /** Said once: a failure to write the explorer's history is not worth a line every five seconds. */
  private tradeWriteWarned = false;
  /** The last look recorded for a position of one of our wallets; null when there is none. */
  private readonly lastLooks = new Map<string, Look | null>();
  private inFlight = 0;
  /** The reads started in the last few seconds, oldest first, for the pace. */
  private readonly started: { at: number; urgent: boolean; turn: boolean }[] = [];
  private scanning: Promise<ScanOutcome> | null = null;
  private lastScanStartedAt = Number.NEGATIVE_INFINITY;
  private lastScanAt: number;
  private scanFailures = 0;
  private missingMarket = false;
  private lastEstimateAt = Number.NEGATIVE_INFINITY;
  private lastLagWarnAt = Number.NEGATIVE_INFINITY;
  private lastScanWarnAt = Number.NEGATIVE_INFINITY;
  private lastPruneAt = Number.NEGATIVE_INFINITY;
  private readonly ctx: Ctx;
  private readonly rescue: RescueEngine;
  private readonly liquidations: LiquidationDetector;

  constructor(ctx: Ctx, rescue: RescueEngine, liquidations: LiquidationDetector) {
    this.ctx = ctx;
    this.rescue = rescue;
    this.liquidations = liquidations;
    this.lastScanAt = ctx.clock.now();
  }

  private entry(address: string): Watch {
    let w = this.watch.get(address);
    if (!w) {
      w = {
        address,
        covered: false,
        band: 'off',
        nextReadAt: Number.POSITIVE_INFINITY,
        inFlight: false,
        failures: 0,
        cov: null,
        cross: [],
        scanBasis: null,
        readBasis: null,
        multiple: Number.POSITIVE_INFINITY,
        capped: false,
        cappedUntil: 0,
        venueTime: null,
        readReasonUntil: 0,
      };
      this.watch.set(address, w);
    }
    return w;
  }

  /** Whether cover applies to a wallet now: an active tier, not suspended, and budget left to spend. */
  private isCovered(cov: WalletCoverage, wallet: Pick<WalletRow, 'suspended_until'> | undefined, now: number): boolean {
    if (!cov.coverage.tier) return false;
    if (wallet?.suspended_until && wallet.suspended_until > now) return false;
    return cov.remainingUsd >= this.ctx.rules.minTopUpUsd;
  }

  /**
   * Rebuilds the list of wallets from the holder index (and the dry-run watch
   * list): which hold a tier, and which of those cover applies to now. Only
   * the latter have their accounts read.
   */
  syncWallets(): MonitorStats {
    const { db, cfg, clock, rules } = this.ctx;
    const env = { db, cfg };
    const now = clock.now();
    const supply = getSupply(db);
    const lowest = rules.tiers[0];
    const poolUsd = fromMicro(poolBalance(db, 'protection'));

    const candidates = new Set<string>(cfg.mode === 'live' ? [] : cfg.watchlist);
    if (supply !== null && lowest) {
      const threshold = tierThreshold(lowest, supply);
      for (const h of db.all<{ address: string; balance: string }>('SELECT address, balance FROM holders')) {
        if (parseBig(h.balance) >= threshold && !isExcluded(env, h.address)) candidates.add(h.address);
      }
    }
    for (const r of db.all<{ address: string }>('SELECT address FROM wallets')) candidates.add(r.address);

    const stats: MonitorStats = { ts: now, tierHolders: { bronze: 0, silver: 0, gold: 0 }, holdersCovered: 0, holdersWatched: 0 };
    let jitter = 0;
    db.tx(() => {
      for (const address of candidates) {
        db.run('INSERT OR IGNORE INTO wallets (address) VALUES (?)', address);
        const wallet = db.get<WalletRow>('SELECT * FROM wallets WHERE address = ?', address);
        const cov = walletCoverage(env, address, now);
        if (cov.coverage.balanceTier) stats.tierHolders[cov.coverage.balanceTier.id]++;
        if (cov.coverage.tier) stats.holdersCovered++;

        const w = this.entry(address);
        w.cov = cov;
        if (!this.isCovered(cov, wallet, now)) {
          const reason: ReasonCode =
            wallet?.suspended_until && wallet.suspended_until > now
              ? 'SUSPENDED'
              : !cov.coverage.tier
                ? cov.coverage.reason === 'OK'
                  ? 'NOT_HOLDER'
                  : cov.coverage.reason
                : 'NO_BUDGET';
          if (w.covered || wallet?.watched === 1 || wallet?.reason_code !== reason) {
            db.run('UPDATE wallets SET watched = 0, reason_code = ? WHERE address = ?', reason, address);
          }
          w.covered = false;
          w.band = 'off';
          w.nextReadAt = Number.POSITIVE_INFINITY;
          continue;
        }
        if (!w.covered) {
          w.covered = true;
          w.band = 'idle';
          // Spread first reads out so a start does not fire them all at once. The scan
          // brings forward any that turn out to be near the trigger.
          w.nextReadAt = now + jitter;
          jitter += FIRST_READ_STEP_MS;
        }
        if (wallet?.watched !== 1) db.run('UPDATE wallets SET watched = 1 WHERE address = ?', address);
        // With nothing to pay a rescue from, no account is read for one.
        if (poolUsd >= rules.minTopUpUsd) stats.holdersWatched++;
      }
      db.kvSetJson('stats', stats);
    });
    return stats;
  }

  /** Brings a covered wallet's next read forward. Unknown and uncovered addresses are ignored. */
  hint(address: string): boolean {
    const w = this.watch.get(address);
    if (!w || !w.covered) return false;
    // Asking before the venue's cache has run out would only return the answer already in hand.
    const earliest = Math.max(this.ctx.clock.now(), (w.venueTime ?? Number.NEGATIVE_INFINITY) + VENUE_CACHE_MS);
    w.nextReadAt = Math.min(w.nextReadAt, earliest);
    return true;
  }

  /** Picks up the "look at me sooner" notes left by the API. */
  consumeHints(): number {
    const { db } = this.ctx;
    const rows = db.all<{ key: string }>("SELECT key FROM meta_kv WHERE key LIKE 'hint:%' LIMIT 200");
    let used = 0;
    for (const r of rows) {
      db.kvDel(r.key);
      if (this.hint(r.key.slice('hint:'.length))) used++;
    }
    return used;
  }

  /**
   * Where an account stands by the keeper's best guess at these prices: the
   * smaller of what the last scan implies and what the last read showed, each
   * moved to the prices. Null when there is nothing to go by.
   */
  private guess(w: Watch, prices: Record<string, number | undefined>, now: number): number | null {
    const { rules, markets } = this.ctx;
    let multiple: number | null = null;
    for (const basis of [w.scanBasis, w.readBasis]) {
      if (!basis) continue;
      if (basis === w.readBasis && now - basis.at > READ_BASIS_MAX_AGE_MS) continue;
      const s = atMarks(basis, prices, markets.specOf);
      if (!s) continue;
      const m = riskMultiple(s, rules);
      if (multiple === null || m < multiple) multiple = m;
    }
    return multiple;
  }

  /** Brings a read forward when the guess says the account has come closer. Never puts one off: only a read does that. */
  private bringForward(w: Watch, multiple: number, now: number): boolean {
    w.multiple = multiple;
    let band = bandOfMultiple(multiple);
    if (band === 'urgent' && (w.capped || now < w.cappedUntil)) band = 'warm';
    if (RANK[band] <= RANK[w.band]) return false;
    w.band = band;
    w.nextReadAt = Math.min(w.nextReadAt, band === 'urgent' ? now : now + READ_EVERY_MS[band]);
    return true;
  }

  /**
   * Between scans: moves every account that could be rescued to the latest
   * mark prices and brings its read forward if it has come closer. Returns
   * how many it brought forward. Never decides a transfer.
   */
  reestimate(): number {
    const { clock, marks } = this.ctx;
    const now = clock.now();
    if (now - this.lastEstimateAt < REESTIMATE_EVERY_MS) return 0;
    this.lastEstimateAt = now;
    // Prices that have stopped arriving say nothing new; the scan's own are fresher.
    if (marks.isStale(now)) return 0;
    const prices = marks.get();
    let moved = 0;
    for (const w of this.watch.values()) {
      if (!w.covered || RANK[w.band] < RANK.far) continue;
      const multiple = this.guess(w, prices, now);
      if (multiple !== null && this.bringForward(w, multiple, now)) moved++;
    }
    return moved;
  }

  /* ---------------------------------- scan --------------------------------- */

  /** Reads every open position on the terminal once and brings the keeper's picture up to date. One at a time. */
  scan(): Promise<ScanOutcome> {
    if (!this.scanning) {
      this.scanning = this.scanOnce().finally(() => {
        this.scanning = null;
      });
    }
    return this.scanning;
  }

  /** Records what was seen of a position of one of our wallets, if it differs from the last look. */
  private noteLook(address: string, symbol: string, seen: Look, ts: number): void {
    const { db } = this.ctx;
    const key = keyOf(address, symbol);
    let last = this.lastLooks.get(key);
    if (last === undefined) {
      const row = db.get<PositionLookRow>(
        'SELECT * FROM position_looks WHERE address = ? AND symbol = ? ORDER BY ts DESC, id DESC LIMIT 1',
        address,
        symbol,
      );
      last = row ? { qty: row.qty, entryPx: row.entry_px, margin: row.margin_mode, leverage: row.leverage } : null;
      this.lastLooks.set(key, last);
    }
    if (last === null && seen.qty === 0) return;
    if (last && last.qty === seen.qty && last.entryPx === seen.entryPx && last.margin === seen.margin && last.leverage === seen.leverage) return;
    db.run(
      'INSERT INTO position_looks (address, symbol, ts, qty, entry_px, margin_mode, leverage) VALUES (?, ?, ?, ?, ?, ?, ?)',
      address,
      symbol,
      ts,
      seen.qty,
      seen.entryPx,
      seen.margin,
      seen.leverage,
    );
    this.lastLooks.set(key, seen);
  }

  /**
   * Writes the explorer's record of what changed in one position between two
   * looks. It is a record and nothing more: a row that cannot be written is
   * logged once and skipped, and never stops the scan it is part of.
   */
  private noteTrades(address: string, symbol: string, prev: Leg | null, next: Leg | null, ts: number): void {
    let drafts;
    try {
      drafts = tradesBetween(prev, next);
      for (const t of drafts) {
        this.ctx.db.run(
          `INSERT INTO trades (address, symbol, ts, kind, side, qty, px, px_exact, qty_after, pnl, leverage, margin_mode)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          address,
          symbol,
          ts,
          t.kind,
          t.side,
          t.qty,
          t.px,
          t.pxExact ? 1 : 0,
          t.qtyAfter,
          t.pnl,
          t.leverage,
          t.margin,
        );
      }
    } catch (e) {
      if (!this.tradeWriteWarned) {
        this.tradeWriteWarned = true;
        this.ctx.log.warn('a trade could not be written to the explorer history; the scan goes on', { symbol, error: errMsg(e) });
      }
    }
  }

  /**
   * Old looks go, except the newest of each position that is still open: the
   * liquidation detector prices a liquidation from the last look before it.
   */
  private pruneLooks(now: number): void {
    const { db } = this.ctx;
    db.run(
      `DELETE FROM position_looks
       WHERE ts < ? AND (qty = 0 OR id NOT IN (SELECT MAX(id) FROM position_looks GROUP BY address, symbol))`,
      now - LOOKS_KEPT_MS,
    );
    for (const [key, look] of this.lastLooks) if (!look || look.qty === 0) this.lastLooks.delete(key);
  }

  private async scanOnce(): Promise<ScanOutcome> {
    const { db, clock, venue, markets } = this.ctx;
    this.lastScanStartedAt = clock.now();
    let list: VenuePosition[];
    try {
      await markets.refresh(this.missingMarket);
      list = await venue.positions({ lane: 'critical' });
    } catch (e) {
      this.scanFailures++;
      throw e;
    }
    this.scanFailures = 0;
    // Everything below is stamped with the time the answer arrived: it cannot show anything later than that.
    const now = clock.now();
    const specOf = markets.specOf;

    const byOwner = new Map<string, VenuePosition[]>();
    let count = 0;
    for (const p of list) {
      if (!(Math.abs(p.qty) > 0)) continue;
      count++;
      const own = byOwner.get(p.owner);
      if (own) own.push(p);
      else byOwner.set(p.owner, [p]);
    }

    const out: ScanOutcome = { at: now, positions: count, owners: byOwner.size, shrunk: [], vanished: [], suspended: [] };
    const shrunk = new Set<string>();
    const vanished = new Set<string>();
    const prompts = new Set<string>();
    let missing = false;
    const poolUsd = fromMicro(poolBalance(db, 'protection'));
    const covered = (address: string): boolean => this.watch.get(address)?.covered === true;

    db.tx(() => {
      const previous = new Map<string, PositionRow>();
      for (const row of db.all<PositionRow>('SELECT * FROM positions')) previous.set(keyOf(row.address, row.symbol), row);
      const wallets = new Map<string, WalletRow>();
      for (const row of db.all<WalletRow>('SELECT * FROM wallets')) wallets.set(row.address, row);
      const seen = new Set<string>();

      for (const [owner, positions] of byOwner) {
        // Looks are kept for our own wallets only: a liquidation of anyone else is never priced.
        const ours = wallets.has(owner);
        for (const p of positions) {
          const key = keyOf(owner, p.symbol);
          seen.add(key);
          this.misses.delete(key);
          const spec = specOf(p.symbol);
          if (!spec) missing = true;
          const notional = positionNotional(p);
          const imr = spec ? imrFor(spec, notional, p.leverage) : null;
          const mmr = spec ? mmrFor(spec, notional) : null;
          // A price of zero is the venue's formula clipped: the position cannot be liquidated by this market alone.
          const liqPx = p.liqPx !== null && p.liqPx > 0 ? p.liqPx : null;
          const prev = previous.get(key);
          if (!prev) {
            db.run(
              `INSERT INTO positions (address, symbol, qty, entry_px, mark_px, margin_mode, leverage, liq_px, notional, imr, mmr, opened_ts,
                                      first_seen_ts, seen_count, last_increase_ts, updated_ts)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
              owner,
              p.symbol,
              p.qty,
              p.entryPx,
              p.markPx,
              p.margin,
              p.leverage,
              liqPx,
              toMicro(notional),
              imr,
              mmr,
              p.openedAt,
              now,
              now,
              now,
            );
          } else {
            const flipped = Math.sign(p.qty) !== Math.sign(prev.qty);
            const grew = flipped || Math.abs(p.qty) > Math.abs(prev.qty) * (1 + 1e-9) || p.margin !== prev.margin_mode;
            if ((flipped || Math.abs(p.qty) < Math.abs(prev.qty) * (1 - 1e-9)) && covered(owner)) {
              shrunk.add(owner);
              prompts.add(p.symbol);
            }
            // Any increase restarts seasoning: a position is only as old as its newest size.
            // A position that flipped side was closed and opened again: it is a
            // new position, so its sighting (and its rescue count) starts over.
            db.run(
              `UPDATE positions SET qty = ?, entry_px = ?, mark_px = ?, margin_mode = ?, leverage = ?, liq_px = ?, notional = ?, imr = ?, mmr = ?,
                                    opened_ts = ?, first_seen_ts = ?, seen_count = ?, last_increase_ts = ?, updated_ts = ?
               WHERE address = ? AND symbol = ?`,
              p.qty,
              p.entryPx,
              p.markPx,
              p.margin,
              p.leverage,
              liqPx,
              toMicro(notional),
              imr,
              mmr,
              p.openedAt,
              flipped ? now : prev.first_seen_ts,
              grew ? 1 : prev.seen_count + 1,
              grew ? now : prev.last_increase_ts,
              now,
              owner,
              p.symbol,
            );
          }
          // The explorer's history: what changed since the last look, for anyone on the terminal.
          this.noteTrades(
            owner,
            p.symbol,
            prev ? legOf(prev) : null,
            { qty: p.qty, entryPx: p.entryPx, markPx: p.markPx, leverage: p.leverage, margin: p.margin },
            // A position seen for the first time is dated when the exchange says it was opened, where it says.
            !prev && p.openedAt !== null && p.openedAt > 0 && p.openedAt <= now ? p.openedAt : now,
          );
          if (ours) this.noteLook(owner, p.symbol, { qty: p.qty, entryPx: p.entryPx, margin: p.margin, leverage: p.leverage }, now);
        }
      }

      for (const [key, row] of previous) {
        if (seen.has(key)) continue;
        const misses = (this.misses.get(key) ?? 0) + 1;
        // Gone from the scan: it may have been closed, or liquidated. The detector is asked at once.
        if (misses === 1 && covered(row.address)) {
          shrunk.add(row.address);
          vanished.add(row.address);
          prompts.add(row.symbol);
        }
        if (misses < GONE_AFTER_MISSES) {
          this.misses.set(key, misses);
          continue;
        }
        this.misses.delete(key);
        db.run('DELETE FROM positions WHERE address = ? AND symbol = ?', row.address, row.symbol);
        this.noteTrades(row.address, row.symbol, legOf(row), null, now);
        if (wallets.has(row.address)) {
          this.noteLook(row.address, row.symbol, { qty: 0, entryPx: row.entry_px, margin: row.margin_mode, leverage: row.leverage }, now);
        }
      }

      // Every wallet of ours was looked at by this scan, whether it has positions or not.
      db.run('UPDATE wallets SET checked_at = ?', now);
      for (const [address, row] of wallets) {
        if (this.scanWallet(row, byOwner.get(address) ?? [], now, poolUsd)) out.suspended.push(address);
      }
      db.kvSet('last_scan_at', now);
    });

    out.shrunk = [...shrunk];
    out.vanished = [...vanished];
    this.missingMarket = missing;
    this.lastScanAt = now;
    for (const symbol of prompts) this.liquidations.prompt(symbol);
    if (now - this.lastPruneAt >= LOOKS_PRUNE_EVERY_MS) {
      this.lastPruneAt = now;
      this.pruneLooks(now);
    }
    return out;
  }

  /**
   * One wallet of ours in one scan: writes the figures the site shows, and for
   * a covered wallet works out how soon its account has to be read. Returns
   * true when the scan found its leverage raised after a rescue and suspended it.
   */
  private scanWallet(row: WalletRow, positions: VenuePosition[], now: number, poolUsd: number): boolean {
    const { db, rules, markets } = this.ctx;
    const address = row.address;
    const cross = positions.filter((p) => p.margin === 'cross');
    const isolated = positions.filter((p) => p.margin !== 'cross');
    const margins = crossSnapshot(0, cross, markets.specOf);
    const scanMarks: Record<string, number> = Object.fromEntries(cross.map((p) => [p.symbol, p.markPx]));
    const estimated = estimateFromScan(cross, markets.specOf);

    const w = this.watch.get(address);
    if (w) {
      w.cross = cross;
      // A read describes the positions it saw. Once they differ it says nothing about the account as it is now.
      if (w.readBasis && !samePositions(w.readBasis.positions, cross)) w.readBasis = null;
      w.scanBasis = estimated ? { accountValue: estimated.accountValue, positions: cross, at: now } : null;
    }

    if (positions.length > 0) {
      const lastRead = w?.readBasis && now - w.readBasis.at <= READ_BASIS_MAX_AGE_MS ? w.readBasis : null;
      const f = figuresOf(estimated ?? (lastRead ? atMarks(lastRead, scanMarks, markets.specOf) : null), margins);
      db.run(
        `UPDATE wallets SET has_account = 1, exact = 0, av = ?, mm = ?, im = ?, ntl = ?, ratio = ?, buffer = ?, restorable = ?,
                            cross_positions = ?, isolated_positions = ?
         WHERE address = ?`,
        f.av,
        f.mm,
        f.im,
        f.ntl,
        f.ratio,
        f.buffer,
        f.restorable,
        cross.length,
        isolated.length,
        address,
      );
    } else if (row.cross_positions + row.isolated_positions > 0) {
      // Its positions are gone, and with them every figure that described them. What it holds now takes a read to know.
      db.run(
        `UPDATE wallets SET exact = 0, av = NULL, mm = 0, im = 0, ntl = 0, ratio = NULL, buffer = NULL, restorable = NULL,
                            cross_positions = 0, isolated_positions = 0
         WHERE address = ?`,
        address,
      );
    }

    if (!w || !w.covered) return false;

    // Raising a leverage setting after a rescue frees the top-up: cover ends, as it does for a withdrawal.
    if (cross.length > 0 && this.rescue.leverageRaised(address, cross, now)) {
      w.covered = false;
      w.band = 'off';
      w.nextReadAt = Number.POSITIVE_INFINITY;
      db.run('UPDATE wallets SET watched = 0 WHERE address = ?', address);
      return true;
    }

    if (w.cov) {
      const shape: AccountShape = {
        address,
        exists: positions.length > 0 ? true : row.has_account === null ? null : row.has_account === 1,
        crossPositions: cross,
        isolatedPositions: isolated,
        cross: margins,
      };
      const standing = this.rescue.standingReason(shape, w.cov, row, now, poolUsd);
      w.capped = NO_SEND.has(standing);
      // While a read has just found the account at the trigger, what that read said stands.
      if (now >= w.readReasonUntil && row.reason_code !== standing) {
        db.run('UPDATE wallets SET reason_code = ? WHERE address = ?', standing, address);
      }
    }

    // Nothing a top-up could do: no cross positions, a market whose rules are not known, or no
    // room at these leverage settings (refund only). Such an account is not read for a rescue.
    if (cross.length === 0 || !margins || hasNoRoom(margins, rules)) {
      w.band = 'idle';
      w.multiple = Number.POSITIVE_INFINITY;
      return false;
    }
    if (w.band === 'urgent' && w.capped) w.band = 'warm';

    const multiple = this.guess(w, scanMarks, now);
    if (multiple === null) {
      // The venue printed no liquidation price for it and there is no recent read: how close it
      // is cannot be told from outside, so it is read once, in the ordinary lane, and followed
      // from there with the mark prices.
      w.multiple = Number.POSITIVE_INFINITY;
      if (RANK[w.band] < RANK.far) w.band = 'far';
      if (w.failures === 0 && !w.inFlight) w.nextReadAt = Math.min(w.nextReadAt, now);
    } else {
      this.bringForward(w, multiple, now);
    }
    return false;
  }

  /* ---------------------------------- tick --------------------------------- */

  /**
   * The scheduler's heartbeat: starts the scan when it is due and as many due
   * reads as the concurrency and the venue's budget allow. Waits for nothing.
   * Returns how many reads it started.
   */
  tick(): number {
    const { db, clock, venue, log } = this.ctx;
    this.consumeHints();
    let now = clock.now();

    const scanEvery = this.scanFailures === 0 ? SCAN_EVERY_MS : Math.min(30_000, SCAN_EVERY_MS * Math.min(6, 1 + this.scanFailures));
    if (!this.scanning && now - this.lastScanStartedAt >= scanEvery) {
      void this.scan().catch((e: unknown) => {
        log.warn('the scan of positions failed', { error: errMsg(e), failures: this.scanFailures });
      });
    }
    if (now - this.lastScanAt > 4 * SCAN_EVERY_MS && now - this.lastScanWarnAt > MINUTE) {
      this.lastScanWarnAt = now;
      log.warn('the scan of positions is behind', { lastScanAt: this.lastScanAt, failures: this.scanFailures, weightPerMin: venue.weightPerMin() });
    }

    this.reestimate();
    now = clock.now();
    const due: Watch[] = [];
    for (const w of this.watch.values()) {
      if (w.covered && w.band !== 'off' && !w.inFlight && w.nextReadAt <= now) due.push(w);
    }
    const urgent = (w: Watch): boolean => w.band === 'urgent';
    while (this.started.length > 0 && now - (this.started[0]?.at ?? now) >= PACE_MS) this.started.shift();
    let paceAll = this.started.length;
    let paceOrdinary = this.started.reduce((n, r) => n + (r.urgent ? 0 : 1), 0);
    const paceTurns = this.started.reduce((n, r) => n + (r.turn ? 1 : 0), 0);

    const urgentDue = due.filter(urgent);
    const waitsOnOwnRescue = new Set<string>();
    const turns = new Set<Watch>();
    // More accounts near the trigger than can be read now.
    if (urgentDue.length > READS_PER_PACE - paceAll) {
      // An account whose own rescue is still on its way can be sent nothing more until it has
      // arrived: it waits behind the ones a read can still help. (Asked only here: it costs a
      // look in the database for each.)
      for (const w of urgentDue) if (rescueBusy(db, w.address)) waitsOnOwnRescue.add(w.address);
      const longest = urgentDue.filter((w) => !waitsOnOwnRescue.has(w.address) && now - w.nextReadAt >= TURN_AFTER_MS);
      longest.sort((a, b) => a.nextReadAt - b.nextReadAt);
      for (const w of longest.slice(0, Math.max(0, TURNS_PER_PACE - paceTurns))) turns.add(w);
    }
    // Accounts near the trigger go first, the closest of them first; then the ones whose turn
    // it is, the ones waiting on their own rescue, and everything else by how overdue it is.
    const order = (w: Watch): number => (!urgent(w) ? 4 : turns.has(w) ? 2 : waitsOnOwnRescue.has(w.address) ? 3 : 1);
    due.sort((a, b) => order(a) - order(b) || (urgent(a) && !turns.has(a) ? a.multiple - b.multiple : 0) || a.nextReadAt - b.nextReadAt);

    let started = 0;
    let urgentWaiting = 0;
    let turnsLeft = turns.size;
    for (const w of due) {
      const lane: Lane = urgent(w) ? 'critical' : 'state';
      const itsTurn = turns.has(w);
      // What is kept for the accounts that have waited longest is given to nobody else.
      const room = READS_PER_PACE - (itsTurn ? 0 : turnsLeft);
      const paced = paceAll >= room || (!urgent(w) && paceOrdinary >= ORDINARY_READS_PER_PACE);
      // Room for this read and for a scan after it: the scan never queues behind account reads.
      if (paced || this.inFlight >= MAX_IN_FLIGHT || !venue.hasBudget(lane, VENUE_WEIGHT.account + VENUE_WEIGHT.scan)) {
        if (urgent(w)) urgentWaiting++;
        continue;
      }
      started++;
      paceAll++;
      if (itsTurn) turnsLeft--;
      if (!urgent(w)) paceOrdinary++;
      this.started.push({ at: now, urgent: urgent(w), turn: itsTurn });
      w.inFlight = true;
      this.inFlight++;
      void this.readAccount(w.address, lane)
        .then(() => {
          w.failures = 0;
        })
        .catch((e: unknown) => {
          w.failures++;
          const backoff = Math.min(60_000, (urgent(w) ? 3_000 : 15_000) * Math.min(4, w.failures));
          w.nextReadAt = clock.now() + backoff;
          log.warn('could not read an account', { address: w.address, error: errMsg(e), retryInMs: backoff });
        })
        .finally(() => {
          w.inFlight = false;
          this.inFlight--;
        });
    }

    if (urgentWaiting > MAX_IN_FLIGHT && now - this.lastLagWarnAt > MINUTE) {
      this.lastLagWarnAt = now;
      log.warn('reads of accounts near the trigger are behind', { waiting: urgentWaiting, started, weightPerMin: venue.weightPerMin() });
    }
    return started;
  }

  /* ---------------------------------- read --------------------------------- */

  /**
   * Reads one account from the venue, lets the rescue engine act on exactly
   * that read, records what it saw and decides when to read it next.
   */
  async readAccount(address: string, lane: Lane = 'state'): Promise<ReadOutcome> {
    const { db, cfg, clock, venue, rules, markets } = this.ctx;
    const env = { db, cfg };
    db.run('INSERT OR IGNORE INTO wallets (address) VALUES (?)', address);
    const w = this.entry(address);

    const fetchedAt = clock.now();
    const account = await venue.account(address, { lane });
    const receivedAt = clock.now();
    const snapshot = buildSnapshot(account, markets.specOf, fetchedAt, receivedAt);
    // A market with no rules on record: fetch them, the account cannot be sized until they are known.
    if (snapshot.cross === null) void markets.refresh(true);

    const wallet = db.get<WalletRow>('SELECT * FROM wallets WHERE address = ?', address);
    const coverage = walletCoverage(env, address, receivedAt);
    const rescue = await this.rescue.evaluate(snapshot, coverage, wallet);

    const now = clock.now();
    // A rescue changes budget, pool and (if the wallet misbehaved) suspension, so look again.
    const after = db.get<WalletRow>('SELECT * FROM wallets WHERE address = ?', address);
    const covAfter = rescue.action === 'none' ? coverage : walletCoverage(env, address, now);
    const covered = this.isCovered(covAfter, after, now);
    const cross = snapshot.cross;
    const rescuable = snapshot.exists && snapshot.crossPositions.length > 0 && cross !== null && !hasNoRoom(cross, rules);
    const capped = NO_SEND.has(rescue.reason);

    let band: Band;
    let multiple = Number.POSITIVE_INFINITY;
    if (!covered) band = 'off';
    else if (!rescuable || cross === null) band = 'idle';
    else {
      multiple = riskMultiple(cross, rules);
      band = bandOfMultiple(multiple);
      if (band === 'urgent' && capped) band = 'warm';
    }

    // Right after a transfer the account is about to change: look again soon, whatever its band.
    const acted = rescue.action === 'sent' || rescue.action === 'pending' || rescue.action === 'would-send';
    let nextReadAt = band === 'off' ? Number.POSITIVE_INFINITY : now + (acted ? READ_EVERY_MS.urgent : READ_EVERY_MS[band]);
    // The venue answered from its cache with a picture too old to act on. Ask again as soon as the cache has run out.
    if (rescue.atRisk && fetchedAt - snapshot.venueTime > ANSWER_MAX_AGE_MS) {
      nextReadAt = Math.min(nextReadAt, Math.max(now + 250, snapshot.venueTime + VENUE_CACHE_MS));
    }

    const reason: ReasonCode = after?.suspended_until && after.suspended_until > now ? 'SUSPENDED' : rescue.reason;
    const f = figuresOf(cross);
    db.run(
      `UPDATE wallets SET watched = ?, has_account = ?, checked_at = ?, read_at = ?, exact = 1,
                          av = ?, mm = ?, im = ?, ntl = ?, ratio = ?, buffer = ?, restorable = ?,
                          cross_positions = ?, isolated_positions = ?, reason_code = ?
       WHERE address = ?`,
      covered,
      snapshot.exists,
      receivedAt,
      receivedAt,
      f.av,
      f.mm,
      f.im,
      f.ntl,
      f.ratio,
      f.buffer,
      f.restorable,
      snapshot.crossPositions.length,
      snapshot.isolatedPositions.length,
      reason,
      address,
    );

    w.covered = covered;
    w.cov = covAfter;
    w.band = band;
    w.multiple = multiple;
    w.nextReadAt = nextReadAt;
    w.venueTime = snapshot.venueTime;
    w.cappedUntil = capped ? now + READ_REASON_HOLD_MS : 0;
    w.readReasonUntil = rescue.atRisk || acted ? now + READ_REASON_HOLD_MS : 0;
    w.readBasis = rescuable && cross !== null ? { accountValue: cross.accountValue, positions: snapshot.crossPositions, at: fetchedAt } : null;

    return { snapshot, coverage, rescue, band };
  }

  /* ------------------------------ for logs and tests ----------------------------- */

  /** How many wallets are in each band. */
  bandCounts(): Record<Band, number> {
    const out: Record<Band, number> = { off: 0, idle: 0, far: 0, warm: 0, urgent: 0 };
    for (const w of this.watch.values()) out[w.band]++;
    return out;
  }

  bandOf(address: string): Band | null {
    return this.watch.get(address)?.band ?? null;
  }

  nextReadAt(address: string): number | null {
    return this.watch.get(address)?.nextReadAt ?? null;
  }

  inFlightCount(): number {
    return this.inFlight;
  }

  /** When the last scan's answer arrived; the time the monitor was made until there is one. */
  lastScan(): number {
    return this.lastScanAt;
  }
}
