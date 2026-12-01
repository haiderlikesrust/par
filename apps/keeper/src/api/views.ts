import {
  dailyRemainingMicro,
  fromMicro,
  queuePosition,
  type ActivityResponse,
  type ActivityView,
  type ConfigResponse,
  type Envelope,
  type HealthResponse,
  type PoolResponse,
  type PositionsResponse,
  type QueueEntryView,
  type QueueItem,
  type QueueResponse,
  type ReasonCode,
  type RescueView,
  type RescuesResponse,
  type SeriesPoint,
  type ShieldStatus,
  type TierId,
  type TierView,
  type TokenResponse,
  type WalletResponse,
} from '@parry/shared';
import type { KeeperConfig } from '../config';
import { KV, getSupply, rescuesUsedNow, tierMinimums, walletCoverage } from '../core/coverage';
import { modeSupported, storedMode } from '../core/snapshot';
import {
  pauseInfo,
  poolBalance,
  poolSpentSince,
  type EventRow,
  type PositionRow,
  type QueueRow,
  type RescueRow,
  type Store,
  type WalletRow,
} from '../db';
import type { UnclaimedFees } from '../jobs/housekeeping';
import type { MonitorStats } from '../jobs/monitor';
import type { TokenCard } from '../ports';
import { DAY, HOUR, startOfUtcDay, tokensToNumber } from '../util';

/**
 * Everything the read API returns, built from the database alone. Nothing
 * here may call Hyperliquid, Elysium or Montra: the keeper writes, the API
 * reads.
 */

export interface ViewEnv {
  db: Store;
  cfg: KeeperConfig;
}

const HEARTBEAT_FRESH_MS = 30_000;
/** The fee tier $PARRY launches with on Montra, shown until the pool itself reports one. */
const PLANNED_FEE_PCT = 3;
const SERIES_DAYS = 30;

const REASONS: ReadonlySet<string> = new Set<ReasonCode>([
  'OK',
  'NOT_HOLDER',
  'HOLD_TOO_SHORT',
  'RESCUE_LIMIT',
  'NO_BUDGET',
  'POOL_EMPTY',
  'DAILY_CAP',
  'SELF_INFLICTED',
  'TOO_SMALL',
  'FUTILE',
  'UNCOVERED_MARKETS',
  'UNSEASONED',
  'SUSPENDED',
  'UNSUPPORTED_ACCOUNT_MODE',
  'ISOLATED_ONLY',
  'STALE_DATA',
  'NOT_LAUNCHED',
  'ALREADY_TOPPED_UP',
  'PAUSED',
]);

const asReason = (s: string | null | undefined): ReasonCode | null => (s && REASONS.has(s) ? (s as ReasonCode) : null);

const envelope = (env: ViewEnv, now: number): Envelope => ({ mode: env.cfg.mode, asOf: now });

/** Two-decimal USD from micro-units, so floats never leak rounding noise. */
const usd = (micro: number | null | undefined): number => Math.round(fromMicro(micro ?? 0) * 100) / 100;

/** Finite dollars rounded to cents; null for "no limit". Infinity must never reach JSON. */
const moneyOrNull = (v: number): number | null => (Number.isFinite(v) ? Math.round(v * 100) / 100 : null);

function stats(db: Store): MonitorStats | null {
  return db.kvJson<MonitorStats>('stats');
}

export function tierViews(env: ViewEnv): TierView[] {
  const s = stats(env.db);
  return env.cfg.rules.tiers.map((tier) => {
    const min = tierMinimums(env.db, tier);
    return {
      id: tier.id,
      name: tier.name,
      minSupplyPct: tier.minSupplyPct,
      minTokens: min.minTokens,
      minUsd: min.minUsd === null ? null : Math.round(min.minUsd * 100) / 100,
      rescuesPerPosition: tier.rescuesPerPosition,
      // A cap of 0 in the rules means "no cap", which the API spells null.
      weeklyCapUsd: tier.weeklyCapUsd > 0 ? tier.weeklyCapUsd : null,
      holders: s?.tierHolders?.[tier.id] ?? 0,
    };
  });
}

export function healthView(env: ViewEnv, now: number): HealthResponse {
  const { db } = env;
  const heartbeat = db.kvNum('keeper_heartbeat');
  return {
    ...envelope(env, now),
    ok: heartbeat !== null && now - heartbeat < HEARTBEAT_FRESH_MS,
    keeperHeartbeat: heartbeat,
    indexerBlock: db.kvNum('indexer_block'),
    weightPerMin: db.kvNum('weight_per_min'),
    paused: pauseInfo(db).paused,
  };
}

