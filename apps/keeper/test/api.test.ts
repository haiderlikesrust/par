import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  ActivityResponse,
  ConfigResponse,
  HealthResponse,
  PoolResponse,
  PositionsResponse,
  QueueResponse,
  RescuesResponse,
  TokenResponse,
  WalletResponse,
} from '@parry/shared';
import type { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createApp } from '../src/api/app';
import { HintWriter, openReadOnly, type Store } from '../src/db';
import { KV } from '../src/core/coverage';
import { PAYOUT, addr, flush, fund, makeWorld } from './helpers';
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
const rescueView = z.strictObject({
  id: z.number().int(),
  ts: z.number().int(),
  address: z.string().regex(/^0x[0-9a-f]{40}$/),
  tier: tier.nullable(),
  amountUsd: num,
  coin: z.string().nullable(),
  ratioBefore: num,
  bufferBeforePct: num,
  status: z.enum(['sent', 'pending', 'would-send']),
  txHash: z.string().nullable(),
});
const queueEntry = z.strictObject({
  id: z.number().int(),
  position: z.number().int().nullable(),
  address: z.string().regex(/^0x[0-9a-f]{40}$/),
  tier: tier.nullable(),
  coin: z.string().nullable(),
  lossUsd: num,
  owedUsd: num,
  paidUsd: num,
  status: z.enum(['open', 'paused', 'paid', 'expired', 'void']),
  ts: z.number().int(),
});
const series = z.array(z.strictObject({ ts: z.number().int(), usd: num }));

