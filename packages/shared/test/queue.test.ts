import { describe, expect, it } from 'vitest';
import {
  DEFAULT_CONFIG,
  dailyRemainingMicro,
  fromMicro,
  microToAmount,
  planRefunds,
  queuePosition,
  splitDeposit,
  toMicro,
  type QueueItem,
  type RefundPlanOptions,
} from '../src';

const item = (id: number, owedUsd: number, paidUsd = 0, extra: Partial<QueueItem> = {}): QueueItem => ({
  id,
  seq: id,
  address: `0x${String(id).padStart(40, '0')}`,
  owedMicro: toMicro(owedUsd),
  paidMicro: toMicro(paidUsd),
  status: 'open',
  ...extra,
});

const opts = (over: Partial<RefundPlanOptions> = {}): RefundPlanOptions => ({
  minPaymentMicro: toMicro(1),
  isEligible: () => true,
  hasOpenSend: () => false,
  ...over,
});

describe('micro-USDC helpers', () => {
  it('round-trips', () => {
    expect(toMicro(12.34)).toBe(12_340_000);
    expect(fromMicro(12_340_000)).toBe(12.34);
  });
  it('formats exchange amounts without trailing zeros', () => {
    expect(microToAmount(12_340_000)).toBe('12.34');
    expect(microToAmount(5_000_000)).toBe('5');
    expect(microToAmount(1)).toBe('0.000001');
    expect(microToAmount(0)).toBe('0');
    expect(() => microToAmount(-1)).toThrow();
    expect(() => microToAmount(1.5)).toThrow();
  });
});

describe('FIFO refunds', () => {
  it('pays the head of the line in full before the next', () => {
    const plan = planRefunds([item(1, 100), item(2, 50), item(3, 70)], toMicro(160), opts());
    expect(plan.map((p) => [p.id, fromMicro(p.amountMicro)])).toEqual([
      [1, 100],
      [2, 50],
      [3, 10],
    ]);
  });

  it('gives a short pool to the head only', () => {
    const plan = planRefunds([item(1, 100), item(2, 5)], toMicro(40), opts());
    expect(plan).toEqual([{ id: 1, address: item(1, 0).address, amountMicro: toMicro(40) }]);
  });

  it('orders by seq, not by array order', () => {
    const plan = planRefunds([item(3, 10), item(1, 10), item(2, 10)], toMicro(15), opts());
    expect(plan.map((p) => p.id)).toEqual([1, 2]);
  });

  it('accounts for what was already paid', () => {
    const plan = planRefunds([item(1, 100, 80), item(2, 50)], toMicro(60), opts());
    expect(plan.map((p) => fromMicro(p.amountMicro))).toEqual([20, 40]);
  });

  it('skips wallets that no longer hold their tier without blocking the line', () => {
    const items = [item(1, 100), item(2, 50)];
    const plan = planRefunds(items, toMicro(500), opts({ isEligible: (a) => a !== items[0]!.address }));
    expect(plan.map((p) => p.id)).toEqual([2]);
  });

  it('ignores settled entries', () => {
    const plan = planRefunds(
      [item(1, 100, 100, { status: 'paid' }), item(2, 30, 0, { status: 'expired' }), item(3, 20, 0, { status: 'void' }), item(4, 10)],
      toMicro(500),
      opts(),
    );
    expect(plan.map((p) => p.id)).toEqual([4]);
  });

  it('waits when the pool holds less than a minimum payment', () => {
    expect(planRefunds([item(1, 100)], toMicro(0.5), opts())).toEqual([]);
    expect(planRefunds([item(1, 100)], 0, opts())).toEqual([]);
  });

  it('still closes an entry whose remainder is below the minimum', () => {
    const plan = planRefunds([item(1, 100, 99.6)], toMicro(50), opts());
    expect(plan.map((p) => fromMicro(p.amountMicro))).toEqual([0.4]);
  });

  it('holds the line while the head has a transfer in flight', () => {
    const items = [item(1, 100), item(2, 50)];
    const plan = planRefunds(items, toMicro(500), opts({ hasOpenSend: (a) => a === items[0]!.address }));
    expect(plan).toEqual([]);
  });

  it('pays one wallet once per pass even with two entries', () => {
    const a = item(1, 10);
    const b = { ...item(2, 10), address: a.address };
    const plan = planRefunds([a, b, item(3, 10)], toMicro(500), opts());
    expect(plan.map((p) => p.id)).toEqual([1]);
  });

  it('never pays more than the pool or more than is owed', () => {
    for (const pool of [0, 1, 7.5, 33, 149.99, 150, 1000]) {
      const items = [item(1, 60), item(2, 40, 15), item(3, 50), item(4, 0.25)];
      const plan = planRefunds(items, toMicro(pool), opts());
      const total = plan.reduce((s, p) => s + p.amountMicro, 0);
      expect(total).toBeLessThanOrEqual(toMicro(pool));
      for (const p of plan) {
        const it = items.find((i) => i.id === p.id)!;
        expect(p.amountMicro).toBeLessThanOrEqual(it.owedMicro - it.paidMicro);
        expect(p.amountMicro).toBeGreaterThan(0);
      }
      // FIFO: every entry before a paid one is paid in full by this plan.
      const paidIds = plan.map((p) => p.id);
      for (const id of paidIds.slice(1)) {
        const prev = items.filter((i) => i.seq < id);
        for (const p of prev) {
          const got = plan.find((x) => x.id === p.id)?.amountMicro ?? 0;
          expect(p.paidMicro + got).toBe(p.owedMicro);
        }
      }
    }
  });

  it('respects maxPayments', () => {
    const plan = planRefunds([item(1, 1), item(2, 1), item(3, 1)], toMicro(500), opts({ maxPayments: 2 }));
    expect(plan).toHaveLength(2);
  });
});

