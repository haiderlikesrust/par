import type { PositionView } from '@app/shared';
import { describe, expect, it } from 'vitest';
import {
  atChartPrice,
  bucketLiquidations,
  liqLevelsOf,
  liqTotals,
  niceStep,
  type LiqLevel,
} from '../src/components/trade/chart/liquidations';

const ME = 'MeMeMe1111111111111111111111111111111111111';
const ALICE = 'A1ice2222222222222222222222222222222222222';

function position(over: Partial<PositionView> = {}): PositionView {
  return {
    address: ALICE,
    tier: null,
    coin: 'BTC',
    side: 'long',
    size: 1,
    valueUsd: 50_000,
    entryPx: 50_000,
    markPx: 50_000,
    liqPx: 48_000,
    distancePct: 4,
    leverage: 20,
    margin: 'cross',
    reach: 'none',
    openedAt: 0,
    checkedAt: 0,
    ...over,
  };
}

const level = (px: number, over: Partial<LiqLevel> = {}): LiqLevel => ({ px, ofMark: null, side: 'long', valueUsd: 100, rescuable: false, ...over });

describe('liqLevelsOf', () => {
  it('keeps the market on screen, whatever its case', () => {
    expect(liqLevelsOf([position(), position({ coin: 'ETH' })], 'btc', null)).toHaveLength(1);
  });

  it('leaves out the wallet looking at the chart', () => {
    expect(liqLevelsOf([position({ address: ME }), position()], 'BTC', ME)).toHaveLength(1);
  });

  it('leaves out a position with no liquidation price or no size', () => {
    const none = [position({ liqPx: null }), position({ liqPx: 0 }), position({ valueUsd: 0 }), position({ liqPx: Number.NaN })];
    expect(liqLevelsOf(none, 'BTC', null)).toEqual([]);
  });

  it('knows which ones the pool can rescue first', () => {
    const out = liqLevelsOf([position({ reach: 'rescue' }), position({ reach: 'refund' }), position()], 'BTC', null);
    expect(out.map((l) => l.rescuable)).toEqual([true, false, false]);
  });
});

describe('atChartPrice', () => {
  it('keeps each level as far from the price on the chart as it was from its own mark', () => {
    const [l] = atChartPrice(liqLevelsOf([position()], 'BTC', null), 40_000);
    expect(l!.px).toBeCloseTo(38_400);
  });

  it('drops what cannot be placed', () => {
    expect(atChartPrice([level(48_000)], 40_000)).toEqual([]);
    expect(atChartPrice([level(48_000, { ofMark: 0.96 })], 0)).toEqual([]);
  });
});

describe('niceStep', () => {
  it('rounds up to a round number', () => {
    expect([0.7, 1, 1.4, 2.2, 3, 7, 83, 0.00031].map(niceStep)).toEqual([1, 1, 2, 2.5, 5, 10, 100, 0.0005]);
  });

  it('gives nothing for a range that makes no sense', () => {
    expect([0, -1, Number.NaN, Number.POSITIVE_INFINITY].map(niceStep)).toEqual([0, 0, 0, 0]);
  });
});

describe('bucketLiquidations', () => {
  it('adds up what lies in the same step, by side, lowest price first', () => {
    const out = bucketLiquidations(
      [level(48_120), level(47_010, { valueUsd: 30 }), level(48_180, { side: 'short', valueUsd: 40, rescuable: true })],
      100,
    );
    expect(out).toEqual([
      { lo: 47_000, hi: 47_100, longUsd: 30, shortUsd: 0, totalUsd: 30, count: 1, rescuable: 0 },
      { lo: 48_100, hi: 48_200, longUsd: 100, shortUsd: 40, totalUsd: 140, count: 2, rescuable: 1 },
    ]);
  });

  it('puts a price on the line between two steps in the upper one, small decimals included', () => {
    expect(bucketLiquidations([level(48_100)], 100)[0]!.lo).toBe(48_100);
    expect(bucketLiquidations([level(0.3)], 0.1)[0]!.lo).toBeCloseTo(0.3);
  });

  it('loses no money, however it is grouped', () => {
    const levels = Array.from({ length: 50 }, (_, i) => level(40_000 + i * 137, { side: i % 2 ? 'long' : 'short', valueUsd: i + 1 }));
    const { longUsd, shortUsd } = liqTotals(levels);
    for (const step of [50, 200, 1_000]) {
      expect(bucketLiquidations(levels, step).reduce((sum, b) => sum + b.totalUsd, 0)).toBe(longUsd + shortUsd);
    }
  });

  it('draws nothing without a step', () => {
    expect(bucketLiquidations([level(48_000)], 0)).toEqual([]);
  });
});
