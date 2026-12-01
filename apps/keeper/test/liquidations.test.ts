import { toMicro } from '@parry/shared';
import { beforeEach, describe, expect, it } from 'vitest';
import type { LiquidationRow, QueueRow } from '../src/db';
import { fillLossUsd, isOwnLiquidationFill, liquidationEpisodes } from '../src/jobs/liquidations';
import type { HlFill } from '../src/ports';
import { DAY, HOUR, MINUTE } from '../src/util';
import { CAPPED_RULES, HOLD_RULES, addHolder, addr, cross, flush, fund, makeWorld, pendingRescue, setBalance, type World } from './helpers';

const HOLDER = '0xcb02000000000000000000000000000000001234';
const SOMEONE = addr(0x4002);

/** A real liquidation fill from Hyperliquid mainnet (address and hash padded out). */
const realSample = (over: Partial<HlFill> = {}): HlFill => ({
  coin: 'HMSTR',
  px: '0.000255',
  sz: '13385820.0',
  side: 'B',
  time: 1_787_375_624_383,
  startPosition: '-13385820.0',
  dir: 'Liquidated Isolated Short',
  closedPnl: '-843.30666',
  hash: `0x3995${'0'.repeat(60)}`,
  oid: 1,
  crossed: true,
  fee: '0.0',
  tid: 101,
  feeToken: 'USDC',
  liquidation: { liquidatedUser: HOLDER, markPx: '0.000231', method: 'backstop' },
  ...over,
});

let tid = 1_000;
const fill = (over: Partial<HlFill>): HlFill => ({
  coin: 'BTC',
  px: '95.0',
  sz: '10.0',
  side: 'A',
  time: 1,
  dir: 'Liquidated Cross Long',
  closedPnl: '-60.0',
  hash: '0xaaa',
  tid: ++tid,
  liquidation: { liquidatedUser: HOLDER, markPx: '96.0', method: 'market' },
  ...over,
});

