import {
  BRAND,
  coinOf,
  dailyRemainingMicro,
  fromMicro,
  queuePosition,
  type ActivityResponse,
  type ActivityView,
  type CoinResponse,
  type ConfigResponse,
  type CoverStatus,
  type DailyResponse,
  type DayView,
  type Envelope,
  type FeeInView,
  type HealthResponse,
  type LaunchResponse,
  type LeaderRow,
  type LeadersResponse,
  type PaymentView,
  type PoolResponse,
  type PositionView,
  type PositionsResponse,
  type ProofResponse,
  type QueueEntryView,
  type QueueItem,
  type QueueResponse,
  type Reach,
  type ReasonCode,
  type RescueView,
  type RescuesResponse,
  type SeriesPoint,
  type TierId,
  type TierView,
  type TokenResponse,
  type WalletResponse,
} from '@app/shared';
import type { KeeperConfig } from '../config';
import { COIN_KV, readCoin } from '../coin';
import { LAUNCH_KV } from '../launch';
import { KV, getSupply, rescuesUsedNow, tierMinimums, walletCoverage, wholeTokens } from '../core/coverage';
import {
  pauseInfo,
  poolBalance,
  poolSpentSince,
  rescueHold,
  type EventRow,
  type PositionRow,
  type QueueRow,
  type RescueRow,
  type Store,
  type WalletRow,
} from '../db';
import type { UnclaimedFees } from '../jobs/housekeeping';
import type { MonitorStats } from '../jobs/monitor';
import { isCoveredSymbol } from '../jobs/rescue';
import type { TokenFacts } from '../ports';
import { DAY, HOUR, startOfUtcDay } from '../util';

/**
 * Everything the read API returns, built from the database alone. Nothing
 * here may call the venue or the chain: the keeper writes, the API reads.
 */

export interface ViewEnv {
  db: Store;
  cfg: KeeperConfig;
}

const HEARTBEAT_FRESH_MS = 30_000;
/** The trading fee the token's pool launches with, shown until the pool itself reports one. */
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
  'NO_ROOM',
  'UNCOVERED_MARKETS',
  'UNSEASONED',
  'SUSPENDED',
  'NO_ACCOUNT',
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

/** A fraction as a percentage with four decimals (0.012345 is 1.2345). */
const pct4 = (fraction: number): number => Math.round(fraction * 100 * 10_000) / 10_000;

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
  const pause = pauseInfo(db);
  return {
    ...envelope(env, now),
    ok: heartbeat !== null && now - heartbeat < HEARTBEAT_FRESH_MS,
    keeperHeartbeat: heartbeat,
    indexerSlot: db.kvNum('indexer_slot'),
    lastScanAt: db.kvNum('last_scan_at'),
    weightPerMin: db.kvNum('weight_per_min'),
    paused: pause.paused,
    pauseReason: pause.paused ? pause.reason : null,
    rescuesHeld: rescueHold(db).held,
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
    minRestoredBufferPct: r.minRestoredBufferPct,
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
    limits: {
      maxSendUsd: usd(cfg.limits.maxSendMicro),
      maxDestDailyUsd: usd(cfg.limits.maxDestDailyMicro),
      maxAllDailyUsd: Number.isFinite(cfg.limits.maxGlobalDailyMicro) ? usd(cfg.limits.maxGlobalDailyMicro) : null,
    },
    network: cfg.network,
    brokerId: cfg.brokerId,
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
  // Written by the fee collector once it reads the token's pool. Until then there is no figure, and none is made up.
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
    unclaimedFees:
      fees && typeof fees.sol === 'number' && Number.isFinite(fees.sol)
        ? { sol: fees.sol, usd: typeof fees.usd === 'number' ? Math.round(fees.usd * 100) / 100 : null }
        : null,
    inflowDaily: dailySeries(db, now, "reason = 'deposit'", 1),
    spendDaily: dailySeries(db, now, SPEND_WHERE, -1),
    paused: pause.paused,
    pauseReason: pause.reason,
  };
}

