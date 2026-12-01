import { afterTopUp, assertConfig, needsRescue, toMicro, topUpWanted, type TierId } from '@parry/shared';
import { beforeEach, describe, expect, it } from 'vitest';
import { DryRunSigner } from '../src/adapters/dryrun-signer';
import { poolBalance, setPaused, type PositionRow, type RescueRow, type SendRow, type WalletRow } from '../src/db';
import { riskClass, riskMultiple } from '../src/jobs/monitor';
import { silentLogger } from '../src/log';
import { DAY, HOUR, MINUTE } from '../src/util';
import {
  CAPPED_RULES,
  HOLD_RULES,
  PAYOUT,
  RULES,
  addHolder,
  addr,
  cashMicro,
  cross,
  dropToTrigger,
  expectConserved,
  flush,
  fund,
  makeWorld,
  type World,
  type WorldOptions,
} from './helpers';

const HOLDER = addr(0x2001);
const floorCents = (usd: number): number => Math.floor(usd * 100 + 1e-9) / 100;
/** Whole tokens that put a wallet in each tier (supply is one billion). */
const BAG: Record<TierId, number> = { bronze: 600_000, silver: 3_000_000, gold: 25_000_000 };

/**
 * The scripted account: long 50 SOL at $100, 20x max leverage, $400 of
 * collateral. Maintenance is 2.5% of notional, so the 0.6% price-buffer
 * trigger is reached a little under $95.
 */
function openSolLong(w: World, address = HOLDER, mode: 'default' | 'unifiedAccount' = 'default'): void {
  w.exchange.setAccount(address, { mode, cash: 400, positions: [cross('SOL', 50, 100)] });
}

/** A world with one holder, a funded pool and the scripted position. */
async function scene(tier: TierId = 'bronze', opts: WorldOptions = {}, fundUsd = 20_000): Promise<World> {
  const w = makeWorld(opts);
  addHolder(w, HOLDER, BAG[tier]);
  await fund(w, fundUsd);
  openSolLong(w);
  return w;
}

/** Polls the wallet the way the scheduler would, with fresh mids and a fresh float reading. */
async function poll(w: World, address = HOLDER) {
  w.exchange.publishMids();
  await w.jobs.treasury.runOnce();
  return w.jobs.monitor.pollWallet(address);
}

/** Two sightings more than five minutes apart: the position is seasoned. */
async function season(w: World, address = HOLDER): Promise<void> {
  await poll(w, address);
  w.clock.advance(3 * MINUTE);
  await poll(w, address);
  w.clock.advance(3 * MINUTE);
}

/** Lets time pass, walks the price down to the trigger and polls. */
async function nextTrigger(w: World, address = HOLDER) {
  w.clock.advance(HOUR);
  dropToTrigger(w, address);
  return poll(w, address);
}

const sends = (w: World): SendRow[] => w.db.all<SendRow>('SELECT * FROM sends ORDER BY id');
const rescues = (w: World): RescueRow[] => w.db.all<RescueRow>('SELECT * FROM rescues ORDER BY id');
const wallet = (w: World, address = HOLDER): WalletRow | undefined => w.db.get<WalletRow>('SELECT * FROM wallets WHERE address = ?', address);