describe('liquidation fills', () => {
  it('recognises the wallet own liquidation, in any letter case', () => {
    expect(isOwnLiquidationFill(realSample(), HOLDER)).toBe(true);
    expect(isOwnLiquidationFill(realSample(), HOLDER.toUpperCase().replace('0X', '0x'))).toBe(true);
    expect(isOwnLiquidationFill(realSample({ liquidation: { liquidatedUser: HOLDER.toUpperCase().replace('0X', '0x'), markPx: '1', method: 'backstop' } }), HOLDER)).toBe(true);
  });

  it('ignores the counterparty side, which carries the same liquidation object', () => {
    // The liquidator's fill names the liquidated user but is an ordinary open or close for them.
    expect(isOwnLiquidationFill(realSample({ dir: 'Open Long', side: 'A' }), SOMEONE)).toBe(false);
    expect(isOwnLiquidationFill(realSample({ dir: 'Close Short' }), SOMEONE)).toBe(false);
    // The direction says liquidated but the object names somebody else: not ours.
    expect(isOwnLiquidationFill(realSample(), SOMEONE)).toBe(false);
    // The name matches but this was the other side of the trade.
    expect(isOwnLiquidationFill(realSample({ dir: 'Open Long' }), HOLDER)).toBe(false);
    expect(isOwnLiquidationFill(realSample({ liquidation: undefined }), HOLDER)).toBe(false);
  });

  it('backstop loss is the realised loss', () => {
    expect(fillLossUsd(realSample())).toBeCloseTo(843.30666, 6);
    expect(fillLossUsd(realSample({ closedPnl: '12.0' }))).toBe(0);
  });

  it('market loss is valued at the mark price when the fill was worse than mark', () => {
    // Long sold at 95 with mark 96: 10 of the 60 lost was slippage.
    expect(fillLossUsd(fill({ side: 'A', px: '95.0', closedPnl: '-60.0' }))).toBeCloseTo(50, 9);
    // Sold above mark: the realised loss stands.
    expect(fillLossUsd(fill({ side: 'A', px: '97.0', closedPnl: '-60.0' }))).toBeCloseTo(60, 9);
    // Short bought back at 105 with mark 104.
    expect(
      fillLossUsd(fill({ side: 'B', dir: 'Liquidated Cross Short', px: '105.0', closedPnl: '-80.0', liquidation: { liquidatedUser: HOLDER, markPx: '104.0', method: 'market' } })),
    ).toBeCloseTo(70, 9);
    expect(
      fillLossUsd(fill({ side: 'B', dir: 'Liquidated Cross Short', px: '103.0', closedPnl: '-80.0', liquidation: { liquidatedUser: HOLDER, markPx: '104.0', method: 'market' } })),
    ).toBeCloseTo(80, 9);
    // Never negative.
    expect(fillLossUsd(fill({ closedPnl: '25.0' }))).toBe(0);
    expect(fillLossUsd(fill({ px: '80.0', closedPnl: '-60.0' }))).toBe(0);
  });

  it('groups fills into one episode per hash', () => {
    const fills = [
      fill({ hash: '0xaaa', coin: 'BTC', time: 100, closedPnl: '-60.0', px: '97.0' }),
      fill({ hash: '0xaaa', coin: 'ETH', time: 101, closedPnl: '-200.0', px: '97.0' }),
      fill({ hash: '0xbbb', coin: 'SOL', time: 300, closedPnl: '-10.0', px: '97.0', dir: 'Liquidated Isolated Long' }),
      realSample({ dir: 'Open Long', hash: '0xccc' }), // counterparty fill
      fill({ hash: '0xddd', dir: 'Close Long', liquidation: undefined }), // an ordinary trade
    ];
    // The same fill seen twice (page overlap) is counted once.
    const eps = liquidationEpisodes([...fills, { ...(fills[0] as HlFill) }], HOLDER);
    expect(eps).toHaveLength(2);
    expect(eps[0]).toMatchObject({ hash: '0xaaa', ts: 100, levType: 'cross', coin: 'ETH' });
    expect(eps[0]?.lossUsd).toBeCloseTo(260, 9);
    expect(eps[0]?.fills).toHaveLength(2);
    expect(eps[1]).toMatchObject({ hash: '0xbbb', ts: 300, levType: 'isolated', coin: 'SOL' });
    expect(liquidationEpisodes(fills, SOMEONE)).toHaveLength(0);
  });
});

