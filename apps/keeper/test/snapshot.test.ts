import { imrFor, mmrFor, priceBuffer, rescueLeverageCap, restorableBuffer, toMicro, topUpWanted, type MarketSpec } from '@app/shared';
import { describe, expect, it } from 'vitest';
import { FAKE_MARKETS } from '../src/adapters/fake/venue';
import { atMarks, buildSnapshot, estimateFromScan, impliedFreeMargin, largestCross, samePositions, type Basis } from '../src/core/account';
import type { WalletRow } from '../src/db';
import { hasNoRoom } from '../src/jobs/rescue';
import type { VenueAccount, VenuePosition } from '../src/ports';
import { HOUR, MINUTE } from '../src/util';
import { RULES, addHolder, addr, cross, dropToTrigger, fund, makeWorld, openAccount, poll, setMarks, type World } from './helpers';

const WALLET = addr(0x3001);
const OTHER = addr(0x3002);
const BTC = 'PERP_BTC_USDC';
const ETH = 'PERP_ETH_USDC';
const SOL = 'PERP_SOL_USDC';
const HYPE = 'PERP_HYPE_USDC';
const VENUE_TIME = 1_800_000_000_000;

const specOf = (symbol: string): MarketSpec | undefined => FAKE_MARKETS.find((m) => m.symbol === symbol);
const floorCents = (usd: number): number => Math.floor(usd * 100 + 1e-9) / 100;

/** A position as the venue reports it. Cross, entered at the mark, with no liquidation price unless one is given. */
const pos = (symbol: string, qty: number, markPx: number, leverage: number, over: Partial<VenuePosition> = {}): VenuePosition => ({
  accountId: 'account',
  owner: WALLET,
  symbol,
  qty,
  markPx,
  entryPx: markPx,
  leverage,
  margin: 'cross',
  liqPx: null,
  openedAt: null,
  ...over,
});

/** An account as the venue reports it: the collateral that counts towards margin, and the positions. */
const account = (marginValue: number, positions: VenuePosition[], over: Partial<VenueAccount> = {}): VenueAccount => ({
  accountId: 'account',
  owner: WALLET,
  exists: true,
  marginValue,
  marginRatio: null,
  balance: marginValue,
  positions,
  time: VENUE_TIME,
  ...over,
});

const snap = (a: VenueAccount) => buildSnapshot(a, specOf, 10, 20);

