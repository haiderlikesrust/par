import { describe, expect, it } from 'vitest';
import {
  DEFAULT_CONFIG,
  coverageFor,
  heldSince,
  needsRescue,
  afterTopUp,
  refundOwedUsd,
  remainingBudgetUsd,
  sizeRescue,
  tierThreshold,
  type BalanceCheckpoint,
  type CrossSnapshot,
  type ProtectionConfig,
  type RescueInput,
} from '../src';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const ONE = 10n ** 18n;
const SUPPLY = 1_000_000_000n * ONE; // 1B tokens
const NOW = 1_800_000_000_000;

const tokens = (n: number): bigint => BigInt(n) * ONE;

/**
 * The tier sizes these tests are written around: 0.05%, 0.25% and 2% of
 * supply. They are pinned here so that retuning the shipped tiers never
 * changes what a bag of 600,000 tokens means below. The shipped sizes have
 * a test of their own.
 */
const TEST_SIZES = [0.05, 0.25, 2];
const cfg: ProtectionConfig = {
  ...DEFAULT_CONFIG,
  tiers: DEFAULT_CONFIG.tiers.map((t, i) => ({ ...t, minSupplyPct: TEST_SIZES[i] ?? t.minSupplyPct })),
};
const [bronze, silver, gold] = cfg.tiers as [
  (typeof cfg.tiers)[0],
  (typeof cfg.tiers)[0],
  (typeof cfg.tiers)[0],
];

describe('tier thresholds', () => {
  it('are a percent of supply', () => {
    expect(tierThreshold(bronze, SUPPLY)).toBe(tokens(500_000)); // 0.05%
    expect(tierThreshold(silver, SUPPLY)).toBe(tokens(2_500_000)); // 0.25%
    expect(tierThreshold(gold, SUPPLY)).toBe(tokens(20_000_000)); // 2%
  });

  it('ship as 0.1%, 1% and 2% of supply', () => {
    expect(DEFAULT_CONFIG.tiers.map((t) => [t.id, t.minSupplyPct, t.rescuesPerPosition])).toEqual([
      ['bronze', 0.1, 2],
      ['silver', 1, 5],
      ['gold', 2, null],
    ]);
    const [b, s, g] = DEFAULT_CONFIG.tiers;
    if (!b || !s || !g) throw new Error('three tiers expected');
    // Of a supply of one billion: one million, ten million and twenty million tokens.
    expect(tierThreshold(b, SUPPLY)).toBe(tokens(1_000_000));
    expect(tierThreshold(s, SUPPLY)).toBe(tokens(10_000_000));
    expect(tierThreshold(g, SUPPLY)).toBe(tokens(20_000_000));
  });
});

describe('holding age', () => {
  it('starts when the balance first meets the threshold', () => {
    const cps: BalanceCheckpoint[] = [
      { ts: 100, balance: tokens(100_000) },
      { ts: 200, balance: tokens(600_000) },
      { ts: 300, balance: tokens(900_000) },
    ];
    expect(heldSince(cps, tokens(500_000))).toBe(200);
  });

  it('resets on any dip below the threshold', () => {
    const cps: BalanceCheckpoint[] = [
      { ts: 100, balance: tokens(600_000) },
      { ts: 200, balance: tokens(499_999) },
      { ts: 300, balance: tokens(600_000) },
    ];
    expect(heldSince(cps, tokens(500_000))).toBe(300);
  });

  it('is null when the wallet is below the threshold now, or never held', () => {
    expect(heldSince([{ ts: 1, balance: tokens(600_000) }, { ts: 2, balance: 0n }], tokens(500_000))).toBeNull();
    expect(heldSince([], tokens(1))).toBeNull();
  });
});

