import { describe, expect, it } from 'vitest';
import {
  DEFAULT_CONFIG as cfg,
  TRIGGER_ROOM_SHARE,
  afterTopUp,
  estimateSnapshot,
  health,
  marginRatio,
  needsRescue,
  priceBuffer,
  restorableBuffer,
  topUpWanted,
  triggerBuffer,
  triggerBufferOf,
  triggerHealth,
  validateConfig,
  type CrossSnapshot,
} from '../src';

/** A single position of `notional` on a market with `maxLev`, at `ratio`. */
function account(notional: number, maxLev: number, ratio: number): CrossSnapshot {
  const maintenanceMargin = notional / (2 * maxLev);
  return { notional, maintenanceMargin, initialMargin: 2 * maintenanceMargin, accountValue: maintenanceMargin / ratio };
}

describe('margin ratio and buffer', () => {
  it('is 0 with no positions and infinite when value is gone', () => {
    expect(marginRatio({ accountValue: 100, maintenanceMargin: 0, initialMargin: 0, notional: 0 })).toBe(0);
    expect(marginRatio({ accountValue: 0, maintenanceMargin: 10, initialMargin: 20, notional: 800 })).toBe(Infinity);
    expect(priceBuffer({ accountValue: 100, maintenanceMargin: 0, initialMargin: 0, notional: 0 })).toBe(Infinity);
  });

  it('buffer matches (1/r - 1) / (2 * maxLev)', () => {
    const s = account(100_000, 40, 0.85);
    expect(priceBuffer(s)).toBeCloseTo((1 / 0.85 - 1) / 80, 10);
    // 0.85 on a 40x market is only ~0.22% from liquidation.
    expect(priceBuffer(s) * 100).toBeCloseTo(0.2206, 3);
  });

  it('health runs from 1 (safe) to 0 (liquidation)', () => {
    expect(health(account(1000, 20, 0.25))).toBeCloseTo(0.75);
    expect(health(account(1000, 20, 1))).toBe(0);
    expect(health({ accountValue: -5, maintenanceMargin: 10, initialMargin: 20, notional: 400 })).toBe(0);
  });
});

describe('rescue trigger', () => {
  it('does nothing for a flat or healthy account', () => {
    expect(needsRescue({ accountValue: 500, maintenanceMargin: 0, initialMargin: 0, notional: 0 }, cfg)).toBe(false);
    expect(needsRescue(account(100_000, 40, 0.5), cfg)).toBe(false);
  });

  it('fires on the buffer for high-leverage markets before the ratio would', () => {
    // 40x at ratio 0.7: buffer = 0.4286 / 80 = 0.536%, inside the 1.2% trigger
    const s = account(100_000, 40, 0.7);
    expect(marginRatio(s)).toBeLessThan(cfg.triggerRatio);
    expect(needsRescue(s, cfg)).toBe(true);
  });

  it('fires on the ratio for low-leverage markets', () => {
    // 3x at ratio 0.9: buffer is still ~1.85%, but the ratio says act.
    const s = account(100_000, 3, 0.9);
    expect(priceBuffer(s) * 100).toBeGreaterThan(cfg.triggerBufferPct);
    expect(needsRescue(s, cfg)).toBe(true);
  });
});