const schemas = {
  health: z.strictObject({
    ...envelope,
    ok: z.boolean(),
    keeperHeartbeat: z.number().nullable(),
    indexerBlock: z.number().nullable(),
    weightPerMin: z.number().nullable(),
    paused: z.boolean(),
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
    unifiedAccounts: z.enum(['cover', 'exclude']),
    network: z.enum(['mainnet', 'testnet']),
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
    unclaimedFees: z.strictObject({ hype: num, usd: num.nullable() }).nullable(),
    inflowDaily: series,
    spendDaily: series,
    paused: z.boolean(),
    pauseReason: z.string().nullable(),
  }),
  wallet: z.strictObject({
    ...envelope,
    address: z.string(),
    status: z.enum(['shielded', 'warming-up', 'not-holder', 'suspended', 'unsupported', 'unknown']),
    reason,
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
        crossPositions: z.number().int(),
        isolatedPositions: z.number().int(),
        lastChecked: z.number().nullable(),
      })
      .nullable(),
    rescues: z.array(rescueView),
    queue: z.array(queueEntry),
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
    items: z.array(
      z.strictObject({
        address: z.string(),
        tier: tier.nullable(),
        coin: z.string(),
        side: z.enum(['long', 'short']),
        size: num,
        valueUsd: num,
        entryPx: num.nullable(),
        liqPx: num.nullable(),
        leverage: num.nullable(),
        margin: z.enum(['cross', 'isolated']),
        shielded: z.boolean(),
        openedAt: z.number().int(),
        checkedAt: z.number().int(),
      }),
    ),
    summary: z.strictObject({ positions: z.number().int(), wallets: z.number().int(), longUsd: num, shortUsd: num }),
  }),
  token: z.strictObject({
    ...envelope,
    configured: z.boolean(),
    address: z.string().nullable(),
    symbol: z.string(),
    name: z.string(),
    priceUsd: num.nullable(),
    marketCapUsd: num.nullable(),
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
] = [true, true, true, true, true, true, true, true, true];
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
    expect(h).toMatchObject({ mode: 'demo', ok: true, paused: false, indexerBlock: null });
    expect(h.asOf).toBe(w.clock.now());
    expect(h.keeperHeartbeat).toBe(w.clock.now());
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
      unifiedAccounts: 'cover',
      network: 'mainnet',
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
    expect(p.unclaimedFees?.hype).toBeGreaterThan(0);
    expect(p.unclaimedFees?.usd).toBeGreaterThan(0);
    expect(p).toMatchObject({ paused: false, pauseReason: null });
    // Growing inflow: the last ten days brought in more than the first ten.
    const sum = (xs: { usd: number }[]) => xs.reduce((s, d) => s + d.usd, 0);
    expect(sum(p.inflowDaily.slice(-10))).toBeGreaterThan(sum(p.inflowDaily.slice(0, 10)));
  });

  it('GET /v1/token', async () => {
    const t = await get('/v1/token', schemas.token);
    expect(t).toMatchObject({ configured: false, address: null, symbol: 'PARRY', name: 'Parry', feePct: 3, buyUrl: null });
    expect(t.priceUsd).toBeGreaterThan(0);
    expect(t.tiers).toHaveLength(3);
    expect(t.tiers.map((x) => x.rescuesPerPosition)).toEqual(w.ctx.rules.tiers.map((x) => x.rescuesPerPosition));
  });

  it('GET /v1/rescues, newest first, with a cursor', async () => {
    const first = await get('/v1/rescues?limit=10', schemas.rescues);
    expect(first.items).toHaveLength(10);
    const ids = first.items.map((r) => r.id);
    expect([...ids].sort((a, b) => b - a)).toEqual(ids);
    expect(first.items.every((r) => r.status === 'sent' && r.amountUsd > 0 && r.txHash?.startsWith('0x'))).toBe(true);
    expect(first.nextCursor).toBe(ids.at(-1));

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

  it('GET /v1/positions: what watched holders have open, largest first, and nothing of a wallet no longer watched', async () => {
    const all = await get('/v1/positions?limit=200', schemas.positions);
    const open = w.db.all<{ address: string }>(
      "SELECT p.address FROM positions p JOIN wallets w ON w.address = p.address WHERE w.class != 'C0' AND p.szi != 0",
    );
    expect(open.length).toBeGreaterThan(0);
    expect(all.items).toHaveLength(open.length);
    expect(all.summary.positions).toBe(open.length);
    expect(all.summary.wallets).toBe(new Set(open.map((o) => o.address)).size);
    const values = all.items.map((p) => p.valueUsd);
    expect(values).toEqual([...values].sort((a, b) => b - a));
    expect(Math.abs(all.summary.longUsd + all.summary.shortUsd - values.reduce((s, v) => s + v, 0))).toBeLessThan(1);
    expect(new Set(all.items.map((p) => p.side))).toEqual(new Set(['long', 'short']));

    for (const p of all.items) {
      expect(p.size).toBeGreaterThan(0);
      // "Shielded" is said only where a rescue can reach: a tier, cross margin, a covered market.
      expect(p.shielded).toBe(p.tier !== null && p.margin === 'cross' && w.cfg.rules.coveredCoins.includes(p.coin));
    }
    expect(all.items.some((p) => p.shielded)).toBe(true);

    // The limit shortens the list, not the totals.
    const top = await get('/v1/positions?limit=3', schemas.positions);
    expect(top.items).toEqual(all.items.slice(0, 3));
    expect(top.summary).toEqual(all.summary);

    // A wallet the keeper no longer watches keeps its last rows. They are not open positions any more.
    const gone = addr(0xdead);
    w.db.run("INSERT INTO wallets (address, class, next_poll_at) VALUES (?, 'C0', 0)", gone);
    w.db.run(
      `INSERT INTO positions (address, coin, szi, entry_px, lev_type, leverage, liq_px, position_value,
                              first_seen_ts, seen_count, last_increase_ts, updated_ts)
       VALUES (?, 'BTC', 1, 60000, 'cross', 10, NULL, 60000000000, 1, 1, 1, 1)`,
      gone,
    );
    try {
      const after = await get('/v1/positions?limit=199', schemas.positions);
      expect(after.items.some((p) => p.address === gone)).toBe(false);
      expect(after.summary).toEqual(all.summary);
    } finally {
      w.db.run('DELETE FROM positions WHERE address = ?', gone);
      w.db.run('DELETE FROM wallets WHERE address = ?', gone);
    }
  });

  it('GET /v1/wallet/:address for a covered holder', async () => {
    const address = holderWith("SELECT address FROM wallets WHERE class = 'C2' AND suspended_until IS NULL ORDER BY address LIMIT 1");
    const v = await get(`/v1/wallet/${address}`, schemas.wallet);
    expect(v).toMatchObject({ address, status: 'shielded', coverageStartsAt: null, rampPct: 100, suspendedUntil: null });
    expect(v.tier).not.toBeNull();
    expect(v.bag.tokens).toBeGreaterThan(0);
    expect(v.bag.usd).toBeGreaterThan(0);
    expect(v.heldSince).toBeLessThan(w.clock.now());
    // No dollar budget by default: null means no limit, never Infinity.
    expect(v.budget.weeklyUsd).toBeNull();
    expect(v.budget.remainingUsd).toBeNull();
    expect(v.account).toMatchObject({ lastChecked: w.clock.now() });
    expect(v.account?.crossPositions).toBeGreaterThan(0);
    expect(v.account?.ratio).toBeGreaterThan(0);
    expect(v.account?.ratio).toBeLessThan(0.9);
    // Mixed-case input is the same wallet.
    const upper = await get(`/v1/wallet/0x${address.slice(2).toUpperCase()}`, schemas.wallet);
    expect(upper.address).toBe(address);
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
        if (v.rescueAllowance.used === allowed && v.status === 'shielded') {
          atLimit++;
          expect(v.reason).toBe('RESCUE_LIMIT');
        }
      }
    }
    expect(limited).toBeGreaterThan(5);
    expect(atLimit).toBeGreaterThan(0);
  });

  it('GET /v1/wallet/:address for the suspended, the unsupported and the queued', async () => {
    const suspended = await get(`/v1/wallet/${holderWith('SELECT address FROM wallets WHERE suspended_until IS NOT NULL')}`, schemas.wallet);
    expect(suspended).toMatchObject({ status: 'suspended', reason: 'SUSPENDED' });
    expect(suspended.suspendedUntil).toBeGreaterThan(w.clock.now());

    const unsupported = await get(`/v1/wallet/${holderWith("SELECT address FROM wallets WHERE account_mode = 'portfolioMargin'")}`, schemas.wallet);
    expect(unsupported).toMatchObject({ status: 'unsupported', reason: 'UNSUPPORTED_ACCOUNT_MODE' });

    const queued = await get(`/v1/wallet/${holderWith("SELECT address FROM refund_queue WHERE status = 'open' ORDER BY seq LIMIT 1")}`, schemas.wallet);
    expect(queued.queue.length).toBeGreaterThan(0);
    expect(queued.queue[0]?.position).not.toBeNull();

    // The wallet that sold its bag: its queue entry is paused and it is no longer a holder.
    const sold = await get(`/v1/wallet/${holderWith("SELECT address FROM refund_queue WHERE status = 'paused'")}`, schemas.wallet);
    expect(sold).toMatchObject({ status: 'not-holder', reason: 'NOT_HOLDER', tier: null });
    expect(sold.queue[0]?.status).toBe('paused');
  });

  it('GET /v1/wallet/:address for a stranger is an answer, not an error, and reaches nothing upstream', async () => {
    const calls = w.exchange.calls.length;
    const v = await get(`/v1/wallet/${addr(0xdead_beef)}`, schemas.wallet);
    expect(v).toMatchObject({
      status: 'not-holder',
      reason: 'NOT_HOLDER',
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
    expect(w.exchange.calls.length).toBe(calls);
    expect(w.db.get('SELECT 1 AS x FROM wallets WHERE address = ?', addr(0xdead_beef))).toBeUndefined();
  });

  it('rejects malformed input with JSON errors', async () => {
    for (const path of ['/v1/wallet/0x123', '/v1/wallet/not-an-address', '/v1/rescues?limit=0', '/v1/rescues?limit=abc', '/v1/queue?cursor=-1']) {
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
    w.exchange.deposit(w.cfg.payoutAddress ?? '', 500);
    await w.jobs.treasury.runOnce();
    expect((await get('/v1/pool', schemas.pool)).totals.inflowUsd).toBe(before.totals.inflowUsd);
    w.clock.advance(6_000);
    const after = await get('/v1/pool', schemas.pool);
    expect(after.totals.inflowUsd).toBeCloseTo(before.totals.inflowUsd + 500, 2);
    expect(after.asOf).toBe(w.clock.now());
  });

  it('POST /v1/hint promotes a watched holder, ignores strangers, and is rate-limited per caller', async () => {
    const post = (address: unknown, ip = '10.0.0.1') =>
      app.request('/v1/hint', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-forwarded-for': ip },
        body: JSON.stringify({ address }),
      });
    const watched = holderWith("SELECT address FROM wallets WHERE class = 'C2' ORDER BY address LIMIT 1");

    // Give the wallet a poll time in the future, then hint it.
    await w.jobs.monitor.pollWallet(watched);
    const scheduled = w.jobs.monitor.nextPollAt(watched) ?? 0;
    expect(scheduled).toBeGreaterThan(w.clock.now());
    const res = await post(watched);
    expect(res.status).toBe(204);
    expect(await res.text()).toBe('');
    expect(hinted).toEqual([watched]);
    expect(w.jobs.monitor.consumeHints()).toBe(1);
    expect(w.jobs.monitor.nextPollAt(watched)).toBe(w.clock.now());
    expect(w.db.all("SELECT key FROM meta_kv WHERE key LIKE 'hint:%'")).toHaveLength(0);

    // A stranger gets the same answer and leaves no trace.
    expect((await post(addr(0xabc))).status).toBe(204);
    expect(hinted).toHaveLength(1);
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
    for (const path of ['/v1/config', '/v1/pool', '/v1/token', '/v1/rescues', '/v1/queue', '/v1/activity']) {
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
    expect(await get('/v1/health', schemas.health)).toMatchObject({ mode: 'live', ok: true, paused: false, indexerBlock: null });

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
      feePct: 3,
    });
    expect(t.tiers.map((x) => [x.minTokens, x.minUsd, x.holders])).toEqual([[null, null, 0], [null, null, 0], [null, null, 0]]);

    const p = await get('/v1/pool', schemas.pool);
    expect(p.protection.balanceUsd + p.refund.balanceUsd).toBe(0);
    expect(p.totals).toEqual({ inflowUsd: 0, rescues: 0, rescuedUsd: 0, refundedUsd: 0, walletsRescued: 0, holdersCovered: 0, holdersWatched: 0 });
    expect(p.unclaimedFees).toBeNull();
    expect((await get('/v1/rescues', schemas.rescues)).items).toEqual([]);
    expect((await get('/v1/queue', schemas.queue)).items).toEqual([]);
    expect((await get('/v1/activity', schemas.activity)).items).toEqual([]);

    const c = await get('/v1/config', schemas.config);
    expect(c).toMatchObject({ mode: 'live', tokenAddress: null, payoutAddress: PAYOUT });
    w.db.close();
  });

  it('tells a wallet the token is not out, not that data is late', async () => {
    const { w, get } = prelaunch();
    const v = await get(`/v1/wallet/${addr(0x77)}`, schemas.wallet);
    expect(v).toMatchObject({ status: 'unknown', reason: 'NOT_LAUNCHED', tier: null, balanceTier: null, bag: { tokens: 0, sharePct: 0 } });
    w.db.close();
  });

  it('shows money that really reached the payout wallet, and never an old token card', async () => {
    const { w, get } = prelaunch();
    await fund(w, 1_000);
    const p = await get('/v1/pool', schemas.pool);
    expect(p.protection.balanceUsd).toBe(700);
    expect(p.refund.balanceUsd).toBe(300);
    // A card saved by an earlier run with a token must not come back as this token's price.
    w.db.kvSetJson(KV.tokenCard, { symbol: 'OLD', name: 'Old', priceUsd: 9, marketCapUsd: 9, volume24hUsd: 9, change24hPct: 9, holders: 9, totalFeePips: 10_000 });
    w.clock.advance(60_000);
    expect(await get('/v1/token', schemas.token)).toMatchObject({ symbol: 'PARRY', name: 'Parry', priceUsd: null, holders: null, feePct: 3 });
    w.db.close();
  });
});
