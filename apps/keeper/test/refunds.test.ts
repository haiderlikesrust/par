import { toMicro } from '@app/shared';
import { beforeEach, describe, expect, it } from 'vitest';
import { poolBalance, setPaused, type EventRow, type QueueRow, type SendRow } from '../src/db';
import { DAY, HOUR, MINUTE } from '../src/util';
import { RULES, addHolder, addr, expectConserved, fund, makeWorld, queueEntry, setBalance, venueMicro, walletMicro, type World } from './helpers';

const A = addr(0x5001);
const B = addr(0x5002);
const C = addr(0x5003);

describe('refund payer', () => {
  let w: World;
  let ids: { a: number; b: number; c: number };

  const entry = (id: number): QueueRow => {
    const row = w.db.get<QueueRow>('SELECT * FROM refund_queue WHERE id = ?', id);
    if (!row) throw new Error(`no queue entry ${id}`);
    return row;
  };
  /** One pass, with the float reading as fresh as the running keeper keeps it. */
  const pass = async () => {
    await w.jobs.treasury.runOnce();
    return w.jobs.refunds.runOnce();
  };
  const refundSends = (): SendRow[] => w.db.all<SendRow>("SELECT * FROM sends WHERE kind = 'refund' ORDER BY id");
  const paidOrder = (): string[] =>
    w.db.all<EventRow>("SELECT * FROM events WHERE type = 'refund' ORDER BY id").map((e) => `${e.address === A ? 'A' : e.address === B ? 'B' : 'C'}:${(e.amount ?? 0) / 1e6}`);

  beforeEach(async () => {
    w = makeWorld();
    for (const h of [A, B, C]) addHolder(w, h, 600_000);
    // $1,000 in: the refund pool holds $300 and may spend a fifth of it, $60, today.
    await fund(w, 1000);
    ids = {
      a: queueEntry(w, A, 50, w.clock.now() - 3 * HOUR),
      b: queueEntry(w, B, 30, w.clock.now() - 2 * HOUR),
      c: queueEntry(w, C, 40, w.clock.now() - HOUR),
    };
  });

  it('pays first in, first out, across passes and days, within the daily cap', async () => {
    expect(RULES.dailyPoolSpendCapPct).toBe(20);
    const first = await pass();
    expect(first).toMatchObject({ paid: 2, paidMicro: toMicro(60) });
    expect(entry(ids.a)).toMatchObject({ paid: toMicro(50), status: 'paid' });
    expect(entry(ids.b)).toMatchObject({ paid: toMicro(10), status: 'open' });
    expect(entry(ids.c)).toMatchObject({ paid: 0, status: 'open' });
    expect(poolBalance(w.db, 'refund')).toBe(toMicro(240));
    expect(poolBalance(w.db, 'protection')).toBe(toMicro(700));

    // The day's allowance is spent: another pass pays nothing.
    w.clock.advance(HOUR);
    expect((await pass()).paid).toBe(0);
    expect(refundSends()).toHaveLength(2);

    // Next day: a fifth of the $240 left, $48. B is finished before C sees a cent.
    w.clock.advance(DAY);
    expect((await pass()).paidMicro).toBe(toMicro(48));
    expect(entry(ids.b)).toMatchObject({ paid: toMicro(30), status: 'paid' });
    expect(entry(ids.c)).toMatchObject({ paid: toMicro(28), status: 'open' });

    w.clock.advance(DAY);
    expect((await pass()).paidMicro).toBe(toMicro(12));
    expect(entry(ids.c)).toMatchObject({ paid: toMicro(40), status: 'paid' });

    expect(paidOrder()).toEqual(['A:50', 'B:10', 'B:20', 'C:28', 'C:12']);
    for (const q of w.db.all<QueueRow>('SELECT * FROM refund_queue')) expect(q.paid).toBeLessThanOrEqual(q.owed);
    // Each refund is in the holder's own wallet.
    expect(walletMicro(w, A) + walletMicro(w, B) + walletMicro(w, C)).toBe(toMicro(120));
    expect(walletMicro(w, A)).toBe(toMicro(50));
    expect(poolBalance(w.db, 'refund')).toBe(toMicro(180));
    w.clock.advance(DAY);
    expect((await pass()).paid).toBe(0);
    expectConserved(w);
  });

  it('a wallet that no longer holds a tier is paused: it keeps its place and is stepped over', async () => {
    setBalance(w, A, 100_000); // sold below Bronze
    const res = await pass();
    expect(res).toMatchObject({ paused: 1, paid: 2 });
    expect(entry(ids.a)).toMatchObject({ status: 'paused', paid: 0, paused_since: w.clock.now(), seq: 1 });
    expect(entry(ids.b)).toMatchObject({ status: 'paid', paid: toMicro(30) });
    expect(entry(ids.c)).toMatchObject({ status: 'open', paid: toMicro(30) });
    expect(walletMicro(w, A)).toBe(0);

    // It buys back: the entry reopens with the seq it always had, and is first again.
    w.clock.advance(DAY);
    setBalance(w, A, 600_000);
    const back = await pass();
    expect(back.reopened).toBe(1);
    expect(entry(ids.a)).toMatchObject({ status: 'open', paused_since: null, seq: 1 });
    expect(paidOrder().slice(2)).toEqual([`A:${(240 * 0.2).toFixed(0)}`]);
    expect(entry(ids.c).paid).toBe(toMicro(30));
  });

  it('a paused entry expires after the configured number of days', async () => {
    setBalance(w, A, 0);
    await pass();
    expect(entry(ids.a).status).toBe('paused');

    w.clock.advance((RULES.pausedExpiryDays - 1) * DAY);
    expect((await pass()).expired).toBe(0);
    expect(entry(ids.a).status).toBe('paused');

    w.clock.advance(2 * DAY);
    expect((await pass()).expired).toBe(1);
    expect(entry(ids.a)).toMatchObject({ status: 'expired', paid: 0 });

    // Expired is final, even if the wallet comes back.
    setBalance(w, A, 600_000);
    w.clock.advance(DAY);
    await pass();
    expect(entry(ids.a).status).toBe('expired');
    expect(walletMicro(w, A)).toBe(0);
  });

  it('pays nothing while paused or killed, and nothing on a stale float reading', async () => {
    setPaused(w.db, w.clock.now(), 'test', 'paused for a test');
    expect((await pass()).paid).toBe(0);
    w.db.kvSet('paused', '0');

    w.kill(true);
    expect((await pass()).paid).toBe(0);
    w.kill(false);

    // No treasury pass for two minutes: the wallet balance is not known well enough to spend.
    w.clock.advance(2 * 60_000);
    expect((await w.jobs.refunds.runOnce()).paid).toBe(0);
    expect(refundSends()).toHaveLength(0);

    expect((await pass()).paid).toBe(2);
  });

  it('never pays more than the refund pool holds, whatever is owed', async () => {
    const big = queueEntry(w, C, 5_000);
    for (let day = 0; day < 40; day++) {
      await pass();
      w.clock.advance(DAY);
    }
    expect(poolBalance(w.db, 'refund')).toBeGreaterThanOrEqual(0);
    expect(poolBalance(w.db, 'protection')).toBe(toMicro(700));
    expect(entry(big).paid).toBeLessThan(toMicro(300));
    expect(entry(big).status).toBe('open');
    expectConserved(w);
  });

  it("a refund is a plain transfer to the holder's own wallet: their account at the venue is neither needed nor read", async () => {
    // A has no account at the venue at all. A refund does not go there, so that is no obstacle.
    w.venue.autoOpen = false;
    w.venue.failNext('account', new Error('the venue is down'));
    expect(await pass()).toMatchObject({ paid: 2, paidMicro: toMicro(60) });
    expect(w.signer.requests).toEqual([
      { kind: 'transfer', owner: A, amountMicro: toMicro(50) },
      { kind: 'transfer', owner: B, amountMicro: toMicro(10) },
    ]);
    expect(refundSends().map((s) => [s.destination, s.account_id, s.deposit_nonce, s.credited_at])).toEqual([
      [A, null, null, null],
      [B, null, null, null],
    ]);
    // Nothing at all was asked of the venue: not their account, not a deposit.
    expect(w.venue.reads).toEqual([]);
    expect(walletMicro(w, A)).toBe(toMicro(50));
    expect(venueMicro(w, A)).toBe(0);
    expect(w.venue.has(A)).toBe(false);
    expectConserved(w);
  });

  it('a transfer in flight holds the line rather than letting anyone jump it', async () => {
    // The broadcast goes nowhere: the transfer is out, and nobody knows yet what became of it.
    w.settlement.faults.push('lost');
    const first = await pass();
    expect(first.paid).toBe(0);
    expect(refundSends()).toHaveLength(1);
    expect(refundSends()[0]).toMatchObject({ destination: A, status: 'unknown' });

    // A's transfer is unresolved: B and C wait behind it.
    w.clock.advance(1_000);
    await w.jobs.treasury.runOnce();
    expect((await w.jobs.refunds.runOnce()).paid).toBe(0);
    expect(refundSends()).toHaveLength(1);

    await w.jobs.sender.resolveOpen();
    expect(entry(ids.a)).toMatchObject({ paid: toMicro(50), status: 'paid' });
    expect(w.signer.signed).toHaveLength(1);
    w.clock.advance(1_000);
    expect((await pass()).paid).toBe(1);
    expect(paidOrder()).toEqual(['A:50', 'B:10']);
    expectConserved(w);
  });

  it('a wallet whose refund is turned down steps aside for a while: the wallets behind it are still paid', async () => {
    // A definite no where the payment is signed: nothing moved, and nothing could be sent.
    w.signer.faults.push('refuse');
    const first = await pass();
    expect(first.paid).toBe(0);
    expect(refundSends()).toHaveLength(1);
    expect(refundSends()[0]).toMatchObject({ destination: A, status: 'rejected' });

    // The next pass steps over A. Its $50 stays set aside, and B is paid from the $10 left of today's $60.
    w.clock.advance(30_000);
    expect((await pass()).paid).toBe(1);
    expect(paidOrder()).toEqual(['B:10']);
    expect(entry(ids.a)).toMatchObject({ paid: 0, status: 'open' });
    expect(refundSends().filter((r) => r.destination === A)).toHaveLength(1);

    // Still inside the wait: A is not tried again, so a wallet that cannot be paid is not asked for every half minute.
    w.clock.advance(MINUTE);
    await pass();
    expect(refundSends().filter((r) => r.destination === A)).toHaveLength(1);

    // After the wait A is tried again, and this time it goes through.
    w.clock.advance(5 * MINUTE);
    expect((await pass()).paid).toBe(1);
    expect(paidOrder()[1]).toMatch(/^A:/);
    expect(entry(ids.a).paid).toBeGreaterThan(0);
    expectConserved(w);
  });

  it("a wallet at the payout wallet's cap is sent less, keeps its money set aside, and does not hold the line", async () => {
    const l = makeWorld({ cfg: { limits: { maxSendMicro: toMicro(20), maxDestDailyMicro: toMicro(20), maxGlobalDailyMicro: toMicro(1000) } } });
    for (const h of [A, B]) addHolder(l, h, 600_000);
    // The refund pool holds $300 and may spend $60 today.
    await fund(l, 1000);
    const a = queueEntry(l, A, 50);
    const b = queueEntry(l, B, 30);
    const get = (id: number) => l.db.get<QueueRow>('SELECT * FROM refund_queue WHERE id = ?', id);
    const sent = () => l.db.all<SendRow>("SELECT * FROM sends WHERE kind = 'refund' ORDER BY id").map((s) => [s.destination, s.amount, s.status]);

    // A may be sent $20 today. All $50 it is owed is set aside for it, so B is paid from the $10 left, not from A's money.
    expect(await l.jobs.refunds.runOnce()).toMatchObject({ paid: 2, paidMicro: toMicro(30) });
    expect(get(a)).toMatchObject({ paid: toMicro(20), status: 'open' });
    expect(get(b)).toMatchObject({ paid: toMicro(10), status: 'open' });
    expect(sent()).toEqual([
      [A, toMicro(20), 'confirmed'],
      [B, toMicro(10), 'confirmed'],
    ]);

    // Later the same day: A is at its cap, and the $30 left of today's allowance stays set aside for it.
    l.clock.advance(1_000);
    await l.jobs.treasury.runOnce();
    expect(await l.jobs.refunds.runOnce()).toMatchObject({ paid: 0 });
    expect(sent()).toHaveLength(2);

    // A day on, A's cap has opened again: it is paid first, and B after it.
    l.clock.advance(DAY + 1_000);
    await l.jobs.treasury.runOnce();
    await l.jobs.refunds.runOnce();
    expect(get(a)).toMatchObject({ paid: toMicro(40), status: 'open' });
    expect(get(b)?.paid ?? 0).toBeGreaterThan(toMicro(10));
    expectConserved(l);
  });

  it('the token balance is re-read on chain before a refund goes out', async () => {
    // The index still shows A holding; the chain says the tokens have just left.
    w.holders.set(A, 0n);
    expect((await pass()).paid).toBe(0);
    expect(entry(ids.a)).toMatchObject({ paid: 0, status: 'open' });
    expect(walletMicro(w, A)).toBe(0);
    // Once the index catches up the entry pauses and the line moves on.
    setBalance(w, A, 0);
    w.clock.advance(1_000);
    expect((await pass()).paid).toBe(2);
    expect(entry(ids.a).status).toBe('paused');
  });

  it('skips a payment too small to be worth sending unless it closes the entry', async () => {
    const s = makeWorld();
    addHolder(s, A, 600_000);
    addHolder(s, B, 600_000);
    await fund(s, 10); // refund pool $3, so 60 cents today
    const a = queueEntry(s, A, 50);
    const get = (id: number) => s.db.get<QueueRow>('SELECT * FROM refund_queue WHERE id = ?', id);
    expect((await s.jobs.refunds.runOnce()).paid).toBe(0);
    expect(get(a)?.paid).toBe(0);

    // The same 60 cents does close a 50-cent entry.
    s.db.run("UPDATE refund_queue SET status = 'void' WHERE id = ?", a);
    const small = queueEntry(s, B, 0.5);
    expect((await s.jobs.refunds.runOnce()).paid).toBe(1);
    expect(get(small)).toMatchObject({ paid: toMicro(0.5), status: 'paid' });
  });
});