describe('coverage', () => {
  const held = (n: number, ago: number): BalanceCheckpoint[] => [{ ts: NOW - ago, balance: tokens(n) }];
  /** Rule sets with the optional limits switched on, for owners who want them. */
  const capped = {
    ...cfg,
    bagValueCapPct: 3,
    tiers: [
      { ...bronze, weeklyCapUsd: 100 },
      { ...silver, weeklyCapUsd: 600 },
      { ...gold, minSupplyPct: 1, weeklyCapUsd: 3000 },
    ],
  };
  const slow = { ...capped, minHoldHours: 24, rampDays: 7 };

  it('starts at once, with no dollar limit, by default', () => {
    const c = coverageFor({ checkpoints: held(600_000, 1_000), supply: SUPPLY, bagUsd: 1_000_000, now: NOW }, cfg);
    expect(c.tier?.id).toBe('bronze');
    expect(c.reason).toBe('OK');
    expect(c.startsAt).toBeNull();
    expect(c.ramp).toBe(1);
    expect(c.unlimited).toBe(true);
    expect(c.budgetUsd).toBe(Infinity);
    expect(remainingBudgetUsd(c.budgetUsd, 123_456)).toBe(Infinity);
  });

  it('gives each tier its own number of rescues per position', () => {
    const at = (n: number) => coverageFor({ checkpoints: held(n, 1_000), supply: SUPPLY, bagUsd: 1, now: NOW }, cfg);
    expect(at(600_000).rescuesPerPosition).toBe(2); // Bronze
    expect(at(3_000_000).rescuesPerPosition).toBe(5); // Silver
    expect(at(20_000_000).rescuesPerPosition).toBeNull(); // Gold: no limit
    expect(at(20_000_000).tier?.id).toBe('gold');
    expect(at(100).rescuesPerPosition).toBe(0); // not a holder
  });

  it('covers a wallet in the same instant its tokens arrive', () => {
    const c = coverageFor({ checkpoints: held(20_000_000, 0), supply: SUPPLY, bagUsd: 1_000_000, now: NOW }, cfg);
    expect(c.tier?.id).toBe('gold');
    expect(c.reason).toBe('OK');
  });

  it('applies an optional dollar cap when one is set', () => {
    const c = coverageFor({ checkpoints: held(600_000, 1_000), supply: SUPPLY, bagUsd: 1_000_000, now: NOW }, capped);
    expect(c.unlimited).toBe(false);
    expect(c.budgetUsd).toBeCloseTo(100);
  });

  it('is nothing below Bronze', () => {
    const c = coverageFor({ checkpoints: held(499_999, 30 * DAY), supply: SUPPLY, bagUsd: 9999, now: NOW }, cfg);
    expect(c.tier).toBeNull();
    expect(c.reason).toBe('NOT_HOLDER');
    expect(c.budgetUsd).toBe(0);
  });

  it('waits out a minimum hold when one is set, and says when it ends', () => {
    const c = coverageFor({ checkpoints: held(600_000, 2 * HOUR), supply: SUPPLY, bagUsd: 50_000, now: NOW }, slow);
    expect(c.tier).toBeNull();
    expect(c.balanceTier?.id).toBe('bronze');
    expect(c.reason).toBe('HOLD_TOO_SHORT');
    expect(c.startsAt).toBe(NOW - 2 * HOUR + 24 * HOUR);
  });

  it('ramps to the full budget over rampDays when a ramp is set', () => {
    const at = (ago: number) =>
      coverageFor({ checkpoints: held(600_000, ago), supply: SUPPLY, bagUsd: 1_000_000, now: NOW }, slow);
    expect(at(1 * DAY).budgetUsd).toBeCloseTo(100 / 7);
    expect(at(3.5 * DAY).budgetUsd).toBeCloseTo(50);
    expect(at(7 * DAY).budgetUsd).toBeCloseTo(100);
    expect(at(90 * DAY).budgetUsd).toBeCloseTo(100);
    expect(at(90 * DAY).ramp).toBe(1);
  });

  it('caps the budget at a percent of the bag value when that cap is set', () => {
    // Gold cap is $3000 but 3% of a $20k bag is $600.
    const c = coverageFor({ checkpoints: held(10_000_000, 30 * DAY), supply: SUPPLY, bagUsd: 20_000, now: NOW }, capped);
    expect(c.tier?.id).toBe('gold');
    expect(c.budgetUsd).toBeCloseTo(600);
  });

  it('moving up a tier never lowers a budget already earned', () => {
    // Bronze for 30 days, bought up to Gold 25 hours ago.
    const cps: BalanceCheckpoint[] = [
      { ts: NOW - 30 * DAY, balance: tokens(600_000) },
      { ts: NOW - 25 * HOUR, balance: tokens(10_000_000) },
    ];
    const c = coverageFor({ checkpoints: cps, supply: SUPPLY, bagUsd: 1_000_000, now: NOW }, slow);
    // Gold after 25h ramps to 3000 * 25/168 = ~446, more than Bronze's 100.
    expect(c.tier?.id).toBe('gold');
    expect(c.budgetUsd).toBeCloseTo((3000 * 25) / 168);

    const early = coverageFor(
      { checkpoints: [cps[0]!, { ts: NOW - 2 * HOUR, balance: tokens(10_000_000) }], supply: SUPPLY, bagUsd: 1_000_000, now: NOW },
      slow,
    );
    // Gold is still warming up, so the Bronze budget keeps applying.
    expect(early.tier?.id).toBe('bronze');
    expect(early.balanceTier?.id).toBe('gold');
    expect(early.budgetUsd).toBeCloseTo(100);
  });

  it('with a hold time, a wallet that received tokens starts its own clock', () => {
    const c = coverageFor({ checkpoints: held(10_000_000, 60_000), supply: SUPPLY, bagUsd: 1_000_000, now: NOW }, slow);
    expect(c.tier).toBeNull();
    expect(c.reason).toBe('HOLD_TOO_SHORT');
  });
});

