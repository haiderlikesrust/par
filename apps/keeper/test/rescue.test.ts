import { afterTopUp, assertConfig, needsRescue, priceBuffer, toMicro, topUpWanted, type TierId } from '@app/shared';
import { beforeEach, describe, expect, it } from 'vitest';
import { DryRunSigner } from '../src/adapters/dryrun-signer';
import { isPaused, poolBalance, rescueHold, setPaused, type PositionRow, type RescueRow, type SendRow, type WalletRow } from '../src/db';
import { READ_EVERY_MS, VENUE_CACHE_MS, riskBand, riskMultiple } from '../src/jobs/monitor';
import { silentLogger } from '../src/log';
import { DAY, HOUR, MINUTE } from '../src/util';
import {
  CAPPED_RULES,
  HOLD_RULES,
  PAYOUT,
  RULES,
  addHolder,
  addr,
  cross,
  dropToTrigger,
  expectConserved,
  flush,
  fund,
  makeWorld,
  openAccount,
  poll as look,
  setMarks,
  venueMicro,
  type Poll,
  type World,
  type WorldOptions,
} from './helpers';

const HOLDER = addr(0x2001);
const SOL = 'PERP_SOL_USDC';
const floorCents = (usd: number): number => Math.floor(usd * 100 + 1e-9) / 100;
/** Whole tokens that put a wallet in each tier (supply is one billion). */
const BAG: Record<TierId, number> = { bronze: 600_000, silver: 3_000_000, gold: 25_000_000 };

/**
 * The scripted account: long 50 SOL at $100 on a 20x setting, with $400 of
 * collateral. The venue liquidates SOL at 0.6% of notional, so the 1.2%
 * price-buffer trigger is reached a little under $93.70 and liquidation is
 * near $92.56. At $93.60 the account is past the trigger: worth $80 against
 * $28.08 of maintenance margin on $4,680 of notional.
 */
function openSolLong(w: World, address = HOLDER, leverage = 20): void {
  openAccount(w, address, 400, [cross('SOL', 50, 100, leverage)]);
}
/** A mark at which the scripted account is past the trigger and well short of liquidation. */
const AT_TRIGGER = 93.6;

/** A world with one holder, a funded pool and the scripted position. */
async function scene(tier: TierId = 'bronze', opts: WorldOptions = {}, fundUsd = 20_000): Promise<World> {
  const w = makeWorld(opts);
  addHolder(w, HOLDER, BAG[tier]);
  await fund(w, fundUsd);
  openSolLong(w);
  return w;
}

/** Looks at the wallet the way the keeper would: fresh marks, a fresh float reading, a scan, then a read of the account. */
const poll = (w: World, address = HOLDER): Promise<Poll> => look(w, address);

/** Everything `poll` does except the read of the account itself, for tests that make that read go wrong. */
async function uptoRead(w: World): Promise<void> {
  w.venue.publishMarks();
  await w.jobs.treasury.runOnce();
  await w.jobs.monitor.scan();
}

/** Two sightings more than five minutes apart: the position is seasoned. */
async function season(w: World, address = HOLDER): Promise<void> {
  await poll(w, address);
  w.clock.advance(3 * MINUTE);
  await poll(w, address);
  w.clock.advance(3 * MINUTE);
}

/** Lets time pass, walks the price down to the trigger and looks. */
async function nextTrigger(w: World, address = HOLDER): Promise<Poll> {
  w.clock.advance(HOUR);
  dropToTrigger(w, address);
  return poll(w, address);
}

const sends = (w: World): SendRow[] => w.db.all<SendRow>('SELECT * FROM sends ORDER BY id');
const rescues = (w: World): RescueRow[] => w.db.all<RescueRow>('SELECT * FROM rescues ORDER BY id');
const wallet = (w: World, address = HOLDER): WalletRow | undefined => w.db.get<WalletRow>('SELECT * FROM wallets WHERE address = ?', address);
const position = (w: World, address = HOLDER): PositionRow | undefined =>
  w.db.get<PositionRow>('SELECT * FROM positions WHERE address = ? AND symbol = ?', address, SOL);

