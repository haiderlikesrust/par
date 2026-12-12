import { describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG, priceBuffer, topUpWanted, type CrossSnapshot } from '@app/shared';
import { marginAlarm, marginShortfall, roundUpTidy, suggestedMargin } from '../src/lib/venue/margin';

const cfg = DEFAULT_CONFIG;

/** A $100,000 cross position at 10×: $10,000 required, liquidated at $600, with `value` in the account. */
const account = (value: number): CrossSnapshot => ({
  accountValue: value,
  maintenanceMargin: 600,
  initialMargin: 10_000,
  notional: 100_000,
});

describe('how much margin an account is short of', () => {
  it('is nothing with room to spare, and nothing with no position', () => {
    expect(marginShortfall(account(10_000), cfg)).toBe(0);
    expect(marginShortfall(null, cfg)).toBe(0);
    expect(marginShortfall({ accountValue: 50, maintenanceMargin: 0, initialMargin: 0, notional: 0 }, cfg)).toBe(0);
  });

  it('is what brings the account back to the room a rescue restores', () => {
    const s = account(2_000);
    const short = marginShortfall(s, cfg);
    expect(short).toBeGreaterThan(0);
    const after = { ...s, accountValue: s.accountValue + short };
    expect(priceBuffer(after)).toBeGreaterThanOrEqual(cfg.targetBufferPct / 100 - 1e-12);
    // Where the keeper's own top-up is not held down by the required margin, the two are the same sum.
    expect(short).toBeCloseTo(topUpWanted(s, cfg), 6);
  });

  it('is not held under the required margin, as the pool’s money is', () => {
    // 100×: $1,000 required, liquidated at $600. A rescue may add nothing above $1,000; the trader may.
    const s: CrossSnapshot = { accountValue: 1_000, maintenanceMargin: 600, initialMargin: 1_000, notional: 100_000 };
    expect(topUpWanted(s, cfg)).toBe(0);
    expect(marginShortfall(s, cfg)).toBeGreaterThan(0);
  });
});

describe('a figure a person would type', () => {
  it('rounds up, never down', () => {
    expect(roundUpTidy(0.4)).toBe(1);
    expect(roundUpTidy(7.3)).toBe(8);
    expect(roundUpTidy(37.2)).toBe(38);
    expect(roundUpTidy(372.4)).toBe(380);
    expect(roundUpTidy(3_721)).toBe(3_800);
    for (const v of [0.01, 1, 9.99, 10.01, 99, 101, 999.5, 12_345.67]) expect(roundUpTidy(v)).toBeGreaterThanOrEqual(v);
  });

  it('leaves a tidy figure alone', () => {
    expect(roundUpTidy(8)).toBe(8);
    expect(roundUpTidy(380)).toBe(380);
    expect(roundUpTidy(1_600)).toBe(1_600);
  });

  it('is nothing for nothing', () => {
    expect(roundUpTidy(0)).toBe(0);
    expect(roundUpTidy(-5)).toBe(0);
    expect(roundUpTidy(Number.NaN)).toBe(0);
  });

  it('suggests enough to reach the target, and nothing when there is room', () => {
    const s = account(2_000);
    const add = suggestedMargin(s, cfg);
    expect(add).toBeGreaterThanOrEqual(marginShortfall(s, cfg));
    expect(Number.isInteger(add)).toBe(true);
    expect(suggestedMargin(account(10_000), cfg)).toBe(0);
  });
});

describe('how loud "Add margin" is', () => {
  it('is calm with room to spare or nothing open', () => {
    expect(marginAlarm(account(10_000), cfg)).toBe('calm');
    expect(marginAlarm(null, cfg)).toBe('calm');
  });

  it('is near once the account has less room than a rescue would restore', () => {
    // $600 + 3% of $100,000 is $3,600: below it the account is short, above the line it is not there yet.
    expect(marginAlarm(account(3_700), cfg)).toBe('calm');
    expect(marginAlarm(account(3_000), cfg)).toBe('near');
  });

  it('is at the line where the pool would try a rescue', () => {
    // 1.2% of $100,000 above the $600 it is liquidated at.
    expect(marginAlarm(account(1_790), cfg)).toBe('line');
    expect(marginAlarm(account(700), cfg)).toBe('line');
  });
});