/** A rescue with the transfer that carried it: its Solana signature, and when the venue credited it. */
type RescueJoin = RescueRow & { sig: string | null; credited_at: number | null };

function rescueView(r: RescueJoin): RescueView {
  return {
    id: r.id,
    ts: r.ts,
    address: r.address,
    tier: r.tier,
    amountUsd: usd(r.granted),
    coin: r.coin,
    ratioBefore: r.ratio,
    bufferBeforePct: pct4(r.buffer),
    status: r.status === 'sent' ? 'sent' : r.status === 'would-send' ? 'would-send' : 'pending',
    txHash: r.sig,
    arrivedAt: r.credited_at,
  };
}

const RESCUE_VISIBLE = "r.status IN ('sent', 'pending', 'would-send')";
const RESCUE_JOIN = 'SELECT r.*, s.sig AS sig, s.credited_at AS credited_at FROM rescues r LEFT JOIN sends s ON s.id = r.send_id';

export function rescuesView(env: ViewEnv, now: number, cursor: number | null, limit: number): RescuesResponse {
  const rows = env.db.all<RescueJoin>(
    `${RESCUE_JOIN} WHERE ${RESCUE_VISIBLE} AND r.id < ? ORDER BY r.id DESC LIMIT ?`,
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

/* ---------------------------------- reach --------------------------------- */

/**
 * What the pool can do for each of one wallet's open positions as they stand,
 * by market. `tierActive` is "holds a tier whose cover has started and is not
 * suspended".
 *
 *   rescue  cross margin, in a covered market, and the cross account's
 *           leverage settings leave a top-up the room the rules ask for
 *   refund  a covered market, but isolated (where those are refunded) or with
 *           no such room
 *   none    everything else
 */
function reachBySymbol(env: ViewEnv, rows: PositionRow[], tierActive: boolean): Map<string, Reach> {
  const rules = env.cfg.rules;
  // The room a top-up could restore: what the cross positions require, less what they are liquidated
  // at, over their notional. With a market's rates not known it cannot be shown to be enough.
  let notional = 0;
  let room = 0;
  let known = true;
  for (const p of rows) {
    if (p.margin_mode !== 'cross') continue;
    notional += p.notional;
    if (p.imr === null || p.mmr === null) known = false;
    else room += p.notional * (p.imr - p.mmr);
  }
  const hasRoom = rules.minRestoredBufferPct <= 0 || (known && notional > 0 && room / notional >= rules.minRestoredBufferPct / 100);

  const out = new Map<string, Reach>();
  for (const p of rows) {
    let reach: Reach = 'none';
    if (tierActive && isCoveredSymbol(rules, p.symbol)) {
      if (p.margin_mode === 'cross') reach = hasRoom ? 'rescue' : 'refund';
      else if (rules.refundIsolated) reach = 'refund';
    }
    out.set(p.symbol, reach);
  }
  return out;
}

const BEST: Record<Reach, number> = { none: 0, refund: 1, rescue: 2 };

function positionView(p: PositionRow, tier: TierId | null, reach: Reach): PositionView {
  return {
    address: p.address,
    tier,
    coin: coinOf(p.symbol),
    side: p.qty > 0 ? 'long' : 'short',
    size: Math.abs(p.qty),
    valueUsd: usd(p.notional),
    entryPx: p.entry_px,
    markPx: p.mark_px,
    liqPx: p.liq_px,
    distancePct: p.liq_px !== null && p.mark_px > 0 ? pct4(Math.abs(p.mark_px - p.liq_px) / p.mark_px) : null,
    leverage: p.leverage,
    margin: p.margin_mode,
    reach,
    openedAt: p.first_seen_ts,
    checkedAt: p.updated_ts,
  };
}

/**
 * Every open position on the terminal as the last scan saw it, largest first:
 * holders and everyone else. All of it is public at the venue.
 */
export function positionsView(env: ViewEnv, now: number, limit: number): PositionsResponse {
  const { db } = env;
  const rows = db.all<PositionRow>('SELECT * FROM positions ORDER BY notional DESC, address, symbol LIMIT ?', limit);
  const totals = db.get<{ n: number; wallets: number; long_value: number; short_value: number }>(
    `SELECT COUNT(*) AS n, COUNT(DISTINCT address) AS wallets,
            COALESCE(SUM(CASE WHEN qty > 0 THEN notional ELSE 0 END), 0) AS long_value,
            COALESCE(SUM(CASE WHEN qty < 0 THEN notional ELSE 0 END), 0) AS short_value
     FROM positions`,
  );

  // Only a wallet the keeper knows as a holder can have a tier, so only those are worked out. Everyone else is `none`.
  const ours = db.all<PositionRow & { suspended_until: number | null }>(
    'SELECT p.*, w.suspended_until AS suspended_until FROM positions p JOIN wallets w ON w.address = p.address ORDER BY p.address',
  );
  const byWallet = new Map<string, (PositionRow & { suspended_until: number | null })[]>();
  for (const p of ours) {
    const list = byWallet.get(p.address);
    if (list) list.push(p);
    else byWallet.set(p.address, [p]);
  }
  const standing = new Map<string, { tier: TierId | null; reach: Map<string, Reach> }>();
  let covered = 0;
  for (const [address, list] of byWallet) {
    const tier = (walletCoverage(env, address, now).coverage.tier?.id ?? null) as TierId | null;
    const until = list[0]?.suspended_until ?? null;
    const reach = reachBySymbol(env, list, tier !== null && !(until !== null && until > now));
    for (const r of reach.values()) if (r !== 'none') covered++;
    standing.set(address, { tier, reach });
  }

  return {
    ...envelope(env, now),
    items: rows.map((p) => {
      const s = standing.get(p.address);
      return positionView(p, s?.tier ?? null, s?.reach.get(p.symbol) ?? 'none');
    }),
    summary: {
      positions: totals?.n ?? 0,
      wallets: totals?.wallets ?? 0,
      longUsd: usd(totals?.long_value),
      shortUsd: usd(totals?.short_value),
      covered,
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

/** Whether the keeper knows its token, and whether the launch page could hand it one. */
export function launchView({ db, cfg }: ViewEnv, now: number, fromSettings: boolean): LaunchResponse {
  const configured = cfg.tokenAddress !== null;
  const said = db.kvGet(LAUNCH_KV.listening);
  const demo = cfg.mode === 'demo';
  return {
    mode: cfg.mode,
    asOf: now,
    configured,
    tokenAddress: cfg.tokenAddress,
    curveAddress: cfg.curveAddress,
    source: fromSettings ? 'settings' : configured ? 'saved' : null,
    listening: !configured && !demo && said === 'yes',
    notListening: configured || (!demo && said === 'yes') ? null : demo ? 'The keeper is running the demo. Set KEEPER_MODE to dry-run or live first.' : (said ?? 'The keeper has not said it is ready. Is it running?'),
    refused: configured ? null : db.kvJson<{ curve: string; reason: string; at: number }>(LAUNCH_KV.refused),
  };
}

/** The coin's description and links as the keeper keeps them, and whether it would take new ones. */
export function coinView({ db, cfg }: ViewEnv, now: number): CoinResponse {
  const saved = readCoin(db);
  const said = db.kvGet(COIN_KV.listening);
  const demo = cfg.mode === 'demo';
  const canSave = !demo && said === 'yes';
  return {
    mode: cfg.mode,
    asOf: now,
    details: saved?.details ?? null,
    savedAt: saved?.at ?? null,
    canSave,
    cannotSave: canSave ? null : demo ? 'The keeper is running the demo. Set KEEPER_MODE to dry-run or live first.' : (said ?? 'The keeper has not said it is ready. Is it running?'),
    refused: db.kvJson<{ reason: string; at: number }>(COIN_KV.refused),
  };
}

export function tokenView(env: ViewEnv, now: number): TokenResponse {
  const { db, cfg } = env;
  // Before launch there is no token, so nothing saved earlier is shown as its price.
  const facts = cfg.mode === 'demo' || cfg.tokenAddress ? db.kvJson<TokenFacts>(KV.tokenFacts) : null;
  return {
    ...envelope(env, now),
    configured: cfg.tokenAddress !== null,
    address: cfg.tokenAddress,
    symbol: facts?.symbol || BRAND.ticker,
    name: facts?.name || BRAND.name,
    priceUsd: facts?.priceUsd ?? null,
    marketCapUsd: facts?.marketCapUsd ?? null,
    liquidityUsd: facts?.liquidityUsd ?? null,
    volume24hUsd: facts?.volume24hUsd ?? null,
    change24hPct: facts?.change24hPct ?? null,
    holders: facts?.holders ?? null,
    // 100 basis points is 1%. Until the pool says what it charges, the planned fee is shown.
    feePct: typeof facts?.feeBps === 'number' && facts.feeBps > 0 ? facts.feeBps / 100 : PLANNED_FEE_PCT,
    buyUrl: cfg.buyUrl,
    tiers: tierViews(env),
  };
}

export function walletView(env: ViewEnv, now: number, address: string): WalletResponse {
  const { db, cfg } = env;
  const rules = cfg.rules;
  const cov = walletCoverage(env, address, now);
  const wallet = db.get<WalletRow>('SELECT * FROM wallets WHERE address = ?', address);
  const positions = db.all<PositionRow>('SELECT * FROM positions WHERE address = ?', address);
  const supply = getSupply(db);
  const c = cov.coverage;
  const suspendedUntil = wallet?.suspended_until && wallet.suspended_until > now ? wallet.suspended_until : null;

  let status: CoverStatus;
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
  } else if (!c.tier) {
    status = 'warming-up';
    reason = 'HOLD_TOO_SHORT';
  } else {
    status = 'covered';
    const looked = wallet?.checked_at != null ? asReason(wallet.reason_code) : null;
    // This reason is about rescues, so a hold on rescues alone counts as paused here too.
    reason = pauseInfo(db).paused || rescueHold(db).held ? 'PAUSED' : cov.remainingUsd <= 0 ? 'NO_BUDGET' : (looked ?? 'OK');
    if (reason === 'NOT_HOLDER' || reason === 'HOLD_TOO_SHORT' || reason === 'SUSPENDED') reason = 'OK';
  }

  const rescues = db
    .all<RescueJoin>(`${RESCUE_JOIN} WHERE r.address = ? AND ${RESCUE_VISIBLE} ORDER BY r.id DESC LIMIT 20`, address)
    .map(rescueView);

  const waiting = queueItems(db.all<QueueRow>(`SELECT * FROM refund_queue WHERE ${WAITING_WHERE} ORDER BY seq`));
  const queue = db
    .all<QueueRow>('SELECT * FROM refund_queue WHERE address = ? ORDER BY id DESC LIMIT 20', address)
    .map((r) => queueEntryView(r, waiting));

  const tokens = wholeTokens(db, cov.balance) ?? 0;
  const sharePct = supply !== null && supply > 0n ? Number((cov.balance * 100_000_000n) / supply) / 1_000_000 : 0;
  const heldSince = c.heldSince ?? (c.startsAt !== null ? c.startsAt - rules.minHoldHours * HOUR : null);

  // What the pool can do for the account: the best it can do for any of its positions. With none
  // open, an active tier means a position opened at an ordinary leverage setting would be rescued.
  const tierActive = c.tier !== null && suspendedUntil === null;
  let reach: Reach = positions.length === 0 && tierActive ? 'rescue' : 'none';
  const reaches = reachBySymbol(env, positions, tierActive);
  for (const r of reaches.values()) if (BEST[r] > BEST[reach]) reach = r;

  const sent = db.get<{ n: number; s: number }>(
    "SELECT COUNT(*) AS n, COALESCE(SUM(granted), 0) AS s FROM rescues WHERE address = ? AND status IN ('sent', 'would-send')",
    address,
  );
  const refunds = db.get<{ paid: number; owed: number }>(
    `SELECT COALESCE(SUM(paid), 0) AS paid,
            COALESCE(SUM(CASE WHEN ${WAITING_WHERE} THEN owed - paid ELSE 0 END), 0) AS owed
     FROM refund_queue WHERE address = ?`,
    address,
  );

  // A wallet seen holding a position on the terminal has an account, whether or not the keeper has read it.
  const hasAccount = wallet?.has_account != null ? wallet.has_account === 1 : positions.length > 0 ? true : null;

  return {
    ...envelope(env, now),
    address,
    status,
    reason,
    hasAccount,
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
      wallet && wallet.checked_at !== null
        ? {
            ratio: wallet.ratio ?? 0,
            bufferPct: wallet.buffer === null ? null : pct4(wallet.buffer),
            restorablePct: wallet.restorable === null ? null : pct4(wallet.restorable),
            reach,
            crossPositions: wallet.cross_positions,
            isolatedPositions: wallet.isolated_positions,
            lastChecked: wallet.checked_at,
          }
        : null,
    rescues,
    queue,
    positions: [...positions]
      .sort((a, b) => b.notional - a.notional)
      .map((p) => positionView(p, (c.tier?.id ?? null) as TierId | null, reaches.get(p.symbol) ?? 'none')),
    totals: {
      rescues: sent?.n ?? 0,
      rescuedUsd: usd(sent?.s),
      refundedUsd: usd(refunds?.paid),
      owedUsd: usd(refunds?.owed),
    },
  };
}

/* ---------------------------------- proof --------------------------------- */

/** A Solana transaction signature: base58, 64 bytes. A ledger reference that is not one names no transaction. */
const SIGNATURE = /^[1-9A-HJ-NP-Za-km-z]{64,90}$/;

/** Payments that left the wallet or are on their way. One never signed, and one that expired, moved nothing and is not listed. */
const PAYMENT_VISIBLE = "s.status IN ('confirmed', 'submitted', 'unknown', 'dry')";
/** A payment that counts as made: landed on chain, or in a rehearsal the one that would have been sent. */
const PAYMENT_MADE = "status IN ('confirmed', 'dry')";

type PaymentRow = {
  id: number;
  kind: 'rescue' | 'refund';
  destination: string;
  amount: number;
  status: string;
  ts_created: number;
  ts_confirmed: number | null;
  sig: string | null;
  coin: string | null;
};

function paymentView(s: PaymentRow): PaymentView {
  return {
    id: s.id,
    ts: s.ts_confirmed ?? s.ts_created,
    kind: s.kind,
    address: s.destination,
    amountUsd: usd(s.amount),
    coin: s.coin,
    status: s.status === 'confirmed' ? 'sent' : s.status === 'dry' ? 'rehearsal' : 'pending',
    txHash: s.status === 'dry' ? null : s.sig,
  };
}

const FEES_IN_SHOWN = 20;

/**
 * The money, end to end. Fees in are the deposits the treasury booked, each under the transaction
 * that brought it; payments out are the keeper's own transfers, each with its signature. Nothing
 * here is a figure of its own: every total is a sum over those rows.
 */
export function proofView(env: ViewEnv, now: number, cursor: number | null, limit: number): ProofResponse {
  const { db, cfg } = env;
  const rows = db.all<PaymentRow>(
    `SELECT s.id, s.kind, s.destination, s.amount, s.status, s.ts_created, s.ts_confirmed, s.sig,
            CASE s.kind WHEN 'rescue' THEN r.coin ELSE q.coin END AS coin
     FROM sends s
     LEFT JOIN rescues r ON s.kind = 'rescue' AND r.id = s.ref_id
     LEFT JOIN refund_queue q ON s.kind = 'refund' AND q.id = s.ref_id
     WHERE ${PAYMENT_VISIBLE} AND s.id < ? ORDER BY s.id DESC LIMIT ?`,
    cursor ?? Number.MAX_SAFE_INTEGER,
    limit + 1,
  );
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];

  const inflow = db.get<{ s: number }>("SELECT COALESCE(SUM(delta), 0) AS s FROM bucket_ledger WHERE reason = 'deposit'");
  const made = db.get<{ n: number; rescued: number; refunded: number }>(
    `SELECT COUNT(*) AS n,
            COALESCE(SUM(CASE WHEN kind = 'rescue' THEN amount ELSE 0 END), 0) AS rescued,
            COALESCE(SUM(CASE WHEN kind = 'refund' THEN amount ELSE 0 END), 0) AS refunded
     FROM sends WHERE ${PAYMENT_MADE}`,
  );
  const line = db.get<{ owed: number; waiting: number }>(
    `SELECT COALESCE(SUM(owed - paid), 0) AS owed, COUNT(*) AS waiting FROM refund_queue WHERE ${WAITING_WHERE}`,
  );
  // A deposit is split over the two pools: two ledger rows under one reference.
  const arrivals = db.all<{ ref: string; ts: number; s: number }>(
    `SELECT ref, MIN(ts) AS ts, SUM(delta) AS s FROM bucket_ledger WHERE reason = 'deposit'
     GROUP BY ref ORDER BY ts DESC, ref LIMIT ?`,
    FEES_IN_SHOWN,
  );
  const feesIn: FeeInView[] = arrivals.map((a) => ({ ts: a.ts, amountUsd: usd(a.s), txHash: SIGNATURE.test(a.ref) ? a.ref : null }));

  return {
    ...envelope(env, now),
    totals: {
      feesInUsd: usd(inflow?.s),
      rescuedUsd: usd(made?.rescued),
      refundedUsd: usd(made?.refunded),
      owedUsd: usd(line?.owed),
      waiting: line?.waiting ?? 0,
      poolUsd: usd(poolBalance(db, 'protection') + poolBalance(db, 'refund')),
      payments: made?.n ?? 0,
    },
    payoutAddress: cfg.mode === 'demo' ? null : cfg.payoutAddress,
    payments: page.map(paymentView),
    nextCursor: rows.length > limit && last ? last.id : null,
    feesIn,
  };
}

/** One figure per UTC day, as a map from the day's start to it. */
function byDay(db: Store, sql: string, since: number): Map<number, { n: number; s: number }> {
  const out = new Map<number, { n: number; s: number }>();
  for (const r of db.all<{ day: number; n: number; s: number | null }>(sql, since)) {
    out.set(Math.floor(r.day) * DAY, { n: r.n, s: r.s ?? 0 });
  }
  return out;
}

/** The pool's work, one row per UTC day, newest first. A day on which nothing happened is a row of zeros. */
export function dailyView(env: ViewEnv, now: number, days: number): DailyResponse {
  const { db } = env;
  const today = startOfUtcDay(now);
  const first = today - (days - 1) * DAY;

  const fees = byDay(db, `SELECT (ts / ${DAY}) AS day, COUNT(DISTINCT ref) AS n, SUM(delta) AS s FROM bucket_ledger WHERE ts >= ? AND reason = 'deposit' GROUP BY day`, first);
  // A top-up the keeper judged it should not send is not a try: only the ones it set out to send are.
  const tried = byDay(db, `SELECT (ts / ${DAY}) AS day, COUNT(*) AS n, 0 AS s FROM rescues WHERE ts >= ? AND status IN ('sent', 'pending', 'would-send', 'failed') GROUP BY day`, first);
  const sent = byDay(db, `SELECT (ts / ${DAY}) AS day, COUNT(*) AS n, SUM(granted) AS s FROM rescues WHERE ts >= ? AND status IN ('sent', 'would-send') GROUP BY day`, first);
  const liquidated = byDay(db, `SELECT (ts / ${DAY}) AS day, COUNT(*) AS n, 0 AS s FROM liquidations WHERE ts >= ? AND queue_id IS NOT NULL GROUP BY day`, first);
  const refunded = byDay(
    db,
    `SELECT (COALESCE(ts_confirmed, ts_created) / ${DAY}) AS day, COUNT(*) AS n, SUM(amount) AS s FROM sends
     WHERE COALESCE(ts_confirmed, ts_created) >= ? AND kind = 'refund' AND ${PAYMENT_MADE} GROUP BY day`,
    first,
  );

  const out: DayView[] = [];
  for (let ts = today; ts >= first; ts -= DAY) {
    out.push({
      ts,
      feesInUsd: usd(Math.max(0, fees.get(ts)?.s ?? 0)),
      rescuesTried: tried.get(ts)?.n ?? 0,
      rescuesSent: sent.get(ts)?.n ?? 0,
      rescuedUsd: usd(sent.get(ts)?.s),
      liquidations: liquidated.get(ts)?.n ?? 0,
      refundsPaid: refunded.get(ts)?.n ?? 0,
      refundedUsd: usd(refunded.get(ts)?.s),
    });
  }
  return { ...envelope(env, now), days: out };
}

const BOARD_ROWS = 10;

/**
 * The boards: the largest rescues, and the wallets the pool has done most for. `days` is the window,
 * null for everything since the start. All of it is already public, payment by payment, on the chain.
 */
export function leadersView(env: ViewEnv, now: number, days: number | null): LeadersResponse {
  const { db } = env;
  const since = days === null ? null : now - days * DAY;
  const from = since ?? 0;

  const biggest = db.all<RescueJoin>(
    `${RESCUE_JOIN} WHERE r.status IN ('sent', 'would-send') AND r.ts >= ? ORDER BY r.granted DESC, r.id DESC LIMIT ?`,
    from,
    BOARD_ROWS,
  );
  const rescued = db.all<{ address: string; n: number; s: number }>(
    `SELECT address, COUNT(*) AS n, SUM(granted) AS s FROM rescues
     WHERE status IN ('sent', 'would-send') AND ts >= ? GROUP BY address ORDER BY s DESC, address LIMIT ?`,
    from,
    BOARD_ROWS,
  );
  const refunded = db.all<{ address: string; n: number; s: number }>(
    `SELECT destination AS address, COUNT(*) AS n, SUM(amount) AS s FROM sends
     WHERE kind = 'refund' AND ${PAYMENT_MADE} AND COALESCE(ts_confirmed, ts_created) >= ?
     GROUP BY destination ORDER BY s DESC, destination LIMIT ?`,
    from,
    BOARD_ROWS,
  );

  const tiers = new Map<string, TierId | null>();
  const tierOf = (address: string): TierId | null => {
    let t = tiers.get(address);
    if (t === undefined) {
      t = (walletCoverage(env, address, now).coverage.tier?.id ?? null) as TierId | null;
      tiers.set(address, t);
    }
    return t;
  };
  const board = (rows: { address: string; n: number; s: number }[]): LeaderRow[] =>
    rows.map((r) => ({ address: r.address, tier: tierOf(r.address), amountUsd: usd(r.s), count: r.n }));

  return {
    ...envelope(env, now),
    since,
    biggestRescues: biggest.map(rescueView),
    mostRescued: board(rescued),
    mostRefunded: board(refunded),
  };
}