describe('rescue, end to end on the fake venue', () => {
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
    expect(calm.band).toBe('far');
    expect(calm.rescue).toMatchObject({ action: 'none', reason: 'OK', atRisk: false });

    // Marks alone bring the next read forward; they do not send anything.
    w.clock.advance(5_000);
    setMarks(w, { SOL: 96 });
    expect(w.jobs.monitor.reestimate()).toBe(1);
    expect(w.jobs.monitor.bandOf(HOLDER)).toBe('warm');
    w.clock.advance(2_000);
    setMarks(w, { SOL: 94.2 });
    w.jobs.monitor.reestimate();
    expect(w.jobs.monitor.bandOf(HOLDER)).toBe('urgent');
    expect(w.jobs.monitor.nextReadAt(HOLDER)).toBeLessThanOrEqual(w.clock.now());
    expect(sends(w)).toHaveLength(0);

    // Close, but not at the trigger yet.
    const close = await poll(w);
    expect(close.band).toBe('urgent');
    expect(close.rescue.action).toBe('none');
    expect(sends(w)).toHaveLength(0);

    w.clock.advance(3_000);
    setMarks(w, { SOL: AT_TRIGGER });
    const hit = await poll(w);
    const before = hit.cross;
    expect(needsRescue(before, RULES)).toBe(true);
    expect(before.accountValue).toBeCloseTo(80, 6);
    expect(before.maintenanceMargin).toBeCloseTo(28.08, 6);
    expect(before.initialMargin).toBeCloseTo(234, 6);
    expect(before.notional).toBeCloseTo(4680, 6);

    // The right size is whatever the shared sizing says for this snapshot under these rules.
    const expected = floorCents(topUpWanted(before, RULES));
    expect(expected).toBeGreaterThan(RULES.minTopUpUsd);
    expect(hit.rescue).toMatchObject({ action: 'sent', reason: 'OK', grantedUsd: expected, capReason: 'none' });

    // One transaction left the payout wallet: a deposit into the venue naming the holder's own account.
    expect(w.signer.signed).toHaveLength(1);
    expect(w.settlement.landed).toHaveLength(1);
    expect(w.settlement.landed[0]).toMatchObject({
      payer: PAYOUT,
      ok: true,
      payment: { kind: 'margin', owner: HOLDER, accountId: w.venue.accountId(HOLDER), amountMicro: toMicro(expected) },
    });
    expect(sends(w)).toHaveLength(1);
    expect(sends(w)[0]).toMatchObject({ kind: 'rescue', status: 'confirmed', amount: toMicro(expected) });
    const row = rescues(w).find((r) => r.status === 'sent');
    expect(row).toMatchObject({ address: HOLDER, tier: 'bronze', coin: 'SOL', granted: toMicro(expected), cap_reason: 'none' });
    expect(row?.ratio).toBeCloseTo(28.08 / 80, 6);
    // The leverage setting the top-up was decided under is kept: raising it afterwards would free the money.
    expect(JSON.parse(row?.leverage ?? '{}')).toEqual({ [SOL]: 20 });
    expect(poolBalance(w.db, 'protection')).toBe(toMicro(14_000) - toMicro(expected));
    expect(needsRescue(afterTopUp(before, expected), RULES)).toBe(false);
    expectConserved(w);

    // The very next look sees the top-up and does nothing.
    w.clock.advance(3_000);
    const after = await poll(w);
    expect(after.rescue.action).toBe('none');
    expect(after.cross.accountValue).toBeCloseTo(80 + expected, 6);
    expect(w.signer.signed).toHaveLength(1);
    expect(w.settlement.landed).toHaveLength(1);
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
      expect(w.signer.requests).toHaveLength(2);
      expect(w.settlement.landed).toHaveLength(2);
      expect(rescues(w).filter((r) => r.status === 'skipped' && r.skip_reason === 'RESCUE_LIMIT')).toHaveLength(1);

      // It stays watched: the position can still be liquidated, and that is what the refund queue
      // is for. But it is not read at the pace of an account that could be sent something.
      expect(third.band).toBe('warm');
      expect(wallet(w)?.watched).toBe(1);
      // The same skip is not written again at every read.
      w.clock.advance(3_000);
      await poll(w);
      expect(rescues(w).filter((r) => r.skip_reason === 'RESCUE_LIMIT')).toHaveLength(1);
      expectConserved(w);
    });

    it('the last rescue on its way is not a rescue refused: nothing is written until the venue shows it', async () => {
      await season(w);
      expect((await nextTrigger(w)).rescue.action).toBe('sent');
      // The second, and last, takes its half minute to show in the account.
      w.venue.creditDelayMs = 30_000;
      const last = await nextTrigger(w);
      expect(last.rescue.action).toBe('sent');
      expect(sends(w).at(-1)).toMatchObject({ status: 'confirmed', credited_at: null });

      // Five seconds on the account still reads as being at the trigger, and the position has no
      // rescues left. That is the top-up not having arrived, so no "refused" is recorded for it.
      w.clock.advance(5_000);
      const waiting = await poll(w);
      expect(needsRescue(waiting.cross, RULES)).toBe(true);
      expect(waiting.rescue).toMatchObject({ action: 'none', reason: 'OK', atRisk: true });
      expect(rescues(w).filter((r) => r.status === 'skipped')).toHaveLength(0);
      expect(sends(w)).toHaveLength(2);

      // Credited: the account is safe, and from here on the wallet page says the allowance is spent.
      w.clock.advance(30_000);
      await w.jobs.sender.resolveOpen();
      expect(sends(w).at(-1)?.credited_at).toBe(w.clock.now());
      const safe = await poll(w);
      expect(needsRescue(safe.cross, RULES)).toBe(false);
      expect(safe.rescue).toMatchObject({ action: 'none', reason: 'RESCUE_LIMIT', atRisk: false });
      expect(rescues(w).filter((r) => r.status === 'skipped')).toHaveLength(0);

      // The next time it is at the trigger there is nothing on its way, and that is a rescue refused.
      const third = await nextTrigger(w);
      expect(third.rescue).toMatchObject({ action: 'skip', reason: 'RESCUE_LIMIT', atRisk: true });
      expect(rescues(w).filter((r) => r.status === 'skipped' && r.skip_reason === 'RESCUE_LIMIT')).toHaveLength(1);
      expect(sends(w)).toHaveLength(2);
    });

    it('closing the position and opening it again starts the count from zero', async () => {
      await season(w);
      await nextTrigger(w);
      await nextTrigger(w);
      expect((await nextTrigger(w)).rescue.reason).toBe('RESCUE_LIMIT');

      // Closed: the scan sees it gone.
      w.clock.advance(HOUR);
      setMarks(w, { SOL: 100 });
      openAccount(w, HOLDER, 400, []);
      const flat = await poll(w);
      expect(flat.shrunk).toBe(true);
      expect(flat.scan.vanished).toEqual([HOLDER]);
      // One scan that misses a position proves nothing (an answer can come back short). The second takes it off the books.
      expect(position(w)).toBeDefined();
      w.clock.advance(5_000);
      await poll(w);
      expect(position(w)).toBeUndefined();

      // Opened again: a new position with its own first sighting.
      w.clock.advance(HOUR);
      openSolLong(w);
      await season(w);
      expect(position(w)?.first_seen_ts).toBeGreaterThan(sends(w).at(-1)?.ts_created ?? 0);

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
      setMarks(w, { SOL: 100 });
      openAccount(w, HOLDER, 800, [cross('SOL', 80, 100)]);
      await season(w);
      expect((await nextTrigger(w)).rescue.reason).toBe('RESCUE_LIMIT');

      w.clock.advance(HOUR);
      setMarks(w, { SOL: 100 });
      openAccount(w, HOLDER, 400, [cross('SOL', -50, 100)]);
      const firstSeenBefore = position(w)?.first_seen_ts;
      await season(w);
      const row = position(w);
      expect(row?.qty).toBe(-50);
      expect(row?.first_seen_ts).toBeGreaterThan(firstSeenBefore ?? 0);
      // A short loses as the price rises: its trigger is a little over $106, its liquidation near $107.36.
      w.clock.advance(HOUR);
      setMarks(w, { SOL: 106.5 });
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
      expect(topUpWanted(res.cross, RULES)).toBeGreaterThan(pace);
      expect(res.rescue).toMatchObject({ action: 'sent', capReason: 'pace', grantedUsd: pace });
      expect(rescues(small).at(-1)).toMatchObject({ status: 'sent', cap_reason: 'pace' });
    });

    it('a trimmed top-up that would leave the account at the trigger is not sent', async () => {
      const tiny = await scene('bronze', {}, 200); // $7 a rescue
      await season(tiny);
      setMarks(tiny, { SOL: 93.4 });
      const res = await poll(tiny);
      expect(needsRescue(afterTopUp(res.cross, 7), RULES)).toBe(true);
      expect(res.rescue).toMatchObject({ action: 'skip', reason: 'FUTILE' });
      expect(sends(tiny)).toHaveLength(0);
    });

    it('a trimmed top-up that does too little of the job is not sent, even if it would clear the trigger', async () => {
      // The same $70 a rescue as above, but under rules that only ever send a full rescue.
      const strict = await scene('bronze', { rules: { minRescueSharePct: 100 } }, 2_000);
      await season(strict);
      const res = await nextTrigger(strict);
      const pace = (1_400 * RULES.maxRescuePoolPct) / 100;
      expect(topUpWanted(res.cross, RULES)).toBeGreaterThan(pace);
      expect(needsRescue(afterTopUp(res.cross, pace), RULES)).toBe(false);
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

    it("a wallet at the payout wallet's own cap is told so, not that the pool is empty", async () => {
      // A full pool, and a payer that may send this wallet next to nothing.
      const held = await scene('bronze', {
        cfg: { limits: { maxSendMicro: toMicro(0.5), maxDestDailyMicro: toMicro(0.5), maxGlobalDailyMicro: toMicro(100_000) } },
      });
      await season(held);
      const res = await nextTrigger(held);
      expect(res.rescue).toMatchObject({ action: 'skip', reason: 'DAILY_CAP' });
      expect(sends(held)).toHaveLength(0);
      expect(rescues(held).at(-1)).toMatchObject({ status: 'skipped', skip_reason: 'DAILY_CAP' });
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
      expect(topUpWanted(second.cross, CAPPED_RULES)).toBeGreaterThan(100 - firstUsd);
      expect(second.rescue).toMatchObject({ action: 'sent', capReason: 'budget' });
      expect(second.rescue.grantedUsd).toBeCloseTo(100 - firstUsd, 2);
      expect(venueMicro(c, HOLDER)).toBe(toMicro(400) + toMicro(firstUsd) + toMicro(second.rescue.grantedUsd ?? 0));

      // Budget spent: at risk again, nothing sent, and the reason is on record.
      const third = await nextTrigger(c);
      expect(third.rescue).toMatchObject({ action: 'skip', reason: 'NO_BUDGET', atRisk: true });
      expect(third.band).toBe('off');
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
      setMarks(c, { SOL: c.venue.mark(SOL) - 0.4 });
      const res = await poll(c);
      expect(needsRescue(afterTopUp(res.cross, left), CAPPED_RULES)).toBe(true);
      expect(res.rescue).toMatchObject({ action: 'skip', reason: 'FUTILE' });
      expect(sends(c)).toHaveLength(1);
    });
  });

  describe('skips', () => {
    it('UNSEASONED: a position that was just opened', async () => {
      setMarks(w, { SOL: AT_TRIGGER });
      const res = await poll(w);
      expect(res.rescue).toMatchObject({ action: 'skip', reason: 'UNSEASONED', atRisk: true });
      expect(sends(w)).toHaveLength(0);
      expect(rescues(w)).toHaveLength(1);
      expect(rescues(w)[0]).toMatchObject({ status: 'skipped', skip_reason: 'UNSEASONED', granted: 0 });
    });

    it('with no waiting time, a new position is rescued at its second sighting, seconds after it opened', async () => {
      const r = await scene('gold', { rules: { seasoningMinutes: 0 } });
      setMarks(r, { SOL: AT_TRIGGER });

      // First sighting: the scan has seen it once, so it still waits.
      const first = await poll(r);
      expect(position(r)).toMatchObject({ seen_count: 1 });
      expect(first.rescue).toMatchObject({ action: 'skip', reason: 'UNSEASONED', atRisk: true });
      expect(sends(r)).toHaveLength(0);

      // Five seconds on, the next scan: no minutes have passed, and the rescue goes out.
      r.clock.advance(5_000);
      const second = await poll(r);
      expect(position(r)).toMatchObject({ seen_count: 2 });
      expect(second.rescue).toMatchObject({ action: 'sent' });
      expect(sends(r)).toHaveLength(1);
    });

    it('with no waiting time, adding size still starts the count of sightings again', async () => {
      const r = await scene('gold', { rules: { seasoningMinutes: 0 } });
      await poll(r);
      r.clock.advance(5_000);
      await poll(r);
      expect(position(r)).toMatchObject({ seen_count: 2 });

      // It grows at the trigger: the larger position has been seen once, and is not rescued on that sighting.
      r.clock.advance(5_000);
      openAccount(r, HOLDER, 640, [cross('SOL', 80, 100)]);
      setMarks(r, { SOL: AT_TRIGGER });
      const grown = await poll(r);
      expect(position(r)).toMatchObject({ seen_count: 1 });
      expect(grown.rescue).toMatchObject({ action: 'skip', reason: 'UNSEASONED' });
      expect(sends(r)).toHaveLength(0);
    });

    it('UNSEASONED: adding size restarts seasoning, reducing it does not', async () => {
      await season(w);
      openAccount(w, HOLDER, 640, [cross('SOL', 80, 100)]);
      await poll(w);
      expect(position(w)).toMatchObject({ seen_count: 1, last_increase_ts: w.clock.now() });
      w.clock.advance(MINUTE);
      setMarks(w, { SOL: AT_TRIGGER });
      expect((await poll(w)).rescue.reason).toBe('UNSEASONED');

      setMarks(w, { SOL: 100 });
      await season(w);
      openAccount(w, HOLDER, 640, [cross('SOL', 50, 100)]);
      const reduced = await poll(w);
      expect(reduced.shrunk).toBe(true);
      expect(position(w)?.seen_count).toBeGreaterThan(2);
    });

    it('UNCOVERED_MARKETS: most of the risk sits in a market that is not covered', async () => {
      // 100 HYPE at $50 on a 10x setting: its trigger is a little under $47.77.
      openAccount(w, HOLDER, 400, [cross('HYPE', 100, 50, 10)]);
      await season(w);
      setMarks(w, { HYPE: 47.6 });
      const res = await poll(w);
      expect(needsRescue(res.cross, RULES)).toBe(true);
      expect(res.rescue).toMatchObject({ action: 'skip', reason: 'UNCOVERED_MARKETS' });
      expect(sends(w)).toHaveLength(0);
    });

    it('a "*" in coveredCoins covers every market', async () => {
      const all = await scene('bronze', { rules: { coveredCoins: ['*'] } });
      openAccount(all, HOLDER, 400, [cross('HYPE', 100, 50, 10)]);
      await season(all);
      setMarks(all, { HYPE: 47.6 });
      expect((await poll(all)).rescue.action).toBe('sent');
    });

    it('ISOLATED_ONLY: a top-up cannot reach isolated margin', async () => {
      // 50 SOL at $100 with a tenth of it as its own margin: liquidated near $90.54.
      openAccount(w, HOLDER, 300, [{ symbol: SOL, qty: 50, entryPx: 100, leverage: 10, margin: 'isolated' }]);
      await season(w);
      const calm = await poll(w);
      expect(calm.rescue).toMatchObject({ action: 'none', reason: 'ISOLATED_ONLY' });
      setMarks(w, { SOL: 91.2 }); // within 1.2% of the isolated liquidation price
      const res = await poll(w);
      expect(res.rescue).toMatchObject({ action: 'skip', reason: 'ISOLATED_ONLY', atRisk: true });
      expect(sends(w)).toHaveLength(0);
      expect(rescues(w).at(-1)).toMatchObject({ status: 'skipped', skip_reason: 'ISOLATED_ONLY' });
      expect(wallet(w)).toMatchObject({ cross_positions: 0, isolated_positions: 1 });
    });

    it('SELF_INFLICTED: the wallet withdrew more than the shortfall inside the lookback', async () => {
      await season(w);
      setMarks(w, { SOL: AT_TRIGGER });
      const shortfall = 168.48 - 80; // the value that restores a 3% buffer, less the account value at this price
      // The venue paid the holder out two hours ago. The scripted account is left as it is: the withdrawal is what matters.
      w.settlement.pushVenueWithdrawal(HOLDER, toMicro(shortfall + 20), w.clock.now() - 2 * HOUR);
      const res = await poll(w);
      expect(topUpWanted(res.cross, RULES)).toBeLessThan(shortfall + 20);
      expect(res.rescue).toMatchObject({ action: 'skip', reason: 'SELF_INFLICTED' });
      expect(sends(w)).toHaveLength(0);
    });

    it('a smaller self-outflow is subtracted from the top-up; an old one and an inflow are ignored', async () => {
      await season(w);
      w.settlement.pushVenueWithdrawal(HOLDER, toMicro(20), w.clock.now() - 2 * HOUR);
      w.settlement.pushVenueWithdrawal(HOLDER, toMicro(500), w.clock.now() - 30 * HOUR);
      // USDC arriving in the holder's wallet from somewhere else is not a withdrawal from the venue.
      w.settlement.credit(HOLDER, toMicro(900));
      setMarks(w, { SOL: AT_TRIGGER });
      const res = await poll(w);
      expect(res.rescue.action).toBe('sent');
      expect(res.rescue.grantedUsd).toBeCloseTo(floorCents(topUpWanted(res.cross, RULES) - 20), 2);
    });

    it('SUSPENDED: a suspended wallet gets nothing', async () => {
      await season(w);
      w.db.run('UPDATE wallets SET suspended_until = ? WHERE address = ?', w.clock.now() + DAY, HOLDER);
      setMarks(w, { SOL: AT_TRIGGER });
      const res = await poll(w);
      expect(res.rescue).toMatchObject({ action: 'skip', reason: 'SUSPENDED' });
      expect(res.band).toBe('off');
      expect(sends(w)).toHaveLength(0);
    });

    it('SUSPENDED: pulling collateral after a rescue suspends coverage', async () => {
      await season(w);
      expect((await nextTrigger(w)).rescue.action).toBe('sent');

      w.clock.advance(2 * HOUR);
      w.settlement.pushVenueWithdrawal(HOLDER, toMicro(5));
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
      w.settlement.pushVenueWithdrawal(HOLDER, toMicro(5));
      const res = await nextTrigger(w);
      expect(res.rescue).toMatchObject({ action: 'skip', reason: 'SUSPENDED' });
      expect(sends(w)).toHaveLength(1);
      expect(wallet(w)?.suspended_until).toBeGreaterThan(w.clock.now());
    });

    it('SUSPENDED: raising a leverage setting after a rescue ends cover, as a withdrawal does', async () => {
      const g = await scene('gold');
      await season(g);
      expect((await nextTrigger(g)).rescue.action).toBe('sent');

      // Lowering the setting, or putting it back where it was, frees nothing.
      g.clock.advance(HOUR);
      g.venue.setLeverage(HOLDER, SOL, 10);
      expect((await poll(g)).scan.suspended).toEqual([]);
      g.clock.advance(HOUR);
      g.venue.setLeverage(HOLDER, SOL, 20);
      expect((await poll(g)).scan.suspended).toEqual([]);
      expect(wallet(g)?.suspended_until).toBeNull();

      // Raising it lowers the margin the position has to keep, which frees the top-up to be withdrawn
      // or traded with. The scan sees it: no read of the account is needed.
      g.clock.advance(HOUR);
      g.venue.setLeverage(HOLDER, SOL, 25);
      await uptoRead(g);
      expect(wallet(g)).toMatchObject({ watched: 0, reason_code: 'SUSPENDED', suspended_until: g.clock.now() + RULES.suspensionDays * DAY });
      expect(g.jobs.monitor.bandOf(HOLDER)).toBe('off');

      const res = await nextTrigger(g);
      expect(res.rescue).toMatchObject({ action: 'skip', reason: 'SUSPENDED' });
      expect(sends(g)).toHaveLength(1);
    });

    it('a leverage setting raised once the watch after a rescue is over changes nothing', async () => {
      const g = await scene('gold');
      await season(g);
      expect((await nextTrigger(g)).rescue.action).toBe('sent');
      g.clock.advance(RULES.postRescueWatchHours * HOUR + MINUTE);
      g.venue.setLeverage(HOLDER, SOL, 25);
      expect((await poll(g)).scan.suspended).toEqual([]);
      expect(wallet(g)?.suspended_until).toBeNull();
      expect((await nextTrigger(g)).rescue.action).toBe('sent');
    });

    it('NO_ACCOUNT: a holder with no trading account at the venue is not a rescue candidate, and the wallet says why', async () => {
      const bare = addr(0x2006);
      addHolder(w, bare, BAG.bronze);
      w.venue.autoOpen = false;
      const res = await poll(w, bare);
      expect(res.snapshot.exists).toBe(false);
      expect(res.rescue).toMatchObject({ action: 'none', reason: 'NO_ACCOUNT', atRisk: false });
      expect(res.band).toBe('idle');
      expect(sends(w)).toHaveLength(0);
      expect(rescues(w)).toHaveLength(0);
      expect(wallet(w, bare)).toMatchObject({ has_account: 0, reason_code: 'NO_ACCOUNT', cross_positions: 0 });
      // It is looked at again at the slow pace, in case it opens one.
      expect(w.jobs.monitor.nextReadAt(bare)).toBe(w.clock.now() + READ_EVERY_MS.idle);
    });

    it('NO_ROOM: a 100x account is refund only whatever its tier, and cover starts by itself once the setting is lowered', async () => {
      const r = makeWorld();
      addHolder(r, HOLDER, BAG.gold);
      await fund(r, 20_000);
      // At 100x the margin the position requires (1%) sits 0.4% above the level it is liquidated at (0.6%).
      openAccount(r, HOLDER, 150, [cross('SOL', 50, 100, 100)]);
      await season(r);
      const calm = await poll(r);
      expect(calm.rescue).toMatchObject({ action: 'none', reason: 'NO_ROOM', atRisk: false });
      expect(calm.band).toBe('idle');
      expect(wallet(r)?.restorable).toBeCloseTo(0.004, 9);

      // Well past where the trigger is, and not liquidated: nothing is sent, and nothing is written
      // either. This is how the account stands for as long as the position is open, not an emergency.
      setMarks(r, { SOL: 98 });
      const res = await poll(r);
      expect(needsRescue(res.cross, RULES)).toBe(true);
      expect(res.cross.accountValue).toBeGreaterThan(res.cross.maintenanceMargin);
      expect(res.rescue).toMatchObject({ action: 'none', reason: 'NO_ROOM', atRisk: false });
      expect(res.band).toBe('idle');
      expect(sends(r)).toHaveLength(0);
      expect(rescues(r)).toHaveLength(0);
      expect(wallet(r)).toMatchObject({ watched: 1, reason_code: 'NO_ROOM' });

      // The holder lowers the setting to 20x: the next read finds room, and the rescue goes out.
      r.clock.advance(3_000);
      r.venue.setLeverage(HOLDER, SOL, 20);
      const roomy = await poll(r);
      expect(roomy.rescue).toMatchObject({ action: 'sent', grantedUsd: floorCents(topUpWanted(roomy.cross, RULES)) });
      expect(sends(r)).toHaveLength(1);
    });

    it('with no least room, a 100x account is rescued: at half the room a top-up can restore, up to the margin it must hold', async () => {
      const r = makeWorld({ rules: { minRestoredBufferPct: 0 } });
      addHolder(r, HOLDER, BAG.gold);
      await fund(r, 20_000);
      // $5,000 of SOL at 100x: 1% required, liquidated at 0.6%, so a top-up can restore 0.4% of room.
      openAccount(r, HOLDER, 150, [cross('SOL', 50, 100, 100)]);
      await season(r);
      const calm = await poll(r);
      expect(calm.rescue).toMatchObject({ action: 'none', atRisk: false });
      expect(calm.rescue.reason).not.toBe('NO_ROOM');
      expect(wallet(r)?.restorable).toBeCloseTo(0.004, 9);
      expect(wallet(r)?.reason_code).not.toBe('NO_ROOM');

      // 0.42% of room: inside the rule's 1.2%, but more than half of what a top-up could restore. Nothing is sent yet.
      setMarks(r, { SOL: 98 });
      const near = await poll(r);
      expect(priceBuffer(near.cross)).toBeLessThan(r.ctx.rules.triggerBufferPct / 100);
      expect(needsRescue(near.cross, r.ctx.rules)).toBe(false);
      expect(sends(r)).toHaveLength(0);

      // 0.12% of room: the rescue goes out, and lifts the account to the margin the position requires, no further.
      r.clock.advance(3_000);
      setMarks(r, { SOL: 97.7 });
      const res = await poll(r);
      expect(needsRescue(res.cross, r.ctx.rules)).toBe(true);
      const wanted = floorCents(topUpWanted(res.cross, r.ctx.rules));
      expect(wanted).toBeCloseTo(res.cross.initialMargin - res.cross.accountValue, 1);
      expect(wanted).toBeGreaterThan(r.ctx.rules.minTopUpUsd);
      expect(res.rescue).toMatchObject({ action: 'sent', grantedUsd: wanted });
      expect(sends(r)).toHaveLength(1);
      expect(rescues(r)).toHaveLength(1);
    });

    it('STALE_DATA: no prices are arriving, from the stream or over REST', async () => {
      await season(w);
      setMarks(w, { SOL: AT_TRIGGER });
      await uptoRead(w);
      w.clock.advance(11_000);
      const res = await w.jobs.monitor.readAccount(HOLDER);
      expect(res.rescue).toMatchObject({ action: 'skip', reason: 'STALE_DATA' });
      expect(sends(w)).toHaveLength(0);

      // REST does not answer either: the venue cannot be heard from, and nothing is sent.
      w.venue.failNext('marks', new Error('down'));
      await w.ctx.marks.fallbackTick();
      expect(w.ctx.marks.isStale()).toBe(true);
      w.clock.advance(11 * MINUTE);
      w.venue.failNext('marks', new Error('down'));
      await w.ctx.marks.fallbackTick();
      expect((await w.jobs.monitor.readAccount(HOLDER)).rescue.reason).toBe('STALE_DATA');
      expect(sends(w)).toHaveLength(0);

      // The stream comes back: the rescue goes out.
      expect((await poll(w)).rescue.action).toBe('sent');
    });

    it('a slow stream does not hold a rescue while REST delivers the same prices', async () => {
      await season(w);
      setMarks(w, { SOL: AT_TRIGGER });
      await uptoRead(w);
      // The stream says nothing for longer than the feed tolerates, as when the venue pushes prices rarely.
      w.clock.advance(11_000);
      await w.ctx.marks.fallbackTick();
      expect(w.ctx.marks.streamQuiet()).toBe(true);
      expect(w.ctx.marks.isStale()).toBe(false);
      expect((await w.jobs.monitor.readAccount(HOLDER)).rescue.action).toBe('sent');
      expect(sends(w)).toHaveLength(1);
    });

    it('STALE_DATA: the snapshot took too long to arrive', async () => {
      await season(w);
      setMarks(w, { SOL: AT_TRIGGER });
      await uptoRead(w);
      w.venue.onRead = (method, owner) => {
        if (method === 'account' && owner === HOLDER) w.clock.advance(2_100);
      };
      const res = await w.jobs.monitor.readAccount(HOLDER);
      expect(res.rescue).toMatchObject({ action: 'skip', reason: 'STALE_DATA' });
      expect(sends(w)).toHaveLength(0);
    });

    it('STALE_DATA: an answer the venue served from its cache is not acted on, and the account is read again once the cache has run out', async () => {
      await season(w);
      setMarks(w, { SOL: AT_TRIGGER });
      await uptoRead(w);
      // The venue produced this answer four seconds before it was asked: the account may have changed since.
      w.venue.answerAgeMs = 4_000;
      const res = await w.jobs.monitor.readAccount(HOLDER);
      expect(res.rescue).toMatchObject({ action: 'skip', reason: 'STALE_DATA', atRisk: true });
      expect(sends(w)).toHaveLength(0);
      // Not at the pace of its band: as soon as the cache can have a newer answer, a second from now.
      expect(w.jobs.monitor.nextReadAt(HOLDER)).toBe(w.clock.now() - 4_000 + VENUE_CACHE_MS);

      w.venue.answerAgeMs = 0;
      w.clock.advance(1_000);
      expect((await w.jobs.monitor.readAccount(HOLDER)).rescue.action).toBe('sent');
      expect(sends(w)).toHaveLength(1);
    });

    it('PAUSED: the kill file stops a rescue that was otherwise due', async () => {
      await season(w);
      setMarks(w, { SOL: AT_TRIGGER });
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
      setMarks(w, { SOL: AT_TRIGGER });
      const res = await poll(w);
      expect(res.rescue).toMatchObject({ action: 'skip', reason: 'PAUSED' });
      expect(sends(w)).toHaveLength(0);
    });

    it('a rescue the venue has not shown: no second one for that wallet, and after five minutes none for anybody until it shows', async () => {
      const other = addr(0x2002);
      addHolder(w, other, BAG.bronze);
      openSolLong(w, other);
      await season(w);
      w.venue.holdCredits = true;
      setMarks(w, { SOL: AT_TRIGGER });
      expect((await poll(w)).rescue.action).toBe('sent');
      expect(sends(w)).toHaveLength(1);
      expect(sends(w)[0]).toMatchObject({ kind: 'rescue', status: 'confirmed', credited_at: null });

      // The money has left the wallet and the account does not show it: still at the trigger, and still one transfer.
      w.clock.advance(3_000);
      const again = await poll(w);
      expect(needsRescue(again.cross, RULES)).toBe(true);
      expect(again.rescue).toMatchObject({ action: 'none', atRisk: true });
      expect(sends(w)).toHaveLength(1);
      expect(w.signer.requests).toHaveLength(1);

      // Five minutes on it is still missing. Another holder is at the trigger too (the same scans
      // have seasoned its position) and is not sent anything either.
      w.clock.advance(6 * MINUTE);
      await w.jobs.sender.resolveOpen();
      expect(rescueHold(w.db).held).toBe(true);
      expect(isPaused(w.db)).toBe(false);
      expect((await poll(w, other)).rescue).toMatchObject({ action: 'skip', reason: 'PAUSED' });
      expect(sends(w)).toHaveLength(1);
      expect(w.signer.requests).toHaveLength(1);

      // The venue shows it at last: the first wallet is safe on the one transfer it got, and the other is rescued.
      w.venue.releaseCredits();
      await w.jobs.sender.resolveOpen();
      expect(rescueHold(w.db).held).toBe(false);
      expect(sends(w)[0]?.credited_at).toBe(w.clock.now());
      w.clock.advance(3_000);
      const safe = await poll(w);
      expect(needsRescue(safe.cross, RULES)).toBe(false);
      expect(safe.rescue.action).toBe('none');
      expect((await poll(w, other)).rescue.action).toBe('sent');
      expect(sends(w).map((s) => s.destination)).toEqual([HOLDER, other]);
      expectConserved(w);
    });

    it('a wallet that holds no tier is never paid, and one inside a configured hold time waits', async () => {
      const stranger = addr(0x2002);
      addHolder(w, stranger, 100_000);
      openSolLong(w, stranger);
      await season(w, stranger);
      setMarks(w, { SOL: AT_TRIGGER });
      expect((await poll(w, stranger)).rescue).toMatchObject({ action: 'skip', reason: 'NOT_HOLDER' });

      const held = makeWorld({ rules: HOLD_RULES });
      addHolder(held, HOLDER, BAG.bronze, 2 * HOUR);
      await fund(held, 20_000);
      openSolLong(held);
      await season(held);
      setMarks(held, { SOL: AT_TRIGGER });
      expect((await poll(held)).rescue).toMatchObject({ action: 'skip', reason: 'HOLD_TOO_SHORT' });
      expect(sends(held)).toHaveLength(0);

      // With no hold time, which is the default, the same wallet is covered from the first block.
      const fresh = makeWorld();
      addHolder(fresh, HOLDER, BAG.bronze, 20 * MINUTE);
      await fund(fresh, 20_000);
      openSolLong(fresh);
      await season(fresh);
      setMarks(fresh, { SOL: AT_TRIGGER });
      expect((await poll(fresh)).rescue.action).toBe('sent');
    });

    it("a failed read of the wallet's withdrawals holds the rescue rather than guessing", async () => {
      await season(w);
      setMarks(w, { SOL: AT_TRIGGER });
      await uptoRead(w);
      w.settlement.failNext('venueWithdrawals', new Error('502'));
      expect((await w.jobs.monitor.readAccount(HOLDER)).rescue).toMatchObject({ action: 'skip', reason: 'STALE_DATA' });
      expect(sends(w)).toHaveLength(0);
    });
  });

  it('dry-run records what it would send, moves nothing, and does not repeat itself at every read', async () => {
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
    expect(d.jobs.monitor.bandOf(watched)).toBe('idle');
    await season(d, watched);
    setMarks(d, { SOL: AT_TRIGGER });
    const res = await poll(d, watched);
    expect(res.coverage.standIn).toBe(true);
    expect(res.coverage.coverage.rescuesPerPosition).toBe(5);
    expect(res.rescue).toMatchObject({ action: 'would-send' });
    expect(res.rescue.grantedUsd).toBe(floorCents(topUpWanted(res.cross, RULES)));

    expect(d.settlement.broadcasts).toHaveLength(0);
    expect(d.settlement.landed).toHaveLength(0);
    expect(d.signer.requests).toHaveLength(0);
    expect(sends(d)).toHaveLength(1);
    expect(sends(d)[0]?.status).toBe('dry');
    expect(rescues(d).at(-1)?.status).toBe('would-send');

    d.clock.advance(3_000);
    expect((await poll(d, watched)).rescue.action).toBe('none');
    expect(sends(d)).toHaveLength(1);
  });

  it('bands follow distance to the trigger', () => {
    // The scripted account at $100: $30 of maintenance margin on $5,000.
    const at = (accountValue: number) => ({ accountValue, maintenanceMargin: 30, initialMargin: 250, notional: 5000 });
    expect(riskBand(at(400), RULES)).toBe('far'); // buffer 7.4%, over six times the 1.2% trigger
    expect(riskBand(at(200), RULES)).toBe('warm'); // buffer 3.4%, under 3x
    expect(riskBand(at(115), RULES)).toBe('urgent'); // buffer 1.7%, under 1.5x
    expect(riskMultiple(at(90), RULES)).toBeCloseTo(1, 6);
    // A market with a high maintenance rate, where the ratio trigger is the nearer one.
    const thin = { accountValue: 1000, maintenanceMargin: 835, initialMargin: 1670, notional: 5000 };
    expect(riskMultiple(thin, RULES)).toBeCloseTo((1 - 0.835) / (1 - RULES.triggerRatio), 6);
  });

  it('wallets with nothing to protect are not read', async () => {
    const idle = addr(0x2004);
    addHolder(w, idle, BAG.bronze);
    const nobody = addr(0x2005);
    addHolder(w, nobody, 1_000);
    w.jobs.monitor.syncWallets();
    expect(w.jobs.monitor.bandOf(HOLDER)).toBe('idle');
    expect(w.jobs.monitor.bandOf(idle)).toBe('idle');
    expect(w.jobs.monitor.bandOf(nobody)).toBeNull();
    w.clock.advance(60_000);
    w.venue.publishMarks();
    // Both covered wallets get their first read; the wallet under every tier never gets one.
    expect(w.jobs.monitor.tick()).toBe(2);
    await flush();
    expect(w.venue.reads.filter((r) => r.method === 'account').map((r) => r.owner).sort()).toEqual([HOLDER, idle].sort());
    expect(w.jobs.monitor.bandOf(HOLDER)).toBe('far');
    expect(w.jobs.monitor.bandOf(idle)).toBe('idle');
    expect(w.jobs.monitor.nextReadAt(idle)).toBe(w.clock.now() + READ_EVERY_MS.idle);
    expect(w.jobs.monitor.nextReadAt(HOLDER)).toBe(w.clock.now() + READ_EVERY_MS.far);
    expect(w.jobs.monitor.tick()).toBe(0);
  });
});
