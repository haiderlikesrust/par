import { toMicro } from '@app/shared';
import { beforeEach, describe, expect, it } from 'vitest';
import { FAKE_VALID_BLOCKS, type SettlementFault } from '../src/adapters/fake/settlement';
import { FakeSigner, type SignFault } from '../src/adapters/fake/signer';
import {
  hasOpenSend,
  isPaused,
  poolBalance,
  poolsTotal,
  rescueBusy,
  rescueHold,
  setPaused,
  type QueueRow,
  type RescueRow,
  type SendRow,
} from '../src/db';
import { MINUTE } from '../src/util';
import {
  PAYOUT,
  addHolder,
  addr,
  expectConserved,
  fund,
  makeWorld,
  pendingRescue,
  queueEntry,
  venueMicro,
  walletMicro,
  type World,
} from './helpers';

const HOLDER = addr(0x1001);
const OTHER = addr(0x1002);
const THIRD = addr(0x1003);

const sendRow = (w: World, id: number): SendRow => {
  const row = w.db.get<SendRow>('SELECT * FROM sends WHERE id = ?', id);
  if (!row) throw new Error(`no send ${id}`);
  return row;
};
const onlySend = (w: World): SendRow => {
  const rows = w.db.all<SendRow>('SELECT * FROM sends');
  expect(rows).toHaveLength(1);
  return rows[0] as SendRow;
};
/** A transaction can land once. Whatever was retried, no signature may be in the chain twice. */
const everySignatureLandedAtMostOnce = (w: World): void => {
  for (const [sig, n] of w.settlement.landedCounts()) expect(n, `signature ${sig}`).toBe(1);
};

class SimulatedCrash extends Error {}
const crash = (): never => {
  throw new SimulatedCrash('process died');
};

