import { describe, expect, it } from 'vitest';
import { estimateLiquidationPrice, formatPrice, formatSize, marketPrice, plain, priceDecimals } from '../src';

describe('plain decimal strings', () => {
  it('drops trailing zeros and never uses an exponent', () => {
    expect(plain(1.5, 4)).toBe('1.5');
    expect(plain(100, 2)).toBe('100');
    expect(plain(0.0000012, 8)).toBe('0.0000012');
    expect(plain(-0, 2)).toBe('0');
    expect(() => plain(NaN, 2)).toThrow();
  });
});

describe('order size', () => {
  it('truncates to szDecimals, never rounding up', () => {
    expect(formatSize(0.123456, 5)).toBe('0.12345');
    expect(formatSize(0.99999, 2)).toBe('0.99');
    expect(formatSize(12, 0)).toBe('12');
    expect(formatSize(12.9, 0)).toBe('12');
    expect(formatSize(1.1, 1)).toBe('1.1');
  });
  it('survives float noise', () => {
    expect(formatSize(0.1 + 0.2, 1)).toBe('0.3');
    expect(formatSize(0.29 * 100, 0)).toBe('29');
  });
  it('rejects negatives', () => {
    expect(() => formatSize(-1, 2)).toThrow();
  });
});

describe('order price', () => {
  it('keeps at most five significant figures', () => {
    expect(formatPrice(97123.456, 5)).toBe('97123');
    expect(formatPrice(3456.789, 4)).toBe('3456.8');
    expect(formatPrice(123.4567, 2)).toBe('123.46');
    expect(formatPrice(0.0123456, 0)).toBe('0.012346');
  });

  it('keeps at most 6 - szDecimals decimals', () => {
    // szDecimals 5 leaves one decimal.
    expect(formatPrice(1.23456, 5)).toBe('1.2');
    // szDecimals 0 leaves six.
    expect(formatPrice(0.00001234, 0)).toBe('0.000012');
    expect(formatPrice(0.5, 6)).toBe('1');
  });

  it('allows whole numbers above five figures', () => {
    expect(formatPrice(123456.7, 5)).toBe('123457');
    expect(formatPrice(1_234_567, 3)).toBe('1234567');
  });

  it('rejects zero and negatives', () => {
    expect(() => formatPrice(0, 2)).toThrow();
    expect(() => formatPrice(-5, 2)).toThrow();
  });
});

describe('price decimals for inputs', () => {
  it('follows both rules', () => {
    expect(priceDecimals(97000, 5)).toBe(0);
    expect(priceDecimals(3400, 4)).toBe(1);
    expect(priceDecimals(150, 2)).toBe(2);
    expect(priceDecimals(0.5, 0)).toBe(4);
    expect(priceDecimals(1.5, 5)).toBe(1);
  });
});

describe('market orders', () => {
  it('prices a buy above and a sell below the reference', () => {
    expect(marketPrice(100, true, 0.05, 2)).toBe('105');
    expect(marketPrice(100, false, 0.05, 2)).toBe('95');
    expect(Number(marketPrice(97123, true, 0.01, 5))).toBeGreaterThan(97123);
  });
});

describe('liquidation price estimate', () => {
  it('sits below entry for a long and above for a short', () => {
    const long = estimateLiquidationPrice({ entryPrice: 100, size: 10, side: 1, marginAvailable: 50, maxLeverage: 20 });
    const short = estimateLiquidationPrice({ entryPrice: 100, size: 10, side: -1, marginAvailable: 50, maxLeverage: 20 });
    expect(long).not.toBeNull();
    expect(short).not.toBeNull();
    expect(long!).toBeLessThan(100);
    expect(short!).toBeGreaterThan(100);
  });
  it('matches the documented formula', () => {
    // l = 1/40; long: 100 - 50/10/(1 - 0.025) = 94.8718
    const long = estimateLiquidationPrice({ entryPrice: 100, size: 10, side: 1, marginAvailable: 50, maxLeverage: 20 });
    expect(long!).toBeCloseTo(94.8718, 3);
  });
  it('is null for an empty position', () => {
    expect(estimateLiquidationPrice({ entryPrice: 100, size: 0, side: 1, marginAvailable: 1, maxLeverage: 20 })).toBeNull();
  });
});
