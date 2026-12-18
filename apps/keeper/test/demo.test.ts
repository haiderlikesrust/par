import { DEFAULT_CONFIG, dailyRemainingMicro, toMicro } from '@app/shared';
import { describe, expect, it } from 'vitest';
import { rescuesUsedNow, rescuesUsedSince, walletCoverage } from '../src/core/coverage';
import {
  isPaused,
  poolBalance,
  poolSpentSince,
  poolsTotal,
  rescueHold,
  type EventRow,
  type LedgerRow,
  type LiquidationRow,
  type PositionLookRow,
  type PositionRow,
  type QueueRow,
  type RescueRow,
  type SendRow,
  type WalletRow,
} from '../src/db';
import { DEMO_CREDIT_DELAY_MS, seedDemo } from '../src/demo/world';
import { liquidationLoss } from '../src/jobs/liquidations';
import { SCAN_EVERY_MS } from '../src/jobs/monitor';
import { isCoveredCoin, isCoveredSymbol } from '../src/jobs/rescue';
import { DAY, HOUR, MINUTE, startOfUtcDay } from '../src/util';
import { CAPPED_RULES, HOLD_RULES, PAYOUT, T0, expectConserved, makeWorld, runKeeper, venueMicro, walletMicro, type World } from './helpers';
import { makeDemoWorld } from './helpers-demo';

const ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const SIGNATURE = /^[1-9A-HJ-NP-Za-km-z]{64,90}$/;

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
  // Every transfer has a signature of its own.
  expect(new Set(sends.map((s) => s.sig)).size).toBe(sends.length);
  for (const s of sends) {
    expect(s.sig).toMatch(SIGNATURE);
    expect(s.status).toBe('confirmed');
    // A rescue from the past has long been credited at the venue; a refund never waits on one.
    expect(s.credited_at === null).toBe(s.kind === 'refund');
    // A rescue names the holder's account at the venue, and the vault's number for the deposit.
    expect(s.account_id === null).toBe(s.kind === 'refund');
    expect(s.deposit_nonce === null).toBe(s.kind === 'refund');
    if (s.kind === 'rescue') expect(s.account_id).toBe(w.venue.accountId(s.destination));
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
    expect(isCoveredCoin(w.ctx.rules, r.coin ?? '')).toBe(true);
    // The leverage settings the rescue was decided at are on file: raising one afterwards ends cover.
    const settings = JSON.parse(r.leverage ?? 'null') as Record<string, number> | null;
    expect(Object.keys(settings ?? {}).length).toBeGreaterThan(0);
    // Nothing was ever sent to an account that a top-up cannot help. It is judged as a whole: one position
    // above the setting a rescue reaches is fine beside another that leaves room, and never on its own.
    // That holds where the rules ask for a least room; the rules as shipped send a rescue at every setting.
    if (w.ctx.rules.minRestoredBufferPct > 0) expect(Math.min(...Object.values(settings ?? {}))).toBeLessThanOrEqual(33);
  }
  for (const pos of w.db.all<PositionRow>("SELECT * FROM positions WHERE margin_mode = 'cross'")) {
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

  /* liquidations: each is the venue's own record, priced the way the detector prices one */
  const liquidations = w.db.all<LiquidationRow>('SELECT * FROM liquidations ORDER BY id');
  expect(new Set(liquidations.map((l) => l.venue_key)).size).toBe(liquidations.length);
  for (const l of liquidations) {
    expect(l.qty).toBeGreaterThan(0);
    expect(l.fee).toBeGreaterThanOrEqual(0);
    // The loss is the move against the position plus the venue's fee, so it is never less than the fee.
    expect(l.loss).toBeGreaterThanOrEqual(l.fee);
    expect(l.queue_id !== null).toBe(queue.some((q) => q.id === l.queue_id));
    if (l.queue_id !== null) expect(l.eligible).toBe(1);
  }
  for (const q of queue) {
    const from = liquidations.filter((l) => l.queue_id === q.id);
    expect(from).toHaveLength(1);
    expect(from[0]).toMatchObject({ address: q.address, loss: q.loss, ts: q.ts, eligible: 1, reason_code: 'OK' });
  }

  /* every stored time is a whole millisecond and every stored amount a whole micro-dollar */
  const columns: [string, string[]][] = [
    ['balance_checkpoints', ['ts', 'slot']],
    ['holders', ['updated_slot']],
    ['wallets', ['checked_at', 'read_at', 'suspended_until', 'av', 'mm', 'im', 'ntl']],
    ['positions', ['first_seen_ts', 'last_increase_ts', 'updated_ts', 'notional', 'opened_ts']],
    ['position_looks', ['ts']],
    ['rescues', ['ts', 'av', 'mm', 'ntl', 'wanted', 'granted']],
    ['sends', ['amount', 'ts_created', 'ts_confirmed', 'credited_at', 'last_valid_height']],
    ['liquidations', ['ts', 'loss', 'fee']],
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
  // Addresses are Solana's, in base58 with their case kept: nothing of the old 0x form is left anywhere.
  for (const table of ['holders', 'wallets', 'positions', 'position_looks', 'rescues', 'liquidations', 'refund_queue']) {
    for (const { address } of w.db.all<{ address: string }>(`SELECT DISTINCT address FROM ${table}`)) expect(address, table).toMatch(ADDRESS);
  }
  for (const { symbol } of w.db.all<{ symbol: string }>('SELECT DISTINCT symbol FROM positions')) expect(symbol).toMatch(/^PERP_[A-Z0-9]+_USDC$/);

  /* events are the public record of exactly those things */
  const events = w.db.all<EventRow>('SELECT * FROM events ORDER BY id');
  expect(events.filter((e) => e.type === 'rescue')).toHaveLength(rescues.length);
  expect(events.filter((e) => e.type === 'refund')).toHaveLength(refundSends.length);
  expect(events.filter((e) => e.type === 'liquidation')).toHaveLength(liquidations.length);
  expect(events.filter((e) => e.type === 'deposit').reduce((sum, e) => sum + (e.amount ?? 0), 0)).toBe(deposits);
  expect(events.every((e) => e.ts <= now)).toBe(true);
}

describe('demo world', () => {
  it('seeds a consistent world: holders across tiers, a month of deposits, rescues and a refund line', async () => {
    const w = await makeDemoWorld();
    checkInvariants(w);
    const count = (sql: string, ...params: (string | number)[]): number => w.db.get<{ n: number }>(sql, ...params)?.n ?? 0;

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
    const used = w.db.all<PositionRow>("SELECT p.* FROM positions p JOIN wallets h ON h.address = p.address WHERE p.margin_mode = 'cross'").map((p) => {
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

    /* the accounts the demo is set up to show */
    const walletOf = (address: string): WalletRow | undefined => w.db.get<WalletRow>('SELECT * FROM wallets WHERE address = ?', address);
    const rescuesTo = (address: string): number => count("SELECT COUNT(*) AS n FROM sends WHERE kind = 'rescue' AND destination = ?", address);
    const ofHolders = (where: string): PositionRow[] =>
      w.db.all<PositionRow>(`SELECT p.* FROM positions p JOIN wallets h ON h.address = p.address WHERE ${where} ORDER BY p.address, p.symbol`);

    // A holder at 100x: a tier, an open position, and no rescue ever. At that setting a top-up
    // restores no room, so the pool refunds the loss instead and never reads the account for a rescue.
    const at100x = ofHolders("p.margin_mode = 'cross' AND p.leverage = 100");
    expect(at100x).toHaveLength(1);
    const refundOnly = at100x[0]?.address ?? '';
    expect(at100x[0]).toMatchObject({ symbol: 'PERP_BTC_USDC' });
    expect(walletCoverage({ db: w.db, cfg: w.cfg }, refundOnly, w.clock.now()).coverage.tier?.id).toBe('silver');
    expect(walletOf(refundOnly)).toMatchObject({ watched: 1, has_account: 1, cross_positions: 1, reason_code: 'NO_ROOM' });
    expect(walletOf(refundOnly)?.restorable).toBeLessThan(w.ctx.rules.minRestoredBufferPct / 100);
    expect(rescuesTo(refundOnly)).toBe(0);
    expect(w.jobs.monitor.bandOf(refundOnly)).toBe('idle');
    // And it is not the only one beyond a top-up's reach: some holders trade at 50x.
    const noRoom = w.db.all<WalletRow>("SELECT * FROM wallets WHERE reason_code = 'NO_ROOM'");
    expect(noRoom.length).toBeGreaterThan(1);
    for (const x of noRoom) expect(rescuesTo(x.address), x.address).toBe(0);

    // A plain 20x long: the everyday case. It has been rescued, and its position is open.
    const everyday = ofHolders("p.margin_mode = 'cross' AND p.leverage = 20 AND p.symbol = 'PERP_SOL_USDC' AND p.qty > 0").filter(
      (p) => rescuesTo(p.address) > 0 && walletOf(p.address)?.cross_positions === 1,
    );
    expect(everyday.length).toBeGreaterThanOrEqual(1);
    for (const p of everyday) {
      expect(walletOf(p.address)).toMatchObject({ watched: 1, has_account: 1, exact: 1 });
      expect(walletOf(p.address)?.restorable).toBeGreaterThanOrEqual(w.ctx.rules.minRestoredBufferPct / 100);
      expect(w.jobs.monitor.bandOf(p.address)).not.toBe('idle');
    }

    // A holder whose largest position is in a market the pool does not cover: liquidated there, and not queued.
    expect(w.db.all<LiquidationRow>("SELECT * FROM liquidations WHERE reason_code = 'UNCOVERED_MARKETS'")).toMatchObject([{ eligible: 0, queue_id: null }]);
    // And the one whose cover was suspended for pulling a rescue out again.
    const suspended = w.db.all<WalletRow>('SELECT * FROM wallets WHERE suspended_until IS NOT NULL');
    expect(suspended).toHaveLength(1);
    expect(suspended[0]).toMatchObject({ watched: 0, reason_code: 'SUSPENDED' });
    expect(suspended[0]?.suspended_until).toBeGreaterThan(w.clock.now());
    expect(w.jobs.monitor.bandOf(suspended[0]?.address ?? '')).toBe('off');

    // Everyone else on the terminal: traders who hold no tier. Their positions are listed like
    // anyone's, the largest of all are theirs, and the keeper keeps nothing else about them.
    const strangers = w.db.all<{ address: string }>(
      'SELECT DISTINCT address FROM positions WHERE address NOT IN (SELECT address FROM wallets) ORDER BY address',
    );
    expect(strangers).toHaveLength(26);
    for (const { address } of strangers) {
      expect(count('SELECT COUNT(*) AS n FROM holders WHERE address = ?', address)).toBe(0);
      expect(count('SELECT COUNT(*) AS n FROM position_looks WHERE address = ?', address)).toBe(0);
      expect(w.jobs.monitor.bandOf(address)).toBeNull();
    }
    const largest = w.db.all<PositionRow>('SELECT * FROM positions ORDER BY notional DESC LIMIT 3');
    expect(largest.every((p) => strangers.some((s) => s.address === p.address))).toBe(true);
    // Not one account of theirs was read: only the scan, which lists everyone in one call, saw them.
    const read = new Set(w.venue.reads.filter((r) => r.method === 'account').map((r) => r.owner));
    expect(strangers.some((s) => read.has(s.address))).toBe(false);
    expect(read.size).toBe(count('SELECT COUNT(*) AS n FROM wallets WHERE read_at IS NOT NULL'));

    // The fakes were set up to match: the payout wallet holds exactly the pools.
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
    // The rules the keeper ships with set no daily limit: a pool may pay out all it holds. The world
    // holds its invariants under them too, and whatever the time of day it starts with a line the
    // refund pool cannot clear, because its last liquidations cost more than the pool had put by.
    // And no entry is more than the payer may send one wallet in a day, so none holds the line for a day.
    for (let hour = 0; hour < 24; hour++) {
      const w = makeWorld({ rules: DEFAULT_CONFIG });
      w.clock.set(T0 + hour * HOUR + 7 * MINUTE);
      seedDemo(w.ctx);
      checkInvariants(w);
      const queue = w.db.all<QueueRow>('SELECT * FROM refund_queue ORDER BY seq');
      const open = queue.filter((q) => q.status === 'open' && q.paid < q.owed);
      expect(open.length, `hour ${hour}`).toBeGreaterThanOrEqual(1);
      const stillOwed = open.reduce((sum, q) => sum + q.owed - q.paid, 0);
      expect(stillOwed - poolBalance(w.db, 'refund'), `hour ${hour}`).toBeGreaterThan(toMicro(400));
      for (const q of queue) expect(q.owed, `hour ${hour}`).toBeLessThan(w.cfg.limits.maxDestDailyMicro);
    }
  });

  it('the ticker moves the world through the real code paths', async () => {
    const w = await makeDemoWorld();
    const events = (type: string): EventRow[] => w.db.all<EventRow>('SELECT * FROM events WHERE type = ? ORDER BY id', type);
    const before = { deposit: events('deposit').length, rescue: events('rescue').length, liquidation: events('liquidation').length, refund: events('refund').length };

    /* a deposit: booked by the treasury, split between the pools */
    const booked = (): number => w.db.get<{ s: number }>("SELECT COALESCE(SUM(delta), 0) AS s FROM bucket_ledger WHERE reason = 'deposit'")?.s ?? 0;
    const inflow = booked();
    // The keeper's own loops run all the while, as they do in the demo: nothing below is done for it.
    await runKeeper(w, 30_000, 1_000);
    expect(events('deposit')).toHaveLength(before.deposit);
    expect(await w.ticker.deposit()).toMatch(/^deposit /);
    expect(events('deposit')).toHaveLength(before.deposit + 1);
    expect(booked()).toBe(inflow + (events('deposit').at(-1)?.amount ?? 0));
    expect(booked()).toBeGreaterThan(inflow);

    /* a rescue: the ticker only pushes an account to the brink; the keeper does the rest */
    await runKeeper(w, 30_000, 1_000);
    w.venue.publishMarks();
    const scenario = await w.ticker.rescue();
    expect(scenario).toMatch(/^rescue scenario /);
    const target = (scenario ?? '').split(' ')[2] ?? '';
    expect(target).toMatch(ADDRESS);
    expect(events('rescue')).toHaveLength(before.rescue);
    // The ticker left the keeper the note the site leaves when a holder opens their page: the account is due at once.
    expect(w.jobs.monitor.nextReadAt(target)).toBeLessThanOrEqual(w.clock.now());
    const stagedAt = w.clock.now();
    const inAccount = venueMicro(w, target);
    // Within seconds, note or no note: the next scan shows the account near the trigger, it is
    // read on its own, and that read sends the top-up.
    await runKeeper(w, SCAN_EVERY_MS + 1_000);
    expect(events('rescue')).toHaveLength(before.rescue + 1);
    expect(events('rescue').at(-1)).toMatchObject({ address: target });
    expect(walletMicro(w, PAYOUT)).toBe(poolsTotal(w.db));
    // The money has left the payout wallet and is on its way: the venue shows it in the
    // holder's account about half a minute later, and the keeper sees that it has.
    const sent = (): SendRow | undefined => w.db.get<SendRow>("SELECT * FROM sends WHERE kind = 'rescue' AND destination = ? ORDER BY id DESC LIMIT 1", target);
    expect(sent()).toMatchObject({ status: 'confirmed', credited_at: null, account_id: w.venue.accountId(target) });
    expect(sent()?.sig).toMatch(SIGNATURE);
    expect(sent()?.ts_created).toBeGreaterThan(stagedAt);
    expect(sent()?.ts_created).toBeLessThanOrEqual(stagedAt + SCAN_EVERY_MS + 500);
    expect(venueMicro(w, target)).toBe(inAccount);
    await runKeeper(w, 30_000, 1_000);
    expect(venueMicro(w, target)).toBe(inAccount + (sent()?.amount ?? 0));
    expect(sent()?.credited_at).toBeGreaterThanOrEqual((sent()?.ts_confirmed ?? Number.POSITIVE_INFINITY) + DEMO_CREDIT_DELAY_MS);
    expect(sent()?.credited_at).toBeLessThanOrEqual((sent()?.ts_confirmed ?? 0) + DEMO_CREDIT_DELAY_MS + 5_000);
    // One top-up, not two: nothing more is sent to an account while its rescue is on its way.
    expect(events('rescue')).toHaveLength(before.rescue + 1);
    expect(w.db.get<WalletRow>('SELECT * FROM wallets WHERE address = ?', target)?.buffer).toBeGreaterThan(w.ctx.rules.triggerBufferPct / 100);

    /* a liquidation: the venue takes the position, the next scan sees it smaller or gone, and the loss is queued */
    const heldBefore = new Map(w.venue.owners().map((owner) => [owner, w.venue.positionsOfOwner(owner)]));
    const liq = await w.ticker.liquidation();
    expect(liq).toMatch(/^liquidation [1-9A-HJ-NP-Za-km-z]{32,44}$/);
    const victim = (liq ?? '').split(' ')[1] ?? '';
    const liquidatedAt = w.clock.now();
    // What the venue took, market by market. It keeps no record of what that cost: the keeper works it out.
    const left = new Map(w.venue.positionsOfOwner(victim).map((p) => [p.symbol, p.qty]));
    const taken = (heldBefore.get(victim) ?? [])
      .filter((p) => (p.margin ?? 'cross') === 'cross' && isCoveredSymbol(w.ctx.rules, p.symbol))
      .map((p) => ({ position: p, qty: Math.abs(p.qty) - Math.abs(left.get(p.symbol) ?? 0) }))
      .filter((x) => x.qty > 0);
    expect(taken.length).toBeGreaterThanOrEqual(1);
    expect(events('liquidation')).toHaveLength(before.liquidation);
    await runKeeper(w, 10_000, 1_000);
    const found = w.db.all<LiquidationRow>('SELECT * FROM liquidations WHERE ts >= ? ORDER BY id', liquidatedAt);
    expect(found.map((l) => l.symbol).sort()).toEqual(taken.map((x) => x.position.symbol).sort());
    for (const l of found) {
      const was = taken.find((x) => x.position.symbol === l.symbol);
      if (!was) throw new Error('a liquidation of a position the venue did not take');
      // The loss: the move from the entry price the keeper saw to the mark it was taken at, plus the venue's fee.
      const cost = liquidationLoss(was.position.qty > 0 ? 'long' : 'short', was.qty, was.position.entryPx, w.venue.mark(l.symbol), w.ctx.markets.specOf(l.symbol)?.liquidationFee);
      expect(l).toMatchObject({ address: victim, ts: liquidatedAt, margin_mode: 'cross', eligible: 1, entry_px: was.position.entryPx, fee: toMicro(cost.feeUsd) });
      expect(Math.abs(l.loss - toMicro(cost.moveUsd + cost.feeUsd))).toBeLessThanOrEqual(1);
      expect(l.qty).toBeCloseTo(was.qty, 9);
      // A position that was in profit when the account went costs its holder the fee and no more.
      expect(l.loss > l.fee).toBe(cost.moveUsd > 0);
    }
    expect(found.some((l) => l.loss > l.fee)).toBe(true);
    const told = events('liquidation').slice(before.liquidation);
    expect(told.map((e) => [e.address, e.amount])).toEqual(found.map((l) => [victim, l.loss]));
    // Queued, unless rescue money sent shortly before already covers the loss: that is not refunded twice.
    for (const l of found) {
      const offset = w.db.get<{ s: number }>('SELECT COALESCE(SUM(amount), 0) AS s FROM refund_offsets WHERE liquidation_id = ?', l.id)?.s ?? 0;
      const entry = w.db.get<QueueRow>('SELECT * FROM refund_queue WHERE id = ?', l.queue_id ?? 0);
      // What is owed is the holder's own loss in whole cents, never rounded up.
      const owed = Math.floor((l.loss - offset) / 10_000) * 10_000;
      if (owed > 0) expect(entry).toMatchObject({ address: victim, status: 'open', paid: 0, loss: l.loss, owed, ts: liquidatedAt });
      else expect(l).toMatchObject({ queue_id: null, reason_code: 'ALREADY_TOPPED_UP' });
    }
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

    // Half an hour of the demo as it runs: a step of the ticker every half minute, prices that
    // move every two seconds, and the keeper's own loops in between. Nothing ever breaks.
    const loopFrom = w.clock.now();
    const lineHead = w.db.get<QueueRow>("SELECT * FROM refund_queue WHERE status = 'open' AND paid < owed ORDER BY seq LIMIT 1");
    if (!lineHead) throw new Error('no refund is waiting');
    const sendsBefore = w.db.get<{ id: number }>('SELECT COALESCE(MAX(id), 0) AS id FROM sends')?.id ?? 0;
    const staged: { what: string; at: number }[] = [];
    for (let i = 0; i < 60; i++) {
      await w.jobs.treasury.runOnce(); // the running demo refreshes this every few seconds
      staged.push({ what: await w.ticker.step(), at: w.clock.now() });
      await runKeeper(w, 30_000, 1_000, () => {
        if ((w.clock.now() - T0) % 2_000 === 0) w.ticker.walkMarks();
      });
    }
    await w.jobs.sender.resolveOpen();
    expect((await w.jobs.treasury.runOnce()).mismatch).toBe(false);
    expect(isPaused(w.db)).toBe(false);
    expect(rescueHold(w.db).held).toBe(false);
    expectConserved(w);
    for (const q of w.db.all<QueueRow>('SELECT * FROM refund_queue')) expect(q.paid).toBeLessThanOrEqual(q.owed);

    // The ticker staged every kind of event in that time, and the keeper answered each one by itself.
    const kinds = new Set(staged.map((s) => s.what.split(' ')[0] ?? ''));
    for (const kind of ['deposit', 'rescue', 'liquidation', 'reopen']) expect([...kinds], kind).toContain(kind);
    expect([...kinds].filter((kind) => !['deposit', 'rescue', 'refund', 'liquidation', 'reopen'].includes(kind))).toEqual([]);
    // The one kind that need not show is the refund step, the payer's turn at the head of the line.
    // Under these rules the refund pool pays out a fifth of itself in a day, and today's fifth went to
    // the head just before: a refund step finds nothing the payer may send and brings fees in instead.
    // Those fees are what moved the line. Each deposit let a little more through, all of it went to the
    // head and none to anyone behind, the day's limit held, and at the end the payer had left nothing
    // unsent that was worth a payment.
    const refunded = w.db.all<SendRow>("SELECT * FROM sends WHERE kind = 'refund' AND id > ? ORDER BY id", sendsBefore);
    expect(refunded.length).toBeGreaterThan(0);
    for (const s of refunded) expect(s).toMatchObject({ status: 'confirmed', ref_id: lineHead.id, destination: lineHead.address });
    expect(w.db.get<QueueRow>('SELECT * FROM refund_queue WHERE id = ?', lineHead.id)).toMatchObject({
      status: 'open',
      paid: lineHead.paid + refunded.reduce((sum, s) => sum + s.amount, 0),
    });
    const refundPool = poolBalance(w.db, 'refund');
    const spentToday = poolSpentSince(w.db, 'refund', startOfUtcDay(w.clock.now()));
    expect(startOfUtcDay(loopFrom)).toBe(startOfUtcDay(w.clock.now()));
    expect(spentToday).toBeLessThanOrEqual(((refundPool + spentToday) * w.ctx.rules.dailyPoolSpendCapPct) / 100);
    expect(dailyRemainingMicro(refundPool, spentToday, w.ctx.rules.dailyPoolSpendCapPct)).toBeLessThan(toMicro(w.ctx.rules.minRefundPaymentUsd));
    for (const s of staged) {
      const [kind, second, third, , fifth] = s.what.split(' ');
      if (kind === 'rescue') {
        // "rescue scenario <wallet> wants <usd>": one top-up to that account within seconds, for that much.
        const sentTo = w.db.all<RescueRow>("SELECT * FROM rescues WHERE address = ? AND status = 'sent' AND ts > ? AND ts <= ?", third ?? '', s.at, s.at + SCAN_EVERY_MS + 1_000);
        expect(sentTo, s.what).toHaveLength(1);
        expect(Math.abs((sentTo[0]?.granted ?? 0) / 1e6 - Number(fifth)) / Number(fifth), s.what).toBeLessThan(0.02);
      } else if (kind === 'liquidation' && s.what.split(' ').length === 2) {
        // "liquidation <wallet>": the venue's record of it is on file, with a loss worked out for it.
        const rows = w.db.all<LiquidationRow>('SELECT * FROM liquidations WHERE address = ? AND ts >= ? AND ts <= ?', second ?? '', s.at, s.at + 2_000);
        expect(rows.length, s.what).toBeGreaterThanOrEqual(1);
      } else if (kind === 'reopen') {
        // "reopen <wallet>": the next scan saw the new positions and wrote down what it saw of them.
        const looks = w.db.all<PositionLookRow>('SELECT * FROM position_looks WHERE address = ? AND qty != 0 AND ts > ? AND ts <= ?', second ?? '', s.at, s.at + SCAN_EVERY_MS + 1_000);
        expect(looks.length, s.what).toBeGreaterThanOrEqual(1);
      }
    }
    // No liquidation was left without a price, and each either stands in the queue or was already covered by a top-up.
    const liquidated = w.db.all<LiquidationRow>('SELECT * FROM liquidations WHERE ts >= ? ORDER BY id', loopFrom);
    expect(liquidated.length).toBeGreaterThanOrEqual(staged.filter((s) => s.what.startsWith('liquidation ')).length);
    for (const l of liquidated) {
      expect(l.entry_px, l.venue_key).not.toBeNull();
      expect(l.loss).toBeGreaterThan(0);
      expect(['OK', 'ALREADY_TOPPED_UP']).toContain(l.reason_code);
      expect(l.queue_id !== null).toBe(l.reason_code === 'OK');
    }
    // Every top-up sent in that time reached the account it was sent to, and none was sent to an
    // account that could not use one or while another was still on its way.
    const topUps = w.db.all<SendRow>("SELECT * FROM sends WHERE kind = 'rescue' AND ts_created >= ? ORDER BY id", loopFrom);
    expect(topUps.length).toBeGreaterThanOrEqual(staged.filter((s) => s.what.startsWith('rescue ')).length);
    for (const [n, t] of topUps.entries()) {
      expect(t.status).toBe('confirmed');
      expect(t.credited_at).not.toBeNull();
      const earlier = topUps.slice(0, n).filter((x) => x.destination === t.destination);
      for (const x of earlier) expect(t.ts_created).toBeGreaterThan(x.credited_at ?? Number.POSITIVE_INFINITY);
    }
    expect(w.venue.orphans).toEqual([]);
    expect(w.db.all("SELECT 1 AS x FROM rescues WHERE status IN ('pending', 'failed')")).toEqual([]);
    // And the keeper stayed well inside what the venue allows one address in a minute.
    expect(w.venue.weightPerMin()).toBeLessThan(950);
    expect(w.venue.limiter.penalized()).toBe(false);
  });
});
