import { toMicro } from '@app/shared';
import { beforeEach, describe, expect, it } from 'vitest';
import type { FakeVenuePosition } from '../src/adapters/fake/venue';
import type { EventRow, LiquidationRow, QueueRow } from '../src/db';
import { LiquidationDetector, liquidationLoss } from '../src/jobs/liquidations';
import type { Logger } from '../src/log';
import { DAY, HOUR, MINUTE } from '../src/util';
import { CAPPED_RULES, HOLD_RULES, RULES, addHolder, addr, cross, flush, fund, makeWorld, openAccount, pendingRescue, setBalance, setMarks, type World } from './helpers';

const HOLDER = addr(0x4001);
const SOMEONE = addr(0x4002);
const BTC = 'PERP_BTC_USDC';
const ETH = 'PERP_ETH_USDC';
const SOL = 'PERP_SOL_USDC';
const HYPE = 'PERP_HYPE_USDC';

/**
 * The scripted position: long 50 SOL bought at $100. Taken away whole at
 * $92.50 it costs $375 of price move and the venue's 0.6% fee on the $4,625
 * taken, $27.75: $402.75 in all.
 */
const solLong = (): FakeVenuePosition[] => [cross('SOL', 50, 100)];
const WHOLE_LOSS = 402.75;

/** What the keeper should count for `qty` of a position entered at `entryPx` and taken at `markPx`, in micro. */
const lossOf = (side: 'long' | 'short', qty: number, entryPx: number, markPx: number, fee = 0.006): number => {
  const p = liquidationLoss(side, qty, entryPx, markPx, fee);
  return toMicro(p.moveUsd + p.feeUsd);
};

/** The keeper's routine look: which wallets are ours, then every position on the terminal. */
async function look(world: World): Promise<void> {
  world.jobs.monitor.syncWallets();
  await world.jobs.monitor.scan();
}

/** The keeper a moment after it started: it has looked, and has read each covered market's liquidations once. */
async function started(world: World): Promise<void> {
  await look(world);
  await world.jobs.liquidations.run();
}

interface Heard {
  level: 'warn' | 'error';
  msg: string;
  fields: Record<string, unknown> | undefined;
}

/** Swaps the world's logger for one that keeps what was warned and what was said loudly. */
function listen(world: World): Heard[] {
  const heard: Heard[] = [];
  const log: Logger = {
    debug: () => undefined,
    info: () => undefined,
    warn: (msg, fields) => void heard.push({ level: 'warn', msg, fields }),
    error: (msg, fields) => void heard.push({ level: 'error', msg, fields }),
    child: () => log,
  };
  world.ctx.log = log;
  return heard;
}

/** The same address with one letter in the other case: still a Solana address, and somebody else's. */
function otherCase(address: string): string {
  const i = address.search(/[a-hA-H](?=[^a-hA-H]*$)/);
  const c = address.charAt(i);
  return address.slice(0, i) + (c === c.toUpperCase() ? c.toLowerCase() : c.toUpperCase()) + address.slice(i + 1);
}

describe('what a liquidation cost', () => {
  it('is the move against the position from its average entry to the mark it was taken at, plus the fee on what was taken', () => {
    const long = liquidationLoss('long', 50, 100, 92.5, 0.006);
    expect(long).toMatchObject({ qty: 50, entryPx: 100 });
    expect(long.moveUsd).toBeCloseTo(375, 9);
    expect(long.feeUsd).toBeCloseTo(27.75, 9);
    // A short loses as the price rises.
    const short = liquidationLoss('short', 50, 100, 107.4, 0.006);
    expect(short.moveUsd).toBeCloseTo(370, 9);
    expect(short.feeUsd).toBeCloseTo(32.22, 9);
    // A liquidation is usually partial. Half the size is half the loss.
    const half = liquidationLoss('long', 25, 100, 92.5, 0.006);
    expect(half.moveUsd + half.feeUsd).toBeCloseTo(WHOLE_LOSS / 2, 9);
    // A thinner market charges more for it.
    expect(liquidationLoss('long', 100, 50, 44, 0.012).feeUsd).toBeCloseTo(52.8, 9);
  });

  it('is never less than nothing on the move; the fee is counted all the same, and a market that names none counts none', () => {
    // Taken above its average entry, because other positions sank the account: this one lost nothing by the price.
    const inProfit = liquidationLoss('long', 50, 100, 104, 0.006);
    expect(inProfit.moveUsd).toBe(0);
    expect(inProfit.feeUsd).toBeCloseTo(31.2, 9);
    const shortInProfit = liquidationLoss('short', 50, 100, 96, 0.006);
    expect(shortInProfit.moveUsd).toBe(0);
    expect(shortInProfit.feeUsd).toBeCloseTo(28.8, 9);
    expect(liquidationLoss('long', 50, 100, 92.5, undefined)).toMatchObject({ moveUsd: 375, feeUsd: 0 });
  });
});