export function configView(env: ViewEnv, now: number): ConfigResponse {
  const { cfg } = env;
  const r = cfg.rules;
  return {
    ...envelope(env, now),
    tiers: tierViews(env),
    bagValueCapPct: r.bagValueCapPct,
    minHoldHours: r.minHoldHours,
    rampDays: r.rampDays,
    budgetWindowDays: r.budgetWindowDays,
    triggerBufferPct: r.triggerBufferPct,
    triggerRatio: r.triggerRatio,
    targetBufferPct: r.targetBufferPct,
    targetRatio: r.targetRatio,
    minTopUpUsd: r.minTopUpUsd,
    coveredCoins: [...r.coveredCoins],
    minCoveredNotionalShare: r.minCoveredNotionalShare,
    seasoningPolls: r.seasoningPolls,
    seasoningMinutes: r.seasoningMinutes,
    outflowLookbackHours: r.outflowLookbackHours,
    postRescueWatchHours: r.postRescueWatchHours,
    suspensionDays: r.suspensionDays,
    protectionShare: r.protectionShare,
    dailyPoolSpendCapPct: r.dailyPoolSpendCapPct,
    maxRescuePoolPct: r.maxRescuePoolPct,
    minRescueSharePct: r.minRescueSharePct,
    minRefundPaymentUsd: r.minRefundPaymentUsd,
    pausedExpiryDays: r.pausedExpiryDays,
    refundIsolated: r.refundIsolated,
    unifiedAccounts: cfg.unifiedAccounts,
    network: cfg.network,
    // The demo's payout wallet is not a real account, so it is not advertised as one.
    payoutAddress: cfg.mode === 'demo' ? null : cfg.payoutAddress,
    tokenAddress: cfg.tokenAddress,
  };
}

function dailySeries(db: Store, now: number, where: string, sign: 1 | -1): SeriesPoint[] {
  const today = startOfUtcDay(now);
  const first = today - (SERIES_DAYS - 1) * DAY;
  const rows = db.all<{ day: number; s: number }>(
    `SELECT (ts / ${DAY}) AS day, SUM(delta) AS s FROM bucket_ledger WHERE ts >= ? AND ${where} GROUP BY day`,
    first,
  );
  const byDay = new Map<number, number>();
  for (const r of rows) byDay.set(Math.floor(r.day) * DAY, r.s);
  const out: SeriesPoint[] = [];
  for (let ts = first; ts <= today; ts += DAY) out.push({ ts, usd: usd(Math.max(0, sign * (byDay.get(ts) ?? 0))) });
  return out;
}

const SPEND_WHERE =
  "(reason IN ('rescue', 'refund') OR (reason = 'adjust' AND (ref LIKE 'revert:%' OR ref LIKE 'fee:%' OR ref LIKE 'late:%')))";

export function poolView(env: ViewEnv, now: number): PoolResponse {
  const { db, cfg } = env;
  const dayStart = startOfUtcDay(now);
  const protection = poolBalance(db, 'protection');
  const refund = poolBalance(db, 'refund');
  const spentToday = poolSpentSince(db, 'protection', dayStart);

  const queue = db.get<{ owed: number; paid: number; waiting: number }>(
    `SELECT COALESCE(SUM(CASE WHEN status IN ('open', 'paused') THEN owed - paid ELSE 0 END), 0) AS owed,
            COALESCE(SUM(paid), 0) AS paid,
            COALESCE(SUM(CASE WHEN status IN ('open', 'paused') AND owed > paid THEN 1 ELSE 0 END), 0) AS waiting
     FROM refund_queue`,
  );
  const inflow = db.get<{ s: number }>("SELECT COALESCE(SUM(delta), 0) AS s FROM bucket_ledger WHERE reason = 'deposit'");
  const rescued = db.get<{ n: number; s: number; w: number }>(
    `SELECT COUNT(*) AS n, COALESCE(SUM(granted), 0) AS s, COUNT(DISTINCT address) AS w
     FROM rescues WHERE status IN ('sent', 'would-send')`,
  );
  const s = stats(db);
  const fees = db.kvJson<UnclaimedFees>('unclaimed_fees');
  const pause = pauseInfo(db);

  return {
    ...envelope(env, now),
    protection: {
      balanceUsd: usd(protection),
      spentTodayUsd: usd(spentToday),
      dailyRemainingUsd: usd(dailyRemainingMicro(protection, spentToday, cfg.rules.dailyPoolSpendCapPct)),
    },
    refund: {
      balanceUsd: usd(refund),
      owedUsd: usd(queue?.owed),
      paidUsd: usd(queue?.paid),
      waiting: queue?.waiting ?? 0,
    },
    totals: {
      inflowUsd: usd(inflow?.s),
      rescues: rescued?.n ?? 0,
      rescuedUsd: usd(rescued?.s),
      refundedUsd: usd(queue?.paid),
      walletsRescued: rescued?.w ?? 0,
      holdersCovered: s?.holdersCovered ?? 0,
      holdersWatched: s?.holdersWatched ?? 0,
    },
    unclaimedFees: fees ? { hype: fees.hype, usd: fees.usd === null ? null : Math.round(fees.usd * 100) / 100 } : null,
    inflowDaily: dailySeries(db, now, "reason = 'deposit'", 1),
    spendDaily: dailySeries(db, now, SPEND_WHERE, -1),
    paused: pause.paused,
    pauseReason: pause.reason,
  };
}

