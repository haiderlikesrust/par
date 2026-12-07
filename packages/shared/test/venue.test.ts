import { describe, expect, it } from 'vitest';
import {
  coinOf,
  coveredCrossShare,
  crossSnapshot,
  imrFor,
  liquidationPrice,
  maxLeverageOf,
  mmrFor,
  priceAtBuffer,
  priceBuffer,
  rescueLeverageCap,
  restorableBuffer,
  type MarketSpec,
  type OpenPosition,
} from '../src';

/** Orderly's rules for its three 100× markets, as its public API gave them on 2026-12-06. */
const BTC: MarketSpec = { symbol: 'PERP_BTC_USDC', baseImr: 0.01, baseMmr: 0.006, imrFactor: 9.1e-8 };
const ETH: MarketSpec = { symbol: 'PERP_ETH_USDC', baseImr: 0.01, baseMmr: 0.006, imrFactor: 1.724e-7 };
const SOL: MarketSpec = { symbol: 'PERP_SOL_USDC', baseImr: 0.01, baseMmr: 0.006, imrFactor: 1.0667e-6 };
const specOf = (symbol: string): MarketSpec | undefined => [BTC, ETH, SOL].find((s) => s.symbol === symbol);

const pos = (symbol: string, qty: number, markPx: number, leverage: number, margin: 'cross' | 'isolated' = 'cross'): OpenPosition => ({
  symbol,
  qty,
  markPx,
  entryPx: null,
  leverage,
  margin,
});

describe('margin rates', () => {
  it('initial margin follows the trader’s setting, never below the market’s base rate', () => {
    expect(imrFor(BTC, 10_000, 100)).toBeCloseTo(0.01, 12);
    expect(imrFor(BTC, 10_000, 50)).toBeCloseTo(0.02, 12);
    expect(imrFor(BTC, 10_000, 25)).toBeCloseTo(0.04, 12);
    expect(imrFor(BTC, 10_000, 1)).toBe(1);
    // A setting above the market's maximum cannot lower it further.
    expect(imrFor(BTC, 10_000, 500)).toBeCloseTo(0.01, 12);
    expect(maxLeverageOf(BTC)).toBe(100);
  });

  it('maintenance margin ignores the setting', () => {
    expect(mmrFor(BTC, 10_000)).toBe(0.006);
    expect(mmrFor(SOL, 50_000)).toBe(0.006);
  });

  it('both rise for very large positions, and stay in the same proportion', () => {
    // SOL's factor passes its 1% base at about $92,000 of notional.
    expect(imrFor(SOL, 90_000, 100)).toBeCloseTo(0.01, 12);
    const big = 1_000_000;
    const imr = imrFor(SOL, big, 100);
    expect(imr).toBeCloseTo(1.0667e-6 * big ** 0.8, 12);
    expect(imr).toBeGreaterThan(0.06);
    expect(mmrFor(SOL, big) / imr).toBeCloseTo(0.6, 12);
    // BTC stays at its base rates until about $2M.
    expect(imrFor(BTC, 1_900_000, 100)).toBeCloseTo(0.01, 12);
    expect(imrFor(BTC, 5_000_000, 100)).toBeGreaterThan(0.02);
  });

  it('names the coin of a market', () => {
    expect(coinOf('PERP_BTC_USDC')).toBe('BTC');
    expect(coinOf('PERP_1000PEPE_USDC')).toBe('1000PEPE');
    expect(coinOf('BTC')).toBe('BTC');
  });
});

