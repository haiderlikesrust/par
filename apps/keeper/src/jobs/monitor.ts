import {
  estimateSnapshot,
  fromMicro,
  marginRatio,
  priceBuffer,
  tierThreshold,
  toMicro,
  type CrossSnapshot,
  type PositionRef,
  type ProtectionConfig,
  type TierId,
} from '@parry/shared';
import type { Ctx } from '../core/context';
import { getSupply, isExcluded, walletCoverage, type WalletCoverage } from '../core/coverage';
import {
  buildSnapshot,
  finiteOrNull,
  parseMode,
  positionRefs,
  storedMode,
  type AccountMode,
  type WalletSnapshot,
} from '../core/snapshot';
import { poolBalance, type PositionRow, type WalletClass, type WalletRow } from '../db';
import type { Lane } from '../ports';
import { HOUR, MINUTE, errMsg, num, parseBig } from '../util';
import type { LiquidationDetector } from './liquidations';
import type { RescueEngine, RescueOutcome } from './rescue';

/** How often each class is polled. C0 is not polled at all. */
export const POLL_INTERVAL_MS: Record<WalletClass, number> = {
  C0: Number.POSITIVE_INFINITY,
  C1: 10 * MINUTE,
  C2: 120_000,
  C3: 10_000,
  C4: 3_000,
};

const RANK: Record<WalletClass, number> = { C0: 0, C1: 1, C2: 2, C3: 3, C4: 4 };
const MODE_RECHECK_MS = HOUR;
const MAX_IN_FLIGHT = 8;
const REESTIMATE_EVERY_MS = 1_000;
const SHRINK_CHECK_EVERY_MS = 10 * MINUTE;

/**
 * How close an account is to the rescue trigger: 1 is at the trigger, 3 is
 * three times as far. The nearer of the two triggers (price buffer, margin
 * ratio) decides.
 */
export function riskMultiple(s: CrossSnapshot, rules: ProtectionConfig): number {
  if (s.notional <= 0 || s.maintenanceMargin <= 0) return Number.POSITIVE_INFINITY;
  const byBuffer = priceBuffer(s) / (rules.triggerBufferPct / 100);
  const ratio = marginRatio(s);
  const byRatio = Number.isFinite(ratio) ? (1 - ratio) / (1 - rules.triggerRatio) : 0;
  return Math.min(byBuffer, byRatio);
}

export function riskClass(s: CrossSnapshot, rules: ProtectionConfig): WalletClass {
  const m = riskMultiple(s, rules);
  if (m <= 1.5) return 'C4';
  if (m <= 3) return 'C3';
  return 'C2';
}

interface Watched {
  address: string;
  cls: WalletClass;
  nextPollAt: number;
  base: CrossSnapshot | null;
  refs: PositionRef[];
  unified: boolean;
  inFlight: boolean;
  failures: number;
}

export interface PollOutcome {
  snapshot: WalletSnapshot;
  coverage: WalletCoverage;
  rescue: RescueOutcome;
  cls: WalletClass;
  /** A position got smaller or vanished since the last poll. */
  shrunk: boolean;
  /** A position vanished altogether. */
  vanished: boolean;
}

export interface MonitorStats {
  ts: number;
  tierHolders: Record<TierId, number>;
  holdersCovered: number;
  holdersWatched: number;
}

/**
 * Watches holders' Hyperliquid accounts. Wallets are polled by class: the
 * closer to the trigger, the more often. Between polls each account is
 * re-estimated from live mids, which can only bring a poll forward.
 */
export class Monitor {
  private readonly watched = new Map<string, Watched>();
  private inFlight = 0;
  private lastEstimateAt = 0;
  private lastLagWarnAt = 0;
  private readonly ctx: Ctx;
  private readonly rescue: RescueEngine;
  private readonly liquidations: LiquidationDetector;

  constructor(ctx: Ctx, rescue: RescueEngine, liquidations: LiquidationDetector) {
    this.ctx = ctx;
    this.rescue = rescue;
    this.liquidations = liquidations;
  }