describe('an account as one read returned it', () => {
  it('a wallet with no account at the venue is an empty snapshot that says so', async () => {
    const w = makeWorld();
    w.venue.autoOpen = false;
    const s = buildSnapshot(await w.venue.account(WALLET), w.ctx.markets.specOf, 10, 20);
    expect(s).toMatchObject({ address: WALLET, accountId: w.venue.accountId(WALLET), exists: false, crossPositions: [], isolatedPositions: [] });
    expect(s.cross).toEqual({ accountValue: 0, maintenanceMargin: 0, initialMargin: 0, notional: 0 });
    // An account that exists and holds nothing is not the same thing: there is somewhere to send money.
    w.venue.open(WALLET, { balance: 25 });
    const empty = buildSnapshot(await w.venue.account(WALLET), w.ctx.markets.specOf, 10, 20);
    expect(empty).toMatchObject({ exists: true, crossPositions: [], isolatedPositions: [] });
    expect(empty.cross).toEqual({ accountValue: 25, maintenanceMargin: 0, initialMargin: 0, notional: 0 });
  });

  it("works the cross account out from the venue's collateral figure and the market rules, and keeps isolated positions out of it", () => {
    const s = snap(
      account(900, [
        pos(BTC, 0.1, 59_000, 20, { entryPx: 60_000 }),
        pos(ETH, -1, 2_000, 10, { margin: 'isolated', liqPx: 2_180 }),
        pos(SOL, 0, 100, 20),
      ]),
    );
    // Only the 0.1 BTC is on cross margin: $5,900 of notional, liquidated at 0.6% and requiring 5% at a 20x setting.
    expect(s.cross?.accountValue).toBe(900);
    expect(s.cross?.notional).toBeCloseTo(5_900, 9);
    expect(s.cross?.maintenanceMargin).toBeCloseTo(35.4, 9);
    expect(s.cross?.initialMargin).toBeCloseTo(295, 9);
    expect(s.crossPositions.map((p) => p.symbol)).toEqual([BTC]);
    expect(s.isolatedPositions.map((p) => p.symbol)).toEqual([ETH]);
    // The three times a decision is checked against: when we asked, when it arrived, when the venue produced it.
    expect(s).toMatchObject({ exists: true, fetchedAt: 10, receivedAt: 20, venueTime: VENUE_TIME });
  });

  it('the leverage setting changes the margin a position requires, never the level it is liquidated at', () => {
    // Worth $80 on $5,000 of notional: one percent above liquidation, well inside the trigger.
    const at20 = snap(account(80, [pos(SOL, 50, 100, 20)])).cross;
    const at100 = snap(account(80, [pos(SOL, 50, 100, 100)])).cross;
    if (!at20 || !at100) throw new Error('no cross account');
    // The same distance from liquidation at either setting.
    expect(at100.maintenanceMargin).toBeCloseTo(at20.maintenanceMargin, 9);
    expect(priceBuffer(at100)).toBeCloseTo(priceBuffer(at20), 12);
    // What differs is how much the venue lets the account hold: 5% of notional at 20x, 1% at 100x.
    expect(at20.initialMargin).toBeCloseTo(250, 9);
    expect(at100.initialMargin).toBeCloseTo(50, 9);
    // So a top-up to the 20x account can restore 4.4% of room, and one to the 100x account 0.4%.
    expect(restorableBuffer(at20)).toBeCloseTo(0.044, 9);
    expect(restorableBuffer(at100)).toBeCloseTo(0.004, 9);
    // The 20x account is topped up to a 3% buffer. The 100x account already holds more than its
    // positions require, so there is nothing a top-up could add that the venue would keep there.
    expect(topUpWanted(at20, RULES)).toBeCloseTo(100, 9);
    expect(topUpWanted(at100, RULES)).toBe(0);
  });

  it('refund only is a matter of room at the leverage settings: up to 33x a top-up has room, from 40x it has none', () => {
    const room = (leverage: number, symbol = SOL): boolean => {
      const c = snap(account(1_000, [pos(symbol, 50, 100, leverage)])).cross;
      if (!c) throw new Error('no cross account');
      return !hasNoRoom(c, RULES);
    };
    // The majors are liquidated at 0.6%, and a rescue must be able to restore 2.4%: the setting has to require 3% or more.
    expect([5, 10, 20, 25, 33].map((l) => room(l))).toEqual([true, true, true, true, true]);
    expect([34, 40, 50, 100].map((l) => room(l))).toEqual([false, false, false, false]);
    const sol = specOf(SOL);
    if (!sol) throw new Error('no SOL market');
    expect(rescueLeverageCap(sol, RULES.minRestoredBufferPct / 100)).toBe(33);
    // A thinner market is liquidated at 2.5% and requires 5% at its highest setting: there is room at every setting it has.
    expect([5, 10, 20].map((l) => room(l, HYPE))).toEqual([true, true, true]);

    // In an account with several positions it is the whole that counts: a small 100x position beside a large 10x one has room.
    const mixed = snap(account(1_000, [pos(BTC, 0.1, 60_000, 10), pos(SOL, 5, 100, 100)])).cross;
    const mostlyHigh = snap(account(1_000, [pos(BTC, 0.001, 60_000, 10), pos(SOL, 50, 100, 100)])).cross;
    if (!mixed || !mostlyHigh) throw new Error('no cross account');
    expect(hasNoRoom(mixed, RULES)).toBe(false);
    expect(hasNoRoom(mostlyHigh, RULES)).toBe(true);
    // Rules that ask for no room at all never call anything refund only.
    expect(hasNoRoom(mostlyHigh, { ...RULES, minRestoredBufferPct: 0 })).toBe(false);
  });

  it('a very large position needs more margin than its leverage setting says, and is liquidated sooner', () => {
    const btc = specOf(BTC);
    if (!btc) throw new Error('no BTC market');
    const notional = 60_000_000;
    // At this size the market itself asks for about 15% up front and liquidates at about 9%, whatever the 20x setting says.
    const imr = imrFor(btc, notional, 20);
    const mmr = mmrFor(btc, notional);
    expect(imr).toBeGreaterThan(0.15);
    expect(imr).toBeLessThan(0.16);
    expect(mmr).toBeCloseTo(imr * 0.6, 12);
    const c = snap(account(8_000_000, [pos(BTC, 1_000, 60_000, 20)])).cross;
    expect(c?.initialMargin).toBeCloseTo(notional * imr, 3);
    expect(c?.maintenanceMargin).toBeCloseTo(notional * mmr, 3);
    // An ordinary size is not touched by this: the setting and the base rate decide.
    expect(imrFor(btc, 6_000, 20)).toBe(0.05);
    expect(mmrFor(btc, 6_000)).toBe(0.006);
    expect(imrFor(btc, 6_000, 100)).toBe(0.01);
    expect(imrFor(btc, 6_000, 500)).toBe(0.01);
  });

  it('a market whose rules are not known leaves the cross account unknown: nothing is sized from a guess', () => {
    const unknown = snap(account(500, [pos(SOL, 50, 100, 20), pos('PERP_NEW_USDC', 10, 3, 5)]));
    expect(unknown.cross).toBeNull();
    expect(unknown.crossPositions).toHaveLength(2);
    // An isolated position in such a market does not stand in the way: it is no part of the cross account.
    const beside = snap(account(500, [pos(SOL, 50, 100, 20), pos('PERP_NEW_USDC', 10, 3, 5, { margin: 'isolated' })]));
    expect(beside.cross?.notional).toBeCloseTo(5_000, 9);
    expect(beside.isolatedPositions.map((p) => p.symbol)).toEqual(['PERP_NEW_USDC']);
  });

  it('the largest cross position is the one a rescue is recorded against, isolated ones never', () => {
    const positions = [pos(SOL, 50, 100, 20), pos(HYPE, 300, 50, 10), pos(BTC, 1, 60_000, 10, { margin: 'isolated' }), pos(ETH, -3, 2_000, 20)];
    expect(largestCross(positions)?.symbol).toBe(HYPE);
    // Among covered markets only, when the caller asks for that: the $6,000 short, not the $5,000 long.
    expect(largestCross(positions, (p) => p.symbol !== HYPE)?.symbol).toBe(ETH);
    expect(largestCross(positions, () => false)).toBeUndefined();
    // Two of the same size: the answer must not depend on the order the venue lists them in.
    expect(largestCross([pos(SOL, 50, 100, 20), pos(ETH, 2.5, 2_000, 20)])?.symbol).toBe(ETH);
    expect(largestCross([pos(ETH, 2.5, 2_000, 20), pos(SOL, 50, 100, 20)])?.symbol).toBe(ETH);
    expect(largestCross([pos(BTC, 1, 60_000, 10, { margin: 'isolated' })])).toBeUndefined();
  });
});