describe('the cross account', () => {
  it('adds up cross positions and leaves isolated ones out', () => {
    const s = crossSnapshot(
      2_000,
      [pos('PERP_BTC_USDC', 0.5, 46_000, 50), pos('PERP_ETH_USDC', -10, 1_450, 20), pos('PERP_SOL_USDC', 100, 60, 100, 'isolated')],
      specOf,
    );
    expect(s).not.toBeNull();
    expect(s!.notional).toBeCloseTo(23_000 + 14_500, 9);
    expect(s!.maintenanceMargin).toBeCloseTo(37_500 * 0.006, 9);
    expect(s!.initialMargin).toBeCloseTo(23_000 * 0.02 + 14_500 * 0.05, 9);
    expect(s!.accountValue).toBe(2_000);
  });

  it('has no positions to speak of when all are isolated or closed', () => {
    const s = crossSnapshot(500, [pos('PERP_BTC_USDC', 0, 46_000, 10), pos('PERP_SOL_USDC', 5, 60, 10, 'isolated')], specOf);
    expect(s).toEqual({ accountValue: 500, maintenanceMargin: 0, initialMargin: 0, notional: 0 });
    expect(priceBuffer(s!)).toBe(Infinity);
  });

  it('refuses to guess a market it has no rules for', () => {
    expect(crossSnapshot(500, [pos('PERP_NEW_USDC', 1, 10, 5)], specOf)).toBeNull();
  });

  it('leaves 0.4% of room at 100× and 4.4% at 20×', () => {
    const at = (leverage: number) => crossSnapshot(1_000, [pos('PERP_BTC_USDC', 1, 50_000, leverage)], specOf)!;
    expect(restorableBuffer(at(100)) * 100).toBeCloseTo(0.4, 9);
    expect(restorableBuffer(at(20)) * 100).toBeCloseTo(4.4, 9);
  });

  it('measures the share of cross notional in covered coins', () => {
    const list = [pos('PERP_BTC_USDC', 1, 40_000, 10), pos('PERP_DOGE_USDC', 100_000, 0.1, 10), pos('PERP_ETH_USDC', 50, 1_000, 10, 'isolated')];
    expect(coveredCrossShare(list, ['BTC', 'ETH'])).toBeCloseTo(40_000 / 50_000, 12);
    expect(coveredCrossShare(list, ['*'])).toBe(1);
    expect(coveredCrossShare([], ['BTC'])).toBe(1);
  });
});

/**
 * Real accounts, read from Orderly's public API on 2026-12-06 (addresses left
 * out). `ratio` is Orderly's own margin ratio; account value for margin
 * purposes is that ratio times total notional. `estLiq` is the liquidation
 * price Orderly itself showed.
 */
describe('against live Orderly accounts', () => {
  const cases: { name: string; ratio: number; positions: (OpenPosition & { estLiq: number })[] }[] = [
    {
      name: 'one long at 100×',
      ratio: 0.322279723873,
      positions: [{ ...pos('PERP_BTC_USDC', 0.09466, 46_631.2, 100), estLiq: 31_793.67177074 }],
    },
    {
      name: 'one long at 25×',
      ratio: 0.264865290161,
      positions: [{ ...pos('PERP_BTC_USDC', 0.09961, 46_631.2, 25), estLiq: 34_486.24901388 }],
    },
    {
      name: 'a long and a short at 100×',
      ratio: 0.371948882381,
      positions: [
        { ...pos('PERP_BTC_USDC', 0.03, 46_632.9, 100), estLiq: 25_895.52900737 },
        { ...pos('PERP_ETH_USDC', -0.2, 1_454.39, 100), estLiq: 4_527.99957753 },
      ],
    },
    {
      // Part of this account's collateral is not USDC, so its balance overstates what counts: the ratio is the measure.
      name: 'one long at 100× with discounted collateral',
      ratio: 0.162343151591,
      positions: [{ ...pos('PERP_BTC_USDC', 0.06775, 46_631.2, 100), estLiq: 39_296.72437577 }],
    },
    {
      name: 'one long at 50×, 0.9% from liquidation',
      ratio: 0.01542466874,
      positions: [{ ...pos('PERP_BTC_USDC', 0.0502, 46_624.1, 50), estLiq: 46_182.03088751 }],
    },
  ];

  for (const c of cases) {
    it(`reproduces Orderly’s liquidation price: ${c.name}`, () => {
      const notional = c.positions.reduce((s, p) => s + Math.abs(p.qty) * p.markPx, 0);
      const snapshot = crossSnapshot(c.ratio * notional, c.positions, specOf)!;
      for (const p of c.positions) {
        const ours = liquidationPrice(snapshot, p, mmrFor(specOf(p.symbol)!, Math.abs(p.qty) * p.markPx))!;
        // Within a hundredth of a percent: the mark moved between Orderly's two answers.
        expect(Math.abs(ours / p.estLiq - 1)).toBeLessThan(1e-4);
      }
    });
  }

  it('reads the distance to liquidation straight off the ratio', () => {
    const c = cases[4]!;
    const p = c.positions[0]!;
    const snapshot = crossSnapshot(c.ratio * Math.abs(p.qty) * p.markPx, c.positions, specOf)!;
    // Margin ratio 1.54% less the 0.6% maintenance rate: 0.94% of notional left.
    expect(priceBuffer(snapshot) * 100).toBeCloseTo(1.542466874 - 0.6, 6);
    // And at a 50× setting there is 1.4% of room in all, so a 2.4% floor leaves it to refunds.
    expect(restorableBuffer(snapshot) * 100).toBeCloseTo(1.4, 9);
  });
});