  private entry(address: string): Watched {
    let w = this.watched.get(address);
    if (!w) {
      const row = this.ctx.db.get<WalletRow>('SELECT * FROM wallets WHERE address = ?', address);
      w = {
        address,
        cls: row?.class ?? 'C0',
        nextPollAt: row?.next_poll_at ?? 0,
        base:
          row && row.av !== null && row.mm !== null && row.ntl !== null
            ? { accountValue: fromMicro(row.av), maintenanceMargin: fromMicro(row.mm), notional: fromMicro(row.ntl) }
            : null,
        refs: parseRefs(row?.mids_ref_json),
        unified: row?.account_mode === 'unified',
        inFlight: false,
        failures: 0,
      };
      this.watched.set(address, w);
    }
    return w;
  }

  /** Whether a wallet is worth polling at all: covered, with budget left, and a pool to pay from. */
  private pollable(cov: WalletCoverage, wallet: WalletRow | undefined, poolUsd: number, now: number): boolean {
    const { rules } = this.ctx;
    if (!cov.coverage.tier) return false;
    if (wallet?.suspended_until && wallet.suspended_until > now) return false;
    if (cov.remainingUsd < rules.minTopUpUsd) return false;
    return poolUsd >= rules.minTopUpUsd;
  }

  /**
   * Rebuilds the watch list from the holder index (and the dry-run
   * watchlist), moving wallets in and out of C0 as their coverage changes.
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
        db.run("INSERT OR IGNORE INTO wallets (address, class, next_poll_at) VALUES (?, 'C0', 0)", address);
        const wallet = db.get<WalletRow>('SELECT * FROM wallets WHERE address = ?', address);
        const cov = walletCoverage(env, address, now);
        if (cov.coverage.balanceTier) stats.tierHolders[cov.coverage.balanceTier.id]++;
        if (cov.coverage.tier) stats.holdersCovered++;

        const w = this.entry(address);
        const pollable = this.pollable(cov, wallet, poolUsd, now);
        if (!pollable && w.cls !== 'C0') {
          w.cls = 'C0';
          const reason =
            wallet?.suspended_until && wallet.suspended_until > now
              ? 'SUSPENDED'
              : !cov.coverage.tier
                ? cov.coverage.reason
                : cov.remainingUsd < rules.minTopUpUsd
                  ? 'NO_BUDGET'
                  : 'POOL_EMPTY';
          db.run("UPDATE wallets SET class = 'C0', reason_code = ? WHERE address = ?", reason, address);
        } else if (pollable && w.cls === 'C0') {
          w.cls = 'C1';
          // Spread first polls out so a restart does not fire them all at once.
          w.nextPollAt = now + jitter;
          jitter = Math.min(jitter + 150, 30_000);
          db.run("UPDATE wallets SET class = 'C1', next_poll_at = ? WHERE address = ?", w.nextPollAt, address);
        } else if (!pollable && wallet && !wallet.reason_code) {
          db.run('UPDATE wallets SET reason_code = ? WHERE address = ?', cov.coverage.tier ? 'NO_BUDGET' : cov.coverage.reason, address);
        }
        if (w.cls !== 'C0') stats.holdersWatched++;
      }
      db.kvSetJson('stats', stats);
    });
    return stats;
  }

  /** Marks every watched wallet due now. Used once at boot. */
  repollAll(): void {
    const now = this.ctx.clock.now();
    let jitter = 0;
    for (const w of this.watched.values()) {
      if (w.cls === 'C0') continue;
      w.nextPollAt = now + jitter;
      jitter = Math.min(jitter + 100, 20_000);
    }
  }

  /** Brings a known, watched wallet's next poll forward. Unknown addresses are ignored. */
  hint(address: string): boolean {
    const w = this.watched.get(address);
    if (!w || w.cls === 'C0') return false;
    w.nextPollAt = Math.min(w.nextPollAt, this.ctx.clock.now());
    return true;
  }