describe('liquidation detector', () => {
  let w: World;
  const liqs = (world: World = w): LiquidationRow[] => world.db.all<LiquidationRow>('SELECT * FROM liquidations ORDER BY id');
  const queue = (world: World = w): QueueRow[] => world.db.all<QueueRow>('SELECT * FROM refund_queue ORDER BY seq');
  /** One market liquidation of a 10-unit long, losing `loss`, at the mark. */
  const btcLiq = (time: number, loss: number, hash: string, over: Partial<HlFill> = {}): HlFill =>
    fill({ time, hash, closedPnl: String(-loss), px: '96.0', coin: 'BTC', ...over });

  beforeEach(() => {
    w = makeWorld();
    addHolder(w, HOLDER, 600_000); // bronze
    w.exchange.setAccount(HOLDER, { mode: 'default', cash: 0, positions: [] });
  });

  it('records one liquidation and queues the whole loss when there is no dollar cap', async () => {
    const t = w.clock.now() - HOUR;
    w.exchange.pushLiquidationFill(HOLDER, btcLiq(t, 60, '0xa1'));
    w.exchange.pushLiquidationFill(HOLDER, btcLiq(t, 200, '0xa1', { coin: 'ETH' }));
    expect(await w.jobs.liquidations.check(HOLDER)).toBe(1);

    expect(liqs()).toHaveLength(1);
    expect(liqs()[0]).toMatchObject({ address: HOLDER, hl_hash: '0xa1', ts: t, lev_type: 'cross', coin: 'ETH', loss: toMicro(260), tier_at_event: 'bronze', eligible: 1, reason_code: 'OK' });
    expect(queue()).toHaveLength(1);
    expect(queue()[0]).toMatchObject({ seq: 1, address: HOLDER, tier: 'bronze', coin: 'ETH', loss: toMicro(260), owed: toMicro(260), paid: 0, status: 'open', ts: t });
    expect(liqs()[0]?.queue_id).toBe(queue()[0]?.id);
    expect(w.db.all("SELECT * FROM events WHERE type = 'liquidation'")).toHaveLength(1);
  });

  it('is idempotent: reading the same fills again changes nothing', async () => {
    w.exchange.pushLiquidationFill(HOLDER, btcLiq(w.clock.now() - HOUR, 60, '0xa1'));
    expect(await w.jobs.liquidations.check(HOLDER)).toBe(1);
    w.clock.advance(MINUTE);
    expect(await w.jobs.liquidations.check(HOLDER)).toBe(0);
    // Even from scratch, as after a lost cursor.
    w.db.run('UPDATE wallets SET ledger_cursor_ms = NULL WHERE address = ?', HOLDER);
    w.clock.advance(MINUTE);
    expect(await w.jobs.liquidations.check(HOLDER)).toBe(0);
    expect(liqs()).toHaveLength(1);
    expect(queue()).toHaveLength(1);
    expect(w.db.all("SELECT * FROM events WHERE type = 'liquidation'")).toHaveLength(1);
  });

  it('gives each episode the next place in line, in the order they happened', async () => {
    const other = addr(0x4003);
    addHolder(w, other, 600_000);
    w.exchange.pushLiquidationFill(HOLDER, btcLiq(w.clock.now() - 2 * HOUR, 30, '0xb2'));
    w.exchange.pushLiquidationFill(HOLDER, btcLiq(w.clock.now() - 3 * HOUR, 40, '0xb1'));
    w.exchange.pushLiquidationFill(other, fill({ time: w.clock.now() - HOUR, hash: '0xb3', closedPnl: '-50.0', px: '96.0', liquidation: { liquidatedUser: other, markPx: '96.0', method: 'market' } }));
    await w.jobs.liquidations.check(HOLDER);
    await w.jobs.liquidations.check(other);
    expect(queue().map((q) => [q.seq, q.owed])).toEqual([
      [1, toMicro(40)],
      [2, toMicro(30)],
      [3, toMicro(50)],
    ]);
  });

  it('ignores fills where the wallet was the counterparty', async () => {
    const theirs = realSample({ dir: 'Open Long', side: 'A', time: w.clock.now() - HOUR, liquidation: { liquidatedUser: SOMEONE, markPx: '0.000231', method: 'backstop' } });
    w.exchange.pushFill(HOLDER, theirs);
    expect(await w.jobs.liquidations.check(HOLDER)).toBe(0);
    expect(liqs()).toHaveLength(0);
    // No liquidation in its ledger, so its fills were not even read.
    expect(w.exchange.calls.filter((c) => c.method === 'fills')).toHaveLength(0);

    // Even with a liquidation entry at that very moment, the other side's fill is not ours.
    w.clock.advance(MINUTE);
    const again = { ...theirs, time: w.clock.now() - 1_000, hash: '0xfeed', tid: 102 };
    w.exchange.pushFill(HOLDER, again);
    w.exchange.pushLedger(HOLDER, { type: 'liquidation', liquidatedNtlPos: '1.0', accountValue: '0.0', leverageType: 'Cross', liquidatedPositions: [] }, { time: again.time, hash: again.hash });
    expect(await w.jobs.liquidations.check(HOLDER)).toBe(0);
    expect(w.exchange.calls.filter((c) => c.method === 'fills')).toHaveLength(1);
    expect(liqs()).toHaveLength(0);
  });

  it('judges eligibility at the moment of the liquidation, not when it was noticed', async () => {
    // Bought two hours ago; liquidated three hours ago, before holding anything.
    const late = addr(0x4004);
    addHolder(w, late, 600_000, 2 * HOUR);
    w.exchange.pushLiquidationFill(late, fill({ time: w.clock.now() - 3 * HOUR, hash: '0xc1', px: '96.0', liquidation: { liquidatedUser: late, markPx: '96.0', method: 'market' } }));
    await w.jobs.liquidations.check(late);
    expect(liqs().at(-1)).toMatchObject({ address: late, eligible: 0, reason_code: 'NOT_HOLDER', tier_at_event: null, queue_id: null });

    // Held at the time, sold since: still eligible, because it held then.
    const sold = addr(0x4005);
    addHolder(w, sold, 600_000, 10 * DAY);
    w.exchange.pushLiquidationFill(sold, fill({ time: w.clock.now() - 3 * HOUR, hash: '0xc2', px: '96.0', liquidation: { liquidatedUser: sold, markPx: '96.0', method: 'market' } }));
    setBalance(w, sold, 0, w.clock.now() - HOUR);
    await w.jobs.liquidations.check(sold);
    expect(liqs().at(-1)).toMatchObject({ address: sold, eligible: 1, reason_code: 'OK', tier_at_event: 'bronze' });
    expect(queue().map((q) => q.address)).toEqual([sold]);
  });

  it('respects a configured hold time at the moment of the liquidation', async () => {
    const h = makeWorld({ rules: HOLD_RULES });
    addHolder(h, HOLDER, 600_000, 5 * HOUR);
    h.exchange.pushLiquidationFill(HOLDER, btcLiq(h.clock.now() - HOUR, 60, '0xd1'));
    await h.jobs.liquidations.check(HOLDER);
    expect(liqs(h)[0]).toMatchObject({ eligible: 0, reason_code: 'HOLD_TOO_SHORT' });
    expect(queue(h)).toHaveLength(0);
  });

  it('does not queue markets that are not covered, and counts only covered coins in a mixed episode', async () => {
    w.exchange.pushLiquidationFill(HOLDER, realSample({ time: w.clock.now() - 2 * HOUR }));
    await w.jobs.liquidations.check(HOLDER);
    expect(liqs()[0]).toMatchObject({ coin: 'HMSTR', lev_type: 'isolated', eligible: 0, reason_code: 'UNCOVERED_MARKETS', loss: toMicro(843.30666) });
    expect(queue()).toHaveLength(0);

    w.clock.advance(MINUTE);
    w.exchange.pushLiquidationFill(HOLDER, btcLiq(w.clock.now() - 1_000, 60, '0xe1'));
    w.exchange.pushLiquidationFill(HOLDER, btcLiq(w.clock.now() - 1_000, 500, '0xe1', { coin: 'FARTCOIN' }));
    await w.jobs.liquidations.check(HOLDER, { force: true });
    expect(liqs()[1]).toMatchObject({ eligible: 1, coin: 'BTC', loss: toMicro(560) });
    expect(queue()[0]).toMatchObject({ coin: 'BTC', loss: toMicro(60), owed: toMicro(60) });
  });

  it('isolated liquidations enter the queue only if the rules say so', async () => {
    const iso = btcLiq(w.clock.now() - HOUR, 60, '0xf1', { dir: 'Liquidated Isolated Long' });
    w.exchange.pushLiquidationFill(HOLDER, iso);
    await w.jobs.liquidations.check(HOLDER);
    expect(liqs()[0]).toMatchObject({ lev_type: 'isolated', eligible: 1 });

    const strict = makeWorld({ rules: { refundIsolated: false } });
    addHolder(strict, HOLDER, 600_000);
    strict.exchange.pushLiquidationFill(HOLDER, { ...iso, time: strict.clock.now() - HOUR });
    await strict.jobs.liquidations.check(HOLDER);
    expect(liqs(strict)[0]).toMatchObject({ eligible: 0, reason_code: 'ISOLATED_ONLY' });
    expect(queue(strict)).toHaveLength(0);
  });

  it('unsupported account modes and suspended wallets are recorded but not queued', async () => {
    w.exchange.setAccount(HOLDER, { mode: 'portfolioMargin' });
    w.exchange.pushLiquidationFill(HOLDER, btcLiq(w.clock.now() - HOUR, 60, '0x91'));
    await w.jobs.liquidations.check(HOLDER);
    expect(liqs()[0]).toMatchObject({ eligible: 0, reason_code: 'UNSUPPORTED_ACCOUNT_MODE' });

    const s = makeWorld();
    addHolder(s, HOLDER, 600_000);
    s.db.run("INSERT INTO wallets (address, class, next_poll_at, account_mode, suspended_until) VALUES (?, 'C0', 0, 'standard', ?)", HOLDER, s.clock.now() + DAY);
    s.exchange.pushLiquidationFill(HOLDER, btcLiq(s.clock.now() - HOUR, 60, '0x92'));
    await s.jobs.liquidations.check(HOLDER);
    expect(liqs(s)[0]).toMatchObject({ eligible: 0, reason_code: 'SUSPENDED' });
    expect(queue(s)).toHaveLength(0);
  });

  describe('top-ups the pool already sent', () => {
    /** A rescue that really reached the wallet, `ago` before now. */
    const topUp = async (usd: number, ago: number): Promise<number> => {
      w.clock.advance(-ago);
      const r = pendingRescue(w, HOLDER, usd);
      const res = await w.jobs.sender.send({ kind: 'rescue', refId: r, destination: HOLDER, amountMicro: toMicro(usd) });
      expect(res.status).toBe('confirmed');
      w.clock.advance(ago);
      return w.db.get<{ id: number }>("SELECT id FROM sends WHERE kind = 'rescue' AND ref_id = ?", r)?.id ?? -1;
    };
    const offsets = (): { send_id: number; liquidation_id: number; amount: number }[] =>
      w.db.all('SELECT send_id, liquidation_id, amount FROM refund_offsets ORDER BY id');

    beforeEach(async () => {
      // A Gold bag: no limit on rescues, so the top-ups below need no position on record.
      w = makeWorld();
      addHolder(w, HOLDER, 25_000_000);
      w.exchange.setAccount(HOLDER, { mode: 'default', cash: 0, positions: [] });
      await fund(w, 20_000);
    });

    it('are taken off the refund, so the same dollars are not paid twice', async () => {
      const a = await topUp(40, 5 * HOUR);
      const b = await topUp(25, 3 * HOUR);
      // The position then lost $300 in all: the holder's own money and the $65 the pool had added.
      w.exchange.pushLiquidationFill(HOLDER, btcLiq(w.clock.now() - HOUR, 300, '0xb1'));
      await w.jobs.liquidations.check(HOLDER);

      expect(liqs()[0]).toMatchObject({ eligible: 1, reason_code: 'OK', loss: toMicro(300) });
      // The entry shows the whole loss, and owes it less the top-ups.
      expect(queue()[0]).toMatchObject({ loss: toMicro(300), owed: toMicro(235), paid: 0, status: 'open' });
      expect(offsets()).toEqual([
        { send_id: a, liquidation_id: liqs()[0]?.id, amount: toMicro(40) },
        { send_id: b, liquidation_id: liqs()[0]?.id, amount: toMicro(25) },
      ]);
    });

    it('are each counted once, across liquidations', async () => {
      const a = await topUp(50, 5 * HOUR);
      w.exchange.pushLiquidationFill(HOLDER, btcLiq(w.clock.now() - 3 * HOUR, 30, '0xc1'));
      w.exchange.pushLiquidationFill(HOLDER, btcLiq(w.clock.now() - HOUR, 100, '0xc2'));
      await w.jobs.liquidations.check(HOLDER);

      // The first loss was all pool money: recorded, nothing owed. $20 of the top-up is left for the second.
      expect(liqs().map((l) => [l.hl_hash, l.eligible, l.reason_code, l.queue_id === null])).toEqual([
        ['0xc1', 1, 'ALREADY_TOPPED_UP', true],
        ['0xc2', 1, 'OK', false],
      ]);
      expect(queue().map((q) => [q.loss, q.owed])).toEqual([[toMicro(100), toMicro(80)]]);
      expect(offsets().map((o) => [o.send_id, o.amount])).toEqual([
        [a, toMicro(30)],
        [a, toMicro(20)],
      ]);

      // Reading the same liquidations again takes nothing more off.
      await w.jobs.liquidations.check(HOLDER, { force: true });
      expect(offsets()).toHaveLength(2);
    });

    it('count only if they came in the days before the liquidation', async () => {
      // Too long ago (the window is 7 days), and after the liquidation had already happened.
      await topUp(40, 8 * DAY);
      await topUp(10, 30 * MINUTE);
      w.exchange.pushLiquidationFill(HOLDER, btcLiq(w.clock.now() - HOUR, 100, '0xd1'));
      await w.jobs.liquidations.check(HOLDER);

      expect(queue()[0]).toMatchObject({ loss: toMicro(100), owed: toMicro(100) });
      expect(offsets()).toEqual([]);
    });

    it('count only if they really arrived', async () => {
      // One refused by the exchange and one that was never sent at all.
      const t = w.clock.now() - 4 * HOUR;
      w.db.run(
        "INSERT INTO sends (kind, ref_id, destination, amount, nonce, status, ts_created, error) VALUES ('rescue', ?, ?, ?, 7, 'rejected', ?, 'refused')",
        pendingRescue(w, HOLDER, 60),
        HOLDER,
        toMicro(60),
        t,
      );
      pendingRescue(w, HOLDER, 45);
      w.exchange.pushLiquidationFill(HOLDER, btcLiq(w.clock.now() - HOUR, 100, '0xe1'));
      await w.jobs.liquidations.check(HOLDER);

      expect(queue()[0]).toMatchObject({ loss: toMicro(100), owed: toMicro(100) });
      expect(offsets()).toEqual([]);
    });

    it('are never taken off an isolated loss: they could not have been part of it', async () => {
      const a = await topUp(50, 5 * HOUR);
      // The cross position that was rescued is still open. A separate isolated position is liquidated,
      // and half an hour later the cross one is too.
      w.exchange.pushLiquidationFill(HOLDER, btcLiq(w.clock.now() - HOUR, 200, '0xi1', { dir: 'Liquidated Isolated Long' }));
      w.exchange.pushLiquidationFill(HOLDER, btcLiq(w.clock.now() - 30 * MINUTE, 120, '0xi2'));
      await w.jobs.liquidations.check(HOLDER);

      expect(liqs().map((l) => [l.hl_hash, l.lev_type, l.eligible, l.reason_code])).toEqual([
        ['0xi1', 'isolated', 1, 'OK'],
        ['0xi2', 'cross', 1, 'OK'],
      ]);
      // The isolated loss is owed whole. The top-up was still there to come off the loss on cross margin.
      expect(queue().map((q) => [q.loss, q.owed])).toEqual([
        [toMicro(200), toMicro(200)],
        [toMicro(120), toMicro(70)],
      ]);
      expect(offsets().map((o) => [o.send_id, o.amount])).toEqual([[a, toMicro(50)]]);
    });

    it('come off only the cross-margin part when one liquidation closes both kinds', async () => {
      const a = await topUp(50, 5 * HOUR);
      const t = w.clock.now() - HOUR;
      // One episode: $30 lost on cross margin, $200 on an isolated position.
      w.exchange.pushLiquidationFill(HOLDER, btcLiq(t, 30, '0xm1'));
      w.exchange.pushLiquidationFill(HOLDER, btcLiq(t, 200, '0xm1', { coin: 'ETH', dir: 'Liquidated Isolated Long' }));
      await w.jobs.liquidations.check(HOLDER);

      // No more than the $30 can have been pool money, however large the top-up was.
      expect(queue()[0]).toMatchObject({ loss: toMicro(230), owed: toMicro(200) });
      expect(offsets().map((o) => [o.send_id, o.amount])).toEqual([[a, toMicro(30)]]);
    });

    it('never belong to another wallet', async () => {
      const other = addr(0x4010);
      addHolder(w, other, 600_000);
      w.exchange.setAccount(other, { mode: 'default', cash: 0, positions: [] });
      await topUp(70, 4 * HOUR); // to HOLDER
      w.exchange.pushLiquidationFill(other, fill({ time: w.clock.now() - HOUR, hash: '0xf1', closedPnl: '-90', px: '96.0', liquidation: { liquidatedUser: other, markPx: '96.0', method: 'market' } }));
      await w.jobs.liquidations.check(other);

      expect(queue()[0]).toMatchObject({ address: other, loss: toMicro(90), owed: toMicro(90) });
      expect(offsets()).toEqual([]);
    });
  });

  it('with a dollar cap, what is owed is capped by the budget left at that moment', async () => {
    const c = makeWorld({ rules: CAPPED_RULES }); // bronze: $100 a week
    addHolder(c, HOLDER, 600_000);
    await fund(c, 5_000);
    // $30 already went to this wallet as a rescue four hours ago.
    c.clock.advance(-4 * HOUR);
    const r = pendingRescue(c, HOLDER, 30);
    expect((await c.jobs.sender.send({ kind: 'rescue', refId: r, destination: HOLDER, amountMicro: toMicro(30) })).status).toBe('confirmed');
    c.clock.advance(4 * HOUR);

    c.exchange.pushLiquidationFill(HOLDER, btcLiq(c.clock.now() - 2 * HOUR, 250, '0x71'));
    c.exchange.pushLiquidationFill(HOLDER, btcLiq(c.clock.now() - HOUR, 40, '0x72'));
    // An older one, from before the rescue: the budget was still whole then.
    c.exchange.pushLiquidationFill(HOLDER, btcLiq(c.clock.now() - 6 * HOUR, 20, '0x70'));
    await c.jobs.liquidations.check(HOLDER);

    const rows = liqs(c);
    expect(rows.map((l) => [l.hl_hash, l.eligible, l.reason_code])).toEqual([
      ['0x70', 1, 'OK'],
      ['0x71', 1, 'OK'],
      ['0x72', 1, 'NO_BUDGET'],
    ]);
    // 20 in full, then what was left of the 100 after 20 queued and 30 rescued.
    expect(queue(c).map((q) => [q.loss, q.owed])).toEqual([
      [toMicro(20), toMicro(20)],
      [toMicro(250), toMicro(50)],
    ]);
  });

  it('a position that vanishes between polls triggers a look at the fills', async () => {
    await fund(w, 20_000);
    w.exchange.setAccount(HOLDER, { cash: 400, positions: [cross('SOL', 50, 100)] });
    w.exchange.publishMids();
    await w.jobs.monitor.pollWallet(HOLDER);
    w.clock.advance(2 * MINUTE);

    w.exchange.setMids({ SOL: 93 });
    const { hash } = w.exchange.liquidate(HOLDER, 'SOL', { method: 'backstop' });
    const res = await w.jobs.monitor.pollWallet(HOLDER);
    expect(res.shrunk).toBe(true);
    await flush();

    expect(liqs()).toHaveLength(1);
    expect(liqs()[0]).toMatchObject({ hl_hash: hash, coin: 'SOL', lev_type: 'cross', eligible: 1, loss: toMicro(350) });
    expect(queue()[0]).toMatchObject({ address: HOLDER, owed: toMicro(350) });
  });

  it('the sweep finds what the polls missed, and skips wallets it has just looked at', async () => {
    const other = addr(0x4006);
    addHolder(w, other, 600_000);
    w.jobs.monitor.syncWallets();
    w.exchange.pushLiquidationFill(HOLDER, btcLiq(w.clock.now() - HOUR, 60, '0x51'));
    expect(await w.jobs.liquidations.sweep()).toBe(1);
    const calls = (method: string): number => w.exchange.calls.filter((c) => c.method === method).length;
    // One flat-cost ledger read per wallet; fills only where the ledger showed a liquidation.
    expect(calls('ledgerUpdates')).toBe(2);
    expect(calls('fills')).toBe(1);
    expect(await w.jobs.liquidations.sweep()).toBe(0);
    expect(calls('ledgerUpdates')).toBe(2);
    w.clock.advance(6 * HOUR);
    w.exchange.pushLiquidationFill(other, fill({ time: w.clock.now() - HOUR, hash: '0x52', px: '96.0', liquidation: { liquidatedUser: other, markPx: '96.0', method: 'market' } }));
    expect(await w.jobs.liquidations.sweep()).toBe(1);
    expect(queue()).toHaveLength(2);
  });
});