describe('the price where the pool steps in', () => {
  /** Moves one position's market to `px` and takes the account's numbers again. */
  const repriced = (accountValue: number, positions: OpenPosition[], symbol: string, px: number) => {
    let av = accountValue;
    const moved = positions.map((p) => {
      if (p.symbol !== symbol) return p;
      av += p.qty * (px - p.markPx);
      return { ...p, markPx: px };
    });
    return crossSnapshot(av, moved, specOf)!;
  };

  it('is the liquidation price when no room is asked for', () => {
    const p = pos('PERP_BTC_USDC', 0.5, 46_000, 20);
    const s = crossSnapshot(1_500, [p], specOf)!;
    const mmr = mmrFor(BTC, 0.5 * 46_000);
    expect(priceAtBuffer(s, p, mmr, 0)).toBe(liquidationPrice(s, p, mmr));
  });

  it('leaves exactly the asked-for room at that price, long or short, alone or beside another position', () => {
    const accounts: { av: number; positions: OpenPosition[] }[] = [
      { av: 1_500, positions: [pos('PERP_BTC_USDC', 0.5, 46_000, 20)] },
      { av: 900, positions: [pos('PERP_ETH_USDC', -8, 1_450, 25)] },
      { av: 2_400, positions: [pos('PERP_BTC_USDC', 0.4, 46_000, 20), pos('PERP_SOL_USDC', -150, 61.5, 10)] },
    ];
    for (const a of accounts) {
      const s = crossSnapshot(a.av, a.positions, specOf)!;
      for (const p of a.positions) {
        const mmr = mmrFor(specOf(p.symbol)!, Math.abs(p.qty) * p.markPx);
        const line = priceAtBuffer(s, p, mmr, 0.012)!;
        // A long is in trouble below the mark, a short above it.
        expect(Math.sign(line - p.markPx)).toBe(p.qty > 0 ? -1 : 1);
        expect(priceBuffer(repriced(a.av, a.positions, p.symbol, line)) * 100).toBeCloseTo(1.2, 6);
        // The pool steps in before liquidation, never after it.
        const liq = liquidationPrice(s, p, mmr)!;
        expect(Math.abs(line - p.markPx)).toBeLessThan(Math.abs(liq - p.markPx));
      }
    }
  });

  it('has no answer for a position of no size', () => {
    const s = crossSnapshot(100, [], specOf)!;
    expect(priceAtBuffer(s, { qty: 0, markPx: 46_000 }, 0.006, 0.012)).toBeNull();
  });
});

describe('the highest leverage a rescue can reach', () => {
  it('is 33× on a market liquidated at 0.6% when a rescue must restore 2.4%', () => {
    expect(rescueLeverageCap(BTC, 0.024)).toBe(33);
    // The setting it names passes the keeper's own test, and the next one up fails it.
    const room = (leverage: number) =>
      restorableBuffer(crossSnapshot(0, [pos('PERP_BTC_USDC', 0.1, 46_000, leverage)], specOf)!);
    expect(room(33)).toBeGreaterThanOrEqual(0.024);
    expect(room(34)).toBeLessThan(0.024);
  });

  it('is the market’s maximum when the rule is off', () => {
    expect(rescueLeverageCap(BTC, 0)).toBe(100);
  });

  it('is the market’s maximum when the market’s own margin floor already leaves the room', () => {
    const tenTimes: MarketSpec = { symbol: 'PERP_X_USDC', baseImr: 0.1, baseMmr: 0.05, imrFactor: 0 };
    expect(rescueLeverageCap(tenTimes, 0.024)).toBe(10);
  });

  it('does not lose a whole setting to rounding', () => {
    // 0.6% + 1.4% is 2%, which is 50× exactly.
    expect(rescueLeverageCap(BTC, 0.014)).toBe(50);
  });

  it('falls where size starts to push the maintenance rate up', () => {
    // About $8M of BTC: Orderly asks for 3% margin and liquidates at 1.8%, not 0.6%.
    const large = 8_000_000;
    expect(mmrFor(BTC, large)).toBeGreaterThan(BTC.baseMmr);
    const cap = rescueLeverageCap(BTC, 0.024, large);
    expect(cap).toBeLessThan(33);
    expect(cap).toBeGreaterThan(15);
  });

  it('stops mattering where size alone sets the margin', () => {
    // At $40M Orderly itself asks for about 11% and liquidates near 6.6%: room at any setting.
    expect(rescueLeverageCap(BTC, 0.024, 40_000_000)).toBe(100);
  });
});