describe("FIFO refunds under the payer's own limits", () => {
  const capOf =
    (caps: Record<number, number>) =>
    (address: string): number => {
      const id = Number(address.slice(2));
      return id in caps ? toMicro(caps[id]!) : Number.POSITIVE_INFINITY;
    };
  const amounts = (plan: { id: number; amountMicro: number }[]): [number, number][] => plan.map((p) => [p.id, fromMicro(p.amountMicro)]);

  it('sends a limited wallet what its limit allows and keeps the rest of its money aside', () => {
    // The head is owed 5000 and can be sent 1000 now. The pool holds 6000: 5000 stays the head's, 1000 goes on.
    const plan = planRefunds([item(1, 5000), item(2, 800), item(3, 800)], toMicro(6000), opts({ capFor: capOf({ 1: 1000 }) }));
    expect(amounts(plan)).toEqual([
      [1, 1000],
      [2, 800],
      [3, 200],
    ]);
  });

  it('moves on past a wallet that has reached its limit, without spending its money', () => {
    const plan = planRefunds([item(1, 5000), item(2, 800)], toMicro(5500), opts({ capFor: capOf({ 1: 0 }) }));
    // 5000 of the pool is the head's and waits for it; the next in line gets what is left over.
    expect(amounts(plan)).toEqual([[2, 500]]);
  });

  it('pays nobody behind a limited head that the pool cannot cover', () => {
    const limited = planRefunds([item(1, 5000), item(2, 50)], toMicro(3000), opts({ capFor: capOf({ 1: 1000 }) }));
    expect(amounts(limited)).toEqual([[1, 1000]]);
    const atLimit = planRefunds([item(1, 5000), item(2, 50)], toMicro(3000), opts({ capFor: capOf({ 1: 0 }) }));
    expect(atLimit).toEqual([]);
  });

  it('does not send a limited payment that is too small to be worth it, and still moves on', () => {
    const plan = planRefunds([item(1, 100), item(2, 40)], toMicro(500), opts({ capFor: capOf({ 1: 0.5 }) }));
    expect(amounts(plan)).toEqual([[2, 40]]);
  });

  it('a limit above what is owed changes nothing', () => {
    const items = [item(1, 100), item(2, 50), item(3, 70)];
    expect(planRefunds(items, toMicro(160), opts({ capFor: () => toMicro(1_000_000) }))).toEqual(planRefunds(items, toMicro(160), opts()));
  });

  it('never sends more than the limit, the pool or what is owed, and never pays out of money set aside', () => {
    const limitSets: Record<number, number>[] = [{ 1: 0 }, { 1: 10 }, { 2: 5 }, { 1: 20, 3: 0 }, { 1: 0, 2: 0, 3: 0, 4: 0 }];
    for (const pool of [0, 1, 7.5, 33, 149.99, 150, 1000]) {
      for (const caps of limitSets) {
        const items = [item(1, 60), item(2, 40, 15), item(3, 50), item(4, 0.25)];
        const capFor = capOf(caps);
        const plan = planRefunds(items, toMicro(pool), opts({ capFor }));
        let aside = 0;
        for (const it of items) {
          const remaining = it.owedMicro - it.paidMicro;
          const got = plan.find((p) => p.id === it.id)?.amountMicro ?? 0;
          expect(got).toBeLessThanOrEqual(remaining);
          expect(got).toBeLessThanOrEqual(capFor(it.address));
          // An entry is paid only when everything before it is covered in full by what the pool set aside.
          if (got > 0) expect(aside + got).toBeLessThanOrEqual(toMicro(pool));
          aside += Math.min(remaining, Math.max(0, toMicro(pool) - aside));
        }
        expect(plan.reduce((s, p) => s + p.amountMicro, 0)).toBeLessThanOrEqual(toMicro(pool));
      }
    }
  });
});

