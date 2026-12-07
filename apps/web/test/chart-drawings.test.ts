import { describe, expect, it } from 'vitest';
import {
  MAX_DRAWINGS,
  distanceToSegment,
  gripAt,
  indexOfTime,
  measure,
  sanitizeDrawings,
  timeOfIndex,
  useDrawings,
  type Drawing,
} from '../src/components/trade/chart/drawings';
import type { Bar } from '../src/components/trade/chart/types';

function bars(...times: number[]): Bar[] {
  return times.map((t) => ({ t, o: 1, h: 1, l: 1, c: 1, v: 0 }));
}

describe('indexOfTime', () => {
  const minute = bars(100, 160, 220);

  it('is a whole number on a candle and a fraction in between', () => {
    expect(indexOfTime(minute, 100, 60)).toBe(0);
    expect(indexOfTime(minute, 160, 60)).toBe(1);
    expect(indexOfTime(minute, 220, 60)).toBe(2);
    expect(indexOfTime(minute, 190, 60)).toBe(1.5);
  });

  it('steps one candle length at a time beyond either end', () => {
    expect(indexOfTime(minute, 280, 60)).toBe(3);
    expect(indexOfTime(minute, 250, 60)).toBe(2.5);
    expect(indexOfTime(minute, 40, 60)).toBe(-1);
  });

  it('spreads a time evenly across a gap in the candles', () => {
    // Candles at 100, 160 and then nothing until 400: 280 is halfway from 160 to 400.
    expect(indexOfTime(bars(100, 160, 400), 280, 60)).toBe(1.5);
  });

  it('is zero when there are no candles', () => {
    expect(indexOfTime([], 500, 60)).toBe(0);
  });
});

describe('timeOfIndex', () => {
  const minute = bars(100, 160, 220);

  it('is the start of the candle at that position', () => {
    expect(timeOfIndex(minute, 0, 60)).toBe(100);
    expect(timeOfIndex(minute, 2, 60)).toBe(220);
  });

  it('carries on beyond either end, and undoes indexOfTime there', () => {
    expect(timeOfIndex(minute, 4, 60)).toBe(340);
    expect(timeOfIndex(minute, -2, 60)).toBe(-20);
    expect(indexOfTime(minute, 340, 60)).toBe(4);
    expect(indexOfTime(minute, -20, 60)).toBe(-2);
  });

  it('has no answer without candles', () => {
    expect(timeOfIndex([], 3, 60)).toBeNull();
  });
});

describe('distanceToSegment', () => {
  it('is the straight drop onto the line when the point is alongside it', () => {
    expect(distanceToSegment({ x: 0, y: 5 }, { x: -10, y: 0 }, { x: 10, y: 0 })).toBe(5);
  });

  it('is the distance to the nearer end when the point is past it', () => {
    // 3 to the right of the end and 4 above it: a 3-4-5 triangle.
    expect(distanceToSegment({ x: 13, y: 4 }, { x: 0, y: 0 }, { x: 10, y: 0 })).toBe(5);
  });

  it('treats a line with no length as a point', () => {
    expect(distanceToSegment({ x: 3, y: 4 }, { x: 0, y: 0 }, { x: 0, y: 0 })).toBe(5);
  });
});

describe('gripAt', () => {
  const a = { x: 100, y: 100 };
  const b = { x: 200, y: 200 };

  it('finds a horizontal line anywhere along its height', () => {
    expect(gripAt('hline', a, a, { x: 5, y: 103 })).toBe('body');
    expect(gripAt('hline', a, a, { x: 900, y: 96 })).toBe('body');
    expect(gripAt('hline', a, a, { x: 100, y: 110 })).toBeNull();
  });

  it('finds the ends of a trend line before its body', () => {
    expect(gripAt('trend', a, b, { x: 101, y: 99 })).toBe('a');
    expect(gripAt('trend', a, b, { x: 198, y: 202 })).toBe('b');
    expect(gripAt('trend', a, b, { x: 150, y: 152 })).toBe('body');
    // 20 pixels off the line.
    expect(gripAt('trend', a, b, { x: 150, y: 180 })).toBeNull();
    // On the line's direction but past its end.
    expect(gripAt('trend', a, b, { x: 230, y: 230 })).toBeNull();
  });

  it('finds a box by its corners, its inside and its edge', () => {
    expect(gripAt('rect', a, b, { x: 100, y: 100 })).toBe('a');
    expect(gripAt('rect', a, b, { x: 200, y: 200 })).toBe('b');
    expect(gripAt('rect', a, b, { x: 150, y: 120 })).toBe('body');
    expect(gripAt('rect', a, b, { x: 204, y: 150 })).toBe('body');
    expect(gripAt('rect', a, b, { x: 215, y: 150 })).toBeNull();
    expect(gripAt('measure', b, a, { x: 150, y: 150 })).toBe('body');
  });
});

