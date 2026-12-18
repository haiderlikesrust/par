import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  ActivityResponse,
  ConfigResponse,
  DailyResponse,
  HealthResponse,
  LeadersResponse,
  PoolResponse,
  PositionsResponse,
  ProofResponse,
  QueueResponse,
  RescuesResponse,
  TokenResponse,
  WalletResponse,
} from '@app/shared';
import { BRAND, toMicro, type Reach } from '@app/shared';
import type { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { VENUE_WEIGHT } from '../src/adapters/weight-limiter';
import { createApp } from '../src/api/app';
import { HintWriter, openReadOnly, type Store, type WalletRow } from '../src/db';
import { KV } from '../src/core/coverage';
import { SCAN_EVERY_MS, VENUE_CACHE_MS } from '../src/jobs/monitor';
import { PAYOUT, addHolder, addr, cross, evmAddr, flush, fund, makeWorld, openAccount, setBalance, type World } from './helpers';
import { makeDemoWorld, type DemoWorld } from './helpers-demo';

/* The shared response types, restated as strict schemas: an extra or a missing field fails. */
const tier = z.enum(['bronze', 'silver', 'gold']);
const reason = z.enum([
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
const envelope = { mode: z.enum(['demo', 'dry-run', 'live']), asOf: z.number().int() };
const num = z.number().refine(Number.isFinite, 'finite');
const tierView = z.strictObject({
  id: tier,
  name: z.string(),
  minSupplyPct: num,
  minTokens: num.nullable(),
  minUsd: num.nullable(),
  rescuesPerPosition: z.number().int().nullable(),
  weeklyCapUsd: num.nullable(),
  holders: z.number().int(),
});
/** A Solana address, and a Solana transaction signature, as the API hands them out: base58, case kept. */
const ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const SIGNATURE = /^[1-9A-HJ-NP-Za-km-z]{64,90}$/;
const rescueView = z.strictObject({
  id: z.number().int(),
  ts: z.number().int(),
  address: z.string().regex(ADDRESS),
  tier: tier.nullable(),
  amountUsd: num,
  coin: z.string().nullable(),
  ratioBefore: num,
  bufferBeforePct: num,
  status: z.enum(['sent', 'pending', 'would-send']),
  txHash: z.string().nullable(),
  arrivedAt: z.number().int().nullable(),
});
const reach = z.enum(['rescue', 'refund', 'none']);
const queueEntry = z.strictObject({
  id: z.number().int(),
  position: z.number().int().nullable(),
  address: z.string().regex(ADDRESS),
  tier: tier.nullable(),
  coin: z.string().nullable(),
  lossUsd: num,
  owedUsd: num,
  paidUsd: num,
  status: z.enum(['open', 'paused', 'paid', 'expired', 'void']),
  ts: z.number().int(),
});
const series = z.array(z.strictObject({ ts: z.number().int(), usd: num }));
const positionItem = z.strictObject({
  address: z.string(),
  tier: tier.nullable(),
  coin: z.string(),
  side: z.enum(['long', 'short']),
  size: num,
  valueUsd: num,
  entryPx: num.nullable(),
  markPx: num.nullable(),
  liqPx: num.nullable(),
  distancePct: num.nullable(),
  leverage: num.nullable(),
  margin: z.enum(['cross', 'isolated']),
  reach,
  openedAt: z.number().int(),
  checkedAt: z.number().int(),
});
const leaderRow = z.strictObject({ address: z.string().regex(ADDRESS), tier: tier.nullable(), amountUsd: num, count: z.number().int() });

const schemas = {
  health: z.strictObject({
    ...envelope,
    ok: z.boolean(),
    keeperHeartbeat: z.number().nullable(),
    indexerSlot: z.number().nullable(),
    lastScanAt: z.number().nullable(),
    weightPerMin: z.number().nullable(),
    paused: z.boolean(),
    pauseReason: z.string().nullable(),
    rescuesHeld: z.boolean(),
  }),
  config: z.strictObject({
    ...envelope,
    tiers: z.array(tierView),
    bagValueCapPct: num,
    minHoldHours: num,
    rampDays: num,
    budgetWindowDays: num,
    triggerBufferPct: num,
    triggerRatio: num,
    targetBufferPct: num,
    targetRatio: num,
    minRestoredBufferPct: num,
    minTopUpUsd: num,
    coveredCoins: z.array(z.string()),
    minCoveredNotionalShare: num,
    seasoningPolls: num,
    seasoningMinutes: num,
    outflowLookbackHours: num,
    postRescueWatchHours: num,
    suspensionDays: num,
    protectionShare: num,
    dailyPoolSpendCapPct: num,
    maxRescuePoolPct: num,
    minRescueSharePct: num,
    minRefundPaymentUsd: num,
    pausedExpiryDays: num,
    refundIsolated: z.boolean(),
    limits: z.strictObject({ maxSendUsd: num, maxDestDailyUsd: num, maxAllDailyUsd: num.nullable() }),
    network: z.enum(['mainnet', 'testnet']),
    brokerId: z.string(),
    payoutAddress: z.string().nullable(),
    tokenAddress: z.string().nullable(),
  }),
  pool: z.strictObject({
    ...envelope,
    protection: z.strictObject({ balanceUsd: num, spentTodayUsd: num, dailyRemainingUsd: num }),
    refund: z.strictObject({ balanceUsd: num, owedUsd: num, paidUsd: num, waiting: z.number().int() }),
    totals: z.strictObject({
      inflowUsd: num,
      rescues: z.number().int(),
      rescuedUsd: num,
      refundedUsd: num,
      walletsRescued: z.number().int(),
      holdersCovered: z.number().int(),
      holdersWatched: z.number().int(),
    }),
    unclaimedFees: z.strictObject({ sol: num, usd: num.nullable() }).nullable(),
    inflowDaily: series,
    spendDaily: series,
    paused: z.boolean(),
    pauseReason: z.string().nullable(),
  }),
  wallet: z.strictObject({
    ...envelope,
    address: z.string(),
    status: z.enum(['covered', 'warming-up', 'not-holder', 'suspended', 'unknown']),
    reason,
    hasAccount: z.boolean().nullable(),
    bag: z.strictObject({ tokens: num, sharePct: num, usd: num.nullable() }),
    balanceTier: tier.nullable(),
    tier: tier.nullable(),
    heldSince: z.number().nullable(),
    coverageStartsAt: z.number().nullable(),
    rampPct: num,
    budget: z.strictObject({ weeklyUsd: num.nullable(), usedUsd: num, remainingUsd: num.nullable() }),
    rescueAllowance: z.strictObject({ perPosition: z.number().int().nullable(), used: z.number().int() }),
    suspendedUntil: z.number().nullable(),
    account: z
      .strictObject({
        ratio: num,
        bufferPct: num.nullable(),
        restorablePct: num.nullable(),
        reach,
        crossPositions: z.number().int(),
        isolatedPositions: z.number().int(),
        lastChecked: z.number().nullable(),
      })
      .nullable(),
    rescues: z.array(rescueView),
    queue: z.array(queueEntry),
    positions: z.array(positionItem),
    totals: z.strictObject({ rescues: z.number().int(), rescuedUsd: num, refundedUsd: num, owedUsd: num }),
  }),
  rescues: z.strictObject({ ...envelope, items: z.array(rescueView), nextCursor: z.number().int().nullable() }),
  queue: z.strictObject({
    ...envelope,
    items: z.array(queueEntry),
    summary: z.strictObject({
      waiting: z.number().int(),
      owedUsd: num,
      paidUsd: num,
      settled: z.number().int(),
      refundPoolUsd: num,
      inflow7dUsd: num,
    }),
    nextCursor: z.number().int().nullable(),
  }),
  activity: z.strictObject({
    ...envelope,
    items: z.array(
      z.strictObject({
        id: z.number().int(),
        ts: z.number().int(),
        type: z.enum(['rescue', 'refund', 'liquidation', 'deposit', 'pause', 'resume']),
        address: z.string().nullable(),
        amountUsd: num.nullable(),
        coin: z.string().nullable(),
        note: z.string().nullable(),
      }),
    ),
  }),
  positions: z.strictObject({
    ...envelope,
    items: z.array(positionItem),
    summary: z.strictObject({ positions: z.number().int(), wallets: z.number().int(), longUsd: num, shortUsd: num, covered: z.number().int() }),
  }),
  proof: z.strictObject({
    ...envelope,
    totals: z.strictObject({
      feesInUsd: num,
      rescuedUsd: num,
      refundedUsd: num,
      owedUsd: num,
      waiting: z.number().int(),
      poolUsd: num,
      payments: z.number().int(),
    }),
    payoutAddress: z.string().nullable(),
    payments: z.array(
      z.strictObject({
        id: z.number().int(),
        ts: z.number().int(),
        kind: z.enum(['rescue', 'refund']),
        address: z.string().regex(ADDRESS),
        amountUsd: num,
        coin: z.string().nullable(),
        status: z.enum(['sent', 'pending', 'rehearsal']),
        txHash: z.string().nullable(),
      }),
    ),
    nextCursor: z.number().int().nullable(),
    feesIn: z.array(z.strictObject({ ts: z.number().int(), amountUsd: num, txHash: z.string().nullable() })),
  }),
  daily: z.strictObject({
    ...envelope,
    days: z.array(
      z.strictObject({
        ts: z.number().int(),
        feesInUsd: num,
        rescuesTried: z.number().int(),
        rescuesSent: z.number().int(),
        rescuedUsd: num,
        liquidations: z.number().int(),
        refundsPaid: z.number().int(),
        refundedUsd: num,
      }),
    ),
  }),
  leaders: z.strictObject({
    ...envelope,
    since: z.number().int().nullable(),
    biggestRescues: z.array(rescueView),
    mostRescued: z.array(leaderRow),
    mostRefunded: z.array(leaderRow),
  }),
  token: z.strictObject({
    ...envelope,
    configured: z.boolean(),
    address: z.string().nullable(),
    symbol: z.string(),
    name: z.string(),
    priceUsd: num.nullable(),
    marketCapUsd: num.nullable(),
    liquidityUsd: num.nullable(),
    volume24hUsd: num.nullable(),
    change24hPct: num.nullable(),
    holders: z.number().nullable(),
    feePct: num,
    buyUrl: z.string().nullable(),
    tiers: z.array(tierView),
  }),
};

/* Compile-time proof that each schema describes exactly the shared type, in both directions. */
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const typed: [
  Same<z.infer<typeof schemas.health>, HealthResponse>,
  Same<z.infer<typeof schemas.config>, ConfigResponse>,
  Same<z.infer<typeof schemas.pool>, PoolResponse>,
  Same<z.infer<typeof schemas.wallet>, WalletResponse>,
  Same<z.infer<typeof schemas.rescues>, RescuesResponse>,
  Same<z.infer<typeof schemas.queue>, QueueResponse>,
  Same<z.infer<typeof schemas.activity>, ActivityResponse>,
  Same<z.infer<typeof schemas.token>, TokenResponse>,
  Same<z.infer<typeof schemas.positions>, PositionsResponse>,
  Same<z.infer<typeof schemas.proof>, ProofResponse>,
  Same<z.infer<typeof schemas.daily>, DailyResponse>,
  Same<z.infer<typeof schemas.leaders>, LeadersResponse>,
] = [true, true, true, true, true, true, true, true, true, true, true, true];
void typed;

describe('read API in demo mode', () => {
  let w: DemoWorld;
  let app: Hono;
  let dir: string;
  let readOnly: Store;
  let hints: HintWriter;
  const hinted: string[] = [];

  const get = async <T>(path: string, schema: z.ZodType<T>, headers: Record<string, string> = {}): Promise<T> => {
    const res = await app.request(path, { headers });
    expect(res.status, path).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/application\/json/);
    const body: unknown = await res.json();
    const parsed = schema.safeParse(body);
    if (!parsed.success) throw new Error(`${path}: ${z.prettifyError(parsed.error)}`);
    // Every answer says which mode produced it, so demo numbers are never taken for real ones.
    expect((body as { mode?: unknown }).mode, path).toBe('demo');
    return parsed.data;
  };
  const holderWith = (sql: string): string => {
    const row = w.db.get<{ address: string }>(sql);
    if (!row) throw new Error(`no demo wallet for: ${sql}`);
    return row.address;
  };

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'parry-api-'));
    const path = join(dir, 'demo.sqlite');
    w = await makeDemoWorld({ dbPath: path });
    w.jobs.housekeeping.acquireLease();
    // The API gets its own read-only handle on the same file, as the separate process does.
    const ro = openReadOnly(path, 'demo');
    if (!ro) throw new Error('database missing');
    readOnly = ro;
    hints = new HintWriter(path);
    app = createApp({
      cfg: w.cfg,
      db: () => readOnly,
      hint: (address, ts) => {
        hinted.push(address);
        hints.write(address, ts);
      },
      clock: w.clock,
    });
  });

  afterAll(() => {
    readOnly.close();
    hints.close();
    w.db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('the API handle cannot write', () => {
    expect(() => readOnly.run("INSERT INTO meta_kv (key, value) VALUES ('x', 'y')")).toThrow(/readonly|read-only|query_only/i);
    expect(() => readOnly.run('DELETE FROM events')).toThrow();
  });

  it('GET /v1/health', async () => {
    const h = await get('/v1/health', schemas.health);
    expect(h).toMatchObject({ mode: 'demo', ok: true, paused: false, indexerSlot: null });
    expect(h.asOf).toBe(w.clock.now());
    expect(h.keeperHeartbeat).toBe(w.clock.now());
    // When the keeper last read every position on the terminal, and what its reads cost in the
    // last minute: that scan, and one read of each account cover applies to.
    expect(h.lastScanAt).toBe(w.jobs.monitor.lastScan());
    expect(h.lastScanAt).toBe(w.clock.now());
    const covered = w.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM wallets WHERE watched = 1')?.n ?? 0;
    expect(covered).toBeGreaterThan(40);
    expect(h.weightPerMin).toBe(VENUE_WEIGHT.scan + VENUE_WEIGHT.account * covered);
  });

  it('GET /v1/config', async () => {
    const c = await get('/v1/config', schemas.config);
    expect(c.tiers.map((t) => t.id)).toEqual(['bronze', 'silver', 'gold']);
    // No dollar caps by default: null, and tiers differ by rescues per position.
    expect(c.tiers.map((t) => t.weeklyCapUsd)).toEqual([null, null, null]);
    expect(c.tiers.map((t) => t.rescuesPerPosition)).toEqual(w.ctx.rules.tiers.map((t) => t.rescuesPerPosition));
    expect(c.tiers.map((t) => t.minTokens)).toEqual([500_000, 2_500_000, 20_000_000]);
    expect(c.tiers.every((t) => t.minUsd !== null && t.minUsd > 0 && t.holders > 0)).toBe(true);
    expect(c.tiers.reduce((n, t) => n + t.holders, 0)).toBe(59);
    expect(c).toMatchObject({
      minHoldHours: w.ctx.rules.minHoldHours,
      rampDays: w.ctx.rules.rampDays,
      targetBufferPct: w.ctx.rules.targetBufferPct,
      maxRescuePoolPct: w.ctx.rules.maxRescuePoolPct,
      minRescueSharePct: w.ctx.rules.minRescueSharePct,
      suspensionDays: w.ctx.rules.suspensionDays,
      pausedExpiryDays: w.ctx.rules.pausedExpiryDays,
      // Above the leverage setting where a top-up can no longer restore this much, a position is refund only.
      minRestoredBufferPct: w.ctx.rules.minRestoredBufferPct,
      // The payout wallet's own caps, so the site can say what one payment and one wallet's day are held to.
      limits: {
        maxSendUsd: w.ctx.cfg.limits.maxSendMicro / 1e6,
        maxDestDailyUsd: w.ctx.cfg.limits.maxDestDailyMicro / 1e6,
        maxAllDailyUsd: Number.isFinite(w.ctx.cfg.limits.maxGlobalDailyMicro) ? w.ctx.cfg.limits.maxGlobalDailyMicro / 1e6 : null,
      },
      network: 'mainnet',
      // Cover applies to accounts opened under this id and to no others.
      brokerId: 'demo',
      payoutAddress: null,
      tokenAddress: null,
    });
  });

  it('GET /v1/pool', async () => {
    const p = await get('/v1/pool', schemas.pool);
    expect(p.inflowDaily).toHaveLength(30);
    expect(p.spendDaily).toHaveLength(30);
    expect(p.inflowDaily.at(-1)?.ts).toBe(Math.floor(w.clock.now() / 86_400_000) * 86_400_000);
    expect(p.inflowDaily.reduce((s, d) => s + d.usd, 0)).toBeCloseTo(p.totals.inflowUsd, 0);
    expect(p.protection.balanceUsd + p.refund.balanceUsd).toBeCloseTo(p.totals.inflowUsd - p.totals.rescuedUsd - p.totals.refundedUsd, 1);
    expect(p.totals.rescues).toBeGreaterThanOrEqual(30);
    expect(p.totals.holdersCovered).toBe(59);
    expect(p.totals.holdersWatched).toBeGreaterThan(40);
    expect(p.refund.waiting).toBeGreaterThanOrEqual(2);
    expect(p.unclaimedFees?.sol).toBeGreaterThan(0);
    expect(p.unclaimedFees?.usd).toBeGreaterThan(0);
    expect(p).toMatchObject({ paused: false, pauseReason: null });
    // Growing inflow: the last ten days brought in more than the first ten.
    const sum = (xs: { usd: number }[]) => xs.reduce((s, d) => s + d.usd, 0);
    expect(sum(p.inflowDaily.slice(-10))).toBeGreaterThan(sum(p.inflowDaily.slice(0, 10)));
  });

  it('GET /v1/token', async () => {
    const t = await get('/v1/token', schemas.token);
    expect(t).toMatchObject({ configured: false, address: null, symbol: BRAND.ticker, name: BRAND.name, feePct: 0.3, buyUrl: null });
    expect(t.priceUsd).toBeGreaterThan(0);
    expect(t.tiers).toHaveLength(3);
    expect(t.tiers.map((x) => x.rescuesPerPosition)).toEqual(w.ctx.rules.tiers.map((x) => x.rescuesPerPosition));
  });

  it('GET /v1/rescues, newest first, with a cursor', async () => {
    const first = await get('/v1/rescues?limit=10', schemas.rescues);
    expect(first.items).toHaveLength(10);
    const ids = first.items.map((r) => r.id);
    expect([...ids].sort((a, b) => b - a)).toEqual(ids);
    expect(first.items.every((r) => r.status === 'sent' && r.amountUsd > 0 && SIGNATURE.test(r.txHash ?? ''))).toBe(true);
    expect(first.nextCursor).toBe(ids.at(-1));
    // Each reached the holder's account at the exchange some seconds after it left the payout wallet.
    for (const r of first.items) {
      expect(r.arrivedAt).toBeGreaterThan(r.ts);
      expect(r.arrivedAt).toBeLessThan(r.ts + 60_000);
    }

    const seen = new Set(ids);
    let cursor = first.nextCursor;
    let pages = 0;
    while (cursor !== null && pages++ < 20) {
      const page = await get(`/v1/rescues?limit=10&cursor=${cursor}`, schemas.rescues);
      for (const r of page.items) {
        expect(seen.has(r.id)).toBe(false);
        seen.add(r.id);
      }
      cursor = page.nextCursor;
    }
    expect(seen.size).toBe(w.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM rescues WHERE status = 'sent'")?.n);
  });

  it('GET /v1/queue: those waiting first, in line order, then the settled', async () => {
    const q = await get('/v1/queue?limit=200', schemas.queue);
    expect(q.items.length).toBeGreaterThanOrEqual(12);
    // In line: open entries and skipped (paused) ones, which keep their turn.
    const waiting = q.items.filter((i) => i.status === 'open' || i.status === 'paused');
    expect(waiting.length).toBe(q.summary.waiting);
    expect(q.items.slice(0, waiting.length)).toEqual(waiting);
    // Only open entries are numbered, so number 1 is always next to be paid.
    const numbered = waiting.filter((i) => i.status === 'open');
    expect(numbered.map((i) => i.position)).toEqual(numbered.map((_, i) => i + 1));
    expect(waiting.filter((i) => i.status === 'paused').every((i) => i.position === null)).toBe(true);
    expect(q.items.slice(waiting.length).every((i) => i.position === null && i.status === 'paid')).toBe(true);
    expect(q.items.every((i) => i.paidUsd <= i.owedUsd)).toBe(true);
    expect(waiting.some((i) => i.status === 'paused')).toBe(true);
    expect(q.summary.settled).toBe(q.items.length - waiting.length);
    expect(q.nextCursor).toBeNull();

    // Paging walks the same list.
    const a = await get('/v1/queue?limit=5', schemas.queue);
    const b = await get(`/v1/queue?limit=5&cursor=${a.nextCursor}`, schemas.queue);
    expect([...a.items, ...b.items]).toEqual(q.items.slice(0, 10));
  });

  it('GET /v1/activity', async () => {
    const a = await get('/v1/activity?limit=40', schemas.activity);
    expect(a.items).toHaveLength(40);
    const ts = a.items.map((e) => e.ts);
    expect([...ts].sort((x, y) => y - x)).toEqual(ts);
    const all = await get('/v1/activity?limit=200', schemas.activity);
    expect(new Set(all.items.map((e) => e.type))).toEqual(new Set(['deposit', 'rescue', 'refund', 'liquidation']));
  });

  it('GET /v1/positions: every open position on the terminal, largest first, with what the pool can do for each', async () => {
    const all = await get('/v1/positions?limit=200', schemas.positions);
    // The venue's own list: every position of every account on the terminal, holder or not, and nothing else.
    const atVenue = w.venue.owners().flatMap((owner) =>
      w.venue
        .positionsOfOwner(owner)
        .filter((p) => p.qty !== 0)
        .map((p) => `${owner} ${p.symbol}`),
    );
    expect(atVenue.length).toBeGreaterThan(0);
    expect(all.items.map((p) => `${p.address} PERP_${p.coin}_USDC`).sort()).toEqual([...atVenue].sort());
    expect(all.summary.positions).toBe(atVenue.length);
    expect(all.summary.wallets).toBe(new Set(all.items.map((p) => p.address)).size);
    const values = all.items.map((p) => p.valueUsd);
    expect(values).toEqual([...values].sort((a, b) => b - a));
    expect(Math.abs(all.summary.longUsd + all.summary.shortUsd - values.reduce((s, v) => s + v, 0))).toBeLessThan(1);
    expect(new Set(all.items.map((p) => p.side))).toEqual(new Set(['long', 'short']));

    const rules = w.ctx.rules;
    for (const p of all.items) {
      const which = `${p.address} ${p.coin}`;
      expect(p.size).toBeGreaterThan(0);
      expect(p.markPx, which).toBe(w.venue.mark(`PERP_${p.coin}_USDC`));
      // How far the mark is from the exchange's own liquidation price, in percent of the mark.
      if (p.liqPx === null || p.markPx === null) expect(p.distancePct, which).toBeNull();
      else expect(p.distancePct, which).toBeCloseTo((Math.abs(p.markPx - p.liqPx) / p.markPx) * 100, 3);

      // What the pool can do for it. Nothing without a tier, while cover is suspended, or in a market
      // that is not covered. A top-up where the margin is cross and the account's leverage settings
      // leave one the room the rules ask for; a refund only where they do not, or the margin is isolated.
      const wallet = w.db.get<WalletRow>('SELECT * FROM wallets WHERE address = ?', p.address);
      if (!wallet) expect(p.tier, which).toBeNull();
      const suspended = (wallet?.suspended_until ?? 0) > w.clock.now();
      let expected: Reach = 'none';
      if (p.tier !== null && !suspended && rules.coveredCoins.includes(p.coin)) {
        if (p.margin === 'isolated') expected = 'refund';
        else expected = (wallet?.restorable ?? 0) >= rules.minRestoredBufferPct / 100 ? 'rescue' : 'refund';
      }
      expect(p.reach, which).toBe(expected);
    }
    expect(all.summary.covered).toBe(all.items.filter((p) => p.reach !== 'none').length);
    expect(new Set(all.items.map((p) => p.reach))).toEqual(new Set(['rescue', 'refund', 'none']));
    // Refund only for both reasons: isolated margin, and a leverage setting with no room for a top-up.
    expect(all.items.some((p) => p.reach === 'refund' && p.margin === 'isolated')).toBe(true);
    expect(all.items.some((p) => p.reach === 'refund' && p.margin === 'cross' && p.leverage === 100)).toBe(true);
    // A holder's position in a market that is not covered is listed like any other, with nothing the pool can do.
    expect(all.items.some((p) => p.tier !== null && p.reach === 'none' && !rules.coveredCoins.includes(p.coin))).toBe(true);
    // Everyone else on the terminal is listed too, and the largest positions are theirs.
    const others = all.items.filter((p) => p.tier === null);
    expect(others.length).toBeGreaterThan(20);
    expect(others.every((p) => p.reach === 'none')).toBe(true);
    expect(all.items.slice(0, 3).every((p) => p.tier === null)).toBe(true);

    // The limit shortens the list, not the totals.
    const top = await get('/v1/positions?limit=3', schemas.positions);
    expect(top.items).toEqual(all.items.slice(0, 3));
    expect(top.summary).toEqual(all.summary);
  });

  it('GET /v1/wallet/:address for a covered holder', async () => {
    const address = holderWith("SELECT address FROM wallets WHERE watched = 1 AND reason_code = 'OK' AND cross_positions > 0 ORDER BY address LIMIT 1");
    const v = await get(`/v1/wallet/${address}`, schemas.wallet);
    expect(v).toMatchObject({ address, status: 'covered', hasAccount: true, coverageStartsAt: null, rampPct: 100, suspendedUntil: null });
    expect(v.tier).not.toBeNull();
    expect(v.bag.tokens).toBeGreaterThan(0);
    expect(v.bag.usd).toBeGreaterThan(0);
    expect(v.heldSince).toBeLessThan(w.clock.now());
    // No dollar budget by default: null means no limit, never Infinity.
    expect(v.budget.weeklyUsd).toBeNull();
    expect(v.budget.remainingUsd).toBeNull();
    expect(v.account).toMatchObject({ lastChecked: w.clock.now(), reach: 'rescue' });
    expect(v.account?.crossPositions).toBeGreaterThan(0);
    expect(v.account?.ratio).toBeGreaterThan(0);
    expect(v.account?.ratio).toBeLessThan(0.9);
    // Clear of the trigger, and at leverage settings where a top-up could restore the room the rules ask for.
    expect(v.account?.bufferPct).toBeGreaterThan(w.ctx.rules.triggerBufferPct);
    expect(v.account?.restorablePct).toBeGreaterThanOrEqual(w.ctx.rules.minRestoredBufferPct);
    // A hold on rescues alone: the holder is told the shield is paused, while the keeper as a whole is not.
    // (Set straight in the store, so this sample world's activity feed gains no event. Answers are kept
    // for a few seconds per address, query included, so each look below asks under a query of its own.)
    expect(v.reason).not.toBe('PAUSED');
    w.db.kvSet('rescue_hold_reason', 'rescues on hold for a test');
    try {
      expect((await get(`/v1/wallet/${address}?look=held`, schemas.wallet)).reason).toBe('PAUSED');
      expect(await get('/v1/pool?look=held', schemas.pool)).toMatchObject({ paused: false, pauseReason: null });
    } finally {
      w.db.kvDel('rescue_hold_reason');
    }
    expect((await get(`/v1/wallet/${address}?look=after`, schemas.wallet)).reason).toBe(v.reason);
    // Addresses are case-sensitive: the same letters in another case are another wallet, or no wallet at all.
    expect(address.toLowerCase()).not.toBe(address);
    const lower = await app.request(`/v1/wallet/${address.toLowerCase()}`);
    if (lower.status === 200) expect(await lower.json()).toMatchObject({ status: 'not-holder', tier: null, rescues: [] });
    else expect(lower.status).toBe(400);
  });

  it('GET /v1/wallet/:address lists the wallet\'s own positions and what the pool has done for it', async () => {
    const all = await get('/v1/positions?limit=200&look=own', schemas.positions);
    const address = holderWith("SELECT address FROM rescues WHERE status = 'sent' AND address IN (SELECT address FROM positions) ORDER BY address LIMIT 1");
    const v = await get(`/v1/wallet/${address}?look=own`, schemas.wallet);
    // The same rows the radar shows for this wallet, largest first.
    expect(v.positions.length).toBeGreaterThan(0);
    expect(v.positions).toEqual(all.items.filter((p) => p.address === address));
    const sent = w.db.get<{ n: number; s: number }>("SELECT COUNT(*) AS n, SUM(granted) AS s FROM rescues WHERE address = ? AND status = 'sent'", address);
    expect(v.totals.rescues).toBe(sent?.n);
    expect(v.totals.rescuedUsd).toBeCloseTo((sent?.s ?? 0) / 1e6, 2);

    // A wallet in the refund line: what it has been paid and what it is still owed, over all its entries.
    const queued = holderWith("SELECT address FROM refund_queue WHERE status = 'open' AND paid > 0 ORDER BY address LIMIT 1");
    const q = await get(`/v1/wallet/${queued}?look=own`, schemas.wallet);
    const sums = w.db.get<{ paid: number; owed: number }>(
      "SELECT SUM(paid) AS paid, SUM(CASE WHEN status IN ('open', 'paused') THEN owed - paid ELSE 0 END) AS owed FROM refund_queue WHERE address = ?",
      queued,
    );
    expect(q.totals.refundedUsd).toBeCloseTo((sums?.paid ?? 0) / 1e6, 2);
    expect(q.totals.owedUsd).toBeCloseTo((sums?.owed ?? 0) / 1e6, 2);
    expect(q.totals.owedUsd).toBeGreaterThan(0);

    // A stranger has neither.
    const nobody = await get(`/v1/wallet/${addr(987_001)}`, schemas.wallet);
    expect(nobody).toMatchObject({ positions: [], totals: { rescues: 0, rescuedUsd: 0, refundedUsd: 0, owedUsd: 0 } });
  });

  it('GET /v1/proof: every payment out with its transaction, and totals that are the sum of them', async () => {
    const first = await get('/v1/proof?limit=25', schemas.proof);
    expect(first.payments).toHaveLength(25);
    const ids = first.payments.map((p) => p.id);
    expect([...ids].sort((a, b) => b - a)).toEqual(ids);
    expect(new Set(first.payments.map((p) => p.kind))).toEqual(new Set(['rescue', 'refund']));

    // Walk the whole list: nothing twice, and the sums are the totals.
    const seen = new Map(first.payments.map((p) => [p.id, p]));
    let cursor = first.nextCursor;
    let pages = 0;
    while (cursor !== null && pages++ < 50) {
      const page = await get(`/v1/proof?limit=25&cursor=${cursor}`, schemas.proof);
      for (const p of page.payments) {
        expect(seen.has(p.id)).toBe(false);
        seen.set(p.id, p);
      }
      cursor = page.nextCursor;
    }
    const all = [...seen.values()];
    // In the sample world every payment landed, so each names a transaction.
    expect(all.every((p) => p.status === 'sent' && p.amountUsd > 0 && SIGNATURE.test(p.txHash ?? ''))).toBe(true);
    const sum = (kind: 'rescue' | 'refund') => all.filter((p) => p.kind === kind).reduce((s, p) => s + p.amountUsd, 0);
    expect(first.totals.payments).toBe(all.length);
    expect(sum('rescue')).toBeCloseTo(first.totals.rescuedUsd, 1);
    expect(sum('refund')).toBeCloseTo(first.totals.refundedUsd, 1);

    // The same books the pool page keeps: in, less out, is what the pools hold.
    const pool = await get('/v1/pool?look=proof', schemas.pool);
    expect(first.totals.feesInUsd).toBe(pool.totals.inflowUsd);
    expect(first.totals.rescuedUsd).toBeCloseTo(pool.totals.rescuedUsd, 1);
    expect(first.totals.refundedUsd).toBeCloseTo(pool.totals.refundedUsd, 1);
    expect(first.totals.poolUsd).toBeCloseTo(pool.protection.balanceUsd + pool.refund.balanceUsd, 1);
    expect(first.totals.poolUsd).toBeCloseTo(first.totals.feesInUsd - first.totals.rescuedUsd - first.totals.refundedUsd, 1);
    expect(first.totals.owedUsd).toBe(pool.refund.owedUsd);
    expect(first.totals.waiting).toBe(pool.refund.waiting);

    // Fee arrivals, newest first. The demo's payout wallet is not a real account, so it is not named.
    expect(first.feesIn.length).toBeGreaterThan(0);
    expect(first.feesIn.length).toBeLessThanOrEqual(20);
    const when = first.feesIn.map((f) => f.ts);
    expect([...when].sort((a, b) => b - a)).toEqual(when);
    expect(first.feesIn.every((f) => f.amountUsd > 0)).toBe(true);
    expect(first.payoutAddress).toBeNull();
  });

  it('GET /v1/proof leaves out a payment that never left, and marks one still on its way', async () => {
    const before = await get('/v1/proof?limit=1&look=before', schemas.proof);
    const top = w.db.get<{ id: number }>('SELECT MAX(id) AS id FROM sends')?.id ?? 0;
    const [a, b, c] = [addr(987_002), addr(987_003), addr(987_004)];
    const now = w.clock.now();
    w.db.run("INSERT INTO sends (id, kind, ref_id, destination, amount, status, ts_created) VALUES (?, 'refund', 0, ?, 5000000, 'intent', ?)", top + 1, a, now);
    w.db.run("INSERT INTO sends (id, kind, ref_id, destination, amount, status, ts_created) VALUES (?, 'refund', 0, ?, 6000000, 'rejected', ?)", top + 2, b, now);
    w.db.run("INSERT INTO sends (id, kind, ref_id, destination, amount, status, ts_created, sig) VALUES (?, 'refund', 0, ?, 7000000, 'submitted', ?, ?)", top + 3, c, now, 'S'.repeat(88));
    try {
      const after = await get('/v1/proof?limit=3&look=after', schemas.proof);
      expect(after.payments[0]).toMatchObject({ id: top + 3, address: c, amountUsd: 7, status: 'pending', kind: 'refund' });
      expect(after.payments.some((p) => p.address === a || p.address === b)).toBe(false);
      // Nothing is counted as paid until it has landed.
      expect(after.totals).toEqual(before.totals);
    } finally {
      w.db.run('DELETE FROM sends WHERE id > ?', top);
    }
  });

  it('GET /v1/daily: one row a day, newest first, adding up to the totals', async () => {
    const d = await get('/v1/daily', schemas.daily);
    expect(d.days).toHaveLength(30);
    const today = Math.floor(w.clock.now() / 86_400_000) * 86_400_000;
    expect(d.days.map((x) => x.ts)).toEqual(Array.from({ length: 30 }, (_, i) => today - i * 86_400_000));
    for (const x of d.days) {
      expect(x.rescuesSent).toBeLessThanOrEqual(x.rescuesTried);
      expect(x.rescuedUsd > 0).toBe(x.rescuesSent > 0);
      expect(x.refundedUsd > 0).toBe(x.refundsPaid > 0);
    }
    // The sample world is thirty days old, so the days add up to everything there is.
    const pool = await get('/v1/pool?look=daily', schemas.pool);
    const total = (f: (x: (typeof d.days)[number]) => number) => d.days.reduce((s, x) => s + f(x), 0);
    expect(total((x) => x.feesInUsd)).toBeCloseTo(pool.inflowDaily.reduce((s, p) => s + p.usd, 0), 0);
    expect(total((x) => x.rescuesSent)).toBe(pool.totals.rescues);
    expect(total((x) => x.rescuedUsd)).toBeCloseTo(pool.totals.rescuedUsd, 0);
    expect(total((x) => x.refundedUsd)).toBeCloseTo(pool.totals.refundedUsd, 0);
    expect(total((x) => x.liquidations)).toBe(w.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM liquidations WHERE queue_id IS NOT NULL')?.n);
    expect(total((x) => x.liquidations)).toBeGreaterThan(0);

    const week = await get('/v1/daily?days=7', schemas.daily);
    expect(week.days).toEqual(d.days.slice(0, 7));
    for (const bad of ['0', '91', '1.5', 'x']) {
      const res = await app.request(`/v1/daily?days=${bad}`);
      expect(res.status, bad).toBe(400);
    }
  });

  it('GET /v1/leaders: the largest rescues and the wallets the pool did most for, since the start or in a window', async () => {
    const l = await get('/v1/leaders', schemas.leaders);
    expect(l.since).toBeNull();
    expect(l.biggestRescues).toHaveLength(10);
    const sizes = l.biggestRescues.map((r) => r.amountUsd);
    expect(sizes).toEqual([...sizes].sort((a, b) => b - a));
    expect(sizes[0]).toBeCloseTo((w.db.get<{ m: number }>("SELECT MAX(granted) AS m FROM rescues WHERE status = 'sent'")?.m ?? 0) / 1e6, 2);

    for (const board of [l.mostRescued, l.mostRefunded]) {
      expect(board.length).toBeGreaterThan(0);
      expect(board.length).toBeLessThanOrEqual(10);
      const sums = board.map((r) => r.amountUsd);
      expect(sums).toEqual([...sums].sort((a, b) => b - a));
      expect(new Set(board.map((r) => r.address)).size).toBe(board.length);
      expect(board.every((r) => r.count > 0 && r.amountUsd > 0)).toBe(true);
    }
    // A wallet's place is the sum of its rescues, so the top of that board is at least the largest single one.
    expect(l.mostRescued[0]?.amountUsd).toBeGreaterThanOrEqual(sizes[0] ?? 0);
    const top = l.mostRescued[0];
    const own = w.db.get<{ n: number; s: number }>("SELECT COUNT(*) AS n, SUM(granted) AS s FROM rescues WHERE address = ? AND status = 'sent'", top?.address ?? '');
    expect(top?.count).toBe(own?.n);
    expect(top?.amountUsd).toBeCloseTo((own?.s ?? 0) / 1e6, 2);
    const paid = w.db.get<{ s: number }>('SELECT SUM(paid) AS s FROM refund_queue WHERE address = ?', l.mostRefunded[0]?.address ?? '');
    expect(l.mostRefunded[0]?.amountUsd).toBeCloseTo((paid?.s ?? 0) / 1e6, 2);

    // A window only ever holds less.
    const week = await get('/v1/leaders?days=7', schemas.leaders);
    expect(week.since).toBe(w.clock.now() - 7 * 86_400_000);
    expect(week.biggestRescues.every((r) => r.ts >= (week.since ?? 0))).toBe(true);
    expect(week.biggestRescues[0]?.amountUsd ?? 0).toBeLessThanOrEqual(sizes[0] ?? 0);
    expect(week.mostRescued[0]?.amountUsd ?? 0).toBeLessThanOrEqual(l.mostRescued[0]?.amountUsd ?? 0);
    expect((await app.request('/v1/leaders?days=366')).status).toBe(400);
  });

  it('GET /v1/wallet/:address shows rescues used against the tier allowance', async () => {
    const rows = w.db.all<{ address: string }>("SELECT DISTINCT address FROM rescues WHERE status = 'sent'");
    let limited = 0;
    let atLimit = 0;
    for (const { address } of rows) {
      const v = await get(`/v1/wallet/${address}`, schemas.wallet);
      if (v.tier === null) continue;
      expect(v.rescues.length).toBeGreaterThan(0);
      const allowed = w.ctx.rules.tiers.find((t) => t.id === v.tier)?.rescuesPerPosition ?? null;
      expect(v.rescueAllowance.perPosition).toBe(allowed);
      if (allowed !== null) {
        limited++;
        expect(v.rescueAllowance.used).toBeLessThanOrEqual(allowed);
        if (v.rescueAllowance.used === allowed && v.status === 'covered') {
          atLimit++;
          expect(v.reason).toBe('RESCUE_LIMIT');
        }
      }
    }
    expect(limited).toBeGreaterThan(5);
    expect(atLimit).toBeGreaterThan(0);
  });

  it('GET /v1/wallet/:address for the suspended, the refund only and the queued', async () => {
    const suspended = await get(`/v1/wallet/${holderWith('SELECT address FROM wallets WHERE suspended_until IS NOT NULL')}`, schemas.wallet);
    expect(suspended).toMatchObject({ status: 'suspended', reason: 'SUSPENDED', hasAccount: true, account: { reach: 'none' } });
    expect(suspended.suspendedUntil).toBeGreaterThan(w.clock.now());

    // At 100x a position has 0.4% of room in all (1% required, liquidated at 0.6%), less than a
    // top-up must be able to restore. The holder is covered all the same: by a refund, not a rescue.
    const hundred = holderWith("SELECT p.address FROM positions p JOIN wallets w ON w.address = p.address WHERE p.leverage = 100 AND w.watched = 1");
    const refundOnly = await get(`/v1/wallet/${hundred}`, schemas.wallet);
    expect(refundOnly).toMatchObject({
      status: 'covered',
      reason: 'NO_ROOM',
      hasAccount: true,
      suspendedUntil: null,
      account: { reach: 'refund', crossPositions: 1, isolatedPositions: 0, restorablePct: 0.4 },
      rescues: [],
    });
    expect(refundOnly.tier).not.toBeNull();
    expect(refundOnly.account?.restorablePct).toBeLessThan(w.ctx.rules.minRestoredBufferPct);

    // Isolated margin only: a top-up lands in the cross account and cannot reach it. Refund only too.
    const isolated = await get(`/v1/wallet/${holderWith("SELECT address FROM wallets WHERE watched = 1 AND reason_code = 'ISOLATED_ONLY' ORDER BY address LIMIT 1")}`, schemas.wallet);
    expect(isolated).toMatchObject({ status: 'covered', reason: 'ISOLATED_ONLY', hasAccount: true, account: { reach: 'refund', crossPositions: 0, bufferPct: null, restorablePct: null } });
    expect(isolated.account?.isolatedPositions).toBeGreaterThan(0);

    // Most of the cross account in a market that is not covered: the holder is told that is why.
    const elsewhere = await get(`/v1/wallet/${holderWith("SELECT address FROM wallets WHERE watched = 1 AND reason_code = 'UNCOVERED_MARKETS'")}`, schemas.wallet);
    expect(elsewhere).toMatchObject({ status: 'covered', reason: 'UNCOVERED_MARKETS', hasAccount: true });
    expect(elsewhere.account?.crossPositions).toBeGreaterThan(1);

    const queued = await get(`/v1/wallet/${holderWith("SELECT address FROM refund_queue WHERE status = 'open' ORDER BY seq LIMIT 1")}`, schemas.wallet);
    expect(queued.queue.length).toBeGreaterThan(0);
    expect(queued.queue[0]?.position).not.toBeNull();

    // The wallet that sold its bag: its queue entry is paused and it is no longer a holder.
    const sold = await get(`/v1/wallet/${holderWith("SELECT address FROM refund_queue WHERE status = 'paused'")}`, schemas.wallet);
    expect(sold).toMatchObject({ status: 'not-holder', reason: 'NOT_HOLDER', tier: null });
    expect(sold.queue[0]?.status).toBe('paused');
  });

  it('GET /v1/wallet/:address for a stranger is an answer, not an error, and reaches nothing upstream', async () => {
    const upstream = (): number[] => [w.venue.reads.length, w.settlement.broadcasts.length, w.signer.requests.length];
    const before = upstream();
    const v = await get(`/v1/wallet/${addr(0xdead_beef)}`, schemas.wallet);
    expect(v).toMatchObject({
      status: 'not-holder',
      reason: 'NOT_HOLDER',
      hasAccount: null,
      bag: { tokens: 0, sharePct: 0, usd: 0 },
      balanceTier: null,
      tier: null,
      heldSince: null,
      account: null,
      rescues: [],
      queue: [],
      rescueAllowance: { perPosition: 0, used: 0 },
      budget: { weeklyUsd: 0, usedUsd: 0, remainingUsd: 0 },
    });
    // A trader on the terminal who holds no token. Its positions are public, so it is known to
    // have an account; nothing else is known of it, and nothing is kept about it.
    const trader = holderWith('SELECT address FROM positions WHERE address NOT IN (SELECT address FROM wallets) ORDER BY address LIMIT 1');
    expect(await get(`/v1/wallet/${trader}`, schemas.wallet)).toMatchObject({
      status: 'not-holder',
      reason: 'NOT_HOLDER',
      hasAccount: true,
      tier: null,
      account: null,
      rescues: [],
      queue: [],
    });
    expect(upstream()).toEqual(before);
    expect(w.db.get('SELECT 1 AS x FROM wallets WHERE address = ?', addr(0xdead_beef))).toBeUndefined();
    expect(w.db.get('SELECT 1 AS x FROM wallets WHERE address = ?', trader)).toBeUndefined();
  });

  it('rejects malformed input with JSON errors', async () => {
    const oldForm = `/v1/wallet/${evmAddr(0xabc)}`;
    const tooLong = `/v1/wallet/${addr(0xabc)}1`;
    for (const path of ['/v1/wallet/0x123', oldForm, tooLong, '/v1/wallet/not-an-address', '/v1/rescues?limit=0', '/v1/rescues?limit=abc', '/v1/queue?cursor=-1']) {
      const res = await app.request(path);
      expect(res.status, path).toBe(400);
      expect(await res.json()).toMatchObject({ error: { code: expect.any(String), message: expect.any(String) } });
    }
    const missing = await app.request('/v1/nope');
    expect(missing.status).toBe(404);
    expect(await missing.json()).toMatchObject({ error: { code: 'not_found' } });
    // A huge limit is clamped rather than refused.
    expect((await get('/v1/activity?limit=100000', schemas.activity)).items.length).toBeLessThanOrEqual(200);
  });

  it('answers CORS only for allowed origins', async () => {
    const ok = await app.request('/v1/health', { headers: { Origin: 'http://localhost:3000' } });
    expect(ok.headers.get('access-control-allow-origin')).toBe('http://localhost:3000');
    const evil = await app.request('/v1/health', { headers: { Origin: 'https://evil.example' } });
    expect(evil.headers.get('access-control-allow-origin')).toBeNull();
    const preflight = await app.request('/v1/hint', {
      method: 'OPTIONS',
      headers: { Origin: 'http://localhost:3000', 'Access-Control-Request-Method': 'POST' },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-methods')).toMatch(/POST/);
  });

  it('caches a response briefly, then recomputes', async () => {
    const before = await get('/v1/pool', schemas.pool);
    w.settlement.credit(w.cfg.payoutAddress ?? '', toMicro(500));
    await w.jobs.treasury.runOnce();
    expect((await get('/v1/pool', schemas.pool)).totals.inflowUsd).toBe(before.totals.inflowUsd);
    w.clock.advance(6_000);
    const after = await get('/v1/pool', schemas.pool);
    expect(after.totals.inflowUsd).toBeCloseTo(before.totals.inflowUsd + 500, 2);
    expect(after.asOf).toBe(w.clock.now());
  });

  it('POST /v1/hint brings a covered holder\'s next read forward, ignores everyone else, and is rate-limited per caller', async () => {
    const post = (address: unknown, ip = '10.0.0.1') =>
      app.request('/v1/hint', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-forwarded-for': ip },
        body: JSON.stringify({ address }),
      });
    const watched = holderWith("SELECT address FROM wallets WHERE watched = 1 AND reason_code = 'OK' AND cross_positions > 0 ORDER BY address LIMIT 1");

    // A read puts the account's next read some way off. Then the holder opens their page.
    await w.jobs.monitor.readAccount(watched);
    const readAt = w.clock.now();
    const scheduled = w.jobs.monitor.nextReadAt(watched) ?? 0;
    expect(scheduled).toBeGreaterThan(readAt + VENUE_CACHE_MS);
    const res = await post(watched);
    expect(res.status).toBe(204);
    expect(await res.text()).toBe('');
    expect(hinted).toEqual([watched]);
    expect(w.jobs.monitor.consumeHints()).toBe(1);
    // Read again as soon as a read can tell anything new: the venue serves the answer it just gave for a few seconds.
    expect(w.jobs.monitor.nextReadAt(watched)).toBe(readAt + VENUE_CACHE_MS);
    expect(w.db.all("SELECT key FROM meta_kv WHERE key LIKE 'hint:%'")).toHaveLength(0);
    // And it is: once that time has come, the keeper's next beat reads the account.
    w.clock.advance(VENUE_CACHE_MS);
    const reads = w.venue.reads.length;
    expect(w.jobs.monitor.tick()).toBeGreaterThanOrEqual(1);
    await flush();
    expect(w.venue.reads.slice(reads)).toContainEqual({ method: 'account', owner: watched, lane: 'state' });
    expect(w.db.get<WalletRow>('SELECT * FROM wallets WHERE address = ?', watched)?.read_at).toBe(w.clock.now());

    // A stranger gets the same answer and leaves no trace. So does a trader on the terminal who
    // holds no token, and a holder whose cover is suspended: the keeper reads none of their accounts.
    expect((await post(addr(0xabc))).status).toBe(204);
    expect((await post(holderWith('SELECT address FROM positions WHERE address NOT IN (SELECT address FROM wallets) ORDER BY address LIMIT 1'))).status).toBe(204);
    expect((await post(holderWith('SELECT address FROM wallets WHERE suspended_until IS NOT NULL'))).status).toBe(204);
    expect(hinted).toHaveLength(1);
    expect(w.db.all("SELECT key FROM meta_kv WHERE key LIKE 'hint:%'")).toHaveLength(0);
    expect((await post('nonsense')).status).toBe(400);
    expect((await app.request('/v1/hint', { method: 'POST', body: 'not json', headers: { 'x-forwarded-for': '10.0.0.1' } })).status).toBe(400);

    // Ten a minute per caller.
    let limited = 0;
    for (let i = 0; i < 12; i++) if ((await post(watched, '10.0.0.2')).status === 429) limited++;
    expect(limited).toBe(2);
    expect((await post(watched, '10.0.0.3')).status).toBe(204);
    w.clock.advance(61_000);
    expect((await post(watched, '10.0.0.2')).status).toBe(204);
    await flush();
  });

  it('answers 503 until the keeper has created the database', async () => {
    const early = createApp({ cfg: w.cfg, db: () => null, hint: () => undefined });
    const res = await early.request('/v1/health');
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ error: { code: 'unavailable' } });
  });

  it('never serialises a non-finite number', async () => {
    for (const path of ['/v1/health', '/v1/config', '/v1/pool', '/v1/token', '/v1/rescues', '/v1/queue', '/v1/activity', '/v1/positions?limit=200']) {
      const text = await (await app.request(path)).text();
      expect(text, path).not.toMatch(/Infinity|NaN/);
    }
    for (const { address } of w.db.all<{ address: string }>('SELECT address FROM wallets')) {
      const text = await (await app.request(`/v1/wallet/${address}`)).text();
      expect(text).not.toMatch(/Infinity|NaN/);
      expect(schemas.wallet.safeParse(JSON.parse(text)).success, address).toBe(true);
    }
  });
});

describe('read API before the token launches', () => {
  // Live mode with everything in place except TOKEN_ADDRESS: no holder index, no supply, no price.
  const prelaunch = () => {
    const w = makeWorld({ cfg: { mode: 'live', tokenAddress: null, buyUrl: null }, noChain: true });
    w.db.kvDel(KV.supply);
    w.db.kvDel(KV.avgPrice);
    w.jobs.housekeeping.acquireLease();
    const app = createApp({ cfg: w.cfg, db: () => w.db, hint: () => undefined, clock: w.clock });
    const get = async <T>(path: string, schema: z.ZodType<T>): Promise<T> => {
      const res = await app.request(path);
      expect(res.status, path).toBe(200);
      const parsed = schema.safeParse(await res.json());
      if (!parsed.success) throw new Error(`${path}: ${z.prettifyError(parsed.error)}`);
      return parsed.data;
    };
    return { w, get };
  };

  it('is up, in live mode, with no sample figures anywhere', async () => {
    const { w, get } = prelaunch();
    expect(await get('/v1/health', schemas.health)).toMatchObject({ mode: 'live', ok: true, paused: false, indexerSlot: null, lastScanAt: null });

    const t = await get('/v1/token', schemas.token);
    expect(t).toMatchObject({
      mode: 'live',
      configured: false,
      address: null,
      buyUrl: null,
      priceUsd: null,
      marketCapUsd: null,
      volume24hUsd: null,
      change24hPct: null,
      holders: null,
      // The fee the token launches with, so the site never says "0%".
      feePct: 0.3,
    });
    expect(t.tiers.map((x) => [x.minTokens, x.minUsd, x.holders])).toEqual([[null, null, 0], [null, null, 0], [null, null, 0]]);

    const p = await get('/v1/pool', schemas.pool);
    expect(p.protection.balanceUsd + p.refund.balanceUsd).toBe(0);
    expect(p.totals).toEqual({ inflowUsd: 0, rescues: 0, rescuedUsd: 0, refundedUsd: 0, walletsRescued: 0, holdersCovered: 0, holdersWatched: 0 });
    expect(p.unclaimedFees).toBeNull();
    expect((await get('/v1/rescues', schemas.rescues)).items).toEqual([]);
    expect((await get('/v1/queue', schemas.queue)).items).toEqual([]);
    expect((await get('/v1/activity', schemas.activity)).items).toEqual([]);
    expect(await get('/v1/positions', schemas.positions)).toMatchObject({ items: [], summary: { positions: 0, wallets: 0, longUsd: 0, shortUsd: 0, covered: 0 } });

    const c = await get('/v1/config', schemas.config);
    expect(c).toMatchObject({ mode: 'live', tokenAddress: null, payoutAddress: PAYOUT, brokerId: w.cfg.brokerId });
    w.db.close();
  });

  it('tells a wallet the token is not out, not that data is late', async () => {
    const { w, get } = prelaunch();
    const v = await get(`/v1/wallet/${addr(0x77)}`, schemas.wallet);
    expect(v).toMatchObject({ status: 'unknown', reason: 'NOT_LAUNCHED', hasAccount: null, tier: null, balanceTier: null, bag: { tokens: 0, sharePct: 0 }, account: null });
    w.db.close();
  });

  it('lists what is open on the terminal all the same, with nothing the pool can do for it yet', async () => {
    const { w, get } = prelaunch();
    const trader = addr(0x78);
    openAccount(w, trader, 1_000, [cross('SOL', 50, 100)]);
    await w.jobs.monitor.scan();
    const p = await get('/v1/positions', schemas.positions);
    expect(p.items).toEqual([
      {
        address: trader,
        tier: null,
        coin: 'SOL',
        side: 'long',
        size: 50,
        valueUsd: 5_000,
        entryPx: 100,
        markPx: 100,
        liqPx: p.items[0]?.liqPx,
        distancePct: p.items[0]?.distancePct,
        leverage: 20,
        margin: 'cross',
        reach: 'none',
        openedAt: w.clock.now(),
        checkedAt: w.clock.now(),
      },
    ]);
    expect(p.items[0]?.liqPx).toBeLessThan(100);
    expect(p.summary).toEqual({ positions: 1, wallets: 1, longUsd: 5_000, shortUsd: 0, covered: 0 });
    w.clock.advance(3_000);
    expect(await get('/v1/health', schemas.health)).toMatchObject({ lastScanAt: w.clock.now() - 3_000 });
    expect(await get(`/v1/wallet/${trader}`, schemas.wallet)).toMatchObject({ status: 'unknown', reason: 'NOT_LAUNCHED', hasAccount: true, account: null });
    w.db.close();
  });

  it('shows money that really reached the payout wallet, and never an old token card', async () => {
    const { w, get } = prelaunch();
    await fund(w, 1_000);
    const p = await get('/v1/pool', schemas.pool);
    expect(p.protection.balanceUsd).toBe(700);
    expect(p.refund.balanceUsd).toBe(300);
    // Facts saved by an earlier run with a token must not come back as this token's price.
    w.db.kvSetJson(KV.tokenFacts, { symbol: 'OLD', name: 'Old', priceUsd: 9, marketCapUsd: 9, liquidityUsd: 9, volume24hUsd: 9, change24hPct: 9, holders: 9, feeBps: 100 });
    w.clock.advance(60_000);
    expect(await get('/v1/token', schemas.token)).toMatchObject({ symbol: BRAND.ticker, name: BRAND.name, priceUsd: null, holders: null, feePct: 0.3 });
    w.db.close();
  });
});

describe('read API and the accounts on the terminal', () => {
  const world = () => {
    const w: World = makeWorld();
    // Here a wallet has an account at the venue only once it opens one.
    w.venue.autoOpen = false;
    w.jobs.housekeeping.acquireLease();
    const app = createApp({ cfg: w.cfg, db: () => w.db, hint: () => undefined, clock: w.clock });
    let look = 0;
    // Answers are kept for a few seconds per path and query, so each look asks under a query of its own.
    const get = async <T>(path: string, schema: z.ZodType<T>): Promise<T> => {
      const res = await app.request(`${path}?look=${++look}`);
      expect(res.status, path).toBe(200);
      const parsed = schema.safeParse(await res.json());
      if (!parsed.success) throw new Error(`${path}: ${z.prettifyError(parsed.error)}`);
      return parsed.data;
    };
    return { w, get };
  };

  it('says whether a holder has a trading account at all, once the keeper has looked', async () => {
    const { w, get } = world();
    await fund(w, 10_000);
    const holder = addr(1);
    addHolder(w, holder, 600_000);
    w.jobs.monitor.syncWallets();

    // Nobody has looked yet: not known, and not guessed.
    expect(await get(`/v1/wallet/${holder}`, schemas.wallet)).toMatchObject({ status: 'covered', tier: 'bronze', hasAccount: null, account: null });
    // A scan shows no position of this wallet. That does not say it has no account: only a read of the account does.
    await w.jobs.monitor.scan();
    expect(await get(`/v1/wallet/${holder}`, schemas.wallet)).toMatchObject({ status: 'covered', hasAccount: null });
    await w.jobs.monitor.readAccount(holder);
    expect(await get(`/v1/wallet/${holder}`, schemas.wallet)).toMatchObject({
      status: 'covered',
      reason: 'NO_ACCOUNT',
      tier: 'bronze',
      hasAccount: false,
      account: { ratio: 0, bufferPct: null, restorablePct: null, crossPositions: 0, isolatedPositions: 0, lastChecked: w.clock.now() },
    });

    // The holder opens an account on the terminal and a position in it. The next scan sees the
    // position, which is proof enough of an account, before the account itself is read again.
    openAccount(w, holder, 400, [cross('SOL', 50, 100)]);
    w.clock.advance(SCAN_EVERY_MS);
    await w.jobs.monitor.scan();
    const seen = await get(`/v1/wallet/${holder}`, schemas.wallet);
    expect(seen).toMatchObject({ status: 'covered', hasAccount: true, account: { reach: 'rescue', crossPositions: 1, isolatedPositions: 0, lastChecked: w.clock.now() } });
    expect(seen.reason).not.toBe('NO_ACCOUNT');
    await w.jobs.monitor.readAccount(holder);
    expect(await get(`/v1/wallet/${holder}`, schemas.wallet)).toMatchObject({ hasAccount: true, account: { reach: 'rescue', crossPositions: 1 } });

    // An account with nothing in it is an account too.
    const idle = addr(2);
    addHolder(w, idle, 600_000);
    openAccount(w, idle, 0);
    w.jobs.monitor.syncWallets();
    await w.jobs.monitor.readAccount(idle);
    expect(await get(`/v1/wallet/${idle}`, schemas.wallet)).toMatchObject({
      status: 'covered',
      reason: 'OK',
      hasAccount: true,
      account: { reach: 'rescue', crossPositions: 0, isolatedPositions: 0 },
    });
    w.db.close();
  });

  it('GET /v1/positions follows the terminal: a closed position goes, and a wallet that sold its bag keeps its place with no cover', async () => {
    const { w, get } = world();
    await fund(w, 10_000);
    const holder = addr(1);
    const stranger = addr(2);
    addHolder(w, holder, 600_000);
    openAccount(w, holder, 400, [cross('SOL', 50, 100)]);
    openAccount(w, stranger, 20_000, [cross('BTC', 1, 60_000, 10), cross('HYPE', -80, 50, 5)]);
    w.jobs.monitor.syncWallets();
    await w.jobs.monitor.scan();
    const row = (p: { address: string; coin: string; side: string; size: number; valueUsd: number; tier: string | null; reach: string }): unknown[] => [
      p.address,
      p.coin,
      p.side,
      p.size,
      p.valueUsd,
      p.tier,
      p.reach,
    ];

    const first = await get('/v1/positions', schemas.positions);
    expect(first.items.map(row)).toEqual([
      [stranger, 'BTC', 'long', 1, 60_000, null, 'none'],
      [holder, 'SOL', 'long', 50, 5_000, 'bronze', 'rescue'],
      [stranger, 'HYPE', 'short', 80, 4_000, null, 'none'],
    ]);
    expect(first.summary).toEqual({ positions: 3, wallets: 2, longUsd: 65_000, shortUsd: 4_000, covered: 1 });

    // The stranger closes the larger position. Missing from one scan it might only be a gap in
    // the venue's answer, so it stays for that scan; missing from the next, it is gone.
    w.venue.setPositions(stranger, [cross('HYPE', -80, 50, 5)]);
    w.clock.advance(SCAN_EVERY_MS);
    await w.jobs.monitor.scan();
    expect((await get('/v1/positions', schemas.positions)).summary.positions).toBe(3);
    w.clock.advance(SCAN_EVERY_MS);
    await w.jobs.monitor.scan();
    const second = await get('/v1/positions', schemas.positions);
    expect(second.items.map(row)).toEqual([
      [holder, 'SOL', 'long', 50, 5_000, 'bronze', 'rescue'],
      [stranger, 'HYPE', 'short', 80, 4_000, null, 'none'],
    ]);
    expect(second.summary).toEqual({ positions: 2, wallets: 1 + 1, longUsd: 5_000, shortUsd: 4_000, covered: 1 });
    expect(second.items.every((p) => p.checkedAt === w.clock.now())).toBe(true);

    // The holder sells the bag. The position is still open on the terminal, so it is still
    // listed: as anyone's is, with no tier and nothing the pool can do for it.
    setBalance(w, holder, 0);
    w.jobs.monitor.syncWallets();
    w.clock.advance(SCAN_EVERY_MS);
    await w.jobs.monitor.scan();
    const third = await get('/v1/positions', schemas.positions);
    expect(third.items.map(row)).toEqual([
      [holder, 'SOL', 'long', 50, 5_000, null, 'none'],
      [stranger, 'HYPE', 'short', 80, 4_000, null, 'none'],
    ]);
    expect(third.summary).toEqual({ positions: 2, wallets: 2, longUsd: 5_000, shortUsd: 4_000, covered: 0 });
    expect(await get(`/v1/wallet/${holder}`, schemas.wallet)).toMatchObject({ status: 'not-holder', reason: 'NOT_HOLDER', tier: null, hasAccount: true });
    w.db.close();
  });
});