describe('liquidation detector', () => {
  let w: World;
  const liqs = (world: World = w): LiquidationRow[] => world.db.all<LiquidationRow>('SELECT * FROM liquidations ORDER BY id');
  const queue = (world: World = w): QueueRow[] => world.db.all<QueueRow>('SELECT * FROM refund_queue ORDER BY seq');
  const events = (world: World = w): EventRow[] => world.db.all<EventRow>("SELECT * FROM events WHERE type = 'liquidation' ORDER BY id");
  /** How many times the venue was asked for a market's liquidations. */
  const asked = (world: World = w): number => world.venue.reads.filter((r) => r.method === 'liquidations').length;

  beforeEach(() => {
    w = makeWorld();
    addHolder(w, HOLDER, 600_000); // bronze
  });

  it('records a liquidation with what was taken and what it cost, and queues the whole loss when there is no dollar cap', async () => {
    openAccount(w, HOLDER, 1_000, [cross('BTC', 0.1, 60_000), cross('ETH', 2, 2_000)]);
    await look(w);
    w.clock.advance(MINUTE);
    setMarks(w, { BTC: 57_000, ETH: 1_900 });
    const t = w.clock.now();
    const btcKey = w.venue.liquidate(HOLDER, BTC);
    w.clock.advance(1_000);
    const ethKey = w.venue.liquidate(HOLDER, ETH);
    w.clock.advance(5_000);
    // The venue lists liquidations by market, so each market is a read of its own.
    expect(await w.jobs.liquidations.check(BTC)).toBe(1);
    expect(await w.jobs.liquidations.check(ETH)).toBe(1);

    // 0.1 BTC from $60,000 to $57,000 is $300, and 0.6% of the $5,700 taken is $34.20.
    expect(liqs()).toHaveLength(2);
    expect(liqs()[0]).toMatchObject({
      address: HOLDER,
      venue_key: btcKey,
      ts: t,
      symbol: BTC,
      coin: 'BTC',
      margin_mode: 'cross',
      qty: 0.1,
      mark_px: 57_000,
      entry_px: 60_000,
      fee: toMicro(34.2),
      loss: toMicro(334.2),
      tier_at_event: 'bronze',
      eligible: 1,
      reason_code: 'OK',
    });
    expect(liqs()[0]?.loss).toBe(lossOf('long', 0.1, 60_000, 57_000));
    // 2 ETH from $2,000 to $1,900 is $200, and the fee on $3,800 is $22.80.
    expect(liqs()[1]).toMatchObject({ venue_key: ethKey, ts: t + 1_000, symbol: ETH, coin: 'ETH', qty: 2, fee: toMicro(22.8), loss: toMicro(222.8), eligible: 1 });

    expect(queue()).toHaveLength(2);
    expect(queue()[0]).toMatchObject({ seq: 1, address: HOLDER, tier: 'bronze', coin: 'BTC', loss: toMicro(334.2), owed: toMicro(334.2), paid: 0, status: 'open', ts: t });
    expect(queue()[1]).toMatchObject({ seq: 2, address: HOLDER, coin: 'ETH', loss: toMicro(222.8), owed: toMicro(222.8), ts: t + 1_000 });
    expect(liqs().map((l) => l.queue_id)).toEqual(queue().map((q) => q.id));
    expect(events()).toHaveLength(2);
    expect(events()[0]).toMatchObject({ ts: t, address: HOLDER, amount: toMicro(334.2), coin: 'BTC', note: 'queued #1' });
  });

  it('is idempotent: reading the same liquidations again changes nothing', async () => {
    openAccount(w, HOLDER, 400, solLong());
    await look(w);
    w.clock.advance(MINUTE);
    setMarks(w, { SOL: 92.5 });
    w.venue.liquidate(HOLDER, SOL);
    w.clock.advance(5_000);
    expect(await w.jobs.liquidations.check(SOL)).toBe(1);
    // Every read starts a little before the last one, so the venue lists it again.
    w.clock.advance(MINUTE);
    expect(await w.jobs.liquidations.check(SOL)).toBe(0);
    // Even from scratch, as after a restart with the cursor lost: a new detector that remembers nothing.
    w.db.kvDel(`liq_cursor:${SOL}`);
    w.clock.advance(MINUTE);
    expect(await new LiquidationDetector(w.ctx).check(SOL, { sinceMs: 0 })).toBe(0);
    expect(asked()).toBe(3);
    expect(liqs()).toHaveLength(1);
    expect(queue()).toHaveLength(1);
    expect(events()).toHaveLength(1);
  });

  it('gives each liquidation the next place in line, in the order they happened', async () => {
    const other = addr(0x4003);
    addHolder(w, other, 600_000);
    openAccount(w, HOLDER, 400, solLong());
    openAccount(w, other, 400, solLong());
    await look(w);
    w.clock.advance(MINUTE);
    const t = w.clock.now();
    w.clock.advance(30_000);
    // The venue lists them in no particular order: the first holder's two bites either side of the other holder's.
    w.venue.pushLiquidation({ owner: HOLDER, symbol: SOL, qty: 10, markPx: 92.5, side: 'long', time: t + 20_000 });
    w.venue.pushLiquidation({ owner: HOLDER, symbol: SOL, qty: 20, markPx: 92.5, side: 'long', time: t + 10_000 });
    w.venue.pushLiquidation({ owner: other, symbol: SOL, qty: 50, markPx: 92.5, side: 'long', time: t + 15_000 });
    expect(await w.jobs.liquidations.check(SOL)).toBe(3);
    expect(queue().map((q) => [q.seq, q.address, q.ts, q.owed])).toEqual([
      [1, HOLDER, t + 10_000, toMicro(161.1)],
      [2, other, t + 15_000, toMicro(WHOLE_LOSS)],
      [3, HOLDER, t + 20_000, toMicro(80.55)],
    ]);

    // A later read can only add to the end of the line.
    w.clock.advance(20_000);
    w.venue.pushLiquidation({ owner: HOLDER, symbol: SOL, qty: 20, markPx: 92, side: 'long' });
    w.clock.advance(5_000);
    expect(await w.jobs.liquidations.check(SOL)).toBe(1);
    expect(queue().map((q) => q.seq)).toEqual([1, 2, 3, 4]);
    expect(queue()[3]).toMatchObject({ address: HOLDER, owed: lossOf('long', 20, 100, 92) });
  });

  it('ignores the liquidations of everyone who is not one of ours', async () => {
    const small = addr(0x4007);
    addHolder(w, small, 100_000); // holds the token, under every tier
    openAccount(w, HOLDER, 400, solLong());
    openAccount(w, SOMEONE, 400, solLong());
    openAccount(w, small, 400, solLong());
    await look(w);
    // The scan follows every position on the terminal, and keeps looks of our own wallets only.
    expect(w.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM positions')?.n).toBe(3);
    expect(w.db.all('SELECT DISTINCT address FROM position_looks')).toEqual([{ address: HOLDER }]);

    w.clock.advance(MINUTE);
    setMarks(w, { SOL: 92.5 });
    w.venue.liquidate(SOMEONE, SOL);
    w.venue.liquidate(small, SOL);
    w.clock.advance(5_000);
    // Most of what the venue lists for a market is other people's. None of it is written down.
    expect(await w.jobs.liquidations.check(SOL)).toBe(0);
    expect(liqs()).toHaveLength(0);
    expect(queue()).toHaveLength(0);
    expect(events()).toHaveLength(0);
    expect(w.db.all('SELECT address FROM wallets')).toEqual([{ address: HOLDER }]);
  });

  it('takes a liquidation for exactly the address the venue names: the same letters in another case are another wallet', async () => {
    const lookalike = otherCase(HOLDER);
    expect(lookalike).not.toBe(HOLDER);
    expect(lookalike.toLowerCase()).toBe(HOLDER.toLowerCase());
    openAccount(w, HOLDER, 400, solLong());
    await look(w);
    w.clock.advance(MINUTE);
    w.venue.pushLiquidation({ owner: lookalike, symbol: SOL, qty: 50, markPx: 92.5, side: 'long' });
    w.clock.advance(5_000);
    expect(await w.jobs.liquidations.check(SOL)).toBe(0);
    expect(liqs()).toHaveLength(0);
    expect(queue()).toHaveLength(0);

    // The same record under the holder's own address is the holder's, written as the holder writes it.
    w.venue.pushLiquidation({ owner: HOLDER, symbol: SOL, qty: 50, markPx: 92.5, side: 'long' });
    w.clock.advance(5_000);
    expect(await w.jobs.liquidations.check(SOL)).toBe(1);
    expect(liqs().map((l) => l.address)).toEqual([HOLDER]);
    expect(queue().map((q) => q.address)).toEqual([HOLDER]);
  });

  it('judges eligibility at the moment of the liquidation, not when it was noticed', async () => {
    // `late` is liquidated before it holds anything and buys its bag afterwards.
    // `sold` holds a bag when it is liquidated and sells it afterwards.
    const late = addr(0x4004);
    const sold = addr(0x4005);
    addHolder(w, sold, 600_000, 10 * DAY);
    openAccount(w, late, 400, solLong());
    openAccount(w, sold, 400, solLong());
    await started(w);
    w.clock.advance(HOUR);
    setMarks(w, { SOL: 92.5 });
    w.venue.liquidate(late, SOL);
    w.venue.liquidate(sold, SOL);
    w.clock.advance(HOUR);
    setBalance(w, late, 600_000);
    setBalance(w, sold, 0);
    // The keeper notices two hours later, as after time spent not running.
    w.clock.advance(HOUR);
    w.jobs.monitor.syncWallets();
    expect(await w.jobs.liquidations.check(SOL)).toBe(2);

    expect(liqs().find((l) => l.address === late)).toMatchObject({ eligible: 0, reason_code: 'NOT_HOLDER', tier_at_event: null, queue_id: null });
    // Held at the time, sold since: still eligible, because it held then.
    expect(liqs().find((l) => l.address === sold)).toMatchObject({ eligible: 1, reason_code: 'OK', tier_at_event: 'bronze', loss: toMicro(WHOLE_LOSS) });
    expect(queue().map((q) => q.address)).toEqual([sold]);
  });

  it('respects a configured hold time at the moment of the liquidation', async () => {
    const h = makeWorld({ rules: HOLD_RULES });
    addHolder(h, HOLDER, 600_000, 5 * HOUR);
    openAccount(h, HOLDER, 400, solLong());
    await look(h);
    h.clock.advance(MINUTE);
    setMarks(h, { SOL: 92.5 });
    h.venue.liquidate(HOLDER, SOL);
    h.clock.advance(5_000);
    expect(await h.jobs.liquidations.check(SOL)).toBe(1);
    expect(liqs(h)[0]).toMatchObject({ eligible: 0, reason_code: 'HOLD_TOO_SHORT', loss: toMicro(WHOLE_LOSS) });
    expect(queue(h)).toHaveLength(0);
  });

  it('reads only the markets it covers; a liquidation in any other market is not queued', async () => {
    expect(w.jobs.liquidations.coveredSymbols()).toEqual([BTC, ETH, SOL]);
    const both = (): FakeVenuePosition[] => [cross('HYPE', 100, 50, 10), cross('SOL', 50, 100)];
    openAccount(w, HOLDER, 1_000, both());
    await look(w);
    w.clock.advance(MINUTE);
    setMarks(w, { HYPE: 44, SOL: 92.5 });
    w.venue.liquidate(HOLDER, HYPE);
    w.venue.liquidate(HOLDER, SOL);
    w.clock.advance(5_000);
    // One turn of the timer: of the two markets the wallet is in, the covered one.
    expect(w.jobs.liquidations.heldSymbols()).toEqual([SOL]);
    expect(await w.jobs.liquidations.run()).toBe(1);
    expect(asked()).toBe(1);
    expect(liqs()).toHaveLength(1);
    expect(liqs()[0]).toMatchObject({ symbol: SOL, eligible: 1, reason_code: 'OK' });
    // Only the covered market's loss is in the queue.
    expect(queue().map((q) => [q.coin, q.loss, q.owed])).toEqual([['SOL', toMicro(WHOLE_LOSS), toMicro(WHOLE_LOSS)]]);

    // Asked for by name, the other market's liquidation goes on record with the reason, and still not in the queue.
    expect(await w.jobs.liquidations.check(HYPE)).toBe(1);
    expect(liqs()[1]).toMatchObject({ symbol: HYPE, coin: 'HYPE', margin_mode: 'cross', eligible: 0, reason_code: 'UNCOVERED_MARKETS', loss: toMicro(652.8), queue_id: null });
    expect(queue()).toHaveLength(1);

    // Under rules that cover every market, both of them are read and the loss is owed.
    const all = makeWorld({ rules: { coveredCoins: ['*'] } });
    addHolder(all, HOLDER, 600_000);
    expect(all.jobs.liquidations.coveredSymbols()).toEqual([BTC, ETH, SOL, HYPE]);
    openAccount(all, HOLDER, 1_000, both());
    await look(all);
    all.clock.advance(MINUTE);
    setMarks(all, { HYPE: 44 });
    all.venue.liquidate(HOLDER, HYPE);
    all.clock.advance(5_000);
    expect(await all.jobs.liquidations.run()).toBe(1);
    expect(asked(all)).toBe(2);
    expect(queue(all).map((q) => [q.coin, q.owed])).toEqual([['HYPE', toMicro(652.8)]]);
  });

  it('the timer reads only the markets our wallets are in or have just left; the slow pass reads them all, theirs first', async () => {
    const world = makeWorld({ rules: { coveredCoins: ['*'] } });
    const read: string[] = [];
    const ask = world.venue.liquidations.bind(world.venue);
    world.venue.liquidations = (symbol, since, opts) => {
      read.push(symbol);
      return ask(symbol, since, opts);
    };
    addHolder(world, HOLDER, 600_000);
    // Somebody who holds no tokens trades ETH on the same terminal: nothing is owed for that, so nothing is read.
    openAccount(world, addr(0x4009), 1_000, [cross('ETH', 1, 2_000)]);
    openAccount(world, HOLDER, 1_000, [cross('HYPE', 10, 50, 10)]);
    await look(world);
    expect(world.jobs.liquidations.heldSymbols()).toEqual([HYPE]);
    await world.jobs.liquidations.run();
    expect(read).toEqual([HYPE]);

    // Closed: read for ten minutes more, in case the venue is late to list a liquidation.
    openAccount(world, HOLDER, 1_000, []);
    for (let i = 0; i < 4; i++) {
      world.clock.advance(5_000);
      await world.jobs.monitor.scan();
    }
    world.clock.advance(5 * MINUTE);
    expect(world.jobs.liquidations.heldSymbols()).toEqual([HYPE]);
    world.clock.advance(6 * MINUTE);
    expect(world.jobs.liquidations.heldSymbols()).toEqual([]);

    openAccount(world, HOLDER, 1_000, [cross('SOL', 1, 100)]);
    await world.jobs.monitor.scan();
    read.length = 0;
    await world.jobs.liquidations.sweep();
    expect(read).toEqual([SOL, BTC, ETH, HYPE]);
  });

  it('the first read of a market goes back to the first look at a position there', async () => {
    openAccount(w, HOLDER, 400, solLong());
    await look(w);
    // Liquidated, and the venue could not be read for half an hour after it.
    w.clock.advance(MINUTE);
    setMarks(w, { SOL: 92.5 });
    w.venue.liquidate(HOLDER, SOL);
    w.clock.advance(30 * MINUTE);
    expect(w.db.kvNum(`liq_cursor:${SOL}`)).toBeNull();
    expect(await w.jobs.liquidations.run()).toBe(1);
    expect(queue()[0]).toMatchObject({ address: HOLDER, owed: toMicro(WHOLE_LOSS) });
  });

  it('isolated liquidations enter the queue only if the rules say so', async () => {
    // 50 SOL at $100 with a tenth of it as its own margin, taken at $90.50: $475 and a $27.15 fee.
    const isolated = (): FakeVenuePosition[] => [{ symbol: SOL, qty: 50, entryPx: 100, leverage: 10, margin: 'isolated' }];
    const liquidated = async (world: World): Promise<void> => {
      openAccount(world, HOLDER, 300, isolated());
      await look(world);
      world.clock.advance(MINUTE);
      setMarks(world, { SOL: 90.5 });
      world.venue.liquidate(HOLDER, SOL);
      world.clock.advance(5_000);
      expect(await world.jobs.liquidations.check(SOL)).toBe(1);
    };
    await liquidated(w);
    expect(liqs()[0]).toMatchObject({ margin_mode: 'isolated', eligible: 1, reason_code: 'OK', loss: toMicro(502.15) });
    expect(queue()[0]).toMatchObject({ owed: toMicro(502.15) });

    const strict = makeWorld({ rules: { refundIsolated: false } });
    addHolder(strict, HOLDER, 600_000);
    await liquidated(strict);
    expect(liqs(strict)[0]).toMatchObject({ margin_mode: 'isolated', eligible: 0, reason_code: 'ISOLATED_ONLY', loss: toMicro(502.15) });
    expect(queue(strict)).toHaveLength(0);
  });

  it('a liquidation inside a suspension is recorded and not queued; one from before the suspension began is owed', async () => {
    openAccount(w, HOLDER, 400, solLong());
    await started(w);
    w.clock.advance(HOUR);
    setMarks(w, { SOL: 92.5 });
    // A first bite while the wallet is in good standing.
    w.venue.liquidate(HOLDER, SOL, { fraction: 0.4 });
    w.clock.advance(HOUR);
    w.db.run('UPDATE wallets SET suspended_until = ? WHERE address = ?', w.clock.now() + RULES.suspensionDays * DAY, HOLDER);
    // The rest after it was suspended.
    w.clock.advance(HOUR);
    w.venue.liquidate(HOLDER, SOL);
    w.clock.advance(5_000);
    expect(await w.jobs.liquidations.check(SOL)).toBe(2);
    expect(liqs().map((l) => [l.qty, l.eligible, l.reason_code, l.queue_id === null])).toEqual([
      [20, 1, 'OK', false],
      [30, 0, 'SUSPENDED', true],
    ]);
    expect(queue().map((q) => q.owed)).toEqual([toMicro(161.1)]);
  });

  describe('what the keeper saw, and what the venue says', () => {
    it('a liquidation in two bites is two rows, each counted on the size taken, and no more in all than was held', async () => {
      openAccount(w, HOLDER, 400, solLong());
      await look(w);
      w.clock.advance(MINUTE);
      setMarks(w, { SOL: 92.5 });
      const t = w.clock.now();
      // The venue takes enough to restore the margin the rest requires, then the rest as the price keeps falling.
      const first = w.venue.liquidate(HOLDER, SOL, { fraction: 0.4 });
      w.clock.advance(4_000);
      setMarks(w, { SOL: 92 });
      const rest = w.venue.liquidate(HOLDER, SOL);
      w.clock.advance(5_000);
      expect(await w.jobs.liquidations.check(SOL)).toBe(2);

      // 20 SOL at $92.50: $150 and an $11.10 fee. 30 SOL at $92: $240 and $16.56.
      expect(liqs()).toHaveLength(2);
      expect(liqs()[0]).toMatchObject({ venue_key: first, ts: t, qty: 20, mark_px: 92.5, entry_px: 100, fee: toMicro(11.1), loss: toMicro(161.1), eligible: 1 });
      expect(liqs()[1]).toMatchObject({ venue_key: rest, ts: t + 4_000, qty: 30, mark_px: 92, entry_px: 100, fee: toMicro(16.56), loss: toMicro(256.56), eligible: 1 });
      expect(queue().map((q) => [q.seq, q.loss, q.owed])).toEqual([
        [1, toMicro(161.1), toMicro(161.1)],
        [2, toMicro(256.56), toMicro(256.56)],
      ]);
      expect(liqs().reduce((s, l) => s + l.qty, 0)).toBe(50);
    });

    it('a look taken between two bites does not let any size be counted twice', async () => {
      openAccount(w, HOLDER, 400, solLong());
      await look(w);
      w.clock.advance(MINUTE);
      setMarks(w, { SOL: 92.5 });
      w.venue.liquidate(HOLDER, SOL, { fraction: 0.4 });
      // In the same second the scan sees the 30 that are left, and prompts a read that records the first bite.
      w.clock.advance(500);
      expect((await w.jobs.monitor.scan()).shrunk).toEqual([HOLDER]);
      await flush();
      expect(liqs().map((l) => l.qty)).toEqual([20]);
      // The rest goes half a second later: too close to that look to be priced from it, so the
      // look before it is used, less what the first bite took.
      w.clock.advance(500);
      w.venue.liquidate(HOLDER, SOL);
      w.clock.advance(5_000);
      expect(await w.jobs.liquidations.check(SOL)).toBe(1);
      expect(liqs().map((l) => [l.qty, l.loss])).toEqual([
        [20, toMicro(161.1)],
        [30, lossOf('long', 30, 100, 92.5)],
      ]);
      expect(queue()).toHaveLength(2);
    });

    it('never counts more size than the keeper saw the wallet hold', async () => {
      const heard = listen(w);
      openAccount(w, HOLDER, 400, solLong());
      await look(w);
      // The holder adds 30 more, and all 80 are liquidated before the next scan.
      w.clock.advance(10_000);
      openAccount(w, HOLDER, 640, [cross('SOL', 80, 100)]);
      setMarks(w, { SOL: 92.5 });
      const first = w.venue.liquidate(HOLDER, SOL, { fraction: 0.75 });
      w.clock.advance(1_000);
      const rest = w.venue.liquidate(HOLDER, SOL);
      w.clock.advance(5_000);
      expect(await w.jobs.liquidations.check(SOL)).toBe(2);

      // 60 were taken and 50 had been seen: the loss is counted on 50.
      expect(liqs()[0]).toMatchObject({ venue_key: first, qty: 60, entry_px: 100, loss: toMicro(WHOLE_LOSS), eligible: 1, reason_code: 'OK' });
      // Nothing the keeper saw is left for the second.
      expect(liqs()[1]).toMatchObject({ venue_key: rest, qty: 20, entry_px: null, loss: 0, eligible: 0, reason_code: 'STALE_DATA', queue_id: null });
      expect(queue().map((q) => q.owed)).toEqual([toMicro(WHOLE_LOSS)]);
      expect(heard.filter((l) => l.level === 'warn')).toMatchObject([{ fields: { address: HOLDER, key: first, taken: 60, counted: 50 } }]);
      expect(heard.filter((l) => l.level === 'error')).toMatchObject([{ fields: { address: HOLDER, key: rest, why: expect.stringContaining('already account') } }]);
    });

    it('a liquidation of a position the keeper never saw is recorded and said loudly, and no refund is made up for it', async () => {
      const heard = listen(w);
      await look(w);
      // Opened at 100x and liquidated between two scans.
      w.clock.advance(1_000);
      openAccount(w, HOLDER, 40, [cross('SOL', 50, 100, 100)]);
      setMarks(w, { SOL: 99.5 });
      const key = w.venue.liquidate(HOLDER, SOL);
      w.clock.advance(3_000);
      expect((await w.jobs.monitor.scan()).shrunk).toEqual([]);
      expect(w.db.all('SELECT * FROM position_looks')).toEqual([]);
      expect(await w.jobs.liquidations.check(SOL)).toBe(1);

      expect(liqs()).toHaveLength(1);
      expect(liqs()[0]).toMatchObject({
        address: HOLDER,
        venue_key: key,
        symbol: SOL,
        qty: 50,
        mark_px: 99.5,
        margin_mode: null,
        entry_px: null,
        fee: 0,
        loss: 0,
        tier_at_event: 'bronze',
        eligible: 0,
        reason_code: 'STALE_DATA',
        queue_id: null,
      });
      expect(queue()).toHaveLength(0);
      // It is on the feed like any other, with no amount against it.
      expect(events()).toMatchObject([{ address: HOLDER, amount: 0, coin: 'SOL', note: 'STALE_DATA' }]);
      const errors = heard.filter((l) => l.level === 'error');
      expect(errors).toHaveLength(1);
      expect(errors[0]).toMatchObject({
        msg: expect.stringContaining('could not be priced'),
        fields: { address: HOLDER, key, symbol: SOL, qty: 50, why: 'the keeper never saw this position' },
      });
    });

    it('a position first seen in the same moment as its liquidation is priced from that look', async () => {
      const other = addr(0x4003);
      addHolder(w, other, 600_000);
      await look(w);
      w.clock.advance(MINUTE);
      openAccount(w, HOLDER, 400, solLong());
      openAccount(w, other, 400, solLong());
      // The only look there will ever be of either position whole.
      await w.jobs.monitor.scan();
      const seen = w.clock.now();
      setMarks(w, { SOL: 92.5 });
      // One a second after that look by the venue's clock, the other a second before it: the two clocks are not one clock.
      w.venue.pushLiquidation({ owner: HOLDER, symbol: SOL, qty: 50, markPx: 92.5, side: 'long', time: seen + 1_000 });
      w.venue.pushLiquidation({ owner: other, symbol: SOL, qty: 50, markPx: 92.5, side: 'long', time: seen - 1_000 });
      w.clock.advance(5_000);
      expect(await w.jobs.liquidations.check(SOL)).toBe(2);
      expect(liqs().map((l) => [l.address, l.entry_px, l.loss, l.reason_code])).toEqual([
        [other, 100, toMicro(WHOLE_LOSS), 'OK'],
        [HOLDER, 100, toMicro(WHOLE_LOSS), 'OK'],
      ]);
      expect(queue()).toHaveLength(2);
    });

    it('a record that names the other side from the one the keeper saw is not priced', async () => {
      const heard = listen(w);
      openAccount(w, HOLDER, 400, solLong());
      await look(w);
      w.clock.advance(MINUTE);
      // The venue says a short was taken. The keeper saw a long: whatever was liquidated, it was not that.
      const key = w.venue.pushLiquidation({ owner: HOLDER, symbol: SOL, qty: 50, markPx: 107.4, side: 'short' });
      w.clock.advance(5_000);
      expect(await w.jobs.liquidations.check(SOL)).toBe(1);
      expect(liqs()[0]).toMatchObject({ venue_key: key, margin_mode: 'cross', entry_px: null, fee: 0, loss: 0, eligible: 0, reason_code: 'STALE_DATA', queue_id: null });
      expect(queue()).toHaveLength(0);
      expect(heard.filter((l) => l.level === 'error')).toMatchObject([{ fields: { address: HOLDER, key, side: 'short', why: expect.stringContaining('last saw a long') } }]);
    });
  });

  it('a read that fails loses nothing: the next one starts where the last good one ended', async () => {
    openAccount(w, HOLDER, 400, solLong());
    await look(w);
    expect(await w.jobs.liquidations.check(SOL)).toBe(0);
    const cursor = w.db.kvNum(`liq_cursor:${SOL}`);
    expect(cursor).toBe(w.clock.now());

    w.clock.advance(10 * MINUTE);
    setMarks(w, { SOL: 92.5 });
    w.venue.liquidate(HOLDER, SOL);
    w.clock.advance(10 * MINUTE);
    w.venue.failNext('liquidations', new Error('502'));
    expect(await w.jobs.liquidations.check(SOL)).toBe(0);
    expect(w.db.kvNum(`liq_cursor:${SOL}`)).toBe(cursor);
    expect(liqs()).toHaveLength(0);

    w.clock.advance(10_000);
    expect(await w.jobs.liquidations.check(SOL)).toBe(1);
    expect(w.db.kvNum(`liq_cursor:${SOL}`)).toBe(w.clock.now());
    expect(queue()[0]).toMatchObject({ address: HOLDER, owed: toMicro(WHOLE_LOSS) });
  });

  describe('top-ups the pool already sent', () => {
    /** A rescue that really reaches the wallet's account now. Returns the id of its transfer. */
    const topUp = async (usd: number, to = HOLDER): Promise<number> => {
      const r = pendingRescue(w, to, usd);
      const res = await w.jobs.sender.send({ kind: 'rescue', refId: r, destination: to, amountMicro: toMicro(usd) });
      expect(res.status).toBe('confirmed');
      return w.db.get<{ id: number }>("SELECT id FROM sends WHERE kind = 'rescue' AND ref_id = ?", r)?.id ?? -1;
    };
    const offsets = (): { send_id: number; liquidation_id: number; amount: number }[] =>
      w.db.all('SELECT send_id, liquidation_id, amount FROM refund_offsets ORDER BY id');

    beforeEach(async () => {
      // A Gold bag: no limit on rescues, so the top-ups below need no rescue count behind them.
      w = makeWorld();
      addHolder(w, HOLDER, 25_000_000);
      await fund(w, 20_000);
      openAccount(w, HOLDER, 400, solLong());
      await started(w);
    });

    it('are taken off the refund, so the same dollars are not paid twice', async () => {
      const a = await topUp(40);
      w.clock.advance(2 * HOUR);
      const b = await topUp(25);
      w.clock.advance(2 * HOUR);
      // The position is then liquidated: the holder's own money is lost, and the $65 the pool had added.
      setMarks(w, { SOL: 92.5 });
      w.venue.liquidate(HOLDER, SOL);
      w.clock.advance(HOUR);
      expect(await w.jobs.liquidations.check(SOL)).toBe(1);

      expect(liqs()[0]).toMatchObject({ eligible: 1, reason_code: 'OK', loss: toMicro(WHOLE_LOSS) });
      // The entry shows the whole loss, and owes it less the top-ups.
      expect(queue()[0]).toMatchObject({ loss: toMicro(WHOLE_LOSS), owed: toMicro(WHOLE_LOSS - 65), paid: 0, status: 'open' });
      expect(offsets()).toEqual([
        { send_id: a, liquidation_id: liqs()[0]?.id, amount: toMicro(40) },
        { send_id: b, liquidation_id: liqs()[0]?.id, amount: toMicro(25) },
      ]);
    });

    it('are each counted once, across liquidations', async () => {
      const a = await topUp(50);
      w.clock.advance(2 * HOUR);
      setMarks(w, { SOL: 92.5 });
      // A small first bite (4 SOL: $32.22), and the other 46 two hours later ($370.53).
      w.venue.liquidate(HOLDER, SOL, { fraction: 0.08 });
      w.clock.advance(2 * HOUR);
      w.venue.liquidate(HOLDER, SOL);
      w.clock.advance(HOUR);
      expect(await w.jobs.liquidations.check(SOL)).toBe(2);

      // The first loss was all pool money: recorded, nothing owed. $17.78 of the top-up is left for the second.
      expect(liqs().map((l) => [l.qty, l.loss, l.eligible, l.reason_code, l.queue_id === null])).toEqual([
        [4, toMicro(32.22), 1, 'ALREADY_TOPPED_UP', true],
        [46, toMicro(370.53), 1, 'OK', false],
      ]);
      expect(queue().map((q) => [q.loss, q.owed])).toEqual([[toMicro(370.53), toMicro(352.75)]]);
      expect(offsets().map((o) => [o.send_id, o.amount])).toEqual([
        [a, toMicro(32.22)],
        [a, toMicro(17.78)],
      ]);

      // Reading the same liquidations again takes nothing more off, even by a detector that remembers nothing.
      w.clock.advance(MINUTE);
      expect(await w.jobs.liquidations.sweep()).toBe(0);
      expect(await new LiquidationDetector(w.ctx).check(SOL, { sinceMs: 0 })).toBe(0);
      expect(offsets()).toHaveLength(2);
    });

    it('count only if they came in the days before the liquidation', async () => {
      // One too long ago (the window is 7 days), and one after the liquidation had already happened.
      await topUp(40);
      w.clock.advance(8 * DAY);
      setMarks(w, { SOL: 92.5 });
      w.venue.liquidate(HOLDER, SOL);
      w.clock.advance(30 * MINUTE);
      await topUp(10);
      w.clock.advance(30 * MINUTE);
      expect(await w.jobs.liquidations.check(SOL)).toBe(1);

      expect(queue()[0]).toMatchObject({ loss: toMicro(WHOLE_LOSS), owed: toMicro(WHOLE_LOSS) });
      expect(offsets()).toEqual([]);
    });

    it('count only if they really arrived', async () => {
      // One the chain refused and one that was never sent at all.
      w.db.run(
        "INSERT INTO sends (kind, ref_id, destination, amount, status, ts_created, error) VALUES ('rescue', ?, ?, ?, 'rejected', ?, 'refused')",
        pendingRescue(w, HOLDER, 60),
        HOLDER,
        toMicro(60),
        w.clock.now(),
      );
      pendingRescue(w, HOLDER, 45);
      w.clock.advance(3 * HOUR);
      setMarks(w, { SOL: 92.5 });
      w.venue.liquidate(HOLDER, SOL);
      w.clock.advance(HOUR);
      expect(await w.jobs.liquidations.check(SOL)).toBe(1);

      expect(queue()[0]).toMatchObject({ loss: toMicro(WHOLE_LOSS), owed: toMicro(WHOLE_LOSS) });
      expect(offsets()).toEqual([]);
    });

    describe('and isolated margin, which a top-up cannot reach', () => {
      /** 0.1 BTC at $60,000 on its own margin. Taken at $54,300 it costs $570 and a $32.58 fee. */
      const ISOLATED_LOSS = 602.58;

      beforeEach(async () => {
        openAccount(w, HOLDER, 1_000, [...solLong(), { symbol: BTC, qty: 0.1, entryPx: 60_000, leverage: 10, margin: 'isolated' }]);
        await look(w);
      });

      it('are never taken off an isolated loss: they could not have been part of it', async () => {
        const a = await topUp(50);
        // The cross position that was topped up stays open. The isolated one is liquidated,
        // and half an hour later the cross one is too.
        w.clock.advance(4 * HOUR);
        setMarks(w, { BTC: 54_300 });
        w.venue.liquidate(HOLDER, BTC);
        w.clock.advance(30 * MINUTE);
        setMarks(w, { SOL: 92.5 });
        w.venue.liquidate(HOLDER, SOL);
        w.clock.advance(30 * MINUTE);
        expect(await w.jobs.liquidations.check(BTC)).toBe(1);
        expect(await w.jobs.liquidations.check(SOL)).toBe(1);

        expect(liqs().map((l) => [l.symbol, l.margin_mode, l.eligible, l.reason_code])).toEqual([
          [BTC, 'isolated', 1, 'OK'],
          [SOL, 'cross', 1, 'OK'],
        ]);
        // The isolated loss is owed whole. The top-up was still there to come off the loss on cross margin.
        expect(queue().map((q) => [q.loss, q.owed])).toEqual([
          [toMicro(ISOLATED_LOSS), toMicro(ISOLATED_LOSS)],
          [toMicro(WHOLE_LOSS), toMicro(WHOLE_LOSS - 50)],
        ]);
        expect(offsets().map((o) => [o.send_id, o.amount])).toEqual([[a, toMicro(50)]]);
      });

      it('come off only the cross-margin loss when both kinds are liquidated in the same moment', async () => {
        const a = await topUp(50);
        w.clock.advance(4 * HOUR);
        setMarks(w, { SOL: 92.5, BTC: 54_300 });
        // In one moment: $32.22 lost on cross margin (4 SOL) and the whole isolated position.
        w.venue.liquidate(HOLDER, SOL, { fraction: 0.08 });
        w.venue.liquidate(HOLDER, BTC);
        w.clock.advance(HOUR);
        expect(await w.jobs.liquidations.check(SOL)).toBe(1);
        expect(await w.jobs.liquidations.check(BTC)).toBe(1);

        // No more than the $32.22 can have been pool money, however large the top-up was.
        expect(liqs().map((l) => [l.symbol, l.margin_mode, l.loss, l.reason_code])).toEqual([
          [SOL, 'cross', toMicro(32.22), 'ALREADY_TOPPED_UP'],
          [BTC, 'isolated', toMicro(ISOLATED_LOSS), 'OK'],
        ]);
        expect(queue().map((q) => [q.coin, q.loss, q.owed])).toEqual([['BTC', toMicro(ISOLATED_LOSS), toMicro(ISOLATED_LOSS)]]);
        expect(offsets().map((o) => [o.send_id, o.amount])).toEqual([[a, toMicro(32.22)]]);
      });
    });

    it('never belong to another wallet', async () => {
      const other = addr(0x4010);
      addHolder(w, other, 600_000);
      openAccount(w, other, 400, solLong());
      await look(w);
      await topUp(70); // to HOLDER
      w.clock.advance(3 * HOUR);
      setMarks(w, { SOL: 92.5 });
      w.venue.liquidate(other, SOL);
      w.clock.advance(HOUR);
      expect(await w.jobs.liquidations.check(SOL)).toBe(1);

      expect(queue()[0]).toMatchObject({ address: other, loss: toMicro(WHOLE_LOSS), owed: toMicro(WHOLE_LOSS) });
      expect(offsets()).toEqual([]);
    });
  });

  it('with a dollar cap, what is owed is capped by the budget left at that moment', async () => {
    const c = makeWorld({ rules: CAPPED_RULES }); // bronze: $100 a week
    addHolder(c, HOLDER, 600_000);
    await fund(c, 5_000);
    openAccount(c, HOLDER, 400, solLong());
    await started(c);
    c.clock.advance(HOUR);
    setMarks(c, { SOL: 92.5 });
    // A first small bite (2 SOL: $16.11), from before the rescue: the budget was still whole then.
    c.venue.liquidate(HOLDER, SOL, { fraction: 0.04 });
    // Then $30 goes to this wallet as a rescue.
    c.clock.advance(2 * HOUR);
    const r = pendingRescue(c, HOLDER, 30);
    expect((await c.jobs.sender.send({ kind: 'rescue', refId: r, destination: HOLDER, amountMicro: toMicro(30) })).status).toBe('confirmed');
    // Then half of what is left (24 SOL: $193.32), and an hour later the other half.
    c.clock.advance(2 * HOUR);
    c.venue.liquidate(HOLDER, SOL, { fraction: 0.5 });
    c.clock.advance(HOUR);
    c.venue.liquidate(HOLDER, SOL);
    c.clock.advance(HOUR);
    expect(await c.jobs.liquidations.check(SOL)).toBe(3);

    expect(liqs(c).map((l) => [l.qty, l.loss, l.eligible, l.reason_code])).toEqual([
      [2, toMicro(16.11), 1, 'OK'],
      [24, toMicro(193.32), 1, 'OK'],
      [24, toMicro(193.32), 1, 'NO_BUDGET'],
    ]);
    // $16.11 in full, then what was left of the $100 after $16.11 queued and $30 rescued.
    expect(queue(c).map((q) => [q.loss, q.owed])).toEqual([
      [toMicro(16.11), toMicro(16.11)],
      [toMicro(193.32), toMicro(53.89)],
    ]);
  });

  it("a position that vanishes between scans has its market's liquidations read at once", async () => {
    await fund(w, 20_000);
    openAccount(w, HOLDER, 400, solLong());
    await look(w);
    w.clock.advance(2 * MINUTE);

    setMarks(w, { SOL: 92.5 });
    const key = w.venue.liquidate(HOLDER, SOL);
    w.clock.advance(3_000);
    const scan = await w.jobs.monitor.scan();
    expect(scan.shrunk).toEqual([HOLDER]);
    expect(scan.vanished).toEqual([HOLDER]);
    await flush();

    // Nobody asked the detector: the scan did, and for that one market only.
    expect(asked()).toBe(1);
    expect(liqs()).toHaveLength(1);
    expect(liqs()[0]).toMatchObject({ venue_key: key, coin: 'SOL', margin_mode: 'cross', eligible: 1, loss: toMicro(WHOLE_LOSS) });
    expect(queue()[0]).toMatchObject({ address: HOLDER, owed: toMicro(WHOLE_LOSS) });
  });

  it('a position that got smaller does the same, and a market read a moment ago waits for the next turn of the timer', async () => {
    await fund(w, 20_000);
    openAccount(w, HOLDER, 400, solLong());
    await look(w);
    w.clock.advance(2 * MINUTE);

    setMarks(w, { SOL: 92.5 });
    w.venue.liquidate(HOLDER, SOL, { fraction: 0.4 });
    w.clock.advance(3_000);
    const scan = await w.jobs.monitor.scan();
    expect(scan.shrunk).toEqual([HOLDER]);
    expect(scan.vanished).toEqual([]);
    await flush();
    expect(asked()).toBe(1);
    expect(liqs().map((l) => l.qty)).toEqual([20]);

    // The rest goes a second later. The scan asks again, but the market was read a second ago.
    w.clock.advance(1_000);
    w.venue.liquidate(HOLDER, SOL);
    expect((await w.jobs.monitor.scan()).vanished).toEqual([HOLDER]);
    await flush();
    expect(asked()).toBe(1);
    expect(liqs()).toHaveLength(1);

    // The timer's next turn takes it, sooner than the ten seconds an unprompted market waits.
    w.clock.advance(1_000);
    expect(await w.jobs.liquidations.run()).toBe(1);
    expect(liqs().map((l) => l.qty)).toEqual([20, 30]);
    expect(queue().map((q) => q.owed)).toEqual([toMicro(161.1), toMicro(241.65)]);
  });

  it('the slow pass finds what the venue listed late, and the timer does not read a market it has just read', async () => {
    openAccount(w, HOLDER, 400, solLong());
    await look(w);
    // The first turn reads the wallet's market once; asked again before ten seconds are up, it reads nothing.
    expect(await w.jobs.liquidations.run()).toBe(0);
    expect(asked()).toBe(1);
    w.clock.advance(5_000);
    expect(await w.jobs.liquidations.run()).toBe(0);
    expect(asked()).toBe(1);

    // A liquidation that the venue only lists twenty minutes after it happened: well outside the
    // two minutes that each read looks back from the one before.
    w.clock.advance(MINUTE);
    const at = w.clock.now();
    w.clock.advance(20 * MINUTE);
    expect(await w.jobs.liquidations.run()).toBe(0);
    expect(asked()).toBe(2);
    w.venue.pushLiquidation({ owner: HOLDER, symbol: SOL, qty: 50, markPx: 92.5, side: 'long', time: at });
    w.clock.advance(10_000);
    expect(await w.jobs.liquidations.run()).toBe(0);
    expect(asked()).toBe(3);
    expect(liqs()).toHaveLength(0);

    // The slow pass reads every covered market six hours back and finds it, at the time it happened.
    expect(await w.jobs.liquidations.sweep()).toBe(1);
    expect(asked()).toBe(6);
    expect(liqs()[0]).toMatchObject({ address: HOLDER, ts: at, eligible: 1, loss: toMicro(WHOLE_LOSS) });
    expect(queue()[0]).toMatchObject({ address: HOLDER, ts: at, owed: toMicro(WHOLE_LOSS) });
    expect(await w.jobs.liquidations.sweep()).toBe(0);
    expect(queue()).toHaveLength(1);
  });
});