type RescueJoin = RescueRow & { hl_hash: string | null };

function rescueView(r: RescueJoin): RescueView {
  return {
    id: r.id,
    ts: r.ts,
    address: r.address,
    tier: r.tier,
    amountUsd: usd(r.granted),
    coin: r.coin,
    ratioBefore: r.ratio,
    bufferBeforePct: Math.round(r.buffer * 100 * 10_000) / 10_000,
    status: r.status === 'sent' ? 'sent' : r.status === 'would-send' ? 'would-send' : 'pending',
    txHash: r.hl_hash,
  };
}

const RESCUE_VISIBLE = "r.status IN ('sent', 'pending', 'would-send')";

export function rescuesView(env: ViewEnv, now: number, cursor: number | null, limit: number): RescuesResponse {
  const rows = env.db.all<RescueJoin>(
    `SELECT r.*, s.hl_hash AS hl_hash FROM rescues r LEFT JOIN sends s ON s.id = r.send_id
     WHERE ${RESCUE_VISIBLE} AND r.id < ? ORDER BY r.id DESC LIMIT ?`,
    cursor ?? Number.MAX_SAFE_INTEGER,
    limit + 1,
  );
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  return {
    ...envelope(env, now),
    items: page.map(rescueView),
    nextCursor: rows.length > limit && last ? last.id : null,
  };
}

function queueItems(rows: QueueRow[]): QueueItem[] {
  return rows.map((r) => ({ id: r.id, seq: r.seq, address: r.address, owedMicro: r.owed, paidMicro: r.paid, status: r.status }));
}

function queueEntryView(r: QueueRow, waiting: QueueItem[]): QueueEntryView {
  return {
    id: r.id,
    position: queuePosition(waiting, r.id),
    address: r.address,
    tier: r.tier,
    coin: r.coin,
    lossUsd: usd(r.loss),
    owedUsd: usd(r.owed),
    paidUsd: usd(r.paid),
    status: r.status,
    ts: r.ts,
  };
}

const WAITING_WHERE = "status IN ('open', 'paused') AND owed > paid";