describe('estimates between reads', () => {
  const shapes: [string, () => ReturnType<typeof cross>[], number, Record<string, number>][] = [
    ['a long', () => [cross('SOL', 50, 100)], 400, { SOL: 96 }],
    ['a short', () => [cross('SOL', -50, 100)], 400, { SOL: 104 }],
    ['two positions', () => [cross('BTC', 0.1, 60_000, 10), cross('ETH', -2, 2_000, 25)], 900, { BTC: 58_500, ETH: 2_040 }],
    ['a large long beside a long too small to be liquidated by its own market', () => [cross('BTC', 0.5, 60_000), cross('SOL', 1, 100, 5)], 2_500, { BTC: 59_000 }],
  ];

  it.each(shapes)("the scan alone gives the same account as a read, from the venue's liquidation prices: %s", async (_name, positions, balance, marks) => {
    const w = makeWorld();
    openAccount(w, WALLET, balance, positions());
    setMarks(w, marks);
    const read = buildSnapshot(await w.venue.account(WALLET), w.ctx.markets.specOf, 0, 0).cross;
    const scanned = (await w.venue.positions()).filter((p) => p.owner === WALLET);
    const estimate = estimateFromScan(scanned, w.ctx.markets.specOf);
    if (!read || !estimate) throw new Error('nothing to compare');
    expect(estimate.accountValue).toBeCloseTo(read.accountValue, 6);
    expect(estimate.maintenanceMargin).toBeCloseTo(read.maintenanceMargin, 9);
    expect(estimate.initialMargin).toBeCloseTo(read.initialMargin, 9);
    expect(estimate.notional).toBeCloseTo(read.notional, 9);
  });

  it('with no usable liquidation price there is no estimate, and the account has to be read', async () => {
    const w = makeWorld();
    openAccount(w, WALLET, 400, [cross('SOL', 50, 100)]);
    w.venue.givesLiqPx = false;
    const bare = (await w.venue.positions()).filter((p) => p.owner === WALLET);
    expect(bare.map((p) => p.liqPx)).toEqual([null]);
    expect(estimateFromScan(bare, w.ctx.markets.specOf)).toBeNull();

    // A price of zero is the venue's formula clipped: it says "not by this market", and nothing exact.
    const clipped = pos(SOL, 1, 100, 5, { liqPx: 0 });
    expect(impliedFreeMargin(clipped, 0.006)).toBeNull();
    expect(estimateFromScan([clipped], specOf)).toBeNull();
    // The formula turned round: a long of 50 at $100 with a liquidation price of $92.555 has $370 above maintenance.
    expect(impliedFreeMargin(pos(SOL, 50, 100, 20, { liqPx: 92.555331 }), 0.006)).toBeCloseTo(370, 3);
    expect(impliedFreeMargin(pos(SOL, -50, 100, 20, { liqPx: 107.355865 }), 0.006)).toBeCloseTo(370, 3);
    // Unknown rules, or nothing on cross margin: no estimate either.
    expect(estimateFromScan([pos('PERP_NEW_USDC', 10, 3, 5, { liqPx: 2 })], specOf)).toBeNull();
    expect(estimateFromScan([pos(SOL, 50, 100, 10, { margin: 'isolated', liqPx: 91 })], specOf)).toBeNull();
    // Where the positions disagree, the lower figure is taken: the account is read too early rather than too late.
    const two = estimateFromScan([pos(SOL, 50, 100, 20, { liqPx: 92.555331 }), pos(ETH, 1, 2_000, 20, { liqPx: 1_900 })], specOf);
    expect(two && two.accountValue - two.maintenanceMargin).toBeCloseTo(99.4, 6);
  });

  it('a basis moved to new mark prices says what a read at those prices says', async () => {
    const w = makeWorld();
    openAccount(w, WALLET, 900, [cross('BTC', 0.1, 60_000, 10), cross('SOL', -40, 100, 20)]);
    const first = buildSnapshot(await w.venue.account(WALLET), w.ctx.markets.specOf, 0, 0);
    if (!first.cross) throw new Error('no cross account');
    const basis: Basis = { accountValue: first.cross.accountValue, positions: first.crossPositions, at: 0 };

    setMarks(w, { BTC: 57_500, SOL: 103 });
    const later = buildSnapshot(await w.venue.account(WALLET), w.ctx.markets.specOf, 0, 0).cross;
    const moved = atMarks(basis, { [BTC]: 57_500, [SOL]: 103 }, w.ctx.markets.specOf);
    if (!later || !moved) throw new Error('nothing to compare');
    // The collateral moves by the positions' gains and losses: 0.1 x -2,500 and -40 x 3.
    expect(moved.accountValue).toBeCloseTo(900 - 250 - 120, 9);
    expect(moved.accountValue).toBeCloseTo(later.accountValue, 9);
    expect(moved.maintenanceMargin).toBeCloseTo(later.maintenanceMargin, 9);
    expect(moved.initialMargin).toBeCloseTo(later.initialMargin, 9);
    expect(moved.notional).toBeCloseTo(later.notional, 9);

    // A market with no price, or a price that is not one, stays where the basis had it.
    const partly = atMarks(basis, { [BTC]: 57_500, [SOL]: 0 }, w.ctx.markets.specOf);
    expect(partly?.accountValue).toBeCloseTo(900 - 250, 9);
    expect(atMarks(basis, { [SOL]: Number.NaN }, w.ctx.markets.specOf)).toEqual(first.cross);
    expect(atMarks(basis, {}, w.ctx.markets.specOf)).toEqual(first.cross);
    // And with a market whose rules are not known there is no estimate at all.
    expect(atMarks({ ...basis, positions: [...basis.positions, pos('PERP_NEW_USDC', 10, 3, 5)] }, {}, w.ctx.markets.specOf)).toBeNull();
  });

  it('a read says nothing about an account whose positions have changed since', () => {
    const before = [pos(SOL, 50, 100, 20), pos(BTC, -0.1, 60_000, 10)];
    // The same positions at other prices, in another order, with the rounding of another answer.
    expect(samePositions(before, [pos(BTC, -0.1, 59_000, 10), pos(SOL, 50 * (1 + 1e-12), 97, 20)])).toBe(true);
    // More size, less size, the other side, another setting, one more, one fewer, another market.
    expect(samePositions(before, [pos(SOL, 60, 100, 20), pos(BTC, -0.1, 60_000, 10)])).toBe(false);
    expect(samePositions(before, [pos(SOL, 40, 100, 20), pos(BTC, -0.1, 60_000, 10)])).toBe(false);
    expect(samePositions(before, [pos(SOL, 50, 100, 20), pos(BTC, 0.1, 60_000, 10)])).toBe(false);
    expect(samePositions(before, [pos(SOL, 50, 100, 25), pos(BTC, -0.1, 60_000, 10)])).toBe(false);
    expect(samePositions(before, [...before, pos(ETH, 1, 2_000, 10)])).toBe(false);
    expect(samePositions(before, [pos(SOL, 50, 100, 20)])).toBe(false);
    expect(samePositions(before, [pos(SOL, 50, 100, 20), pos(ETH, -0.1, 60_000, 10)])).toBe(false);
    expect(samePositions([], [])).toBe(true);
  });
});