describe('measure', () => {
  const minute = bars(100, 160, 220, 280);

  it('gives the price change, the percentage, the candles and the time between two points', () => {
    // 200 -> 210 is +10, which is 5% of 200. From 100 s to 220 s is two candles and 120 000 ms.
    expect(measure({ t: 100, p: 200 }, { t: 220, p: 210 }, minute, 60)).toEqual({
      change: 10,
      percent: 5,
      bars: 2,
      ms: 120_000,
    });
  });

  it('is negative when measured downwards and backwards', () => {
    // 50 -> 40 is -10, which is -20% of 50. Three candles back.
    expect(measure({ t: 280, p: 50 }, { t: 100, p: 40 }, minute, 60)).toEqual({
      change: -10,
      percent: -20,
      bars: -3,
      ms: -180_000,
    });
  });

  it('has no percentage from a price of zero', () => {
    expect(measure({ t: 100, p: 0 }, { t: 160, p: 5 }, minute, 60).percent).toBeNull();
  });
});

describe('sanitizeDrawings', () => {
  const good: Drawing = { id: 'x1', kind: 'trend', a: { t: 100, p: 1 }, b: { t: 200, p: 2 } };

  it('keeps well-formed drawings', () => {
    expect(sanitizeDrawings({ PERP_BTC_USDC: [good] })).toEqual({ PERP_BTC_USDC: [good] });
  });

  it('drops broken entries, repeated ids and markets left with nothing', () => {
    const out = sanitizeDrawings({
      PERP_BTC_USDC: [
        good,
        { ...good },
        { id: 'x2', kind: 'circle', a: { t: 1, p: 1 }, b: { t: 2, p: 2 } },
        { id: 'x3', kind: 'rect', a: { t: 'soon', p: 1 }, b: { t: 2, p: 2 } },
        { id: '', kind: 'rect', a: { t: 1, p: 1 }, b: { t: 2, p: 2 } },
        null,
        'line',
      ],
      PERP_ETH_USDC: [{ kind: 'hline' }],
      PERP_SOL_USDC: 'none',
    });
    expect(out).toEqual({ PERP_BTC_USDC: [good] });
  });

  it('gives a horizontal line its second point when only one was stored', () => {
    const out = sanitizeDrawings({ M: [{ id: 'h', kind: 'hline', a: { t: 5, p: 9 } }] });
    expect(out.M).toEqual([{ id: 'h', kind: 'hline', a: { t: 5, p: 9 }, b: { t: 5, p: 9 } }]);
  });

  it('keeps only the newest when a market has too many', () => {
    const many = Array.from({ length: MAX_DRAWINGS + 5 }, (_, i) => ({ ...good, id: `d${i}` }));
    const out = sanitizeDrawings({ M: many });
    expect(out.M).toHaveLength(MAX_DRAWINGS);
    expect(out.M![0]!.id).toBe('d5');
  });

  it('reads nonsense as no drawings', () => {
    expect(sanitizeDrawings(null)).toEqual({});
    expect(sanitizeDrawings(7)).toEqual({});
  });
});

describe('the drawings store', () => {
  const d1: Drawing = { id: 'a', kind: 'hline', a: { t: 1, p: 10 }, b: { t: 1, p: 10 } };
  const d2: Drawing = { id: 'b', kind: 'rect', a: { t: 1, p: 10 }, b: { t: 9, p: 20 } };

  it('adds, replaces, removes and clears per market', () => {
    const s = () => useDrawings.getState();
    s().add('M1', d1);
    s().add('M1', d2);
    s().add('M2', d1);
    expect(s().bySymbol.M1).toEqual([d1, d2]);

    const moved = { ...d2, b: { t: 12, p: 25 } };
    s().replace('M1', moved);
    expect(s().bySymbol.M1).toEqual([d1, moved]);

    s().remove('M1', 'a');
    expect(s().bySymbol.M1).toEqual([moved]);
    expect(s().bySymbol.M2).toEqual([d1]);

    s().clear('M1');
    expect(s().bySymbol.M1).toBeUndefined();
    expect(s().bySymbol.M2).toEqual([d1]);
  });
});
