import { describe, expect, it } from 'vitest';
import { cleanAmount, pnlAt, stopPastLiquidation, triggerProblem } from '../src/lib/venue/tpsl';

describe('a typed price', () => {
  it('keeps digits and one point, to the market’s decimals', () => {
    expect(cleanAmount('65,432.129', 2)).toBe('65.43');
    expect(cleanAmount('65432.129', 2)).toBe('65432.12');
    expect(cleanAmount('1.2.3', 4)).toBe('1.23');
    expect(cleanAmount('abc', 2)).toBe('');
  });

  it('keeps a half-written number as it is', () => {
    expect(cleanAmount('65432.', 2)).toBe('65432.');
    expect(cleanAmount('', 2)).toBe('');
  });

  it('takes no point where the market takes whole numbers', () => {
    expect(cleanAmount('12.5', 0)).toBe('12');
  });
});

describe('what a price would make or lose', () => {
  it('pays a long above its entry and costs it below', () => {
    expect(pnlAt(true, 60_000, 66_000, 0.5)).toBe(3_000);
    expect(pnlAt(true, 60_000, 57_000, 0.5)).toBe(-1_500);
  });

  it('pays a short below its entry and costs it above', () => {
    expect(pnlAt(false, 60_000, 57_000, 0.5)).toBe(1_500);
    expect(pnlAt(false, 60_000, 66_000, 0.5)).toBe(-3_000);
  });

  it('says nothing while a figure is missing', () => {
    expect(pnlAt(true, 0, 66_000, 0.5)).toBeNull();
    expect(pnlAt(true, 60_000, 0, 0.5)).toBeNull();
    expect(pnlAt(true, 60_000, 66_000, 0)).toBeNull();
    expect(pnlAt(true, 60_000, Number.NaN, 1)).toBeNull();
    expect(pnlAt(true, 60_000, Number.POSITIVE_INFINITY, 1)).toBeNull();
  });
});

describe('a stop the liquidation would beat', () => {
  it('is one at or below a long’s liquidation price', () => {
    expect(stopPastLiquidation(true, 54_000, 55_000)).toBe(true);
    expect(stopPastLiquidation(true, 55_000, 55_000)).toBe(true);
    expect(stopPastLiquidation(true, 56_000, 55_000)).toBe(false);
  });

  it('is one at or above a short’s liquidation price', () => {
    expect(stopPastLiquidation(false, 66_000, 65_000)).toBe(true);
    expect(stopPastLiquidation(false, 64_000, 65_000)).toBe(false);
  });

  it('is never claimed without a liquidation price or a stop', () => {
    expect(stopPastLiquidation(true, 54_000, null)).toBe(false);
    expect(stopPastLiquidation(true, 54_000, undefined)).toBe(false);
    expect(stopPastLiquidation(true, 54_000, 0)).toBe(false);
    expect(stopPastLiquidation(true, 0, 55_000)).toBe(false);
  });
});

describe('which side of the price a trigger belongs', () => {
  it('lets a long take profit above and stop below', () => {
    expect(triggerProblem('tp', true, 60_000, 66_000)).toBeNull();
    expect(triggerProblem('sl', true, 60_000, 57_000)).toBeNull();
  });

  it('lets a short take profit below and stop above', () => {
    expect(triggerProblem('tp', false, 60_000, 57_000)).toBeNull();
    expect(triggerProblem('sl', false, 60_000, 66_000)).toBeNull();
  });

  it('says which way round it has to be', () => {
    expect(triggerProblem('tp', true, 60_000, 57_000)).toMatch(/long.*take profit.*above/);
    expect(triggerProblem('sl', true, 60_000, 66_000)).toMatch(/long.*stop loss.*below/);
    expect(triggerProblem('tp', false, 60_000, 66_000)).toMatch(/short.*take profit.*below/);
    expect(triggerProblem('sl', false, 60_000, 57_000)).toMatch(/short.*stop loss.*above/);
    // A trigger exactly at the price would fire at once.
    expect(triggerProblem('tp', true, 60_000, 60_000)).not.toBeNull();
  });

  it('judges nothing before there is a price to judge', () => {
    expect(triggerProblem('tp', true, 0, 57_000)).toBeNull();
    expect(triggerProblem('sl', true, 60_000, 0)).toBeNull();
  });
});