  /** Picks up "poll me sooner" notes left by the API. */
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
   * Re-estimates every account with cross positions from the shared mids and
   * promotes any that has moved closer to the trigger. Never demotes, and
   * never decides a transfer: that takes a real poll.
   */
  reestimate(): number {
    const { clock, rules, mids } = this.ctx;
    const now = clock.now();
    if (now - this.lastEstimateAt < REESTIMATE_EVERY_MS) return 0;
    this.lastEstimateAt = now;
    const prices = mids.get();
    let promoted = 0;
    for (const w of this.watched.values()) {
      if (w.cls === 'C0' || w.cls === 'C1' || !w.base || w.refs.length === 0) continue;
      const cls = riskClass(estimateSnapshot(w.base, w.refs, prices), rules);
      if (RANK[cls] > RANK[w.cls]) {
        w.cls = cls;
        w.nextPollAt = Math.min(w.nextPollAt, cls === 'C4' ? now : now + POLL_INTERVAL_MS[cls]);
        promoted++;
      }
    }
    return promoted;
  }

  /** Starts as many due polls as the concurrency and weight budgets allow. Does not wait for them. */
  tick(): number {
    const { clock, exchange, log } = this.ctx;
    this.consumeHints();
    this.reestimate();
    const now = clock.now();
    const due: Watched[] = [];
    for (const w of this.watched.values()) {
      if (w.cls !== 'C0' && !w.inFlight && w.nextPollAt <= now) due.push(w);
    }
    // The urgent classes go first; within a class, the most overdue.
    const urgent = (w: Watched): number => (RANK[w.cls] >= RANK.C3 ? 1 : 0);
    due.sort((a, b) => urgent(b) - urgent(a) || a.nextPollAt - b.nextPollAt || RANK[b.cls] - RANK[a.cls]);

    let started = 0;
    for (const w of due) {
      if (this.inFlight >= MAX_IN_FLIGHT) break;
      const lane: Lane = urgent(w) ? 'critical' : 'state';
      if (!exchange.hasBudget(lane, w.unified ? 4 : 2)) {
        if (urgent(w)) continue;
        break;
      }
      started++;
      w.inFlight = true;
      this.inFlight++;
      void this.pollWallet(w.address, lane)
        .then(() => {
          w.failures = 0;
        })
        .catch((e: unknown) => {
          w.failures++;
          const backoff = Math.min(60_000, (urgent(w) ? 3_000 : 15_000) * Math.min(4, w.failures));
          w.nextPollAt = clock.now() + backoff;
          log.warn('poll failed', { address: w.address, error: errMsg(e), retryInMs: backoff });
        })
        .finally(() => {
          w.inFlight = false;
          this.inFlight--;
        });
    }

    if (due.length > started + MAX_IN_FLIGHT && now - this.lastLagWarnAt > MINUTE) {
      this.lastLagWarnAt = now;
      log.warn('polling is behind', { due: due.length, started, weightPerMin: exchange.weightPerMin() });
    }
    return started;
  }