describe('rescue sizing', () => {
  // $100k of BTC at a 20x setting: liquidated at $600 of account value, $5,000 required, and 1% of room left.
  const snapshot: CrossSnapshot = { notional: 100_000, maintenanceMargin: 600, initialMargin: 5_000, accountValue: 1_600 };
  const open: RescueInput = {
    snapshot,
    remainingBudgetUsd: 1e9,
    poolAvailableUsd: 1e9,
    dailyRemainingUsd: 1e9,
    floatAvailableUsd: 1e9,
    recentOutflowUsd: 0,
  };

  it('grants the full amount when nothing limits it', () => {
    const d = sizeRescue(open, cfg);
    expect(d.skip).toBeNull();
    expect(d.capReason).toBe('none');
    expect(d.grantedUsd).toBeLessThanOrEqual(d.wantedUsd);
    expect(d.wantedUsd - d.grantedUsd).toBeLessThan(0.01);
    expect(needsRescue(afterTopUp(snapshot, d.grantedUsd), cfg)).toBe(false);
  });

  it('does nothing for an account that is not at risk', () => {
    const d = sizeRescue({ ...open, snapshot: { ...snapshot, accountValue: 5_000 } }, cfg);
    expect(d.grantedUsd).toBe(0);
    expect(d.skip).toBe('OK');
  });

  it('never exceeds any limit', () => {
    const limits = [0, 3, 5, 50, 400, 900, 1e9];
    for (const b of limits) for (const p of limits) for (const day of limits) for (const f of limits) {
      const d = sizeRescue(
        { ...open, remainingBudgetUsd: b, poolAvailableUsd: p, dailyRemainingUsd: day, floatAvailableUsd: f },
        cfg,
      );
      expect(d.grantedUsd).toBeLessThanOrEqual(Math.min(b, p, day, f, d.wantedUsd) + 1e-9);
      expect(d.grantedUsd === 0 || d.skip === null).toBe(true);
    }
  });

  it('names the limit that stopped it', () => {
    expect(sizeRescue({ ...open, remainingBudgetUsd: 0 }, cfg).skip).toBe('NO_BUDGET');
    expect(sizeRescue({ ...open, poolAvailableUsd: 1 }, cfg).skip).toBe('POOL_EMPTY');
    expect(sizeRescue({ ...open, floatAvailableUsd: 0 }, cfg).skip).toBe('POOL_EMPTY');
    expect(sizeRescue({ ...open, dailyRemainingUsd: 2 }, cfg).skip).toBe('DAILY_CAP');
  });

  it("keeps the payer's own safety limit apart from an empty pool", () => {
    // A wallet that has had its most for the day is told so. The pool is full, and is not called empty.
    expect(sizeRescue({ ...open, limitRemainingUsd: 0 }, cfg).skip).toBe('DAILY_CAP');
    expect(sizeRescue({ ...open, limitRemainingUsd: 2 }, cfg).skip).toBe('DAILY_CAP');
    // Trimmed by it and still worth sending: sent, and the limit is named.
    const d = sizeRescue({ ...open, limitRemainingUsd: 1_500 }, cfg);
    expect(d).toMatchObject({ skip: null, capReason: 'limit', grantedUsd: 1_500 });
    // Trimmed too far to be worth sending: the same rule as for every other limit.
    expect(sizeRescue({ ...open, limitRemainingUsd: 50 }, cfg).skip).toBe('FUTILE');
    // Left out, or above what is wanted, it changes nothing.
    expect(sizeRescue({ ...open, limitRemainingUsd: 1e9 }, cfg)).toEqual(sizeRescue(open, cfg));
    // Never more than it allows, whatever else is open.
    for (const limit of [0, 3, 5, 50, 400, 900, 1e9]) {
      const sized = sizeRescue({ ...open, limitRemainingUsd: limit }, cfg);
      expect(sized.grantedUsd).toBeLessThanOrEqual(limit + 1e-9);
    }
  });

  describe('room to restore', () => {
    // A least room of 2.4%, for a market liquidated at 0.6%: fire 1.2% out, restore 3%, send nothing under 2.4% of room.
    // The keeper ships with that rule switched off; these are the rules for anyone who switches it on.
    const rules = { ...cfg, triggerBufferPct: 1.2, targetBufferPct: 3, minRestoredBufferPct: 2.4 };

    it('ships with no least room, on every market: a rescue at every leverage setting', () => {
      expect(DEFAULT_CONFIG).toMatchObject({ triggerBufferPct: 1.2, targetBufferPct: 3, minRestoredBufferPct: 0 });
      expect(DEFAULT_CONFIG.coveredCoins).toEqual(['*']);
      // Where the room is ample nothing differs from the rules with a least room.
      expect(sizeRescue(at(20), DEFAULT_CONFIG)).toEqual(sizeRescue(at(20), rules));
      // 100x, one percent above liquidation: more than the position requires, so not yet at the trigger.
      expect(sizeRescue(at(100), DEFAULT_CONFIG)).toMatchObject({ skip: 'OK', grantedUsd: 0 });
      // 100x with 0.2% of room left, half of what a top-up can restore: sent, up to the margin the position requires.
      const fired: RescueInput = { ...at(100), snapshot: { ...at(100).snapshot, accountValue: 800 } };
      expect(sizeRescue(fired, DEFAULT_CONFIG)).toMatchObject({ skip: null, wantedUsd: 200, grantedUsd: 200, capReason: 'none' });
      // The tier's allowance still counts, and so does the smallest top-up worth sending: $2,000 at 100x would get $4.
      expect(sizeRescue({ ...fired, rescuesUsed: 2, rescuesAllowed: 2 }, DEFAULT_CONFIG).skip).toBe('RESCUE_LIMIT');
      const small: RescueInput = { ...open, snapshot: { notional: 2_000, maintenanceMargin: 12, initialMargin: 20, accountValue: 16 } };
      expect(sizeRescue(small, DEFAULT_CONFIG)).toMatchObject({ skip: 'TOO_SMALL', grantedUsd: 0 });
    });

    /** $100,000 at a leverage setting, one percent of notional above liquidation. */
    const at = (leverage: number): RescueInput => ({
      ...open,
      snapshot: { notional: 100_000, maintenanceMargin: 600, initialMargin: 100_000 / leverage, accountValue: 1_600 },
    });

    it('rescues where the trader’s own margin leaves room, up to the target', () => {
      const d = sizeRescue(at(20), rules); // room 4.4%
      expect(d.skip).toBeNull();
      expect(d.grantedUsd).toBeCloseTo(2_000, 2); // from 1% of room to 3%
      const tight = sizeRescue(at(30), rules); // room 2.73%: allowed, but capped below the target
      expect(tight.skip).toBeNull();
      expect(tight.grantedUsd).toBeCloseTo(100_000 / 30 - 1_600, 1);
    });

    it('sends nothing where a top-up could not restore the least worth having', () => {
      // 40×: 1.9% of room. 100×: 0.4%. Both are left to the refund queue.
      for (const leverage of [40, 50, 100]) {
        const d = sizeRescue(at(leverage), rules);
        expect(d).toMatchObject({ skip: 'NO_ROOM', grantedUsd: 0 });
      }
      // It is said before any other reason: no tier allowance or pool limit changes it.
      expect(sizeRescue({ ...at(100), rescuesUsed: 5, rescuesAllowed: 2, poolAvailableUsd: 0 }, rules).skip).toBe('NO_ROOM');
    });

    it('says nothing about room while the account is not in danger, and nothing at all when switched off', () => {
      const safe: RescueInput = { ...at(100), snapshot: { ...at(100).snapshot, accountValue: 5_000 } };
      expect(sizeRescue(safe, rules).skip).toBe('OK');
      // Off: the account is never called refund only. One percent above liquidation it is simply not at the trigger yet.
      expect(sizeRescue(at(100), { ...rules, minRestoredBufferPct: 0 }).skip).toBe('OK');
    });
  });

  it('subtracts collateral the wallet withdrew itself', () => {
    const full = sizeRescue(open, cfg);
    const partial = sizeRescue({ ...open, recentOutflowUsd: 200 }, cfg);
    expect(partial.grantedUsd).toBeCloseTo(full.grantedUsd - 200, 1);
    expect(sizeRescue({ ...open, recentOutflowUsd: 1e6 }, cfg).skip).toBe('SELF_INFLICTED');
  });

  it('skips a trimmed top-up that would leave the account at the trigger', () => {
    // Wants $2,000; $50 would not move the account out of danger.
    const d = sizeRescue({ ...open, remainingBudgetUsd: 50 }, cfg);
    expect(d.skip).toBe('FUTILE');
    expect(d.grantedUsd).toBe(0);
  });

  it('sends a trimmed top-up that still clears the trigger', () => {
    const d = sizeRescue({ ...open, remainingBudgetUsd: 1_500 }, cfg);
    expect(d.skip).toBeNull();
    expect(d.capReason).toBe('budget');
    expect(d.grantedUsd).toBe(1_500);
    expect(needsRescue(afterTopUp(snapshot, 1_500), cfg)).toBe(false);
  });

  it('paces the pool: one rescue takes at most its share', () => {
    expect(cfg.maxRescuePoolPct).toBe(25);
    // A quarter of a $6,000 pool is $1,500; the account wants $2,000.
    const d = sizeRescue({ ...open, poolAvailableUsd: 6_000 }, cfg);
    expect(d.skip).toBeNull();
    expect(d.capReason).toBe('pace');
    expect(d.grantedUsd).toBe(1_500);
    // A pool too small to help sends nothing rather than a token amount: a quarter of $2,000 is under half the need.
    expect(sizeRescue({ ...open, poolAvailableUsd: 2_000 }, cfg).skip).toBe('FUTILE');
    // And a quarter of $16 is under the smallest transfer.
    expect(sizeRescue({ ...open, poolAvailableUsd: 16 }, cfg).skip).toBe('POOL_EMPTY');
  });

  describe('a position too large for the pool', () => {
    const rules = { ...cfg, maxRescuePoolPct: 5, minRescueSharePct: 50 };
    // $2M at a 20x setting, a cent inside the line: liquidated at $12,000, and it needs $36,000.
    const big: CrossSnapshot = { notional: 2_000_000, maintenanceMargin: 12_000, initialMargin: 100_000, accountValue: 36_000 - 0.01 };
    const base: RescueInput = { ...open, snapshot: big };

    it('is not sent a rescue that does less than half the job', () => {
      expect(sizeRescue(base, rules).wantedUsd).toBeCloseTo(36_000, 1);

      // A $23,400 pool can give $1,170. That would clear the line by a hair, and it is not sent.
      expect(needsRescue(afterTopUp(big, 1_170), rules)).toBe(false);
      const d = sizeRescue({ ...base, poolAvailableUsd: 23_400 }, rules);
      expect(d.skip).toBe('FUTILE');
      expect(d.grantedUsd).toBe(0);
    });

    it('is rescued once the pool can do at least half', () => {
      // 5% of $360,000 is $18,000, exactly half of what is needed.
      const d = sizeRescue({ ...base, poolAvailableUsd: 360_000 }, rules);
      expect(d.skip).toBeNull();
      expect(d.capReason).toBe('pace');
      expect(d.grantedUsd).toBe(18_000);
      expect(sizeRescue({ ...base, poolAvailableUsd: 359_000 }, rules).skip).toBe('FUTILE');
    });

    it('is judged the same whichever limit did the trimming', () => {
      expect(sizeRescue({ ...base, dailyRemainingUsd: 3_000 }, rules).skip).toBe('FUTILE');
      expect(sizeRescue({ ...base, floatAvailableUsd: 1_000 }, rules).skip).toBe('FUTILE');
      expect(sizeRescue({ ...base, remainingBudgetUsd: 6_000 }, rules).skip).toBe('FUTILE');
      expect(sizeRescue({ ...base, floatAvailableUsd: 20_000 }, rules).grantedUsd).toBe(20_000);
    });

    it('measures the share against what the pool meant to send', () => {
      // The wallet took $30,000 out itself, so the pool means to send $6,000; $4,000 is over half of that.
      const d = sizeRescue({ ...base, recentOutflowUsd: 30_000, floatAvailableUsd: 4_000 }, rules);
      expect(d.skip).toBeNull();
      expect(d.grantedUsd).toBe(4_000);
    });

    it('can be switched off, and can be made stricter', () => {
      const pool = { ...base, poolAvailableUsd: 23_400 };
      expect(sizeRescue(pool, { ...rules, minRescueSharePct: 0 }).grantedUsd).toBe(1_170);
      // At 100% only a full rescue is ever sent.
      expect(sizeRescue({ ...base, floatAvailableUsd: 35_999 }, { ...rules, minRescueSharePct: 100 }).skip).toBe('FUTILE');
      expect(sizeRescue(base, { ...rules, minRescueSharePct: 100 }).skip).toBeNull();
    });
  });

  it('aims for the generous end: back to initial margin at a high leverage setting', () => {
    // At 30x the 3% target does not fit: the ceiling is the $3,333 the position requires.
    const tight: CrossSnapshot = { ...snapshot, initialMargin: 100_000 / 30 };
    const d = sizeRescue({ ...open, snapshot: tight }, cfg);
    expect(d.skip).toBeNull();
    expect(tight.accountValue + d.grantedUsd).toBeCloseTo(3_333.33, 1);
    // At 20x it does, and the top-up stops at the target instead.
    expect(snapshot.accountValue + sizeRescue(open, cfg).grantedUsd).toBeCloseTo(3_600, 2);
  });

  it('stops at the rescues a tier allows per position', () => {
    expect(sizeRescue({ ...open, rescuesUsed: 1, rescuesAllowed: 2 }, cfg).skip).toBeNull();
    expect(sizeRescue({ ...open, rescuesUsed: 2, rescuesAllowed: 2 }, cfg).skip).toBe('RESCUE_LIMIT');
    expect(sizeRescue({ ...open, rescuesUsed: 9, rescuesAllowed: 2 }, cfg).grantedUsd).toBe(0);
    // No limit: any count is fine.
    expect(sizeRescue({ ...open, rescuesUsed: 500, rescuesAllowed: null }, cfg).skip).toBeNull();
    expect(sizeRescue({ ...open, rescuesUsed: 500 }, cfg).skip).toBeNull();
  });

  it('floors to cents', () => {
    const d = sizeRescue(open, cfg);
    expect(Math.round(d.grantedUsd * 100)).toBeCloseTo(d.grantedUsd * 100, 6);
  });
});

describe('refunds and budget', () => {
  it('owes the loss, capped by what is left of the budget', () => {
    expect(refundOwedUsd(250, 600)).toBe(250);
    expect(refundOwedUsd(5000, 600)).toBe(600);
    expect(refundOwedUsd(5000, 0)).toBe(0);
    expect(refundOwedUsd(-10, 600)).toBe(0);
    expect(refundOwedUsd(12.345, 600)).toBe(12.34);
    // With no dollar cap the whole loss is owed.
    expect(refundOwedUsd(48_211.5, Infinity)).toBe(48_211.5);
  });

  it('remaining budget never goes negative', () => {
    expect(remainingBudgetUsd(600, 100)).toBe(500);
    expect(remainingBudgetUsd(600, 900)).toBe(0);
  });
});
