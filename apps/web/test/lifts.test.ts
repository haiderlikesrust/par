import type { PositionView, RescueView, TierView } from '@app/shared';
import { describe, expect, it } from 'vitest';
import { FRESH_MS, freshLifts, sideOf } from '../src/components/trade/lifts';
import { nextTier, tierGain } from '../src/lib/cover';

const NOW = Date.UTC(2026, 11, 22, 12);

function rescue(id: number, over: Partial<RescueView> = {}): RescueView {
  return {
    id,
    ts: NOW - 5_000,
    address: 'A1ice2222222222222222222222222222222222222',
    tier: 'gold',
    amountUsd: 412,
    coin: 'BTC',
    ratioBefore: 0.9,
    bufferBeforePct: 1,
    status: 'sent',
    txHash: 'x',
    arrivedAt: null,
    ...over,
  };
}

const ids = (items: RescueView[]) => items.map((r) => r.id);

describe('freshLifts', () => {
  it('announces nothing at the first look, then only what is new', () => {
    const first = freshLifts(null, [rescue(2), rescue(1)], NOW);
    expect(first.fresh).toEqual([]);
    const second = freshLifts(first.seen, [rescue(3), rescue(2), rescue(1)], NOW);
    expect(ids(second.fresh)).toEqual([3]);
    expect(freshLifts(second.seen, [rescue(3), rescue(2), rescue(1)], NOW).fresh).toEqual([]);
  });

  it('puts several in the order they happened', () => {
    const { fresh } = freshLifts(new Set(), [rescue(9, { ts: NOW - 1_000 }), rescue(8, { ts: NOW - 9_000 })], NOW);
    expect(ids(fresh)).toEqual([8, 9]);
  });

  it('waits for a payment that is still on its way', () => {
    const pending = freshLifts(new Set(), [rescue(4, { status: 'pending' })], NOW);
    expect(pending.fresh).toEqual([]);
    expect(ids(freshLifts(pending.seen, [rescue(4)], NOW).fresh)).toEqual([4]);
  });

  it('never announces a rehearsal', () => {
    expect(freshLifts(new Set(), [rescue(5, { status: 'would-send' })], NOW).fresh).toEqual([]);
  });

  it('lets old news go, and does not bring it back', () => {
    const old = freshLifts(new Set(), [rescue(6, { ts: NOW - FRESH_MS - 1 })], NOW);
    expect(old.fresh).toEqual([]);
    expect(old.seen.has(6)).toBe(true);
  });
});

describe('sideOf', () => {
  const position = { address: rescue(1).address, coin: 'BTC', side: 'short' } as PositionView;

  it('finds the rescued position among the open ones', () => {
    expect(sideOf(rescue(1), [position])).toBe('short');
  });

  it('says nothing when it is not there', () => {
    expect(sideOf(rescue(1, { coin: 'ETH' }), [position])).toBeNull();
    expect(sideOf(rescue(1, { coin: null }), [position])).toBeNull();
  });
});

describe('nextTier', () => {
  const tier = (id: TierView['id'], minTokens: number | null, rescuesPerPosition: number | null): TierView => ({
    id,
    name: id[0]!.toUpperCase() + id.slice(1),
    minSupplyPct: 1,
    minTokens,
    minUsd: minTokens == null ? null : minTokens / 100,
    rescuesPerPosition,
    weeklyCapUsd: null,
    holders: 0,
  });
  const tiers = [tier('bronze', 1_000, 2), tier('silver', 10_000, 5), tier('gold', 20_000, null)];

  it('measures an empty bag against the first tier', () => {
    const step = nextTier(tiers, 0)!;
    expect(step).toMatchObject({ from: null, needTokens: 1_000, moreTokens: 1_000, moreUsd: 10, progress: 0 });
    expect(tierGain(step)).toBe('2 rescues per position');
  });

  it('measures a holder against the tier above theirs', () => {
    const step = nextTier(tiers, 4_000)!;
    expect(step.from?.id).toBe('bronze');
    expect(step).toMatchObject({ moreTokens: 6_000, moreUsd: 60, progress: 0.4 });
    expect(tierGain(step)).toBe('3 more rescues per position');
  });

  it('counts a bag of exactly the minimum as in', () => {
    const step = nextTier(tiers, 10_000)!;
    expect(step.tier.id).toBe('gold');
    expect(tierGain(step)).toBe('unlimited rescues per position');
  });

  it('has nothing to offer at the top, or before the token has a supply', () => {
    expect(nextTier(tiers, 20_000)).toBeNull();
    expect(nextTier([tier('bronze', null, 2)], 0)).toBeNull();
    expect(nextTier([], 5)).toBeNull();
  });
});