describe('queue position', () => {
  it('counts only entries still waiting', () => {
    const items = [item(1, 10, 10, { status: 'paid' }), item(2, 10), item(3, 10, 0, { status: 'void' }), item(4, 10)];
    expect(queuePosition(items, 2)).toBe(1);
    expect(queuePosition(items, 4)).toBe(2);
    expect(queuePosition(items, 1)).toBeNull();
    expect(queuePosition(items, 99)).toBeNull();
  });

  it('gives a skipped entry no number, so number 1 is always next to be paid', () => {
    const items = [item(1, 10, 0, { status: 'paused' }), item(2, 10), item(3, 10)];
    expect(queuePosition(items, 1)).toBeNull();
    expect(queuePosition(items, 2)).toBe(1);
    expect(queuePosition(items, 3)).toBe(2);
  });
});

describe('pool accounting', () => {
  it('splits a deposit without losing a micro', () => {
    for (const amount of [0, 1, 3, 999_999, 1_000_000, 123_456_789]) {
      for (const share of [0, 0.3, 0.7, 1]) {
        const { protection, refund } = splitDeposit(amount, share);
        expect(protection + refund).toBe(amount);
        expect(protection).toBeGreaterThanOrEqual(0);
        expect(refund).toBeGreaterThanOrEqual(0);
      }
    }
    expect(splitDeposit(toMicro(1000), 0.7)).toEqual({ protection: toMicro(700), refund: toMicro(300) });
    expect(() => splitDeposit(-1, 0.7)).toThrow();
  });

  it('daily cap is measured against the balance the day started with', () => {
    // Started with $1000, spent $150, cap 20% = $200 -> $50 left.
    expect(dailyRemainingMicro(toMicro(850), toMicro(150), 20)).toBe(toMicro(50));
    expect(dailyRemainingMicro(toMicro(800), toMicro(200), 20)).toBe(0);
    expect(dailyRemainingMicro(toMicro(1000), 0, 20)).toBe(toMicro(200));
    expect(dailyRemainingMicro(0, 0, 20)).toBe(0);
  });

  it('has no daily limit by default: a pool may pay out all it holds', () => {
    expect(DEFAULT_CONFIG.dailyPoolSpendCapPct).toBe(100);
    // Whatever went out earlier today, what is left is the whole balance.
    expect(dailyRemainingMicro(toMicro(850), toMicro(150), 100)).toBe(toMicro(850));
    expect(dailyRemainingMicro(toMicro(1), toMicro(9999), 100)).toBe(toMicro(1));
    expect(dailyRemainingMicro(0, toMicro(500), 100)).toBe(0);
  });
});