export function queueView(env: ViewEnv, now: number, cursor: number | null, limit: number): QueueResponse {
  const { db } = env;
  const waitingRows = db.all<QueueRow>(`SELECT * FROM refund_queue WHERE ${WAITING_WHERE} ORDER BY seq`);
  const waiting = queueItems(waitingRows);
  const offset = Math.max(0, cursor ?? 0);

  // Waiting entries in line order first, then the most recently settled.
  const settledCount = db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM refund_queue WHERE NOT (${WAITING_WHERE})`)?.n ?? 0;
  let page: QueueRow[] = waitingRows.slice(offset, offset + limit);
  if (page.length < limit) {
    const settled = db.all<QueueRow>(
      `SELECT * FROM refund_queue WHERE NOT (${WAITING_WHERE}) ORDER BY id DESC LIMIT ? OFFSET ?`,
      limit - page.length,
      Math.max(0, offset - waitingRows.length),
    );
    page = [...page, ...settled];
  }
  const more = offset + page.length < waitingRows.length + settledCount;

  const sums = db.get<{ owed: number; paid: number; settled: number }>(
    `SELECT COALESCE(SUM(CASE WHEN ${WAITING_WHERE} THEN owed - paid ELSE 0 END), 0) AS owed,
            COALESCE(SUM(paid), 0) AS paid,
            COALESCE(SUM(CASE WHEN ${WAITING_WHERE} THEN 0 ELSE 1 END), 0) AS settled
     FROM refund_queue`,
  );
  const inflow7d = db.get<{ s: number }>(
    "SELECT COALESCE(SUM(delta), 0) AS s FROM bucket_ledger WHERE bucket = 'refund' AND reason = 'deposit' AND ts >= ?",
    now - 7 * DAY,
  );

  return {
    ...envelope(env, now),
    items: page.map((r) => queueEntryView(r, waiting)),
    summary: {
      waiting: waitingRows.length,
      owedUsd: usd(sums?.owed),
      paidUsd: usd(sums?.paid),
      settled: sums?.settled ?? 0,
      refundPoolUsd: usd(poolBalance(db, 'refund')),
      inflow7dUsd: usd(inflow7d?.s),
    },
    nextCursor: more ? offset + limit : null,
  };
}

/**
 * A wallet that stopped holding a tier is no longer read, and its last rows
 * stay behind: only wallets the keeper is watching now have current positions.
 */
const POSITIONS_WHERE = "w.class != 'C0' AND p.szi != 0";

/** Every open position of the wallets the keeper watches, largest first. All of it is public on Hyperliquid. */
export function positionsView(env: ViewEnv, now: number, limit: number): PositionsResponse {
  const { db, cfg } = env;
  const rows = db.all<PositionRow>(
    `SELECT p.* FROM positions p JOIN wallets w ON w.address = p.address
     WHERE ${POSITIONS_WHERE} ORDER BY p.position_value DESC, p.address, p.coin LIMIT ?`,
    limit,
  );
  const totals = db.get<{ n: number; wallets: number; long_value: number; short_value: number }>(
    `SELECT COUNT(*) AS n, COUNT(DISTINCT p.address) AS wallets,
            COALESCE(SUM(CASE WHEN p.szi > 0 THEN p.position_value ELSE 0 END), 0) AS long_value,
            COALESCE(SUM(CASE WHEN p.szi < 0 THEN p.position_value ELSE 0 END), 0) AS short_value
     FROM positions p JOIN wallets w ON w.address = p.address WHERE ${POSITIONS_WHERE}`,
  );

  const covered = new Set(cfg.rules.coveredCoins);
  const everyMarket = covered.has('*');
  const tiers = new Map<string, TierId | null>();
  const tierOf = (address: string): TierId | null => {
    let tier = tiers.get(address);
    if (tier === undefined) {
      tier = (walletCoverage(env, address, now).coverage.tier?.id ?? null) as TierId | null;
      tiers.set(address, tier);
    }
    return tier;
  };

  return {
    ...envelope(env, now),
    items: rows.map((p) => {
      const tier = tierOf(p.address);
      return {
        address: p.address,
        tier,
        coin: p.coin,
        side: p.szi > 0 ? ('long' as const) : ('short' as const),
        size: Math.abs(p.szi),
        valueUsd: usd(p.position_value),
        entryPx: p.entry_px,
        liqPx: p.liq_px,
        leverage: p.leverage,
        margin: p.lev_type,
        shielded: tier !== null && p.lev_type === 'cross' && (everyMarket || covered.has(p.coin)),
        openedAt: p.first_seen_ts,
        checkedAt: p.updated_ts,
      };
    }),
    summary: {
      positions: totals?.n ?? 0,
      wallets: totals?.wallets ?? 0,
      longUsd: usd(totals?.long_value),
      shortUsd: usd(totals?.short_value),
    },
  };
}

export function activityView(env: ViewEnv, now: number, limit: number): ActivityResponse {
  const rows = env.db.all<EventRow>('SELECT * FROM events ORDER BY ts DESC, id DESC LIMIT ?', limit);
  const items: ActivityView[] = rows.map((e) => ({
    id: e.id,
    ts: e.ts,
    type: e.type,
    address: e.address,
    amountUsd: e.amount === null ? null : usd(e.amount),
    coin: e.coin,
    note: e.note,
  }));
  return { ...envelope(env, now), items };
}

export function tokenView(env: ViewEnv, now: number): TokenResponse {
  const { db, cfg } = env;
  // Before launch there is no token, so nothing saved earlier is shown as its price.
  const card = cfg.mode === 'demo' || cfg.tokenAddress ? db.kvJson<TokenCard>(KV.tokenCard) : null;
  return {
    ...envelope(env, now),
    configured: cfg.tokenAddress !== null,
    address: cfg.tokenAddress,
    symbol: card?.symbol || 'PARRY',
    name: card?.name || 'Parry',
    priceUsd: card?.priceUsd ?? null,
    marketCapUsd: card?.marketCapUsd ?? null,
    volume24hUsd: card?.volume24hUsd ?? null,
    change24hPct: card?.change24hPct ?? null,
    holders: card?.holders ?? null,
    // Fee pips are hundredths of a basis point: 10000 pips is 1%.
    feePct: card?.totalFeePips ? card.totalFeePips / 10_000 : PLANNED_FEE_PCT,
    buyUrl: cfg.buyUrl,
    tiers: tierViews(env),
  };
}

export function walletView(env: ViewEnv, now: number, address: string): WalletResponse {
  const { db, cfg } = env;
  const rules = cfg.rules;
  const cov = walletCoverage(env, address, now);
  const wallet = db.get<WalletRow>('SELECT * FROM wallets WHERE address = ?', address);
  const supply = getSupply(db);
  const c = cov.coverage;
  const suspendedUntil = wallet?.suspended_until && wallet.suspended_until > now ? wallet.suspended_until : null;
  const mode = storedMode(wallet?.account_mode);

  let status: ShieldStatus;
  let reason: ReasonCode;
  if (supply === null && !cov.standIn) {
    // No holder index to judge by: the token is not out yet, or the index is still catching up.
    status = 'unknown';
    reason = cfg.tokenAddress ? 'STALE_DATA' : 'NOT_LAUNCHED';
  } else if (!c.tier && !c.balanceTier) {
    status = 'not-holder';
    reason = 'NOT_HOLDER';
  } else if (suspendedUntil !== null) {
    status = 'suspended';
    reason = 'SUSPENDED';
  } else if (mode !== null && !modeSupported(mode, cfg.unifiedAccounts)) {
    status = 'unsupported';
    reason = 'UNSUPPORTED_ACCOUNT_MODE';
  } else if (!c.tier) {
    status = 'warming-up';
    reason = 'HOLD_TOO_SHORT';
  } else {
    status = 'shielded';
    const polled = wallet?.last_poll_at != null ? asReason(wallet.reason_code) : null;
    reason = pauseInfo(db).paused ? 'PAUSED' : cov.remainingUsd <= 0 ? 'NO_BUDGET' : (polled ?? 'OK');
    if (reason === 'NOT_HOLDER' || reason === 'HOLD_TOO_SHORT' || reason === 'SUSPENDED') reason = 'OK';
  }

  const rescues = db
    .all<RescueJoin>(
      `SELECT r.*, s.hl_hash AS hl_hash FROM rescues r LEFT JOIN sends s ON s.id = r.send_id
       WHERE r.address = ? AND ${RESCUE_VISIBLE} ORDER BY r.id DESC LIMIT 20`,
      address,
    )
    .map(rescueView);

  const waiting = queueItems(db.all<QueueRow>(`SELECT * FROM refund_queue WHERE ${WAITING_WHERE} ORDER BY seq`));
  const queue = db
    .all<QueueRow>('SELECT * FROM refund_queue WHERE address = ? ORDER BY id DESC LIMIT 20', address)
    .map((r) => queueEntryView(r, waiting));

  const tokens = tokensToNumber(cov.balance);
  const sharePct = supply !== null && supply > 0n ? Number((cov.balance * 100_000_000n) / supply) / 1_000_000 : 0;
  const heldSince = c.heldSince ?? (c.startsAt !== null ? c.startsAt - rules.minHoldHours * HOUR : null);

  return {
    ...envelope(env, now),
    address,
    status,
    reason,
    bag: { tokens, sharePct, usd: cov.bagUsd === null ? null : Math.round(cov.bagUsd * 100) / 100 },
    balanceTier: (c.balanceTier?.id ?? null) as TierId | null,
    tier: (c.tier?.id ?? null) as TierId | null,
    heldSince,
    // With no hold time there is nothing to wait for, and with no ramp the budget is always whole.
    coverageStartsAt: rules.minHoldHours > 0 ? c.startsAt : null,
    rampPct: rules.rampDays > 0 ? Math.round(c.ramp * 10_000) / 100 : 100,
    // No dollar cap is an infinite budget in the maths and null on the wire.
    budget: {
      weeklyUsd: moneyOrNull(c.budgetUsd),
      usedUsd: usd(cov.usedMicro),
      remainingUsd: moneyOrNull(cov.remainingUsd),
    },
    rescueAllowance: {
      perPosition: c.tier ? c.rescuesPerPosition : (c.balanceTier?.rescuesPerPosition ?? 0),
      used: rescuesUsedNow(db, address),
    },
    suspendedUntil,
    account:
      wallet && wallet.last_poll_at !== null
        ? {
            ratio: wallet.ratio ?? 0,
            bufferPct: wallet.buffer === null ? null : Math.round(wallet.buffer * 100 * 10_000) / 10_000,
            crossPositions: wallet.cross_positions,
            isolatedPositions: wallet.isolated_positions,
            lastChecked: wallet.last_poll_at,
          }
        : null,
    rescues,
    queue,
  };
}
