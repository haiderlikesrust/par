import { toMicro } from '@parry/shared';
import { beforeEach, describe, expect, it } from 'vitest';
import { poolBalance, setPaused, type EventRow, type QueueRow, type SendRow } from '../src/db';
import { DAY, HOUR } from '../src/util';
import { RULES, addHolder, addr, cashMicro, expectConserved, fund, makeWorld, queueEntry, setBalance, type World } from './helpers';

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
    expect(cashMicro(w, A) + cashMicro(w, B) + cashMicro(w, C)).toBe(toMicro(120));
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
    expect(cashMicro(w, A)).toBe(0);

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
    expect(cashMicro(w, A)).toBe(0);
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

  it('a transfer in flight holds the line rather than letting anyone jump it', async () => {
    w.exchange.hideHistory = true;
    w.signer.faults.push('lost-before');
    const first = await pass();
    expect(first.paid).toBe(0);
    expect(refundSends()).toHaveLength(1);
    expect(refundSends()[0]).toMatchObject({ destination: A, status: 'unknown' });

    // A's transfer is unresolved: B and C wait behind it.
    w.clock.advance(1_000);
    await w.jobs.treasury.runOnce();
    expect((await w.jobs.refunds.runOnce()).paid).toBe(0);
    expect(refundSends()).toHaveLength(1);

    w.exchange.hideHistory = false;
    await w.jobs.sender.resolveOpen();
    expect(entry(ids.a)).toMatchObject({ paid: toMicro(50), status: 'paid' });
    w.clock.advance(1_000);
    expect((await pass()).paid).toBe(1);
    expect(paidOrder()).toEqual(['A:50', 'B:10']);
    expectConserved(w);
  });

  it('a signer limit shrinks a payment but never reorders the line', async () => {
    const l = makeWorld({ cfg: { limits: { maxSendMicro: toMicro(20), maxDestDailyMicro: toMicro(20), maxGlobalDailyMicro: toMicro(1000) } } });
    for (const h of [A, B]) addHolder(l, h, 600_000);
    await fund(l, 1000);
    const a = queueEntry(l, A, 50);
    const b = queueEntry(l, B, 30);
    await l.jobs.refunds.runOnce();
    const get = (id: number) => l.db.get<QueueRow>('SELECT * FROM refund_queue WHERE id = ?', id);
    expect(get(a)).toMatchObject({ paid: toMicro(20), status: 'open' });
    expect(get(b)).toMatchObject({ paid: 0 });
    // A has had its daily limit: the line waits for it rather than paying B first.
    l.clock.advance(1_000);
    await l.jobs.treasury.runOnce();
    await l.jobs.refunds.runOnce();
    expect(get(b)).toMatchObject({ paid: 0 });
  });

  it('the token balance is re-read on chain before a refund goes out', async () => {
    // The index still shows A holding; the chain says the tokens have just left.
    w.chain.setBalance(A, 0n);
    expect((await pass()).paid).toBe(0);
    expect(entry(ids.a)).toMatchObject({ paid: 0, status: 'open' });
    expect(cashMicro(w, A)).toBe(0);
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