  /** Updates per-position sighting records and reports whether any position shrank or vanished. */
  private updatePositions(snap: WalletSnapshot, now: number): { shrunk: boolean; vanished: boolean } {
    const { db } = this.ctx;
    const address = snap.address;
    const previous = new Map<string, PositionRow>();
    for (const row of db.all<PositionRow>('SELECT * FROM positions WHERE address = ?', address)) previous.set(row.coin, row);
    const current = [...snap.view.crossPositions, ...snap.view.isolatedPositions];
    let shrunk = false;
    let vanished = false;

    db.tx(() => {
      const seen = new Set<string>();
      for (const p of current) {
        const szi = num(p.szi);
        if (szi === 0) continue;
        seen.add(p.coin);
        const prev = previous.get(p.coin);
        const levType = p.leverage.type;
        const liqPx = p.liquidationPx === null ? null : num(p.liquidationPx);
        const entryPx = p.entryPx === null ? null : num(p.entryPx);
        const value = toMicro(Math.abs(num(p.positionValue)));
        if (!prev) {
          db.run(
            `INSERT INTO positions (address, coin, szi, entry_px, lev_type, leverage, liq_px, position_value,
                                    first_seen_ts, seen_count, last_increase_ts, updated_ts)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
            address,
            p.coin,
            szi,
            entryPx,
            levType,
            p.leverage.value,
            liqPx,
            value,
            now,
            now,
            now,
          );
          continue;
        }
        const flipped = Math.sign(szi) !== Math.sign(prev.szi);
        const grew = flipped || Math.abs(szi) > Math.abs(prev.szi) * (1 + 1e-9) || levType !== prev.lev_type;
        if (flipped || Math.abs(szi) < Math.abs(prev.szi) * (1 - 1e-9)) shrunk = true;
        // Any increase restarts seasoning: a position is only as old as its newest size.
        // A position that flipped side was closed and opened again: it is a
        // new position, so its sighting (and its rescue count) starts over.
        db.run(
          `UPDATE positions SET szi = ?, entry_px = ?, lev_type = ?, leverage = ?, liq_px = ?, position_value = ?,
                                first_seen_ts = ?, seen_count = ?, last_increase_ts = ?, updated_ts = ?
           WHERE address = ? AND coin = ?`,
          szi,
          entryPx,
          levType,
          p.leverage.value,
          liqPx,
          value,
          flipped ? now : prev.first_seen_ts,
          grew ? 1 : prev.seen_count + 1,
          grew ? now : prev.last_increase_ts,
          now,
          address,
          p.coin,
        );
      }
      for (const coin of previous.keys()) {
        if (seen.has(coin)) continue;
        db.run('DELETE FROM positions WHERE address = ? AND coin = ?', address, coin);
        shrunk = true;
        vanished = true;
      }
    });
    return { shrunk, vanished };
  }

  /**
   * Reads one wallet from the exchange, records what it saw, lets the
   * rescue engine act on it, and schedules the next poll.
   */
  async pollWallet(address: string, lane: Lane = 'state'): Promise<PollOutcome> {
    const { db, cfg, clock, exchange, rules, mids } = this.ctx;
    const env = { db, cfg };
    db.run("INSERT OR IGNORE INTO wallets (address, class, next_poll_at) VALUES (?, 'C0', 0)", address);
    let wallet = db.get<WalletRow>('SELECT * FROM wallets WHERE address = ?', address);
    const w = this.entry(address);

    // The account mode costs ten times a state read, so it is read once and
    // then re-read at most hourly, and only when the budget has room for it.
    let mode: AccountMode | null = storedMode(wallet?.account_mode);
    const recheckDue = clock.now() - (wallet?.mode_checked_at ?? 0) > MODE_RECHECK_MS;
    if (!mode || (recheckDue && exchange.hasBudget('misc', 20))) {
      mode = parseMode(await exchange.userAbstraction(address, { lane: mode ? 'misc' : lane }));
      db.run('UPDATE wallets SET account_mode = ?, mode_checked_at = ? WHERE address = ?', mode, clock.now(), address);
    }
    w.unified = mode === 'unified';

    const fetchedAt = clock.now();
    const [state, spot] = await Promise.all([
      exchange.clearinghouseState(address, { lane }),
      mode === 'unified' ? exchange.spotState(address, { lane }) : Promise.resolve(null),
    ]);
    const receivedAt = clock.now();
    const snapshot = buildSnapshot({
      address,
      mode,
      state,
      spot,
      unifiedPolicy: cfg.unifiedAccounts,
      fetchedAt,
      receivedAt,
    });

    const { shrunk, vanished } = this.updatePositions(snapshot, receivedAt);
    wallet = db.get<WalletRow>('SELECT * FROM wallets WHERE address = ?', address);
    const coverage = walletCoverage(env, address, receivedAt);
    const rescue = await this.rescue.evaluate(snapshot, coverage, wallet);

    const now = clock.now();
    // A rescue changes budget, pool and (if the wallet misbehaved) suspension, so look again.
    const after = db.get<WalletRow>('SELECT * FROM wallets WHERE address = ?', address);
    const covAfter = rescue.action === 'none' ? coverage : walletCoverage(env, address, now);
    const poolUsd = fromMicro(poolBalance(db, 'protection'));
    let cls: WalletClass;
    if (!this.pollable(covAfter, after, poolUsd, now)) cls = 'C0';
    else if (!snapshot.supported || snapshot.view.crossPositions.length === 0) cls = 'C1';
    else cls = riskClass(snapshot.cross, rules);
    // Right after a transfer the account has changed: look again soon, whatever its class.
    const acted = rescue.action === 'sent' || rescue.action === 'pending' || rescue.action === 'would-send';
    const nextPollAt = cls === 'C0' ? now : now + (acted ? POLL_INTERVAL_MS.C4 : POLL_INTERVAL_MS[cls]);

    const refs = positionRefs(snapshot.view, mids.get());
    const exists =
      snapshot.view.crossPositions.length + snapshot.view.isolatedPositions.length > 0 ||
      snapshot.view.totalAccountValue > 0 ||
      (snapshot.spotUsdc ?? 0) > 0;
    const reason = after?.suspended_until && after.suspended_until > now ? 'SUSPENDED' : rescue.reason;
    db.run(
      `UPDATE wallets SET hl_exists = CASE WHEN ? THEN 1 ELSE COALESCE(hl_exists, 0) END,
                          class = ?, next_poll_at = ?, last_poll_at = ?,
                          av = ?, mm = ?, ntl = ?, isolated_margin = ?, ratio = ?, buffer = ?,
                          cross_positions = ?, isolated_positions = ?, mids_ref_json = ?, reason_code = ?
       WHERE address = ?`,
      exists,
      cls,
      nextPollAt,
      receivedAt,
      toMicro(snapshot.cross.accountValue),
      toMicro(snapshot.cross.maintenanceMargin),
      toMicro(snapshot.cross.notional),
      toMicro(snapshot.view.isolatedMargin),
      finiteOrNull(snapshot.ratio),
      finiteOrNull(snapshot.buffer),
      snapshot.view.crossPositions.length,
      snapshot.view.isolatedPositions.length,
      JSON.stringify(refs),
      reason,
      address,
    );

    w.cls = cls;
    w.nextPollAt = nextPollAt;
    w.base = snapshot.supported ? snapshot.cross : null;
    w.refs = snapshot.supported ? refs : [];

    // A position that vanished may have been liquidated: look now. One that only got smaller is
    // usually just the holder trading, so that is looked into at most every few minutes.
    if (vanished) void this.liquidations.check(address);
    else if (shrunk) void this.liquidations.check(address, { minIntervalMs: SHRINK_CHECK_EVERY_MS });

    return { snapshot, coverage, rescue, cls, shrunk, vanished };
  }

  /** Classes of everything being watched, for logs and tests. */
  classCounts(): Record<WalletClass, number> {
    const out: Record<WalletClass, number> = { C0: 0, C1: 0, C2: 0, C3: 0, C4: 0 };
    for (const w of this.watched.values()) out[w.cls]++;
    return out;
  }

  classOf(address: string): WalletClass | null {
    return this.watched.get(address)?.cls ?? null;
  }

  nextPollAt(address: string): number | null {
    return this.watched.get(address)?.nextPollAt ?? null;
  }

  inFlightCount(): number {
    return this.inFlight;
  }
}

function parseRefs(json: string | null | undefined): PositionRef[] {
  if (!json) return [];
  try {
    const parsed: unknown = JSON.parse(json);
    if (!Array.isArray(parsed)) return [];
    const out: PositionRef[] = [];
    for (const item of parsed) {
      if (typeof item !== 'object' || item === null) continue;
      const { coin, szi, refPx } = item as { coin?: unknown; szi?: unknown; refPx?: unknown };
      if (typeof coin === 'string' && typeof szi === 'number' && typeof refPx === 'number') out.push({ coin, szi, refPx });
    }
    return out;
  }  catch {
    return [];
  }
}
