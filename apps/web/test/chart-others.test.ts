import type { TradeView } from '@app/shared';
import { describe, expect, it } from 'vitest';
import { BLIP_MAX, BLIP_MIN, blipAction, blipDiameter, blipsOf, placeBlips } from '../src/components/trade/chart/others';
import { intervalOf, type Bar } from '../src/components/trade/chart/types';

const ME = 'MeMeMe1111111111111111111111111111111111111';
const ALICE = 'A1ice2222222222222222222222222222222222222';
const BOB = 'B0b33333333333333333333333333333333333333';

let nextId = 1;
function trade(over: Partial<TradeView> = {}): TradeView {
  const size = over.size ?? 0.1;
  const px = over.px ?? 60_000;
  return {
    id: nextId++,
    ts: Date.UTC(2026, 11, 18, 12, 7, 30),
    address: ALICE,
    username: null,
    coin: 'BTC',
    kind: 'open',
    side: 'long',
    size,
    px,
    pxExact: true,
    valueUsd: size * px,
    sizeAfter: size,
    pnlUsd: null,
    leverage: 10,
    margin: 'cross',
    liquidated: false,
    ...over,
  };
}

/** Candles of `seconds` from `start` (seconds), one after another. */
function bars(start: number, seconds: number, n: number): Bar[] {
  return Array.from({ length: n }, (_, i) => ({ t: start + i * seconds, o: 1, h: 1, l: 1, c: 1, v: 1 }));
}

describe('blipsOf', () => {
  it('keeps only the trades in the market on screen', () => {
    const out = blipsOf([trade({ coin: 'BTC' }), trade({ coin: 'ETH' }), trade({ coin: 'SOL' }), trade({ coin: 'BTC' })], 'BTC', null);
    expect(out).toHaveLength(2);
    expect(out.every((b) => b.px === 60_000)).toBe(true);
  });

  it('matches the coin whatever its case', () => {
    expect(blipsOf([trade({ coin: 'btc' })], 'BTC', null)).toHaveLength(1);
    expect(blipsOf([trade({ coin: 'BTC' })], 'btc', null)).toHaveLength(1);
  });

  it("leaves out the connected wallet's own trades, and keeps everyone's when no wallet is connected", () => {
    const all = [trade({ address: ME }), trade({ address: ALICE }), trade({ address: BOB })];
    expect(blipsOf(all, 'BTC', ME).map((b) => b.address)).toEqual([ALICE, BOB]);
    expect(blipsOf(all, 'BTC', undefined)).toHaveLength(3);
    expect(blipsOf(all, 'BTC', null)).toHaveLength(3);
  });

  it('colours a long up and a short down', () => {
    const [long, short] = blipsOf([trade({ side: 'long' }), trade({ side: 'short' })], 'BTC', null);
    expect(long!.tone).toBe('up');
    expect(short!.tone).toBe('down');
  });

  it("names the trader by username, or by the address shortened", () => {
    const [named, plain] = blipsOf([trade({ username: 'skipper' }), trade({ username: null, address: BOB })], 'BTC', null);
    expect(named!.name).toBe('skipper');
    expect(plain!.name).toBe('B0b3…3333');
  });

  it('skips a trade with no price or no size', () => {
    expect(blipsOf([trade({ px: 0 }), trade({ size: 0 })], 'BTC', null)).toEqual([]);
  });

  it('makes a bigger trade a bigger blip, within a small range', () => {
    const [small, mid, big, huge] = blipsOf(
      [trade({ size: 0.001 }), trade({ size: 0.1 }), trade({ size: 1 }), trade({ size: 100 })],
      'BTC',
      null,
    );
    expect(small!.d).toBe(BLIP_MIN);
    expect(mid!.d).toBeGreaterThan(small!.d);
    expect(big!.d).toBeGreaterThan(mid!.d);
    expect(huge!.d).toBe(BLIP_MAX);
  });

  it('works out the value from size and price when the keeper left it out', () => {
    const [b] = blipsOf([trade({ size: 2, px: 50, valueUsd: Number.NaN })], 'BTC', null);
    expect(b!.valueUsd).toBe(100);
  });
});