describe('what the wallet took out of the venue', () => {
  /** A Gold holder whose seasoned long 50 SOL is past the trigger at $93.60, wanting $88.48. */
  async function atTrigger(): Promise<World> {
    const w = makeWorld();
    addHolder(w, WALLET, 25_000_000);
    await fund(w, 20_000);
    openAccount(w, WALLET, 400, [cross('SOL', 50, 100)]);
    await poll(w, WALLET);
    w.clock.advance(3 * MINUTE);
    await poll(w, WALLET);
    w.clock.advance(3 * MINUTE);
    setMarks(w, { SOL: 93.6 });
    return w;
  }
  const wallet = (w: World): WalletRow | undefined => w.db.get<WalletRow>('SELECT * FROM wallets WHERE address = ?', WALLET);

  it('counts what the venue paid out to the wallet inside the lookback, up to its very edge', async () => {
    const w = await atTrigger();
    const now = w.clock.now();
    const edge = now - RULES.outflowLookbackHours * HOUR;
    w.settlement.pushVenueWithdrawal(WALLET, toMicro(20), edge);
    w.settlement.pushVenueWithdrawal(WALLET, toMicro(500), edge - 1);
    w.settlement.pushVenueWithdrawal(WALLET, toMicro(7.5), now - HOUR);
    const res = await poll(w, WALLET);
    const wanted = topUpWanted(res.cross, RULES);
    expect(wanted).toBeCloseTo(88.48, 6);
    // $27.50 of the shortfall is the holder's own doing and is not the pool's to replace. The $500 is too old to count.
    expect(res.rescue).toMatchObject({ action: 'sent', grantedUsd: floorCents(wanted - 27.5) });
    expect(res.rescue.grantedUsd).toBeCloseTo(60.98, 6);
  });

  it('does not count what is not this wallet taking money out of the venue', async () => {
    const w = await atTrigger();
    const now = w.clock.now();
    // USDC arriving in the holder's wallet from anywhere else, and somebody else's withdrawal.
    w.settlement.credit(WALLET, toMicro(900));
    w.settlement.pushVenueWithdrawal(OTHER, toMicro(300), now - HOUR);
    const first = await poll(w, WALLET);
    expect(first.rescue).toMatchObject({ action: 'sent', grantedUsd: floorCents(topUpWanted(first.cross, RULES)) });

    // Nor our own rescue going in: the next trigger is paid in full too, and cover is not suspended.
    w.clock.advance(HOUR);
    dropToTrigger(w, WALLET);
    const second = await poll(w, WALLET);
    expect(second.rescue).toMatchObject({ action: 'sent', grantedUsd: floorCents(topUpWanted(second.cross, RULES)) });
    expect(wallet(w)?.suspended_until).toBeNull();
    expect(await w.jobs.rescue.postRescueWatch()).toBe(0);
  });

  it("reads the chain for it only when an account is at the trigger, and once for looks that come close together", async () => {
    const w = makeWorld();
    let asked = 0;
    w.settlement.onRead = (method, owner) => {
      if (method === 'venueWithdrawals' && owner === WALLET) asked++;
    };
    addHolder(w, WALLET, 25_000_000);
    await fund(w, 20_000);
    openAccount(w, WALLET, 400, [cross('SOL', 50, 100)]);
    await poll(w, WALLET);
    w.clock.advance(3 * MINUTE);
    await poll(w, WALLET);
    w.clock.advance(3 * MINUTE);
    // A healthy account costs no read of the chain, however often it is looked at.
    expect(asked).toBe(0);

    // At the trigger, having taken out more than the shortfall: the chain is read, and nothing is sent.
    w.settlement.pushVenueWithdrawal(WALLET, toMicro(120), w.clock.now() - HOUR);
    setMarks(w, { SOL: 93.6 });
    expect((await poll(w, WALLET)).rescue).toMatchObject({ action: 'skip', reason: 'SELF_INFLICTED' });
    expect(asked).toBe(1);
    // The account is read again every few seconds while it stays there. The chain is not.
    for (let i = 0; i < 5; i++) {
      w.clock.advance(5_000);
      expect((await poll(w, WALLET)).rescue.reason).toBe('SELF_INFLICTED');
    }
    expect(asked).toBe(1);
    // Half a minute on the answer is too old to pay on, and is fetched afresh.
    w.clock.advance(6_000);
    expect((await poll(w, WALLET)).rescue.reason).toBe('SELF_INFLICTED');
    expect(asked).toBe(2);
    expect(w.db.all("SELECT * FROM rescues WHERE skip_reason = 'SELF_INFLICTED'")).toHaveLength(1);
  });
});
