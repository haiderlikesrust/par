import { describe, expect, it } from 'vitest';
import { rescuesUsedNow, rescuesUsedSince, walletCoverage } from '../src/core/coverage';
import { isPaused, poolBalance, poolsTotal, type EventRow, type LedgerRow, type PositionRow, type QueueRow, type RescueRow, type SendRow } from '../src/db';
import { seedDemo } from '../src/demo/world';
import { DAY, HOUR, MINUTE } from '../src/util';
import { CAPPED_RULES, HOLD_RULES, PAYOUT, T0, cashMicro, expectConserved, flush, makeWorld, type World } from './helpers';
import { makeDemoWorld, pollAll } from './helpers-demo';

/** Every invariant the seeded world must satisfy, whatever rules or moment it was seeded at. */
function checkInvariants(w: World): void {
  const now = w.clock.now();
  const env = { db: w.db, cfg: w.cfg };

  /* pools are sums of an append-only ledger and are never negative */
  const ledger = w.db.all<LedgerRow>('SELECT * FROM bucket_ledger ORDER BY id');
  for (const bucket of ['protection', 'refund'] as const) {
    let running = 0;
    for (const row of [...ledger].filter((l) => l.bucket === bucket).sort((a, b) => a.ts - b.ts || a.id - b.id)) {
      running += row.delta;
      expect(running, `${bucket} pool went negative`).toBeGreaterThanOrEqual(0);
    }
    expect(poolBalance(w.db, bucket)).toBe(running);
  }

  /* every transfer has exactly one debit, from the right pool, for the exact amount */
  const sends = w.db.all<SendRow>('SELECT * FROM sends ORDER BY id');
  expect(new Set(sends.map((s) => s.nonce)).size).toBe(sends.length);
  for (const s of sends) {
    expect(s.status).toBe('confirmed');
    const debit = ledger.filter((l) => l.reason === s.kind && l.ref === String(s.id));
    expect(debit).toHaveLength(1);
    expect(debit[0]).toMatchObject({ bucket: s.kind === 'rescue' ? 'protection' : 'refund', delta: -s.amount, ts: s.ts_created });
  }
  const deposits = ledger.filter((l) => l.reason === 'deposit').reduce((sum, l) => sum + l.delta, 0);
  expect(poolsTotal(w.db)).toBe(deposits - sends.reduce((sum, s) => sum + s.amount, 0));

  /* rescues: one confirmed send each, never past the tier's allowance for the position */
  const rescues = w.db.all<RescueRow>("SELECT * FROM rescues WHERE status = 'sent'");
  for (const r of rescues) {
    const send = sends.find((s) => s.id === r.send_id);
    expect(send).toMatchObject({ kind: 'rescue', destination: r.address, amount: r.granted });
    expect(r.granted).toBeLessThanOrEqual(r.wanted);
    expect(r.granted).toBeGreaterThanOrEqual(w.ctx.rules.minTopUpUsd * 1e6);
    expect(w.ctx.rules.coveredCoins).toContain(r.coin);
  }
  for (const pos of w.db.all<PositionRow>("SELECT * FROM positions WHERE lev_type = 'cross'")) {
    const cov = walletCoverage(env, pos.address, now);
    const allowed = cov.coverage.rescuesPerPosition;
    if (cov.coverage.tier && allowed !== null) expect(rescuesUsedNow(w.db, pos.address)).toBeLessThanOrEqual(allowed);
    expect(pos.first_seen_ts).toBeLessThanOrEqual(now - 10 * MINUTE);
  }

  /* the queue: paid never exceeds owed, and nobody was paid ahead of someone who could have been */
  const queue = w.db.all<QueueRow>('SELECT * FROM refund_queue ORDER BY seq');
  expect(queue.map((q) => q.seq)).toEqual(queue.map((_, i) => i + 1));
  let headUnpaid = false;
  for (const q of queue) {
    expect(q.paid).toBeLessThanOrEqual(q.owed);
    expect(q.owed).toBeLessThanOrEqual(q.loss);
    expect(q.status === 'paid').toBe(q.paid === q.owed);
    const refunds = sends.filter((s) => s.kind === 'refund' && s.ref_id === q.id);
    expect(refunds.reduce((sum, s) => sum + s.amount, 0)).toBe(q.paid);
    if (q.status === 'paused') {
      expect(q.paused_since).not.toBeNull();
      continue; // stepped over, keeps its place
    }
    if (headUnpaid) expect(q.paid, `entry ${q.seq} was paid ahead of the line`).toBe(0);
    if (q.paid < q.owed) headUnpaid = true;
  }
  // Refund payments happened in line order: a later entry never got money before an earlier open one was finished.
  const refundSends = sends.filter((s) => s.kind === 'refund');
  for (const s of refundSends) {
    const mine = queue.find((q) => q.id === s.ref_id);
    if (!mine) throw new Error('refund without a queue entry');
    for (const earlier of queue.filter((q) => q.seq < mine.seq && q.status !== 'paused' && q.ts <= s.ts_created)) {
      const paidBefore = refundSends.filter((x) => x.ref_id === earlier.id && x.ts_created <= s.ts_created).reduce((sum, x) => sum + x.amount, 0);
      expect(paidBefore, `entry ${mine.seq} paid before ${earlier.seq} was finished`).toBe(earlier.owed);
    }
  }

  /* every stored time is a whole millisecond and every stored amount a whole micro-dollar */
  const columns: [string, string[]][] = [
    ['balance_checkpoints', ['ts', 'block']],
    ['wallets', ['mode_checked_at', 'next_poll_at', 'ledger_cursor_ms', 'suspended_until']],
    ['positions', ['first_seen_ts', 'last_increase_ts', 'updated_ts', 'position_value']],
    ['rescues', ['ts', 'av', 'mm', 'ntl', 'wanted', 'granted']],
    ['sends', ['amount', 'nonce', 'ts_created', 'ts_confirmed']],
    ['liquidations', ['ts', 'loss']],
    ['refund_queue', ['ts', 'loss', 'owed', 'paid', 'paused_since']],
    ['bucket_ledger', ['ts', 'delta']],
    ['events', ['ts', 'amount']],
    ['fee_snapshots', ['ts']],
  ];
  for (const [table, cols] of columns) {
    for (const col of cols) {
      const bad = w.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table} WHERE ${col} IS NOT NULL AND typeof(${col}) != 'integer'`)?.n;
      expect(bad, `${table}.${col}`).toBe(0);
    }
  }

  /* events are the public record of exactly those things */
  const events = w.db.all<EventRow>('SELECT * FROM events ORDER BY id');
  expect(events.filter((e) => e.type === 'rescue')).toHaveLength(rescues.length);
  expect(events.filter((e) => e.type === 'refund')).toHaveLength(refundSends.length);
  expect(events.filter((e) => e.type === 'deposit').reduce((sum, e) => sum + (e.amount ?? 0), 0)).toBe(deposits);
  expect(events.every((e) => e.ts <= now)).toBe(true);
}

describe('demo world', () => {
  it('seeds a consistent world: holders across tiers, a month of deposits, rescues and a refund line', async () => {
    const w = await makeDemoWorld();
    checkInvariants(w);
    const count = (sql: string): number => w.db.get<{ n: number }>(sql)?.n ?? 0;

    expect(count('SELECT COUNT(*) AS n FROM holders')).toBe(60);
    const stats = w.jobs.monitor.syncWallets();
    expect(stats.tierHolders.bronze).toBeGreaterThan(stats.tierHolders.silver);
    expect(stats.tierHolders.silver).toBeGreaterThan(stats.tierHolders.gold);
    expect(stats.tierHolders.gold).toBeGreaterThanOrEqual(5);

    expect(count("SELECT COUNT(*) AS n FROM rescues WHERE status = 'sent'")).toBeGreaterThanOrEqual(34);
    expect(count("SELECT COUNT(*) AS n FROM rescues WHERE status = 'sent'")).toBeLessThanOrEqual(46);
    expect(count('SELECT COUNT(*) AS n FROM refund_queue')).toBeGreaterThanOrEqual(12);
    expect(count('SELECT COUNT(*) AS n FROM refund_queue')).toBeLessThanOrEqual(14);
    expect(count("SELECT COUNT(*) AS n FROM refund_queue WHERE status = 'paid'")).toBeGreaterThanOrEqual(4);
    expect(count("SELECT COUNT(*) AS n FROM refund_queue WHERE status = 'paused'")).toBe(1);
    expect(count("SELECT COUNT(*) AS n FROM refund_queue WHERE status = 'open' AND paid = 0")).toBeGreaterThanOrEqual(1);
    expect(count("SELECT COUNT(*) AS n FROM refund_queue WHERE status IN ('open', 'paused') AND paid < owed")).toBeGreaterThanOrEqual(3);
    expect(count("SELECT COUNT(*) AS n FROM events WHERE type = 'deposit'")).toBeGreaterThan(25);
    expect(count('SELECT COUNT(*) AS n FROM fee_snapshots')).toBeGreaterThan(100);

    // Deposits over thirty days, uneven and growing.
    const first = w.db.get<{ ts: number }>("SELECT MIN(ts) AS ts FROM bucket_ledger WHERE reason = 'deposit'")?.ts ?? 0;
    expect(w.clock.now() - first).toBeGreaterThan(27 * DAY);
    const half = (from: number, to: number): number =>
      w.db.get<{ s: number }>("SELECT COALESCE(SUM(delta), 0) AS s FROM bucket_ledger WHERE reason = 'deposit' AND ts >= ? AND ts < ?", from, to)?.s ?? 0;
    expect(half(w.clock.now() - 15 * DAY, w.clock.now())).toBeGreaterThan(half(w.clock.now() - 30 * DAY, w.clock.now() - 15 * DAY));

    // Wallets at different rescue counts, some at their tier's limit.
    const used = w.db.all<PositionRow>("SELECT * FROM positions WHERE lev_type = 'cross'").map((p) => {
      const cov = walletCoverage({ db: w.db, cfg: w.cfg }, p.address, w.clock.now());
      return { tier: cov.coverage.tier?.id ?? null, allowed: cov.coverage.rescuesPerPosition, used: rescuesUsedSince(w.db, p.address, p.first_seen_ts) };
    });
    expect(new Set(used.map((u) => u.used)).size).toBeGreaterThanOrEqual(3);
    expect(used.some((u) => u.allowed !== null && u.used === u.allowed)).toBe(true);
    // And some that hit the limit and were then liquidated into the queue.
    const spentThenLiquidated = w.db.all<QueueRow>('SELECT * FROM refund_queue').filter((q) => {
      const allowed = w.ctx.rules.tiers.find((t) => t.id === q.tier)?.rescuesPerPosition ?? null;
      if (allowed === null) return false;
      const before = w.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM sends WHERE kind = 'rescue' AND destination = ? AND ts_created < ?", q.address, q.ts)?.n ?? 0;
      return before >= allowed;
    });
    expect(spentThenLiquidated.length).toBeGreaterThan(0);

    // The fake exchange was set up to match: the payout wallet holds exactly the pools.
    expectConserved(w);
    expect(isPaused(w.db)).toBe(false);
    expect((await w.jobs.treasury.runOnce()).mismatch).toBe(false);
  });

  it('seeding is idempotent', async () => {
    const w = await makeDemoWorld();
    const tables = ['holders', 'balance_checkpoints', 'rescues', 'sends', 'refund_queue', 'liquidations', 'bucket_ledger', 'events', 'fee_snapshots'];
    const counts = (): number[] => tables.map((t) => w.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${t}`)?.n ?? 0);
    const before = counts();
    expect(seedDemo(w.ctx)).toBe(false);
    expect(counts()).toEqual(before);
  });

  it('holds its invariants whenever it is seeded, and under other rules', async () => {
    for (const offset of [0, 5 * HOUR, 11 * HOUR + 17 * MINUTE, 16 * HOUR, 23 * HOUR + 59 * MINUTE, 3 * DAY + 7 * HOUR]) {
      const w = makeWorld();
      w.clock.set(T0 + offset);
      seedDemo(w.ctx);
      checkInvariants(w);
      const waiting = w.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM refund_queue WHERE status IN ('open', 'paused') AND paid < owed")?.n ?? 0;
      expect(waiting, `offset ${offset}`).toBeGreaterThanOrEqual(2);
      expect(w.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM rescues WHERE status = 'sent'")?.n, `offset ${offset}`).toBeGreaterThanOrEqual(30);
    }
    for (const rules of [CAPPED_RULES, HOLD_RULES, { ...CAPPED_RULES, minHoldHours: 24, rampDays: 7 }]) {
      const w = makeWorld({ rules });
      seedDemo(w.ctx);
      checkInvariants(w);
      // With dollar budgets set, nobody was ever given more than their budget in a window.
      if (rules.bagValueCapPct > 0) {
        for (const s of w.db.all<SendRow>("SELECT * FROM sends WHERE kind = 'rescue'")) {
          const cov = walletCoverage({ db: w.db, cfg: w.cfg }, s.destination, s.ts_created);
          expect(cov.usedMicro).toBeLessThanOrEqual(Math.round(cov.coverage.budgetUsd * 1e6) + 1);
        }
      }
    }
  });

  it('the ticker moves the world through the real code paths', async () => {
    const w = await makeDemoWorld();
    const events = (type: string): EventRow[] => w.db.all<EventRow>('SELECT * FROM events WHERE type = ? ORDER BY id', type);
    const before = { deposit: events('deposit').length, rescue: events('rescue').length, liquidation: events('liquidation').length, refund: events('refund').length };

    /* a deposit: booked by the treasury, split between the pools */
    const booked = (): number => w.db.get<{ s: number }>("SELECT COALESCE(SUM(delta), 0) AS s FROM bucket_ledger WHERE reason = 'deposit'")?.s ?? 0;
    const inflow = booked();
    w.clock.advance(30_000);
    expect(await w.ticker.deposit()).toMatch(/^deposit /);
    expect(events('deposit')).toHaveLength(before.deposit + 1);
    expect(booked()).toBe(inflow + (events('deposit').at(-1)?.amount ?? 0));
    expect(booked()).toBeGreaterThan(inflow);

    /* a rescue: the ticker only pushes an account to the brink; the keeper does the rest */
    w.clock.advance(30_000);
    w.exchange.publishMids();
    const scenario = await w.ticker.rescue();
    expect(scenario).toMatch(/^rescue scenario 0x/);
    const target = (scenario ?? '').split(' ')[2] ?? '';
    expect(events('rescue')).toHaveLength(before.rescue);
    expect(w.jobs.monitor.nextPollAt(target)).toBeLessThanOrEqual(w.clock.now());
    expect(w.jobs.monitor.tick()).toBeGreaterThanOrEqual(1);
    await flush();
    expect(events('rescue')).toHaveLength(before.rescue + 1);
    expect(events('rescue').at(-1)).toMatchObject({ address: target });
    expect(cashMicro(w, PAYOUT)).toBe(poolsTotal(w.db));

    /* a liquidation: found in the fills when the position is seen to be gone, and queued */
    w.clock.advance(30_000);
    w.exchange.publishMids();
    const liq = await w.ticker.liquidation();
    expect(liq).toMatch(/^liquidation 0x/);
    const victim = (liq ?? '').split(' ')[1] ?? '';
    w.jobs.monitor.tick();
    await flush();
    expect(events('liquidation')).toHaveLength(before.liquidation + 1);
    expect(events('liquidation').at(-1)).toMatchObject({ address: victim });
    expect(w.db.get<QueueRow>('SELECT * FROM refund_queue WHERE address = ? ORDER BY id DESC LIMIT 1', victim)).toMatchObject({ status: 'open', paid: 0 });

    /* refunds: the next day's allowance pays the head of the line */
    w.clock.advance(DAY);
    const head = w.db.get<QueueRow>("SELECT * FROM refund_queue WHERE status = 'open' AND paid < owed ORDER BY seq LIMIT 1");
    expect(await w.ticker.refund()).toMatch(/^refund /);
    expect(events('refund').length).toBeGreaterThan(before.refund);
    expect(w.db.get<QueueRow>('SELECT * FROM refund_queue WHERE id = ?', head?.id ?? 0)?.paid).toBeGreaterThan(head?.paid ?? 0);

    /* and after all of it the books still balance */
    await w.jobs.sender.resolveOpen();
    await w.jobs.treasury.runOnce();
    expect(isPaused(w.db)).toBe(false);
    expectConserved(w);

    // Many ticks in a row never break anything.
    for (let i = 0; i < 60; i++) {
      w.clock.advance(30_000);
      w.ticker.walkMids();
      await w.jobs.treasury.runOnce(); // the running keeper refreshes this every few seconds
      await w.ticker.step();
      w.jobs.monitor.tick();
      await flush();
      if (i % 10 === 0) await pollAll(w);
    }
    await w.jobs.sender.resolveOpen();
    expect((await w.jobs.treasury.runOnce()).mismatch).toBe(false);
    expect(isPaused(w.db)).toBe(false);
    expectConserved(w);
    for (const q of w.db.all<QueueRow>('SELECT * FROM refund_queue')) expect(q.paid).toBeLessThanOrEqual(q.owed);
  });
});