describe('top-up sizing', () => {
  it.each([
    // The rules as shipped: a rescue at every leverage setting, so nothing is left to refunds for want of room.
    // 36 of the first 42 accounts are at the trigger, and 30 + 4 + 3 + 2 of the second set (33x and under, 34x, 50x, 100x).
    ['at every leverage setting', cfg, 36 + 39, 0],
    // With a least room of 2.4% in force: settings above 33x on a market liquidated at 0.6% are left to refunds.
    ['with a least room in force', { ...cfg, minRestoredBufferPct: 2.4 }, 18 + 6 * 5, 3 * 6 + 3 * 5],
  ])('a full top-up always clears the trigger, wherever the rules allow a rescue at all: %s', (_name, rules, rescued, refunded) => {
    const cfg = rules;
    const roomEnough = (s: CrossSnapshot): boolean => restorableBuffer(s) >= cfg.minRestoredBufferPct / 100;
    let checked = 0;
    let leftToRefunds = 0;
    const check = (s: CrossSnapshot): void => {
      if (!needsRescue(s, cfg)) return;
      // Too little room between the two margins: no rescue is sent (see sizeRescue), so there is nothing to clear.
      if (!roomEnough(s)) {
        leftToRefunds += 1;
        return;
      }
      const x = topUpWanted(s, cfg);
      expect(x).toBeGreaterThan(0);
      expect(needsRescue(afterTopUp(s, x), cfg)).toBe(false);
      checked += 1;
    };
    for (const maxLev of [3, 5, 10, 20, 25, 40, 50]) {
      for (const ratio of [0.7, 0.8, 0.9, 0.95, 0.99, 1.05]) check(account(250_000, maxLev, ratio));
    }
    // And on a market liquidated at 0.6%, by the trader's own leverage setting, from the trigger down to nothing left.
    for (const leverage of [3, 5, 10, 20, 25, 33, 34, 50, 100]) {
      for (const roomPct of [1.2, 0.9, 0.3, 0, -0.2]) {
        check({ notional: 250_000, maintenanceMargin: 1_500, initialMargin: 250_000 / leverage, accountValue: 1_500 + roomPct * 2_500 });
      }
    }
    expect(checked).toBe(rescued);
    expect(leftToRefunds).toBe(refunded);
  });

  it('fires closer to liquidation where a top-up has little to restore, and never where the room is ample', () => {
    // A market liquidated at 0.6%. At 100x a top-up can restore 0.4%, at 50x 1.4%, at 20x 4.4%.
    const at = (leverage: number, roomPct: number): CrossSnapshot => ({
      notional: 100_000,
      maintenanceMargin: 600,
      initialMargin: 100_000 / leverage,
      accountValue: 600 + roomPct * 1_000,
    });
    expect(cfg.minRestoredBufferPct).toBe(0);
    expect(TRIGGER_ROOM_SHARE).toBe(0.5);
    expect(triggerBuffer(at(100, 0.4), cfg)).toBeCloseTo(0.002, 12);
    expect(triggerBuffer(at(50, 1.4), cfg)).toBeCloseTo(0.007, 12);
    // From 2.4% of room up, the rule's own 1.2%: 33x and everything below it is untouched.
    for (const leverage of [33, 20, 10, 3]) expect(triggerBuffer(at(leverage, 1), cfg)).toBe(0.012);
    expect(triggerBufferOf(0.024, cfg)).toBe(0.012);
    expect(triggerBufferOf(0, cfg)).toBe(0.012);

    // 100x: opened with only its required margin it is not at the trigger. It is at half the room, and the top-up doubles it.
    expect(needsRescue(at(100, 0.4), cfg)).toBe(false);
    expect(needsRescue(at(100, 0.21), cfg)).toBe(false);
    const fired = at(100, 0.2);
    expect(needsRescue(fired, cfg)).toBe(true);
    expect(topUpWanted(fired, cfg)).toBeCloseTo(200, 6);
    const after = afterTopUp(fired, topUpWanted(fired, cfg));
    expect(priceBuffer(after)).toBeCloseTo(0.004, 12);
    expect(needsRescue(after, cfg)).toBe(false);

    // With a least room in force the trigger is the rule's own figure at every setting, as it always was.
    const strict = { ...cfg, minRestoredBufferPct: 2.4 };
    expect(triggerBuffer(at(100, 0.4), strict)).toBe(0.012);
    expect(needsRescue(at(100, 0.4), strict)).toBe(true);

    // The meter's mark follows: at 100x the line sits where 0.2% of room is left.
    expect(triggerHealth(cfg, at(100, 0.4))).toBeCloseTo(1 - 600 / 800, 12);
    expect(triggerHealth(strict, at(100, 0.4))).toBeCloseTo(1 - 600 / 1_800, 12);
  });

  it('never lifts value past initial margin at max leverage', () => {
    for (const maxLev of [3, 10, 20, 40, 50]) {
      const s = account(80_000, maxLev, 0.97);
      const after = afterTopUp(s, topUpWanted(s, cfg));
      // ratio >= 0.5 means value <= 2 * maintenance: nothing becomes withdrawable.
      expect(marginRatio(after)).toBeGreaterThanOrEqual(0.5 - 1e-9);
    }
  });

  it('stops at the margin the positions require, whatever the leverage setting', () => {
    // $100,000 on a market liquidated at 0.6%, sitting on the liquidation level.
    const at = (leverage: number): CrossSnapshot => ({
      notional: 100_000,
      maintenanceMargin: 600,
      initialMargin: 100_000 / leverage,
      accountValue: 600,
    });
    // At 10× and at 25× the full 3% target fits under the initial margin.
    expect(topUpWanted(at(10), cfg)).toBeCloseTo(3_000, 6);
    expect(topUpWanted(at(25), cfg)).toBeCloseTo(3_000, 6);
    // At 50× only 1.4% fits, and at 100× only 0.4%.
    expect(topUpWanted(at(50), cfg)).toBeCloseTo(1_400, 6);
    expect(topUpWanted(at(100), cfg)).toBeCloseTo(400, 6);
    expect(restorableBuffer(at(100)) * 100).toBeCloseTo(0.4, 9);
    expect(restorableBuffer(at(25)) * 100).toBeCloseTo(3.4, 9);
    // An account already above its initial margin is never topped up.
    expect(topUpWanted({ ...at(100), accountValue: 1_100 }, cfg)).toBe(0);
    expect(restorableBuffer({ accountValue: 50, maintenanceMargin: 0, initialMargin: 0, notional: 0 })).toBe(0);
  });

  it('wants nothing from a healthy or empty account', () => {
    expect(topUpWanted({ accountValue: 100, maintenanceMargin: 0, initialMargin: 0, notional: 0 }, cfg)).toBe(0);
    expect(topUpWanted(account(10_000, 20, 0.3), cfg)).toBe(0);
  });

  it('scales with position size', () => {
    const small = topUpWanted(account(10_000, 40, 0.95), cfg);
    const big = topUpWanted(account(100_000, 40, 0.95), cfg);
    expect(big / small).toBeCloseTo(10, 6);
  });
});