describe('sender', () => {
  let w: World;

  beforeEach(async () => {
    w = makeWorld();
    addHolder(w, HOLDER, 25_000_000); // gold: no rescue count to satisfy
    addHolder(w, OTHER, 25_000_000);
    await fund(w, 1000); // protection 700, refund 300
  });

  it('sends once, debits the pool with the intent, and confirms', async () => {
    const rescueId = pendingRescue(w, HOLDER, 120);
    const res = await w.jobs.sender.send({ kind: 'rescue', refId: rescueId, destination: HOLDER, amountMicro: toMicro(120) });
    expect(res.status).toBe('confirmed');

    const s = onlySend(w);
    expect(s).toMatchObject({ kind: 'rescue', destination: HOLDER, amount: toMicro(120), status: 'confirmed', error: null });
    // A rescue names the holder's own account at the venue, and nothing else.
    expect(s.account_id).toBe(w.venue.accountId(HOLDER));
    expect(s.sig).toMatch(/^[1-9A-HJ-NP-Za-km-z]{80,90}$/);
    expect(s.raw).toBe(w.signer.signed[0]?.raw);
    expect(s.last_valid_height).toBe(w.settlement.height + FAKE_VALID_BLOCKS);
    expect(w.signer.requests).toEqual([{ kind: 'margin', owner: HOLDER, accountId: w.venue.accountId(HOLDER), amountMicro: toMicro(120) }]);
    expect(poolBalance(w.db, 'protection')).toBe(toMicro(580));
    expect(poolBalance(w.db, 'refund')).toBe(toMicro(300));
    // The money left the payout wallet and is in the holder's account at the venue, not in their wallet.
    expect(walletMicro(w, PAYOUT)).toBe(toMicro(880));
    expect(venueMicro(w, HOLDER)).toBe(toMicro(120));
    expect(walletMicro(w, HOLDER)).toBe(0);
    // The vault's own number for this deposit is on the row: it is what the venue was asked about.
    expect(s.deposit_nonce).not.toBeNull();
    expect(s.deposit_nonce).toBe(w.settlement.landed[0]?.nonce);
    expect(s.credited_at).toBe(w.clock.now());
    expect(w.db.get<RescueRow>('SELECT * FROM rescues WHERE id = ?', rescueId)).toMatchObject({ status: 'sent', send_id: s.id });
    expect(w.db.all('SELECT * FROM events WHERE type = ?', 'rescue')).toHaveLength(1);
    everySignatureLandedAtMostOnce(w);
    expectConserved(w);
  });

  it('every send has its own signature, and a repeated one is refused before anything is broadcast', async () => {
    // Two payments inside one millisecond are two transactions.
    const a = pendingRescue(w, HOLDER, 10);
    const b = pendingRescue(w, OTHER, 10);
    await w.jobs.sender.send({ kind: 'rescue', refId: a, destination: HOLDER, amountMicro: toMicro(10) });
    await w.jobs.sender.send({ kind: 'rescue', refId: b, destination: OTHER, amountMicro: toMicro(10) });
    const [first, second] = w.db.all<SendRow>('SELECT * FROM sends ORDER BY id');
    expect(first?.sig).not.toBeNull();
    expect(second?.sig).not.toBe(first?.sig);
    expect(first?.ts_created).toBe(second?.ts_created);

    // A signer that hands back a signature already on record has built the same transaction
    // again. It could never land twice, so it is not broadcast and the pool gets its money back.
    const c = pendingRescue(w, HOLDER, 10);
    w.signer.repeatNext = true;
    const broadcasts = w.settlement.broadcasts.length;
    const res = await w.jobs.sender.send({ kind: 'rescue', refId: c, destination: HOLDER, amountMicro: toMicro(10) });
    expect(res).toMatchObject({ status: 'rejected' });
    expect(w.settlement.broadcasts).toHaveLength(broadcasts);
    const third = sendRow(w, 3);
    expect(third).toMatchObject({ status: 'rejected', sig: null, raw: null });
    expect(third.error).toMatch(/already on record/);
    expect(poolBalance(w.db, 'protection')).toBe(toMicro(680));
    // The database itself refuses a second row with the same signature.
    expect(() => w.db.run('UPDATE sends SET sig = ? WHERE id = ?', first?.sig, third.id)).toThrow(/UNIQUE/);
    everySignatureLandedAtMostOnce(w);
    expectConserved(w);
  });

  describe('exactly once under faults', () => {
    it('crash after intent, before signing: nothing left the process, and it is paid once on restart', async () => {
      const q = queueEntry(w, HOLDER, 50);
      const dying = w.restartSender({ afterIntent: crash });
      await expect(dying.send({ kind: 'refund', refId: q, destination: HOLDER, amountMicro: toMicro(50) })).rejects.toBeInstanceOf(SimulatedCrash);

      // The intent and its pool debit were committed together; nothing was signed, so nothing left the wallet.
      const intent = onlySend(w);
      expect(intent).toMatchObject({ status: 'intent', sig: null, raw: null, last_valid_height: null });
      expect(poolBalance(w.db, 'refund')).toBe(toMicro(250));
      expect(w.signer.requests).toHaveLength(0);
      expect(w.settlement.broadcasts).toHaveLength(0);

      await w.restartSender().resolveOpen();
      const done = onlySend(w);
      expect(done.status).toBe('confirmed');
      expect(w.signer.signed).toHaveLength(1);
      expect(w.settlement.landed).toHaveLength(1);
      expect(w.settlement.landed[0]).toMatchObject({ sig: done.sig, ok: true, payer: PAYOUT, payment: { kind: 'transfer', owner: HOLDER, amountMicro: toMicro(50) } });
      // A refund goes to the holder's own wallet.
      expect(walletMicro(w, HOLDER)).toBe(toMicro(50));
      expect(w.db.get<QueueRow>('SELECT * FROM refund_queue WHERE id = ?', q)).toMatchObject({ paid: toMicro(50), status: 'paid' });
      everySignatureLandedAtMostOnce(w);
      expectConserved(w);
    });

    it('crash after intent: a rescue that never left is dropped once it has gone stale', async () => {
      const r = pendingRescue(w, HOLDER, 80);
      const dying = w.restartSender({ afterIntent: crash });
      await expect(dying.send({ kind: 'rescue', refId: r, destination: HOLDER, amountMicro: toMicro(80) })).rejects.toBeInstanceOf(SimulatedCrash);
      expect(poolBalance(w.db, 'protection')).toBe(toMicro(620));

      w.clock.advance(3 * MINUTE);
      await w.restartSender().resolveOpen();
      expect(onlySend(w).status).toBe('rejected');
      expect(w.signer.requests).toHaveLength(0);
      expect(w.settlement.broadcasts).toHaveLength(0);
      expect(poolBalance(w.db, 'protection')).toBe(toMicro(700));
      expect(w.db.get<RescueRow>('SELECT * FROM rescues WHERE id = ?', r)?.status).toBe('failed');
      expectConserved(w);
    });

    it('crash after the broadcast, before the outcome was read: the chain confirms it without a second transaction', async () => {
      const r = pendingRescue(w, HOLDER, 80);
      const dying = w.restartSender({ afterBroadcast: crash });
      await expect(dying.send({ kind: 'rescue', refId: r, destination: HOLDER, amountMicro: toMicro(80) })).rejects.toBeInstanceOf(SimulatedCrash);
      const before = onlySend(w);
      expect(before.status).toBe('submitted');
      expect(before.sig).not.toBeNull();
      expect(w.settlement.landed).toHaveLength(1);

      await w.restartSender().resolveOpen();
      const s = onlySend(w);
      expect(s.status).toBe('confirmed');
      expect(s.sig).toBe(before.sig);
      // Nothing new was signed, and the bytes did not even need sending again.
      expect(w.signer.signed).toHaveLength(1);
      expect(w.settlement.broadcasts).toHaveLength(1);
      expect(w.db.get<RescueRow>('SELECT * FROM rescues WHERE id = ?', r)?.status).toBe('sent');
      expect(venueMicro(w, HOLDER)).toBe(toMicro(80));
      everySignatureLandedAtMostOnce(w);
      expectConserved(w);
    });

    it('crash after the signature was stored, before the broadcast: the stored bytes are what goes out on restart', async () => {
      const r = pendingRescue(w, HOLDER, 80);
      const dying = w.restartSender({ afterSigned: crash });
      await expect(dying.send({ kind: 'rescue', refId: r, destination: HOLDER, amountMicro: toMicro(80) })).rejects.toBeInstanceOf(SimulatedCrash);
      const stored = onlySend(w);
      expect(stored).toMatchObject({ status: 'submitted' });
      expect(stored.sig).toBe(w.signer.signed[0]?.sig);
      expect(w.settlement.broadcasts).toHaveLength(0);
      expect(w.settlement.landed).toHaveLength(0);
      // Debited and not credited back: it may still go out.
      expect(poolBalance(w.db, 'protection')).toBe(toMicro(620));

      await w.restartSender().resolveOpen();
      expect(onlySend(w).status).toBe('confirmed');
      expect(w.signer.signed).toHaveLength(1);
      expect(w.settlement.broadcasts).toEqual([stored.raw]);
      expect(w.settlement.landed.map((l) => l.sig)).toEqual([stored.sig]);
      everySignatureLandedAtMostOnce(w);
      expectConserved(w);
    });

    it('a broadcast that goes nowhere: the identical bytes are sent again', async () => {
      const r = pendingRescue(w, HOLDER, 60);
      w.settlement.faults.push('lost');
      const res = await w.jobs.sender.send({ kind: 'rescue', refId: r, destination: HOLDER, amountMicro: toMicro(60) });
      expect(res.status).toBe('unknown');
      expect(onlySend(w).status).toBe('unknown');
      expect(w.db.get<RescueRow>('SELECT * FROM rescues WHERE id = ?', r)?.status).toBe('pending');

      await w.jobs.sender.resolveOpen();
      expect(onlySend(w).status).toBe('confirmed');
      expect(w.signer.requests).toHaveLength(1);
      expect(w.settlement.broadcasts).toHaveLength(2);
      expect(w.settlement.broadcasts[1]).toBe(w.settlement.broadcasts[0]);
      expect(w.db.all('SELECT * FROM sends')).toHaveLength(1);
      everySignatureLandedAtMostOnce(w);
      expectConserved(w);
    });

    it('landed without our knowing: confirmed from the chain, never paid twice', async () => {
      // "late": it sat in the mempool and landed afterwards. "throw-landed": the call failed, the
      // transaction landed anyway, and the first look at the chain failed too.
      for (const fault of ['late', 'throw-landed'] as const) {
        const world = makeWorld();
        addHolder(world, HOLDER, 25_000_000);
        await fund(world, 1000);
        const r = pendingRescue(world, HOLDER, 60);
        world.settlement.faults.push(fault);
        if (fault === 'throw-landed') world.settlement.failNext('outcome');
        const res = await world.jobs.sender.send({ kind: 'rescue', refId: r, destination: HOLDER, amountMicro: toMicro(60) });
        expect(res.status, fault).toBe('unknown');
        expect(poolBalance(world.db, 'protection')).toBe(toMicro(640));

        world.settlement.mine();
        await world.jobs.sender.resolveOpen();
        await world.jobs.sender.resolveOpen();
        expect(onlySend(world).status).toBe('confirmed');
        expect(venueMicro(world, HOLDER)).toBe(toMicro(60));
        expect(world.settlement.landed.filter((l) => l.ok)).toHaveLength(1);
        expect(world.signer.signed).toHaveLength(1);
        everySignatureLandedAtMostOnce(world);
        expectConserved(world);
      }
    });

    it('a broadcast that throws is not taken for a refusal: the chain is asked', async () => {
      const r = pendingRescue(w, HOLDER, 60);
      w.settlement.faults.push('throw-lost');
      const res = await w.jobs.sender.send({ kind: 'rescue', refId: r, destination: HOLDER, amountMicro: toMicro(60) });
      expect(res).toMatchObject({ status: 'unknown', error: 'socket hang up' });
      expect(poolBalance(w.db, 'protection')).toBe(toMicro(640));
      await w.jobs.sender.resolveOpen();
      expect(onlySend(w).status).toBe('confirmed');
      everySignatureLandedAtMostOnce(w);
      expectConserved(w);
    });

    it('a duplicate response changes nothing the second time', async () => {
      const q = queueEntry(w, HOLDER, 90);
      const res = await w.jobs.sender.send({ kind: 'refund', refId: q, destination: HOLDER, amountMicro: toMicro(40) });
      expect(res.status).toBe('confirmed');
      const before = {
        ledger: w.db.all('SELECT * FROM bucket_ledger'),
        events: w.db.all('SELECT * FROM events'),
        queue: w.db.get<QueueRow>('SELECT * FROM refund_queue WHERE id = ?', q),
        send: onlySend(w),
      };
      expect(before.queue).toMatchObject({ paid: toMicro(40), status: 'open' });

      const id = before.send.id;
      expect(w.jobs.sender.finalize(id, 'confirmed')).toBe(false);
      expect(w.jobs.sender.finalize(id, 'rejected', { error: 'late nonsense' })).toBe(false);
      // The treasury then sees the same transfer in the wallet's history: it is ours, and changes nothing.
      expect(await w.jobs.treasury.runOnce()).toMatchObject({ ownerOutflows: 0, mismatch: false });
      await w.jobs.sender.resolveOpen();

      expect(w.db.all('SELECT * FROM bucket_ledger')).toEqual(before.ledger);
      expect(w.db.all('SELECT * FROM events')).toEqual(before.events);
      expect(w.db.get<QueueRow>('SELECT * FROM refund_queue WHERE id = ?', q)).toEqual(before.queue);
      expect(sendRow(w, id)).toEqual(before.send);
      expectConserved(w);
    });

    it('a refusal to sign is definite and credits the pool back', async () => {
      const r = pendingRescue(w, HOLDER, 75);
      w.signer.faults.push('refuse');
      const res = await w.jobs.sender.send({ kind: 'rescue', refId: r, destination: HOLDER, amountMicro: toMicro(75) });
      expect(res.status).toBe('rejected');

      const s = onlySend(w);
      expect(s).toMatchObject({ status: 'rejected', sig: null, raw: null });
      expect(s.error).toMatch(/Insufficient/);
      expect(poolBalance(w.db, 'protection')).toBe(toMicro(700));
      const ledger = w.db.all<{ reason: string; ref: string; delta: number }>(
        "SELECT reason, ref, delta FROM bucket_ledger WHERE bucket = 'protection' AND reason != 'deposit' ORDER BY id",
      );
      expect(ledger).toEqual([
        { reason: 'rescue', ref: String(s.id), delta: -toMicro(75) },
        { reason: 'adjust', ref: `revert:${s.id}`, delta: toMicro(75) },
      ]);
      expect(w.db.get<RescueRow>('SELECT * FROM rescues WHERE id = ?', r)?.status).toBe('failed');
      expect(w.settlement.broadcasts).toHaveLength(0);
      expect(venueMicro(w, HOLDER)).toBe(0);
      expectConserved(w);

      // Any other failure on the way to a signature is just as definite: no signature exists, so nothing can move.
      const r2 = pendingRescue(w, HOLDER, 75);
      w.signer.faults.push('throw');
      const thrown = await w.jobs.sender.send({ kind: 'rescue', refId: r2, destination: HOLDER, amountMicro: toMicro(75) });
      expect(thrown).toMatchObject({ status: 'rejected' });
      expect(sendRow(w, 2).error).toMatch(/could not sign: socket hang up/);
      expect(poolBalance(w.db, 'protection')).toBe(toMicro(700));
      expect(w.settlement.broadcasts).toHaveLength(0);

      // The wallet is free for a new transfer, which is a new row with its own signature.
      const again = pendingRescue(w, HOLDER, 75);
      w.clock.advance(1);
      expect((await w.jobs.sender.send({ kind: 'rescue', refId: again, destination: HOLDER, amountMicro: toMicro(75) })).status).toBe('confirmed');
      expect(w.db.all<SendRow>('SELECT * FROM sends ORDER BY id').map((x) => x.sig === null)).toEqual([true, true, false]);
      everySignatureLandedAtMostOnce(w);
      expectConserved(w);
    });

    it('a transaction is only called dead once the chain says it has expired', async () => {
      // It was broadcast and never lands. Until its last valid block has passed, it still could.
      const q = queueEntry(w, HOLDER, 60);
      w.settlement.faults.push('never');
      expect((await w.jobs.sender.send({ kind: 'refund', refId: q, destination: HOLDER, amountMicro: toMicro(60) })).status).toBe('unknown');
      await w.jobs.sender.resolveOpen();
      expect(onlySend(w).status).toBe('unknown');
      expect(poolBalance(w.db, 'refund')).toBe(toMicro(240));

      // A chain that cannot be read says nothing either way.
      w.settlement.failNext('outcome', new Error('503'));
      await w.jobs.sender.resolveOpen();
      expect(onlySend(w).status).toBe('unknown');
      expect(poolBalance(w.db, 'refund')).toBe(toMicro(240));

      // At its last valid block it can still land.
      w.settlement.advance(FAKE_VALID_BLOCKS);
      await w.jobs.sender.resolveOpen();
      expect(onlySend(w).status).toBe('unknown');
      expect(poolBalance(w.db, 'refund')).toBe(toMicro(240));

      // One block later it never can: only now is the pool credited back.
      w.settlement.advance(1);
      await w.jobs.sender.resolveOpen();
      const s = onlySend(w);
      expect(s.status).toBe('rejected');
      expect(s.error).toMatch(/expired/);
      expect(poolBalance(w.db, 'refund')).toBe(toMicro(300));
      expect(w.settlement.landed).toHaveLength(0);
      expect(walletMicro(w, HOLDER)).toBe(0);
      expectConserved(w);
    });

    it('an expired transaction, then a new one: the retry is a new row with a new signature', async () => {
      const q = queueEntry(w, HOLDER, 60);
      w.settlement.faults.push('never');
      expect((await w.jobs.sender.send({ kind: 'refund', refId: q, destination: HOLDER, amountMicro: toMicro(60) })).status).toBe('unknown');
      w.settlement.advance(FAKE_VALID_BLOCKS + 1);
      await w.jobs.sender.resolveOpen();
      const dead = onlySend(w);
      expect(dead.status).toBe('rejected');
      expect(w.db.get<QueueRow>('SELECT * FROM refund_queue WHERE id = ?', q)).toMatchObject({ paid: 0, status: 'open' });
      // The old bytes can never land now, whoever sends them.
      await expect(w.settlement.broadcast(dead.raw ?? '')).rejects.toThrow(/Blockhash not found/);

      expect((await w.jobs.sender.send({ kind: 'refund', refId: q, destination: HOLDER, amountMicro: toMicro(60) })).status).toBe('confirmed');
      const rows = w.db.all<SendRow>('SELECT * FROM sends ORDER BY id');
      expect(rows.map((r) => r.status)).toEqual(['rejected', 'confirmed']);
      // The first row keeps the one signature it ever had.
      expect(rows[0]?.sig).toBe(dead.sig);
      expect(rows[1]?.sig).not.toBe(dead.sig);
      expect(w.settlement.landed.map((l) => l.sig)).toEqual([rows[1]?.sig]);
      expect(walletMicro(w, HOLDER)).toBe(toMicro(60));
      expect(w.db.get<QueueRow>('SELECT * FROM refund_queue WHERE id = ?', q)).toMatchObject({ paid: toMicro(60), status: 'paid' });
      everySignatureLandedAtMostOnce(w);
      expectConserved(w);
    });

    it('a transaction that lands and fails moved nothing: rejected and credited back', async () => {
      const r = pendingRescue(w, HOLDER, 60);
      w.settlement.faults.push('fail');
      const res = await w.jobs.sender.send({ kind: 'rescue', refId: r, destination: HOLDER, amountMicro: toMicro(60) });
      expect(res).toMatchObject({ status: 'rejected' });
      const s = onlySend(w);
      expect(s.error).toMatch(/landed and failed/);
      expect(w.settlement.landed).toHaveLength(1);
      expect(w.settlement.landed[0]).toMatchObject({ sig: s.sig, ok: false });
      expect(poolBalance(w.db, 'protection')).toBe(toMicro(700));
      expect(venueMicro(w, HOLDER)).toBe(0);
      expect(w.db.get<RescueRow>('SELECT * FROM rescues WHERE id = ?', r)?.status).toBe('failed');
      // Landed is final: sending the bytes again changes nothing.
      await w.settlement.broadcast(s.raw ?? '');
      await w.jobs.sender.resolveOpen();
      expect(onlySend(w).status).toBe('rejected');
      everySignatureLandedAtMostOnce(w);
      expectConserved(w);
    });

    it('many sends through random faults: every signature lands at most once and the books balance', async () => {
      const chainFaults: (SettlementFault | undefined)[] = ['lost', 'throw-lost', 'throw-landed', 'late', 'never', 'fail', undefined, undefined];
      const signFaults: (SignFault | undefined)[] = ['refuse', 'throw', undefined, undefined, undefined, undefined];
      let seed = 7;
      const next = (): number => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
      for (let i = 0; i < 60; i++) {
        const dest = i % 2 === 0 ? HOLDER : OTHER;
        const signFault = signFaults[Math.floor(next() * signFaults.length)];
        const chainFault = chainFaults[Math.floor(next() * chainFaults.length)];
        if (signFault) w.signer.faults.push(signFault);
        if (chainFault) w.settlement.faults.push(chainFault);
        if (next() < 0.25) w.settlement.failNext('outcome');
        const amount = toMicro(1 + Math.floor(next() * 5));
        const q = queueEntry(w, dest, 5);
        await w.jobs.sender.send({ kind: 'refund', refId: q, destination: dest, amountMicro: amount });
        w.clock.advance(1_000);
        await w.jobs.sender.resolveOpen();
        // Sometimes a block goes by, sometimes enough of them for whatever is waiting to expire.
        w.settlement.advance(next() < 0.6 ? 1 : FAKE_VALID_BLOCKS + 1);
        await w.jobs.sender.resolveOpen();
        w.clock.advance(1_000);
      }
      for (let i = 0; i < 3; i++) {
        w.settlement.advance(FAKE_VALID_BLOCKS + 1);
        await w.jobs.sender.resolveOpen();
      }
      const all = w.db.all<SendRow>('SELECT * FROM sends');
      expect(all.length).toBeGreaterThan(20);
      expect(new Set(all.map((s) => s.status)).size).toBeGreaterThan(1);
      expect(w.db.all(`SELECT * FROM sends WHERE status IN ('intent', 'submitted', 'unknown')`)).toHaveLength(0);
      everySignatureLandedAtMostOnce(w);
      expectConserved(w);

      // Every confirmed send landed and paid exactly once, and every rejected one never paid.
      const paid = new Set(w.settlement.landed.filter((l) => l.ok).map((l) => l.sig));
      for (const s of all) {
        expect(s.sig !== null && paid.has(s.sig), `send ${s.id} ${s.status}`).toBe(s.status === 'confirmed');
      }
      // No signature is shared by two rows.
      const sigs = all.map((s) => s.sig).filter((x): x is string => x !== null);
      expect(new Set(sigs).size).toBe(sigs.length);
      const out = w.db.get<{ s: number }>("SELECT COALESCE(SUM(amount), 0) AS s FROM sends WHERE status = 'confirmed'")?.s ?? 0;
      expect(out).toBeGreaterThan(0);
      expect(walletMicro(w, HOLDER) + walletMicro(w, OTHER)).toBe(out);
      expect(poolsTotal(w.db)).toBe(toMicro(1000) - out);
    });
  });

  describe('a rescue and the venue', () => {
    const tryRescue = async (usd: number, dest = HOLDER) => {
      const r = pendingRescue(w, dest, usd);
      return w.jobs.sender.send({ kind: 'rescue', refId: r, destination: dest, amountMicro: toMicro(usd) });
    };

    it('is confirmed when it lands, and credited once the venue shows the money', async () => {
      w.venue.open(HOLDER, { balance: 12.5 });
      w.venue.creditDelayMs = 26_000;
      const res = await tryRescue(40);
      expect(res.status).toBe('confirmed');
      const s = onlySend(w);
      expect(s).toMatchObject({ status: 'confirmed', deposit_nonce: w.settlement.landed[0]?.nonce, credited_at: null });
      expect(s.deposit_nonce).not.toBeNull();
      // Landed: the money has left the wallet. Not credited: the venue does not show it yet.
      expect(walletMicro(w, PAYOUT)).toBe(toMicro(960));
      expect(venueMicro(w, HOLDER)).toBe(toMicro(12.5));
      // The books are settled already: the treasury has nothing to complain about while the venue catches up.
      expect(await w.jobs.treasury.runOnce()).toMatchObject({ mismatch: false, ownerOutflows: 0 });

      // Until then the wallet is busy: its account is about to change, so no second rescue is sized on it.
      expect(rescueBusy(w.db, HOLDER)).toBe(true);
      const second = await tryRescue(40);
      expect(second).toMatchObject({ status: 'refused', code: 'BUSY' });
      expect(second.status === 'refused' && second.reason).toMatch(/venue/);
      w.clock.advance(25_000);
      await w.jobs.sender.resolveOpen();
      expect(onlySend(w).credited_at).toBeNull();
      // Another wallet is not held up.
      expect((await tryRescue(10, OTHER)).status).toBe('confirmed');

      w.clock.advance(1_000);
      await w.jobs.sender.resolveOpen();
      expect(sendRow(w, s.id).credited_at).toBe(w.clock.now());
      expect(venueMicro(w, HOLDER)).toBe(toMicro(52.5));
      expect(rescueBusy(w.db, HOLDER)).toBe(false);
      expect((await tryRescue(40)).status).toBe('confirmed');
      expect(isPaused(w.db)).toBe(false);
      expect(rescueHold(w.db).held).toBe(false);
      everySignatureLandedAtMostOnce(w);
    });

    it('a credit that has not come after five minutes puts rescues on hold, is never sent again, and the hold ends when it arrives', async () => {
      w.venue.holdCredits = true;
      expect((await tryRescue(40)).status).toBe('confirmed');
      const s = onlySend(w);
      expect(s.credited_at).toBeNull();

      w.clock.advance(5 * MINUTE);
      await w.jobs.sender.resolveOpen();
      expect(rescueHold(w.db).held).toBe(false);
      w.clock.advance(1);
      await w.jobs.sender.resolveOpen();
      expect(rescueHold(w.db)).toEqual({
        held: true,
        reason: `rescues on hold: rescue ${s.id} to ${HOLDER} landed and the venue has not credited it after 5 minutes`,
      });
      expect(w.db.all("SELECT * FROM events WHERE type = 'pause'")).toHaveLength(1);
      // No rescue for anyone: the way into the venue may be broken, and more money is not sent down it.
      const refused = await tryRescue(40, OTHER);
      expect(refused).toMatchObject({ status: 'refused', code: 'PAUSED' });
      expect(refused.status === 'refused' && refused.reason).toMatch(/^rescues on hold: rescue 1 to /);
      // It is a hold on rescues, not a pause: nothing else stops.
      expect(isPaused(w.db)).toBe(false);

      // However long it takes, the money that left is not sent a second time.
      w.clock.advance(30 * MINUTE);
      await w.jobs.sender.resolveOpen();
      await w.jobs.sender.resolveOpen();
      expect(w.signer.signed).toHaveLength(1);
      expect(w.settlement.broadcasts).toHaveLength(1);
      expect(w.settlement.landed).toHaveLength(1);
      expect(sendRow(w, s.id).status).toBe('confirmed');
      expect(poolBalance(w.db, 'protection')).toBe(toMicro(660));
      expect(w.db.all("SELECT * FROM events WHERE type = 'pause'")).toHaveLength(1);

      w.venue.releaseCredits();
      await w.jobs.sender.resolveOpen();
      expect(sendRow(w, s.id).credited_at).toBe(w.clock.now());
      expect(rescueHold(w.db)).toEqual({ held: false, reason: null });
      expect(w.db.all("SELECT * FROM events WHERE type = 'resume'")).toHaveLength(1);
      expect(venueMicro(w, HOLDER)).toBe(toMicro(40));
      expect((await tryRescue(40)).status).toBe('confirmed');
      expect((await tryRescue(40, OTHER)).status).toBe('confirmed');
      expectConserved(w);
    });

    it('refunds never wait on the venue: not for a rescue it has not shown, and not while rescues are on hold', async () => {
      w.venue.holdCredits = true;
      expect((await tryRescue(40)).status).toBe('confirmed');
      const rescue = onlySend(w);
      // Small enough that both fit in what the refund pool may spend in a day (a fifth of 300).
      const mine = queueEntry(w, HOLDER, 30);
      queueEntry(w, OTHER, 15);

      // The very wallet whose rescue is still missing at the venue is paid its refund: it goes to the wallet itself.
      expect(rescueBusy(w.db, HOLDER)).toBe(true);
      expect(hasOpenSend(w.db, HOLDER)).toBe(false);
      expect((await w.jobs.sender.send({ kind: 'refund', refId: mine, destination: HOLDER, amountMicro: toMicro(20) })).status).toBe('confirmed');
      expect(walletMicro(w, HOLDER)).toBe(toMicro(20));

      w.clock.advance(5 * MINUTE + 1);
      await w.jobs.sender.resolveOpen();
      expect(rescueHold(w.db).held).toBe(true);
      expect(await tryRescue(40, OTHER)).toMatchObject({ status: 'refused', code: 'PAUSED' });

      // The queue is paid in order, head first, as if nothing had happened.
      expect(await w.jobs.treasury.runOnce()).toMatchObject({ mismatch: false });
      const pass = await w.jobs.refunds.runOnce();
      expect(pass).toMatchObject({ paid: 2, paidMicro: toMicro(25) });
      expect(walletMicro(w, HOLDER)).toBe(toMicro(30));
      expect(walletMicro(w, OTHER)).toBe(toMicro(15));
      expect(w.db.all<QueueRow>('SELECT * FROM refund_queue ORDER BY id').map((q) => q.status)).toEqual(['paid', 'paid']);
      expect(poolBalance(w.db, 'refund')).toBe(toMicro(255));

      // None of that changed the rescue: still landed, still waited for, still one transaction.
      expect(sendRow(w, rescue.id)).toMatchObject({ status: 'confirmed', credited_at: null });
      expect(w.signer.requests.filter((p) => p.kind === 'margin')).toHaveLength(1);
      expect(rescueHold(w.db).held).toBe(true);
      expectConserved(w);
    });

    it('the credit is told by the deposit itself, never by the balance: money from elsewhere does not count', async () => {
      // The holder already had more than the rescue is worth: that alone proves nothing.
      w.venue.open(HOLDER, { balance: 500 });
      w.venue.holdCredits = true;
      expect((await tryRescue(40)).status).toBe('confirmed');
      await w.jobs.sender.resolveOpen();
      expect(onlySend(w).credited_at).toBeNull();
      // Money arriving from elsewhere does not count, whether it is less than the rescue or more.
      w.venue.adjustBalance(HOLDER, toMicro(39.99));
      await w.jobs.sender.resolveOpen();
      expect(onlySend(w).credited_at).toBeNull();
      w.venue.adjustBalance(HOLDER, toMicro(100));
      await w.jobs.sender.resolveOpen();
      expect(onlySend(w).credited_at).toBeNull();
      expect(rescueBusy(w.db, HOLDER)).toBe(true);
      w.venue.releaseCredits();
      await w.jobs.sender.resolveOpen();
      expect(onlySend(w).credited_at).not.toBeNull();
    });

    it('a holder who lost the money again before the keeper looked is still seen to have been credited', async () => {
      w.venue.open(HOLDER, { balance: 500 });
      w.venue.creditDelayMs = 26_000;
      expect((await tryRescue(40)).status).toBe('confirmed');
      w.clock.advance(26_000);
      // The venue credits the deposit, and a settled loss takes far more than that out of the balance
      // before anyone looks. A keeper that waited for the balance to go up would wait for ever, and
      // would put every rescue on hold after five minutes.
      expect(venueMicro(w, HOLDER)).toBe(toMicro(540));
      w.venue.adjustBalance(HOLDER, -toMicro(300));
      await w.jobs.sender.resolveOpen();
      expect(onlySend(w).credited_at).toBe(w.clock.now());
      expect(rescueBusy(w.db, HOLDER)).toBe(false);
      w.clock.advance(6 * MINUTE);
      await w.jobs.sender.resolveOpen();
      expect(rescueHold(w.db).held).toBe(false);
      expect((await tryRescue(40)).status).toBe('confirmed');
    });

    it("while the deposit's number cannot be read yet the rescue waits; it is read once and kept", async () => {
      // A node that has not caught up with the block yet cannot say which number the vault gave the deposit.
      w.settlement.hideNonces = true;
      expect((await tryRescue(40)).status).toBe('confirmed');
      expect(onlySend(w)).toMatchObject({ status: 'confirmed', deposit_nonce: null, credited_at: null });
      // The venue has in fact credited it. Without the number the keeper cannot ask, and it does not guess from the balance.
      expect(venueMicro(w, HOLDER)).toBe(toMicro(40));
      expect(rescueBusy(w.db, HOLDER)).toBe(true);
      await w.jobs.sender.resolveOpen();
      expect(onlySend(w).credited_at).toBeNull();
      expect(await tryRescue(40)).toMatchObject({ status: 'refused', code: 'BUSY' });

      w.settlement.hideNonces = false;
      w.clock.advance(2_000);
      await w.jobs.sender.resolveOpen();
      expect(onlySend(w)).toMatchObject({ deposit_nonce: w.settlement.landed[0]?.nonce, credited_at: w.clock.now() });
      expect(rescueBusy(w.db, HOLDER)).toBe(false);
      // The number is on the row for good: the chain is not asked for it again.
      let nonceReads = 0;
      w.settlement.onRead = (method) => {
        if (method === 'depositNonce') nonceReads++;
      };
      await w.jobs.sender.resolveOpen();
      expect(nonceReads).toBe(0);
      expect(w.signer.signed).toHaveLength(1);
      expect(w.settlement.landed).toHaveLength(1);
    });

    it('the owner can end the wait for a credit they have checked by hand, and with it the hold', async () => {
      w.venue.holdCredits = true;
      expect((await tryRescue(40)).status).toBe('confirmed');
      const id = onlySend(w).id;
      expect(rescueBusy(w.db, HOLDER)).toBe(true);
      w.clock.advance(6 * MINUTE);
      await w.jobs.sender.resolveOpen();
      expect(rescueHold(w.db).held).toBe(true);

      expect(w.jobs.sender.resolveManually(id, 'confirmed')).toBe(true);
      expect(sendRow(w, id).credited_at).toBe(w.clock.now());
      expect(rescueBusy(w.db, HOLDER)).toBe(false);
      // It was never in doubt that it landed: the books do not change.
      expect(poolBalance(w.db, 'protection')).toBe(toMicro(660));
      expect(w.jobs.sender.resolveManually(id, 'confirmed')).toBe(false);

      // The next pass finds nothing missing any more, and rescues go on.
      await w.jobs.sender.resolveOpen();
      expect(rescueHold(w.db).held).toBe(false);
      expect((await tryRescue(40, OTHER)).status).toBe('confirmed');
      // The venue itself still shows nothing: it was the owner's word that ended the wait.
      expect(venueMicro(w, HOLDER)).toBe(0);
    });

    it('a refund is finished when it lands: nothing waits on the venue', async () => {
      w.venue.holdCredits = true;
      const q = queueEntry(w, HOLDER, 50);
      expect((await w.jobs.sender.send({ kind: 'refund', refId: q, destination: HOLDER, amountMicro: toMicro(20) })).status).toBe('confirmed');
      const s = onlySend(w);
      expect(s).toMatchObject({ kind: 'refund', account_id: null, deposit_nonce: null, credited_at: null });
      expect(w.signer.requests).toEqual([{ kind: 'transfer', owner: HOLDER, amountMicro: toMicro(20) }]);
      expect(walletMicro(w, HOLDER)).toBe(toMicro(20));
      expect(hasOpenSend(w.db, HOLDER)).toBe(false);
      w.clock.advance(10 * MINUTE);
      await w.jobs.sender.resolveOpen();
      expect(isPaused(w.db)).toBe(false);
      expect((await w.jobs.sender.send({ kind: 'refund', refId: q, destination: HOLDER, amountMicro: toMicro(30) })).status).toBe('confirmed');
      expect(walletMicro(w, HOLDER)).toBe(toMicro(50));
      expectConserved(w);
    });
  });

  describe('guards', () => {
    const tryRescue = async (world: World, usd: number, dest = HOLDER) => {
      const r = pendingRescue(world, dest, usd);
      return world.jobs.sender.send({ kind: 'rescue', refId: r, destination: dest, amountMicro: toMicro(usd) });
    };

    it('refuses while the kill file exists', async () => {
      w.kill(true);
      expect(await tryRescue(w, 20)).toMatchObject({ status: 'refused', code: 'PAUSED' });
      expect(w.db.all('SELECT * FROM sends')).toHaveLength(0);
      expect(w.signer.requests).toHaveLength(0);
      w.kill(false);
      expect((await tryRescue(w, 20)).status).toBe('confirmed');
    });

    it('refuses while paused', async () => {
      setPaused(w.db, w.clock.now(), 'test', 'paused for a test');
      expect(await tryRescue(w, 20)).toMatchObject({ status: 'refused', code: 'PAUSED' });
      expect(w.signer.requests).toHaveLength(0);
    });

    it('enforces the per-transfer, per-destination and global limits', async () => {
      const world = makeWorld({ cfg: { limits: { maxSendMicro: toMicro(100), maxDestDailyMicro: toMicro(150), maxGlobalDailyMicro: toMicro(220) } } });
      addHolder(world, HOLDER, 25_000_000);
      addHolder(world, OTHER, 25_000_000);
      await fund(world, 5000);

      expect(await tryRescue(world, 101)).toMatchObject({ status: 'refused', code: 'LIMIT' });
      expect((await tryRescue(world, 100)).status).toBe('confirmed');
      world.clock.advance(1000);
      expect(await tryRescue(world, 51)).toMatchObject({ status: 'refused', code: 'LIMIT' }); // 151 to one wallet today
      expect((await tryRescue(world, 50)).status).toBe('confirmed');
      world.clock.advance(1000);
      expect(await tryRescue(world, 71, OTHER)).toMatchObject({ status: 'refused', code: 'LIMIT' }); // 221 in total today
      expect((await tryRescue(world, 70, OTHER)).status).toBe('confirmed');
      expect(world.jobs.sender.limitsRemainingMicro(OTHER)).toBe(0);
      // The sender stopped every one of those before the signer was asked.
      expect(world.signer.requests).toHaveLength(3);

      world.clock.advance(25 * 60 * MINUTE);
      expect(world.jobs.sender.limitsRemainingMicro(OTHER)).toBe(toMicro(100));
    });

    it("the signer keeps its own copy of the limits: what the sender let through is refused there, and credited back", async () => {
      // The sender is told $1,000 a transfer; the signer, the last line, was built with $50.
      const tight = { maxSendMicro: toMicro(50), maxDestDailyMicro: toMicro(80), maxGlobalDailyMicro: toMicro(120) };
      const world = makeWorld({ signerLimits: tight });
      addHolder(world, HOLDER, 25_000_000);
      addHolder(world, OTHER, 25_000_000);
      await fund(world, 5000);

      const over = await tryRescue(world, 51);
      expect(over).toMatchObject({ status: 'rejected' });
      expect(over.status === 'rejected' && over.error).toMatch(/over the per-transfer limit \(51 USDC\)/);
      expect(world.signer.requests).toHaveLength(1);
      expect(world.signer.signed).toHaveLength(0);
      expect(world.settlement.broadcasts).toHaveLength(0);
      expect(poolBalance(world.db, 'protection')).toBe(toMicro(3500));

      // Per wallet and overall, counted by the signer itself from what it has signed.
      expect((await tryRescue(world, 50)).status).toBe('confirmed');
      world.clock.advance(1000);
      expect(await tryRescue(world, 31)).toMatchObject({ status: 'rejected', error: 'over the daily limit for this wallet' });
      expect((await tryRescue(world, 30)).status).toBe('confirmed');
      world.clock.advance(1000);
      expect(await tryRescue(world, 41, OTHER)).toMatchObject({ status: 'rejected', error: 'over the daily limit' });
      expect((await tryRescue(world, 40, OTHER)).status).toBe('confirmed');
      expect(world.signer.signed).toHaveLength(3);
      expect(world.settlement.landed).toHaveLength(3);
      expect(poolBalance(world.db, 'protection')).toBe(toMicro(3500 - 120));
      everySignatureLandedAtMostOnce(world);
      expectConserved(world);
    });

    it('a kill file that appears after the intent was written still stops the signature', async () => {
      // The sender looked, saw no kill file and wrote its intent. Then the owner pulled the switch.
      const r = pendingRescue(w, HOLDER, 20);
      const sender = w.restartSender({ afterIntent: () => w.kill(true) });
      const res = await sender.send({ kind: 'rescue', refId: r, destination: HOLDER, amountMicro: toMicro(20) });
      expect(res).toMatchObject({ status: 'rejected', error: 'kill file present' });
      expect(w.signer.signed).toHaveLength(0);
      expect(w.settlement.broadcasts).toHaveLength(0);
      expect(poolBalance(w.db, 'protection')).toBe(toMicro(700));
      expect(w.db.get<RescueRow>('SELECT * FROM rescues WHERE id = ?', r)?.status).toBe('failed');
      expectConserved(w);
    });

    it('bytes that are not on record are never broadcast: a send settled while it was being signed stops there', async () => {
      // The owner settles the transfer by hand at the very moment the signer hands its signature back.
      const settledWhileSigning = async (verdict: 'confirmed' | 'rejected') => {
        const holder: { world?: World } = {};
        const world = makeWorld({
          signer: (settlement) => {
            const inner = new FakeSigner(settlement, PAYOUT);
            return {
              address: PAYOUT,
              dryRun: false,
              sign: async (payment) => {
                const tx = await inner.sign(payment);
                holder.world?.jobs.sender.resolveManually(1, verdict);
                return tx;
              },
            };
          },
        });
        holder.world = world;
        addHolder(world, HOLDER, 25_000_000);
        await fund(world, 1000);
        const res = await tryRescue(world, 20);
        // Whatever the verdict was, the signature made meanwhile is thrown away, now and later.
        expect(world.settlement.broadcasts).toHaveLength(0);
        await world.jobs.sender.resolveOpen();
        expect(world.settlement.broadcasts).toHaveLength(0);
        expect(world.settlement.landed).toHaveLength(0);
        return { world, res };
      };

      const notSent = await settledWhileSigning('rejected');
      expect(notSent.res).toMatchObject({ status: 'rejected' });
      expect(notSent.res.status === 'rejected' && notSent.res.error).toMatch(/nothing was broadcast/);
      expect(onlySend(notSent.world)).toMatchObject({ status: 'rejected', sig: null, raw: null });
      // Credited back once, by the verdict, and not a second time.
      expect(poolBalance(notSent.world.db, 'protection')).toBe(toMicro(700));
      expect(notSent.world.db.get<RescueRow>('SELECT * FROM rescues')?.status).toBe('failed');
      expectConserved(notSent.world);

      // Called "sent" instead: the caller hears what the books now say, and the pool stays debited.
      const sent = await settledWhileSigning('confirmed');
      expect(sent.res).toEqual({ status: 'confirmed', sendId: 1 });
      expect(onlySend(sent.world)).toMatchObject({ status: 'confirmed', sig: null, raw: null });
      expect(poolBalance(sent.world.db, 'protection')).toBe(toMicro(680));
      expect(sent.world.db.get<RescueRow>('SELECT * FROM rescues')?.status).toBe('sent');
    });

    it('with no overall daily limit, only the per-transfer and per-wallet limits apply', async () => {
      const world = makeWorld({ cfg: { limits: { maxSendMicro: toMicro(100), maxDestDailyMicro: toMicro(150), maxGlobalDailyMicro: Number.POSITIVE_INFINITY } } });
      addHolder(world, HOLDER, 25_000_000);
      addHolder(world, OTHER, 25_000_000);
      await fund(world, 5000);

      expect((await tryRescue(world, 100)).status).toBe('confirmed');
      world.clock.advance(1000);
      expect((await tryRescue(world, 50)).status).toBe('confirmed');
      world.clock.advance(1000);
      // One wallet is at its daily limit; another is not held back by what the first received.
      expect(world.jobs.sender.limitsRemainingMicro(HOLDER)).toBe(0);
      expect(world.jobs.sender.limitsRemainingMicro(OTHER)).toBe(toMicro(100));
      expect((await tryRescue(world, 100, OTHER)).status).toBe('confirmed');
      expect(await tryRescue(world, 101, OTHER)).toMatchObject({ status: 'refused', code: 'LIMIT' });
    });

    it('only pays a destination the books say is owed', async () => {
      // No pending rescue row at all.
      expect(await w.jobs.sender.send({ kind: 'rescue', refId: 999, destination: HOLDER, amountMicro: toMicro(10) })).toMatchObject({
        status: 'refused',
        code: 'INVALID',
      });
      // A different amount than was granted.
      const r = pendingRescue(w, HOLDER, 10);
      expect(await w.jobs.sender.send({ kind: 'rescue', refId: r, destination: HOLDER, amountMicro: toMicro(11) })).toMatchObject({
        status: 'refused',
        code: 'INVALID',
      });
      // A wallet that holds nothing.
      const stranger = addr(0x9999);
      const r2 = pendingRescue(w, stranger, 10);
      expect(await w.jobs.sender.send({ kind: 'rescue', refId: r2, destination: stranger, amountMicro: toMicro(10) })).toMatchObject({
        status: 'refused',
        code: 'NOT_HOLDER',
      });
      // More than the queue entry is owed.
      const q = queueEntry(w, HOLDER, 5);
      expect(await w.jobs.sender.send({ kind: 'refund', refId: q, destination: HOLDER, amountMicro: toMicro(6) })).toMatchObject({
        status: 'refused',
        code: 'INVALID',
      });
      // The payout wallet itself.
      expect(await w.jobs.sender.send({ kind: 'refund', refId: q, destination: PAYOUT, amountMicro: toMicro(5) })).toMatchObject({
        status: 'refused',
      });
      // Something that is not an address at all, and the old 0x form.
      for (const bad of ['not-an-address', '0x00000000000000000000000000000000000000aa', `${HOLDER}1`]) {
        expect(await w.jobs.sender.send({ kind: 'refund', refId: q, destination: bad, amountMicro: toMicro(5) })).toMatchObject({
          status: 'refused',
          code: 'INVALID',
        });
      }
      // The same letters in another case are another wallet (or none): never the holder.
      expect(HOLDER.toLowerCase()).not.toBe(HOLDER);
      expect(await w.jobs.sender.send({ kind: 'refund', refId: q, destination: HOLDER.toLowerCase(), amountMicro: toMicro(5) })).toMatchObject({
        status: 'refused',
        code: 'INVALID',
      });
      expect(w.signer.requests).toHaveLength(0);
      expect(w.db.all('SELECT * FROM sends')).toHaveLength(0);
    });

    it('re-reads the token balance at the source right before sending', async () => {
      // The index still says gold, but the tokens have just left.
      w.holders.set(HOLDER, 0n);
      expect(await tryRescue(w, 20)).toMatchObject({ status: 'refused', code: 'NOT_HOLDER' });
      // And a balance that cannot be read is no balance.
      w.holders.failNext('balanceOf', new Error('503'));
      expect(await tryRescue(w, 20, OTHER)).toMatchObject({ status: 'refused', code: 'STALE_DATA' });
      expect(w.signer.requests).toHaveLength(0);
    });

    it('never lets a pool go negative', async () => {
      const q = queueEntry(w, HOLDER, 400);
      expect(await w.jobs.sender.send({ kind: 'refund', refId: q, destination: HOLDER, amountMicro: toMicro(301) })).toMatchObject({
        status: 'refused',
        code: 'POOL_EMPTY',
      });
    });

    it('holds each pool to its daily allowance, whatever the caller sized', async () => {
      // Protection holds $700: a fifth of it, $140, may go out today.
      expect((await tryRescue(w, 100)).status).toBe('confirmed');
      w.clock.advance(1_000);
      expect(await tryRescue(w, 41, OTHER)).toMatchObject({ status: 'refused', code: 'DAILY_CAP' });
      expect((await tryRescue(w, 40, OTHER)).status).toBe('confirmed');
      // A rejected transfer gives its share of the allowance back.
      const q = queueEntry(w, HOLDER, 100);
      w.signer.faults.push('refuse');
      expect((await w.jobs.sender.send({ kind: 'refund', refId: q, destination: HOLDER, amountMicro: toMicro(60) })).status).toBe('rejected');
      expect((await w.jobs.sender.send({ kind: 'refund', refId: q, destination: HOLDER, amountMicro: toMicro(60) })).status).toBe('confirmed');
      expect(await w.jobs.sender.send({ kind: 'refund', refId: q, destination: HOLDER, amountMicro: toMicro(1) })).toMatchObject({ status: 'refused', code: 'DAILY_CAP' });
      // Tomorrow there is a new allowance, measured on what is left.
      w.clock.advance(24 * 60 * MINUTE);
      expect((await tryRescue(w, 112)).status).toBe('confirmed');
      expectConserved(w);
    });

    it("refuses a rescue when the holder's account at the venue cannot be read, or is not there", async () => {
      w.venue.failNext('account', new Error('503'));
      expect(await tryRescue(w, 20)).toMatchObject({ status: 'refused', code: 'STALE_DATA' });
      // A deposit naming an account the venue does not have would not reach the holder.
      w.venue.autoOpen = false;
      addHolder(w, THIRD, 25_000_000);
      const res = await tryRescue(w, 20, THIRD);
      expect(res).toMatchObject({ status: 'refused', code: 'INVALID' });
      expect(res.status === 'refused' && res.reason).toMatch(/no account at the venue/);
      expect(w.signer.requests).toHaveLength(0);
      expect(w.db.all('SELECT * FROM sends')).toHaveLength(0);
      expect(poolBalance(w.db, 'protection')).toBe(toMicro(700));

      w.venue.open(THIRD);
      expect((await tryRescue(w, 20, THIRD)).status).toBe('confirmed');
      // The venue's read goes out on the critical lane: it stands between a holder and a liquidation.
      expect(w.venue.reads.filter((x) => x.method === 'account').every((x) => x.lane === 'critical')).toBe(true);
    });

    it('refuses a decision whose data has gone stale by the time it would be sent', async () => {
      const r = pendingRescue(w, HOLDER, 20);
      const res = await w.jobs.sender.send({ kind: 'rescue', refId: r, destination: HOLDER, amountMicro: toMicro(20), deadline: w.clock.now() - 1 });
      expect(res).toMatchObject({ status: 'refused', code: 'STALE_DATA' });
    });

    it('allows one transfer in flight per destination, and pauses if one stays unresolved', async () => {
      w.settlement.faults.push('late');
      expect((await tryRescue(w, 30)).status).toBe('unknown');
      expect(await tryRescue(w, 30)).toMatchObject({ status: 'refused', code: 'BUSY' });
      // Another wallet is not held up.
      expect((await tryRescue(w, 30, OTHER)).status).toBe('confirmed');

      // The database itself refuses a second open send to the same wallet.
      expect(() =>
        w.db.run("INSERT INTO sends (kind, ref_id, destination, amount, status, ts_created) VALUES ('rescue', 1, ?, 1, 'intent', 1)", HOLDER),
      ).toThrow(/UNIQUE/);

      // The chain cannot be read for over ten minutes: nobody knows what became of the transfer.
      w.settlement.down = true;
      w.clock.advance(11 * MINUTE);
      await w.jobs.sender.resolveOpen();
      expect(isPaused(w.db)).toBe(true);
      expect(w.db.kvGet('pause_reason')).toMatch(/unresolved/);
      expect(w.db.all("SELECT * FROM events WHERE type = 'pause'")).toHaveLength(1);
      expect(await tryRescue(w, 30, OTHER)).toMatchObject({ status: 'refused', code: 'PAUSED' });
      // While paused nothing is broadcast again.
      const broadcasts = w.settlement.broadcasts.length;
      await w.jobs.sender.resolveOpen();
      expect(w.settlement.broadcasts).toHaveLength(broadcasts);

      // Once the chain answers and shows the transfer, it is confirmed and the pause lifts on its own.
      w.settlement.down = false;
      w.settlement.mine();
      await w.jobs.sender.resolveOpen();
      await w.jobs.sender.resolveOpen();
      expect(isPaused(w.db)).toBe(false);
      expect(w.db.all("SELECT * FROM events WHERE type = 'resume'")).toHaveLength(1);
      expect(w.db.all<SendRow>('SELECT * FROM sends').map((s) => s.status)).toEqual(['confirmed', 'confirmed']);
      everySignatureLandedAtMostOnce(w);
      expectConserved(w);
    });

    it('a rescue not in a block yet is broadcast again for a minute, then only watched', async () => {
      w.settlement.faults.push('lost', 'lost', 'lost');
      expect((await tryRescue(w, 30)).status).toBe('unknown');
      w.clock.advance(30_000);
      await w.jobs.sender.resolveOpen();
      expect(w.settlement.broadcasts).toHaveLength(2);
      // Past the minute the moment for this rescue is gone: it is left to land or expire by itself.
      w.clock.advance(31_000);
      await w.jobs.sender.resolveOpen();
      await w.jobs.sender.resolveOpen();
      expect(w.settlement.broadcasts).toHaveLength(2);
      expect(onlySend(w).status).toBe('unknown');
      w.settlement.advance(FAKE_VALID_BLOCKS + 1);
      await w.jobs.sender.resolveOpen();
      expect(onlySend(w).status).toBe('rejected');
      expect(poolBalance(w.db, 'protection')).toBe(toMicro(700));
      expectConserved(w);
    });

    it('the owner can settle a transfer the keeper could not', async () => {
      w.settlement.faults.push('lost');
      w.settlement.failNext('outcome');
      const res = await tryRescue(w, 30);
      expect(res.status).toBe('unknown');
      const id = onlySend(w).id;
      expect(w.jobs.sender.resolveManually(id, 'rejected')).toBe(true);
      expect(sendRow(w, id).status).toBe('rejected');
      expect(poolBalance(w.db, 'protection')).toBe(toMicro(700));
      expectConserved(w);
    });
  });
});