describe('blipDiameter', () => {
  it('holds to its smallest and largest sizes', () => {
    expect(blipDiameter(0)).toBe(BLIP_MIN);
    expect(blipDiameter(-5)).toBe(BLIP_MIN);
    expect(blipDiameter(Number.NaN)).toBe(BLIP_MIN);
    expect(blipDiameter(100)).toBe(BLIP_MIN);
    expect(blipDiameter(100_000)).toBe(BLIP_MAX);
    expect(blipDiameter(1e12)).toBe(BLIP_MAX);
  });

  it('grows with the value in between', () => {
    expect(blipDiameter(1_000)).toBeLessThan(blipDiameter(10_000));
    expect(blipDiameter(10_000)).toBeLessThan(BLIP_MAX);
  });
});

describe('placeBlips', () => {
  const start = Date.UTC(2026, 11, 18, 12, 0, 0) / 1000;

  it('puts each trade on the candle that holds its moment, for the candle size on screen', () => {
    const blips = blipsOf([trade({ ts: (start + 7 * 60 + 30) * 1000 })], 'BTC', null);

    const m1 = placeBlips(blips, bars(start, 60, 20), intervalOf('1m'));
    expect(m1[0]).toMatchObject({ index: 7, barTime: start + 7 * 60 });

    const m5 = placeBlips(blips, bars(start, 300, 4), intervalOf('5m'));
    expect(m5[0]).toMatchObject({ index: 1, barTime: start + 300 });

    const m15 = placeBlips(blips, bars(start, 900, 4), intervalOf('15m'));
    expect(m15[0]).toMatchObject({ index: 0, barTime: start });
  });

  it('counts a trade at the very start of a candle as that candle', () => {
    const blips = blipsOf([trade({ ts: (start + 300) * 1000 })], 'BTC', null);
    expect(placeBlips(blips, bars(start, 300, 4), intervalOf('5m'))[0]).toMatchObject({ index: 1, barTime: start + 300 });
  });

  it('leaves off trades from before the candles loaded or after the newest one closes', () => {
    const blips = blipsOf(
      [trade({ ts: (start - 1) * 1000 }), trade({ ts: (start + 4 * 300) * 1000 }), trade({ ts: (start + 3 * 300 + 299) * 1000 })],
      'BTC',
      null,
    );
    const placed = placeBlips(blips, bars(start, 300, 4), intervalOf('5m'));
    expect(placed).toHaveLength(1);
    expect(placed[0]!.index).toBe(3);
  });

  it('places a trade that fell in a gap between candles nowhere', () => {
    // Candles at 0 and 10 minutes only: a trade at minute 7 belongs to no candle on screen.
    const gappy: Bar[] = [bars(start, 300, 1)[0]!, { ...bars(start, 300, 1)[0]!, t: start + 600 }];
    const blips = blipsOf([trade({ ts: (start + 7 * 60) * 1000 })], 'BTC', null);
    expect(placeBlips(blips, gappy, intervalOf('5m'))).toEqual([]);
  });

  it('places nothing with no candles', () => {
    expect(placeBlips(blipsOf([trade()], 'BTC', null), [], intervalOf('1m'))).toEqual([]);
  });
});

describe('blipAction', () => {
  it('says what the trade was', () => {
    expect(blipAction({ kind: 'open', side: 'long' })).toBe('Opened a long');
    expect(blipAction({ kind: 'increase', side: 'short' })).toBe('Added to a short');
    expect(blipAction({ kind: 'reduce', side: 'long' })).toBe('Reduced a long');
    expect(blipAction({ kind: 'close', side: 'short' })).toBe('Closed a short');
  });
});