describe('trigger marker on the health meter', () => {
  it('uses the ratio trigger alone when the account is unknown', () => {
    expect(triggerHealth(cfg)).toBeCloseTo(0.1);
  });
  it('moves earlier for high-leverage accounts', () => {
    expect(triggerHealth(cfg, account(100_000, 40, 0.5))).toBeGreaterThan(0.1);
  });
});

describe('estimating between polls', () => {
  const base = account(100_000, 40, 0.5);
  const positions = [{ coin: 'BTC', szi: 1, refPx: 100_000 }];

  it('is unchanged at the reference price or with no mid', () => {
    expect(estimateSnapshot(base, positions, { BTC: 100_000 })).toEqual(base);
    expect(estimateSnapshot(base, positions, {})).toEqual(base);
  });

  it('a long loses value as price falls; a short gains', () => {
    const down = estimateSnapshot(base, positions, { BTC: 99_000 });
    expect(down.accountValue).toBeCloseTo(base.accountValue - 1000);
    expect(down.maintenanceMargin).toBeCloseTo(base.maintenanceMargin * 0.99);
    expect(down.initialMargin).toBeCloseTo(base.initialMargin * 0.99);
    const short = estimateSnapshot(base, [{ coin: 'BTC', szi: -1, refPx: 100_000 }], { BTC: 99_000 });
    expect(short.accountValue).toBeCloseTo(base.accountValue + 1000);
  });
});

describe('config validation', () => {
  it('accepts the defaults', () => {
    expect(validateConfig(cfg)).toEqual([]);
  });

  it('rejects tiers that reward splitting a bag', () => {
    const bad = {
      ...cfg,
      tiers: [
        { id: 'bronze' as const, name: 'Bronze', minSupplyPct: 0.05, rescuesPerPosition: 2, weeklyCapUsd: 500 },
        { id: 'silver' as const, name: 'Silver', minSupplyPct: 0.25, rescuesPerPosition: 5, weeklyCapUsd: 600 },
      ],
    };
    expect(validateConfig(bad).join(' ')).toMatch(/splitting/);
  });

  it('rejects a bigger tier that is rescued fewer times than a smaller one', () => {
    const tiers = cfg.tiers.map((t) => ({ ...t }));
    tiers[1]!.rescuesPerPosition = 1;
    expect(validateConfig({ ...cfg, tiers }).join(' ')).toMatch(/rescuesPerPosition is lower/);
    tiers[1]!.rescuesPerPosition = 5;
    tiers[2]!.rescuesPerPosition = 3;
    expect(validateConfig({ ...cfg, tiers }).join(' ')).toMatch(/rescuesPerPosition is lower/);
    tiers[2]!.rescuesPerPosition = 0;
    expect(validateConfig({ ...cfg, tiers }).length).toBeGreaterThan(0);
  });

  it('rejects pacing settings that make no sense', () => {
    expect(validateConfig({ ...cfg, maxRescuePoolPct: 0 }).length).toBeGreaterThan(0);
    expect(validateConfig({ ...cfg, maxRescuePoolPct: 101 }).length).toBeGreaterThan(0);
    expect(validateConfig({ ...cfg, dailyPoolSpendCapPct: 0 }).length).toBeGreaterThan(0);
    expect(validateConfig({ ...cfg, minRescueSharePct: -1 }).length).toBeGreaterThan(0);
    expect(validateConfig({ ...cfg, minRescueSharePct: 101 }).length).toBeGreaterThan(0);
    // 0 switches the check off, which is allowed.
    expect(validateConfig({ ...cfg, minRescueSharePct: 0 })).toEqual([]);
  });

  it('rejects a target that would re-fire at once', () => {
    expect(validateConfig({ ...cfg, targetBufferPct: 0.5 }).length).toBeGreaterThan(0);
    expect(validateConfig({ ...cfg, targetRatio: 0.95 }).length).toBeGreaterThan(0);
    expect(validateConfig({ ...cfg, targetRatio: 0 }).length).toBeGreaterThan(0);
    // A low target ratio only asks for more; the top-up is capped at the initial margin regardless.
    expect(validateConfig({ ...cfg, targetRatio: 0.4 })).toEqual([]);
  });

  it('wants the least restorable room above the trigger and within the target, or switched off', () => {
    const rules = { ...cfg, triggerBufferPct: 1.2, targetBufferPct: 3 };
    expect(validateConfig({ ...rules, minRestoredBufferPct: 0 })).toEqual([]);
    expect(validateConfig({ ...rules, minRestoredBufferPct: 2.4 })).toEqual([]);
    expect(validateConfig({ ...rules, minRestoredBufferPct: 3 })).toEqual([]);
    expect(validateConfig({ ...rules, minRestoredBufferPct: 1.2 }).join(' ')).toMatch(/above triggerBufferPct/);
    expect(validateConfig({ ...rules, minRestoredBufferPct: 3.5 }).join(' ')).toMatch(/above targetBufferPct/);
    expect(validateConfig({ ...rules, minRestoredBufferPct: -1 }).length).toBeGreaterThan(0);
  });
});