describe('rescue, end to end on the fake exchange', () => {
  let w: World;

  beforeEach(async () => {
    w = await scene('bronze');
  });

  it('the pinned test rules are themselves valid', () => {
    expect(() => assertConfig(RULES)).not.toThrow();
    expect(() => assertConfig(CAPPED_RULES)).not.toThrow();
    expect(() => assertConfig(HOLD_RULES)).not.toThrow();
  });

  it('a falling price drives the account to the trigger and exactly one transfer of the right size goes out', async () => {
    await season(w);
    const calm = await poll(w);
    expect(calm.cls).toBe('C2');
    expect(calm.rescue).toMatchObject({ action: 'none', reason: 'OK', atRisk: false });

    // Mids alone bring the next poll forward; they do not send anything.
    w.clock.advance(5_000);
    w.exchange.setMids({ SOL: 96 });
    expect(w.jobs.monitor.reestimate()).toBe(1);
    expect(w.jobs.monitor.classOf(HOLDER)).toBe('C3');
    w.clock.advance(2_000);
    w.exchange.setMids({ SOL: 95.2 });
    w.jobs.monitor.reestimate();
    expect(w.jobs.monitor.classOf(HOLDER)).toBe('C4');
    expect(w.jobs.monitor.nextPollAt(HOLDER)).toBeLessThanOrEqual(w.clock.now());
    expect(sends(w)).toHaveLength(0);

    // Close, but not at the trigger yet.
    const close = await poll(w);
    expect(close.cls).toBe('C4');
    expect(close.rescue.action).toBe('none');
    expect(sends(w)).toHaveLength(0);

    w.clock.advance(3_000);
    w.exchange.setMids({ SOL: 94.9 });
    const hit = await poll(w);
    const before = hit.snapshot.cross;
    expect(needsRescue(before, RULES)).toBe(true);
    expect(before.accountValue).toBeCloseTo(145, 6);
    expect(before.maintenanceMargin).toBeCloseTo(118.625, 6);
    expect(before.notional).toBeCloseTo(4745, 6);

    // The right size is whatever the shared sizing says for this snapshot under these rules.
    const expected = floorCents(topUpWanted(before, RULES));
    expect(expected).toBeGreaterThan(RULES.minTopUpUsd);
    expect(hit.rescue).toMatchObject({ action: 'sent', reason: 'OK', grantedUsd: expected, capReason: 'none' });

    expect(w.exchange.sendAttempts).toHaveLength(1);
    expect(w.exchange.sendAttempts[0]).toMatchObject({ from: PAYOUT, to: HOLDER, amountMicro: toMicro(expected), accepted: true });
    expect(sends(w)).toHaveLength(1);
    expect(sends(w)[0]).toMatchObject({ kind: 'rescue', status: 'confirmed', amount: toMicro(expected) });
    const row = rescues(w).find((r) => r.status === 'sent');
    expect(row).toMatchObject({ address: HOLDER, tier: 'bronze', coin: 'SOL', granted: toMicro(expected), cap_reason: 'none' });
    expect(row?.ratio).toBeCloseTo(118.625 / 145, 6);
    expect(poolBalance(w.db, 'protection')).toBe(toMicro(14_000) - toMicro(expected));
    expect(needsRescue(afterTopUp(before, expected), RULES)).toBe(false);
    expectConserved(w);

    // The very next poll sees the top-up and does nothing.
    w.clock.advance(3_000);
    const after = await poll(w);
    expect(after.rescue.action).toBe('none');
    expect(after.snapshot.cross.accountValue).toBeCloseTo(145 + expected, 6);
    expect(w.exchange.sendAttempts).toHaveLength(1);
  });

  describe('rescues per position', () => {
    it('Bronze gets exactly two rescues on one position, then RESCUE_LIMIT', async () => {
      await season(w);
      const first = await nextTrigger(w);
      const second = await nextTrigger(w);
      expect(first.rescue.action).toBe('sent');
      expect(second.rescue.action).toBe('sent');
      // No dollar cap: both were sized in full.
      expect(first.rescue.capReason).toBe('none');
      expect(second.rescue.capReason).toBe('none');
      expect(second.coverage.remainingUsd).toBe(Number.POSITIVE_INFINITY);

      // Healthy again, but the allowance is spent, and the wallet page will say so.
      w.clock.advance(3_000);
      const calm = await poll(w);
      expect(calm.rescue).toMatchObject({ action: 'none', reason: 'RESCUE_LIMIT', atRisk: false });
      expect(wallet(w)?.reason_code).toBe('RESCUE_LIMIT');

      const third = await nextTrigger(w);
      expect(third.rescue).toMatchObject({ action: 'skip', reason: 'RESCUE_LIMIT', atRisk: true });
      expect(third.rescue.wantedUsd).toBeGreaterThan(0);
      expect(sends(w)).toHaveLength(2);
      expect(w.exchange.sendAttempts).toHaveLength(2);
      expect(rescues(w).filter((r) => r.status === 'skipped' && r.skip_reason === 'RESCUE_LIMIT')).toHaveLength(1);

      // It stays watched: the position can still be liquidated, and that is what the refund queue is for.
      expect(third.cls).not.toBe('C0');
      // The same skip is not written again on every poll.
      w.clock.advance(3_000);
      await poll(w);
      expect(rescues(w).filter((r) => r.skip_reason === 'RESCUE_LIMIT')).toHaveLength(1);
      expectConserved(w);
    });

    it('closing the position and opening it again starts the count from zero', async () => {
      await season(w);
      await nextTrigger(w);
      await nextTrigger(w);
      expect((await nextTrigger(w)).rescue.reason).toBe('RESCUE_LIMIT');

      // Closed: the monitor sees it gone.
      w.clock.advance(HOUR);
      w.exchange.setMids({ SOL: 100 });
      w.exchange.setAccount(HOLDER, { cash: 400, positions: [] });
      const flat = await poll(w);
      expect(flat.shrunk).toBe(true);
      expect(w.db.get<PositionRow>('SELECT * FROM positions WHERE address = ?', HOLDER)).toBeUndefined();

      // Opened again: a new position with its own first sighting.
      w.clock.advance(HOUR);
      openSolLong(w);
      await season(w);
      const reopened = w.db.get<PositionRow>('SELECT * FROM positions WHERE address = ? AND coin = ?', HOLDER, 'SOL');
      expect(reopened?.first_seen_ts).toBeGreaterThan(sends(w).at(-1)?.ts_created ?? 0);

      expect((await nextTrigger(w)).rescue.action).toBe('sent');
      expect((await nextTrigger(w)).rescue.action).toBe('sent');
      expect((await nextTrigger(w)).rescue.reason).toBe('RESCUE_LIMIT');
      expect(sends(w)).toHaveLength(4);
    });

    it('flipping from long to short is a new position too; adding size is not', async () => {
      await season(w);
      await nextTrigger(w);
      await nextTrigger(w);

      // Adding size restarts seasoning but keeps the count.
      w.clock.advance(HOUR);
      w.exchange.setMids({ SOL: 100 });
      w.exchange.setAccount(HOLDER, { cash: 800, positions: [cross('SOL', 80, 100)] });
      await season(w);
      expect((await nextTrigger(w)).rescue.reason).toBe('RESCUE_LIMIT');

      w.clock.advance(HOUR);
      w.exchange.setMids({ SOL: 100 });
      w.exchange.setAccount(HOLDER, { cash: 400, positions: [cross('SOL', -50, 100)] });
      const firstSeenBefore = w.db.get<PositionRow>('SELECT * FROM positions WHERE address = ?', HOLDER)?.first_seen_ts;
      await season(w);
      const row = w.db.get<PositionRow>('SELECT * FROM positions WHERE address = ?', HOLDER);
      expect(row?.szi).toBe(-50);
      expect(row?.first_seen_ts).toBeGreaterThan(firstSeenBefore ?? 0);
      // A short loses as the price rises.
      w.clock.advance(HOUR);
      w.exchange.setMids({ SOL: 105.2 });
      const res = await poll(w);
      expect(res.rescue.action).toBe('sent');
    });

    it('Silver gets five', async () => {
      const s = await scene('silver');
      await season(s);
      for (let i = 0; i < 5; i++) expect((await nextTrigger(s)).rescue.action, `rescue ${i + 1}`).toBe('sent');
      expect((await nextTrigger(s)).rescue.reason).toBe('RESCUE_LIMIT');
      expect(sends(s)).toHaveLength(5);
    });

    it('Gold is never limited', async () => {
      const g = await scene('gold');
      await season(g);
      for (let i = 0; i < 8; i++) {
        const res = await nextTrigger(g);
        expect(res.rescue.action, `rescue ${i + 1}`).toBe('sent');
        expect(res.coverage.coverage.rescuesPerPosition).toBeNull();
      }
      expect(sends(g)).toHaveLength(8);
      expect(rescues(g).some((r) => r.skip_reason === 'RESCUE_LIMIT')).toBe(false);
      expectConserved(g);
    });

    it('the sender refuses a rescue past the allowance even if asked directly', async () => {
      await season(w);
      await nextTrigger(w);
      await nextTrigger(w);
      const rescueId = w.db.run(
        `INSERT INTO rescues (address, ts, tier, coin, av, mm, ntl, ratio, buffer, wanted, granted, cap_reason, status)
         VALUES (?, ?, 'bronze', 'SOL', 0, 0, 0, 0.95, 0.004, ?, ?, 'none', 'pending')`,
        HOLDER,
        w.clock.now(),
        toMicro(10),
        toMicro(10),
      ).lastId;
      w.clock.advance(1_000);
      const res = await w.jobs.sender.send({ kind: 'rescue', refId: rescueId, destination: HOLDER, amountMicro: toMicro(10) });
      expect(res).toMatchObject({ status: 'refused', code: 'RESCUE_LIMIT' });
      expect(sends(w)).toHaveLength(2);

      // And a limited tier with no position on record at all is not paid either.
      const other = addr(0x2009);
      addHolder(w, other, BAG.bronze);
      const orphan = w.db.run(
        `INSERT INTO rescues (address, ts, tier, coin, av, mm, ntl, ratio, buffer, wanted, granted, cap_reason, status)
         VALUES (?, ?, 'bronze', 'SOL', 0, 0, 0, 0.95, 0.004, ?, ?, 'none', 'pending')`,
        other,
        w.clock.now(),
        toMicro(10),
        toMicro(10),
      ).lastId;
      expect(await w.jobs.sender.send({ kind: 'rescue', refId: orphan, destination: other, amountMicro: toMicro(10) })).toMatchObject({
        status: 'refused',
        code: 'INVALID',
      });
    });
  });

  describe('pacing', () => {
    it('one rescue takes at most the configured share of the pool', async () => {
      const small = await scene('bronze', {}, 2_000); // protection pool $1,400, so $70 a rescue
      await season(small);
      const res = await nextTrigger(small);
      const pace = (1_400 * RULES.maxRescuePoolPct) / 100;
      expect(topUpWanted(res.snapshot.cross, RULES)).toBeGreaterThan(pace);
      expect(res.rescue).toMatchObject({ action: 'sent', capReason: 'pace', grantedUsd: pace });
      expect(rescues(small).at(-1)).toMatchObject({ status: 'sent', cap_reason: 'pace' });
    });

    it('a trimmed top-up that would leave the account at the trigger is not sent', async () => {
      const tiny = await scene('bronze', {}, 200); // $7 a rescue
      await season(tiny);
      tiny.exchange.setMids({ SOL: 94.5 });
      const res = await poll(tiny);
      expect(res.rescue).toMatchObject({ action: 'skip', reason: 'FUTILE' });
      expect(sends(tiny)).toHaveLength(0);
    });

    it('a trimmed top-up that does too little of the job is not sent, even if it would clear the trigger', async () => {
      // The same $70 a rescue as above, but under rules that only ever send a full rescue.
      const strict = await scene('bronze', { rules: { minRescueSharePct: 100 } }, 2_000);
      await season(strict);
      const res = await nextTrigger(strict);
      const pace = (1_400 * RULES.maxRescuePoolPct) / 100;
      expect(topUpWanted(res.snapshot.cross, RULES)).toBeGreaterThan(pace);
      expect(needsRescue(afterTopUp(res.snapshot.cross, pace), RULES)).toBe(false);
      expect(res.rescue).toMatchObject({ action: 'skip', reason: 'FUTILE' });
      expect(sends(strict)).toHaveLength(0);
      expect(rescues(strict).at(-1)).toMatchObject({ status: 'skipped', skip_reason: 'FUTILE' });
    });

    it('POOL_EMPTY and DAILY_CAP', async () => {
      const poor = await scene('bronze', {}, 5); // protection pool: $3.50
      await season(poor);
      expect((await nextTrigger(poor)).rescue).toMatchObject({ action: 'skip', reason: 'POOL_EMPTY' });
      // Nothing to pay from means nothing to watch for.
      expect(poor.jobs.monitor.syncWallets().holdersWatched).toBe(0);

      const capped = await scene('bronze', { rules: { dailyPoolSpendCapPct: 1 } }, 500); // $3.50 a day
      await season(capped);
      expect((await nextTrigger(capped)).rescue).toMatchObject({ action: 'skip', reason: 'DAILY_CAP' });
    });
  });

  describe('optional dollar budgets', () => {
    let c: World;

    beforeEach(async () => {
      c = await scene('bronze', { rules: CAPPED_RULES }); // $6,000 bag: 3% is $180, capped at $100 a week
      await season(c);
    });

    it('a second trigger is capped by what is left of the weekly budget, and a third gets nothing', async () => {
      const first = await nextTrigger(c);
      expect(first.coverage.coverage.budgetUsd).toBe(100);
      expect(first.rescue).toMatchObject({ action: 'sent', capReason: 'none' });
      const firstUsd = first.rescue.grantedUsd ?? 0;
      expect(firstUsd).toBeLessThan(100);

      const second = await nextTrigger(c);
      expect(topUpWanted(second.snapshot.cross, CAPPED_RULES)).toBeGreaterThan(100 - firstUsd);
      expect(second.rescue).toMatchObject({ action: 'sent', capReason: 'budget' });
      expect(second.rescue.grantedUsd).toBeCloseTo(100 - firstUsd, 2);
      expect(cashMicro(c, HOLDER)).toBe(toMicro(400) + toMicro(firstUsd) + toMicro(second.rescue.grantedUsd ?? 0));

      // Budget spent: at risk again, nothing sent, and the reason is on record.
      const third = await nextTrigger(c);
      expect(third.rescue).toMatchObject({ action: 'skip', reason: 'NO_BUDGET', atRisk: true });
      expect(third.cls).toBe('C0');
      expect(sends(c)).toHaveLength(2);

      // A week later the rescues have left the window and the budget is back.
      c.clock.advance(7 * DAY);
      const later = await poll(c);
      expect(later.coverage.remainingUsd).toBe(100);
      expect(later.rescue.action).toBe('sent');
      expectConserved(c);
    });

    it('a budget too small to lift the account off the trigger is kept for the refund instead', async () => {
      const first = await nextTrigger(c);
      const left = 100 - (first.rescue.grantedUsd ?? 0);
      // Fall far enough that what is left of the budget cannot clear the trigger.
      c.clock.advance(HOUR);
      dropToTrigger(c, HOLDER);
      c.exchange.setMids({ SOL: c.exchange.mid('SOL') - 0.4 });
      const res = await poll(c);
      expect(needsRescue(afterTopUp(res.snapshot.cross, left), CAPPED_RULES)).toBe(true);
      expect(res.rescue).toMatchObject({ action: 'skip', reason: 'FUTILE' });
      expect(sends(c)).toHaveLength(1);
    });
  });

  describe('skips', () => {
    it('UNSEASONED: a position that was just opened', async () => {
      w.exchange.setMids({ SOL: 94.9 });
      const res = await poll(w);
      expect(res.rescue).toMatchObject({ action: 'skip', reason: 'UNSEASONED', atRisk: true });
      expect(sends(w)).toHaveLength(0);
      expect(rescues(w)).toHaveLength(1);
      expect(rescues(w)[0]).toMatchObject({ status: 'skipped', skip_reason: 'UNSEASONED', granted: 0 });
    });

    it('UNSEASONED: adding size restarts seasoning, reducing it does not', async () => {
      await season(w);
      const acc = w.exchange.account(HOLDER);
      acc.positions = [cross('SOL', 80, 100)];
      acc.cash = 640;
      await poll(w);
      const row = w.db.get<PositionRow>('SELECT * FROM positions WHERE address = ? AND coin = ?', HOLDER, 'SOL');
      expect(row).toMatchObject({ seen_count: 1, last_increase_ts: w.clock.now() });
      w.clock.advance(MINUTE);
      w.exchange.setMids({ SOL: 94.9 });
      expect((await poll(w)).rescue.reason).toBe('UNSEASONED');

      w.exchange.setMids({ SOL: 100 });
      await season(w);
      w.exchange.account(HOLDER).positions = [cross('SOL', 50, 100)];
      const reduced = await poll(w);
      expect(reduced.shrunk).toBe(true);
      expect(w.db.get<PositionRow>('SELECT * FROM positions WHERE address = ? AND coin = ?', HOLDER, 'SOL')?.seen_count).toBeGreaterThan(2);
    });

    it('UNCOVERED_MARKETS: most of the risk sits in a market that is not covered', async () => {
      w.exchange.setAccount(HOLDER, { cash: 400, positions: [cross('FARTCOIN', 5000, 1)] });
      await season(w);
      w.exchange.setMids({ FARTCOIN: 0.949 });
      const res = await poll(w);
      expect(res.rescue).toMatchObject({ action: 'skip', reason: 'UNCOVERED_MARKETS' });
      expect(sends(w)).toHaveLength(0);
    });

    it('a "*" in coveredCoins covers every market', async () => {
      const all = await scene('bronze', { rules: { coveredCoins: ['*'] } });
      all.exchange.setAccount(HOLDER, { cash: 400, positions: [cross('FARTCOIN', 5000, 1)] });
      await season(all);
      all.exchange.setMids({ FARTCOIN: 0.949 });
      expect((await poll(all)).rescue.action).toBe('sent');
    });

    it('ISOLATED_ONLY: a top-up cannot reach isolated margin', async () => {
      w.exchange.setAccount(HOLDER, {
        cash: 300,
        positions: [{ coin: 'SOL', szi: 50, entryPx: 100, type: 'isolated', leverage: 10, maxLeverage: 20, isolatedMargin: 500 }],
      });
      await season(w);
      const calm = await poll(w);
      expect(calm.rescue).toMatchObject({ action: 'none', reason: 'ISOLATED_ONLY' });
      w.exchange.setMids({ SOL: 92.6 }); // within 0.6% of the isolated liquidation price
      const res = await poll(w);
      expect(res.rescue).toMatchObject({ action: 'skip', reason: 'ISOLATED_ONLY', atRisk: true });
      expect(sends(w)).toHaveLength(0);
      expect(rescues(w).at(-1)).toMatchObject({ status: 'skipped', skip_reason: 'ISOLATED_ONLY' });
      expect(wallet(w)).toMatchObject({ cross_positions: 0, isolated_positions: 1 });
    });

    it('SELF_INFLICTED: the wallet withdrew more than the shortfall inside the lookback', async () => {
      await season(w);
      w.exchange.setMids({ SOL: 94.9 });
      const shortfall = 237.25 - 145; // twice maintenance less account value at this price
      w.exchange.withdraw(HOLDER, shortfall + 20, { time: w.clock.now() - 2 * HOUR });
      w.exchange.account(HOLDER).cash += shortfall + 20; // keep the scripted numbers; the ledger entry is what matters
      const res = await poll(w);
      expect(topUpWanted(res.snapshot.cross, RULES)).toBeLessThan(shortfall + 20);
      expect(res.rescue).toMatchObject({ action: 'skip', reason: 'SELF_INFLICTED' });
      expect(sends(w)).toHaveLength(0);
    });

    it('a smaller self-outflow is subtracted from the top-up; an old one and an inflow are ignored', async () => {
      await season(w);
      w.exchange.withdraw(HOLDER, 20, { time: w.clock.now() - 2 * HOUR });
      w.exchange.withdraw(HOLDER, 500, { time: w.clock.now() - 30 * HOUR });
      w.exchange.pushLedger(HOLDER, { type: 'deposit', usdc: '900.0' }, { time: w.clock.now() - HOUR });
      w.exchange.account(HOLDER).cash += 520;
      w.exchange.setMids({ SOL: 94.9 });
      const res = await poll(w);
      expect(res.rescue.action).toBe('sent');
      expect(res.rescue.grantedUsd).toBeCloseTo(floorCents(topUpWanted(res.snapshot.cross, RULES) - 20), 2);
    });

    it('SUSPENDED: a suspended wallet gets nothing', async () => {
      await season(w);
      w.db.run('UPDATE wallets SET suspended_until = ? WHERE address = ?', w.clock.now() + DAY, HOLDER);
      w.exchange.setMids({ SOL: 94.9 });
      const res = await poll(w);
      expect(res.rescue).toMatchObject({ action: 'skip', reason: 'SUSPENDED' });
      expect(res.cls).toBe('C0');
      expect(sends(w)).toHaveLength(0);
    });

    it('SUSPENDED: pulling collateral after a rescue suspends coverage', async () => {
      await season(w);
      expect((await nextTrigger(w)).rescue.action).toBe('sent');

      w.clock.advance(2 * HOUR);
      w.exchange.withdraw(HOLDER, 5);
      w.exchange.account(HOLDER).cash += 5;
      w.clock.advance(MINUTE);
      expect(await w.jobs.rescue.postRescueWatch()).toBe(1);
      expect(wallet(w)?.suspended_until).toBe(w.clock.now() + RULES.suspensionDays * DAY);

      const res = await nextTrigger(w);
      expect(res.rescue).toMatchObject({ action: 'skip', reason: 'SUSPENDED' });
      expect(sends(w)).toHaveLength(1);
    });

    it('SUSPENDED: the engine itself catches a post-rescue withdrawal before paying again', async () => {
      await season(w);
      expect((await nextTrigger(w)).rescue.action).toBe('sent');
      w.clock.advance(2 * HOUR);
      w.exchange.withdraw(HOLDER, 5);
      w.exchange.account(HOLDER).cash += 5;
      const res = await nextTrigger(w);
      expect(res.rescue).toMatchObject({ action: 'skip', reason: 'SUSPENDED' });
      expect(sends(w)).toHaveLength(1);
      expect(wallet(w)?.suspended_until).toBeGreaterThan(w.clock.now());
    });

    it('UNSUPPORTED_ACCOUNT_MODE: portfolio margin is not read at all', async () => {
      w.exchange.setAccount(HOLDER, { mode: 'portfolioMargin' });
      await season(w);
      w.exchange.setMids({ SOL: 94.9 });
      const res = await poll(w);
      expect(res.snapshot.supported).toBe(false);
      expect(res.rescue).toMatchObject({ action: 'none', reason: 'UNSUPPORTED_ACCOUNT_MODE' });
      expect(sends(w)).toHaveLength(0);
      expect(wallet(w)).toMatchObject({ account_mode: 'portfolioMargin', reason_code: 'UNSUPPORTED_ACCOUNT_MODE' });
    });

    it('UNSUPPORTED_ACCOUNT_MODE: unified accounts when the owner has excluded them', async () => {
      const ex = makeWorld({ cfg: { unifiedAccounts: 'exclude' } });
      addHolder(ex, HOLDER, BAG.bronze);
      await fund(ex, 20_000);
      openSolLong(ex, HOLDER, 'unifiedAccount');
      await season(ex);
      ex.exchange.setMids({ SOL: 94.9 });
      expect((await poll(ex)).rescue).toMatchObject({ action: 'none', reason: 'UNSUPPORTED_ACCOUNT_MODE' });
      expect(sends(ex)).toHaveLength(0);
    });

    it('STALE_DATA: no prices are arriving, from the stream or over REST', async () => {
      await season(w);
      w.exchange.setMids({ SOL: 94.9 });
      await w.jobs.treasury.runOnce();
      w.clock.advance(11_000);
      const res = await w.jobs.monitor.pollWallet(HOLDER);
      expect(res.rescue).toMatchObject({ action: 'skip', reason: 'STALE_DATA' });
      expect(sends(w)).toHaveLength(0);

      // REST does not answer either: Hyperliquid cannot be heard from, and nothing is sent.
      w.exchange.failNext('allMids', new Error('down'));
      await w.ctx.mids.fallbackTick();
      expect(w.ctx.mids.isStale()).toBe(true);
      w.clock.advance(11 * MINUTE);
      w.exchange.failNext('allMids', new Error('down'));
      await w.ctx.mids.fallbackTick();
      expect((await w.jobs.monitor.pollWallet(HOLDER)).rescue.reason).toBe('STALE_DATA');
      expect(sends(w)).toHaveLength(0);

      // The stream comes back: the rescue goes out.
      expect((await poll(w)).rescue.action).toBe('sent');
    });

    it('a slow stream does not hold a rescue while REST delivers the same prices', async () => {
      await season(w);
      w.exchange.setMids({ SOL: 94.9 });
      await w.jobs.treasury.runOnce();
      // The stream says nothing for longer than the feed tolerates, as when Hyperliquid pushes prices rarely.
      w.clock.advance(11_000);
      await w.ctx.mids.fallbackTick();
      expect(w.ctx.mids.streamQuiet()).toBe(true);
      expect(w.ctx.mids.isStale()).toBe(false);
      expect((await w.jobs.monitor.pollWallet(HOLDER)).rescue.action).toBe('sent');
      expect(sends(w)).toHaveLength(1);
    });

    it('STALE_DATA: the snapshot took too long to arrive', async () => {
      await season(w);
      w.exchange.setMids({ SOL: 94.9 });
      await w.jobs.treasury.runOnce();
      w.exchange.onRead = (method, user) => {
        if (method === 'clearinghouseState' && user === HOLDER) w.clock.advance(2_100);
      };
      const res = await w.jobs.monitor.pollWallet(HOLDER);
      expect(res.rescue).toMatchObject({ action: 'skip', reason: 'STALE_DATA' });
      expect(sends(w)).toHaveLength(0);
    });

    it('PAUSED: the kill file stops a rescue that was otherwise due', async () => {
      await season(w);
      w.exchange.setMids({ SOL: 94.9 });
      w.kill(true);
      const res = await poll(w);
      expect(res.rescue).toMatchObject({ action: 'skip', reason: 'PAUSED' });
      expect(sends(w)).toHaveLength(0);
      expect(w.signer.requests).toHaveLength(0);
      w.kill(false);
      w.clock.advance(3_000);
      expect((await poll(w)).rescue.action).toBe('sent');
    });

    it('PAUSED: a paused keeper sends nothing', async () => {
      await season(w);
      setPaused(w.db, w.clock.now(), 'test', 'paused for a test');
      w.exchange.setMids({ SOL: 94.9 });
      const res = await poll(w);
      expect(res.rescue).toMatchObject({ action: 'skip', reason: 'PAUSED' });
      expect(sends(w)).toHaveLength(0);
    });

    it('a wallet that holds no tier is never paid, and one inside a configured hold time waits', async () => {
      const stranger = addr(0x2002);
      addHolder(w, stranger, 100_000);
      openSolLong(w, stranger);
      await season(w, stranger);
      w.exchange.setMids({ SOL: 94.9 });
      expect((await poll(w, stranger)).rescue).toMatchObject({ action: 'skip', reason: 'NOT_HOLDER' });

      const held = makeWorld({ rules: HOLD_RULES });
      addHolder(held, HOLDER, BAG.bronze, 2 * HOUR);
      await fund(held, 20_000);
      openSolLong(held);
      await season(held);
      held.exchange.setMids({ SOL: 94.9 });
      expect((await poll(held)).rescue).toMatchObject({ action: 'skip', reason: 'HOLD_TOO_SHORT' });
      expect(sends(held)).toHaveLength(0);

      // With no hold time, which is the default, the same wallet is covered from the first block.
      const fresh = makeWorld();
      addHolder(fresh, HOLDER, BAG.bronze, 20 * MINUTE);
      await fund(fresh, 20_000);
      openSolLong(fresh);
      await season(fresh);
      fresh.exchange.setMids({ SOL: 94.9 });
      expect((await poll(fresh)).rescue.action).toBe('sent');
    });

    it('a failed read of the wallet ledger holds the rescue rather than guessing', async () => {
      await season(w);
      w.exchange.setMids({ SOL: 94.9 });
      w.exchange.publishMids();
      await w.jobs.treasury.runOnce();
      w.exchange.failNext('ledgerUpdates', new Error('502'));
      expect((await w.jobs.monitor.pollWallet(HOLDER)).rescue).toMatchObject({ action: 'skip', reason: 'STALE_DATA' });
      expect(sends(w)).toHaveLength(0);
    });
  });

  it('rescues a unified account, read through its spot balance', async () => {
    const u = makeWorld();
    addHolder(u, HOLDER, BAG.bronze);
    await fund(u, 20_000);
    openSolLong(u, HOLDER, 'unifiedAccount');
    await season(u);
    u.exchange.setMids({ SOL: 94.9 });
    const res = await poll(u);
    expect(res.snapshot.mode).toBe('unified');
    expect(res.snapshot.cross.accountValue).toBeCloseTo(145, 6);
    expect(res.rescue.action).toBe('sent');
    expect(res.rescue.grantedUsd).toBe(floorCents(topUpWanted(res.snapshot.cross, RULES)));
    // A unified poll reads spot as well as perp.
    expect(u.exchange.calls.filter((c) => c.method === 'spotState' && c.user === HOLDER).length).toBeGreaterThan(0);
  });

  it('dry-run records what it would send, moves nothing, and does not repeat itself every poll', async () => {
    const watched = addr(0x2003);
    const d = makeWorld({
      cfg: { mode: 'dry-run', watchlist: [watched], watchlistTier: 'silver', payoutAddress: null, dryRunPoolUsd: 100_000 },
      noChain: true,
      signer: () => new DryRunSigner(silentLogger, null),
    });
    await d.jobs.treasury.runOnce(); // creates the virtual pool
    expect(poolBalance(d.db, 'protection')).toBe(toMicro(70_000));
    openSolLong(d, watched);
    d.jobs.monitor.syncWallets();
    expect(d.jobs.monitor.classOf(watched)).toBe('C1');
    await season(d, watched);
    d.exchange.setMids({ SOL: 94.9 });
    const res = await poll(d, watched);
    expect(res.coverage.standIn).toBe(true);
    expect(res.coverage.coverage.rescuesPerPosition).toBe(5);
    expect(res.rescue).toMatchObject({ action: 'would-send' });
    expect(res.rescue.grantedUsd).toBe(floorCents(topUpWanted(res.snapshot.cross, RULES)));

    expect(d.exchange.sendAttempts).toHaveLength(0);
    expect(d.signer.requests).toHaveLength(0);
    expect(sends(d)).toHaveLength(1);
    expect(sends(d)[0]?.status).toBe('dry');
    expect(rescues(d).at(-1)?.status).toBe('would-send');

    d.clock.advance(3_000);
    expect((await poll(d, watched)).rescue.action).toBe('none');
    expect(sends(d)).toHaveLength(1);
  });

  it('classes follow distance to the trigger', () => {
    const at = (accountValue: number) => ({ accountValue, maintenanceMargin: 125, notional: 5000 });
    expect(riskClass(at(400), RULES)).toBe('C2');
    expect(riskClass(at(205), RULES)).toBe('C3'); // buffer 1.6%, under 3x the 0.6% trigger
    expect(riskClass(at(165), RULES)).toBe('C4'); // buffer 0.8%, under 1.5x
    expect(riskMultiple(at(155), RULES)).toBeCloseTo(1, 6);
    // A low-leverage market where the ratio trigger is the nearer one.
    const lowLev = { accountValue: 1000, maintenanceMargin: 835, notional: 5000 };
    expect(riskMultiple(lowLev, RULES)).toBeCloseTo((1 - 0.835) / (1 - RULES.triggerRatio), 6);
  });

  it('wallets with nothing to protect are not polled', async () => {
    const idle = addr(0x2004);
    addHolder(w, idle, BAG.bronze);
    const nobody = addr(0x2005);
    addHolder(w, nobody, 1_000);
    w.jobs.monitor.syncWallets();
    expect(w.jobs.monitor.classOf(HOLDER)).toBe('C1');
    expect(w.jobs.monitor.classOf(idle)).toBe('C1');
    expect(w.jobs.monitor.classOf(nobody)).toBeNull();
    w.clock.advance(60_000);
    w.exchange.publishMids();
    expect(w.jobs.monitor.tick()).toBe(2);
    await flush();
    expect(w.jobs.monitor.classOf(HOLDER)).toBe('C2');
    expect(w.jobs.monitor.classOf(idle)).toBe('C1');
    expect(w.jobs.monitor.nextPollAt(idle)).toBe(w.clock.now() + 10 * MINUTE);
    expect(w.jobs.monitor.nextPollAt(HOLDER)).toBe(w.clock.now() + 120_000);
    expect(w.jobs.monitor.tick()).toBe(0);
  });
});
