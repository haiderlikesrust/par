import { toMicro } from '@parry/shared';
import { beforeEach, describe, expect, it } from 'vitest';
import { isPaused, poolBalance, poolsTotal, setPaused, type QueueRow, type RescueRow, type SendRow } from '../src/db';
import { MINUTE } from '../src/util';
import {
  PAYOUT,
  addHolder,
  addr,
  cashMicro,
  expectConserved,
  fund,
  makeWorld,
  pendingRescue,
  queueEntry,
  type World,
} from './helpers';

const HOLDER = addr(0x1001);
const OTHER = addr(0x1002);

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
const everyNonceAcceptedAtMostOnce = (w: World): void => {
  for (const [nonce, n] of w.exchange.acceptedCounts()) expect(n, `nonce ${nonce}`).toBe(1);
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
    expect(s).toMatchObject({ kind: 'rescue', destination: HOLDER, amount: toMicro(120), status: 'confirmed' });
    expect(s.nonce).toBe(w.clock.now());
    expect(poolBalance(w.db, 'protection')).toBe(toMicro(580));
    expect(poolBalance(w.db, 'refund')).toBe(toMicro(300));
    expect(cashMicro(w, HOLDER)).toBe(toMicro(120));
    expect(w.db.get<RescueRow>('SELECT * FROM rescues WHERE id = ?', rescueId)).toMatchObject({ status: 'sent', send_id: s.id });
    expect(w.db.all('SELECT * FROM events WHERE type = ?', 'rescue')).toHaveLength(1);
    everyNonceAcceptedAtMostOnce(w);
    expectConserved(w);
  });

  it('allocates strictly increasing nonces even inside one millisecond', async () => {
    const a = pendingRescue(w, HOLDER, 10);
    const b = pendingRescue(w, OTHER, 10);
    await w.jobs.sender.send({ kind: 'rescue', refId: a, destination: HOLDER, amountMicro: toMicro(10) });
    await w.jobs.sender.send({ kind: 'rescue', refId: b, destination: OTHER, amountMicro: toMicro(10) });
    const [first, second] = w.db.all<SendRow>('SELECT * FROM sends ORDER BY id');
    expect(second?.nonce).toBe((first?.nonce ?? 0) + 1);
    expect(w.db.kvNum('last_nonce')).toBe(second?.nonce);
  });

  describe('exactly once under faults', () => {
    it('crash after intent, before submit: the same nonce is submitted once on restart', async () => {
      const q = queueEntry(w, HOLDER, 50);
      const dying = w.restartSender({ afterIntent: crash });
      await expect(dying.send({ kind: 'refund', refId: q, destination: HOLDER, amountMicro: toMicro(50) })).rejects.toBeInstanceOf(SimulatedCrash);

      // The intent and its pool debit were committed together; nothing left the wallet.
      const intent = onlySend(w);
      expect(intent.status).toBe('intent');
      expect(poolBalance(w.db, 'refund')).toBe(toMicro(250));
      expect(w.exchange.sendAttempts).toHaveLength(0);

      await w.restartSender().resolveOpen();
      const done = onlySend(w);
      expect(done.status).toBe('confirmed');
      expect(done.nonce).toBe(intent.nonce);
      expect(w.exchange.sendAttempts).toHaveLength(1);
      expect(w.exchange.sendAttempts[0]).toMatchObject({ nonce: intent.nonce, amountMicro: toMicro(50), accepted: true });
      expect(w.db.get<QueueRow>('SELECT * FROM refund_queue WHERE id = ?', q)).toMatchObject({ paid: toMicro(50), status: 'paid' });
      everyNonceAcceptedAtMostOnce(w);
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
      expect(w.exchange.sendAttempts).toHaveLength(0);
      expect(poolBalance(w.db, 'protection')).toBe(toMicro(700));
      expect(w.db.get<RescueRow>('SELECT * FROM rescues WHERE id = ?', r)?.status).toBe('failed');
      expectConserved(w);
    });

    it('crash after submit, before confirm: the payout ledger confirms it without a second submission', async () => {
      const r = pendingRescue(w, HOLDER, 80);
      const dying = w.restartSender({ afterSubmit: crash });
      await expect(dying.send({ kind: 'rescue', refId: r, destination: HOLDER, amountMicro: toMicro(80) })).rejects.toBeInstanceOf(SimulatedCrash);
      expect(onlySend(w).status).toBe('submitted');
      expect(w.exchange.sendAttempts).toHaveLength(1);

      await w.restartSender().resolveOpen();
      const s = onlySend(w);
      expect(s.status).toBe('confirmed');
      expect(s.hl_hash).toMatch(/^0x/);
      expect(w.exchange.sendAttempts).toHaveLength(1);
      expect(w.db.get<RescueRow>('SELECT * FROM rescues WHERE id = ?', r)?.status).toBe('sent');
      everyNonceAcceptedAtMostOnce(w);
      expectConserved(w);
    });

    it('crash after submit while the ledger lags: the re-submission is refused and the pool is not credited back', async () => {
      const r = pendingRescue(w, HOLDER, 80);
      const dying = w.restartSender({ afterSubmit: crash });
      await expect(dying.send({ kind: 'rescue', refId: r, destination: HOLDER, amountMicro: toMicro(80) })).rejects.toBeInstanceOf(SimulatedCrash);

      w.exchange.hideHistory = true;
      const sender = w.restartSender();
      await sender.resolveOpen();
      // Re-submitted with the identical nonce, refused as already used, still unresolved.
      expect(w.exchange.sendAttempts).toHaveLength(2);
      expect(w.exchange.sendAttempts[1]).toMatchObject({ nonce: w.exchange.sendAttempts[0]?.nonce, accepted: false });
      expect(onlySend(w).status).toBe('unknown');
      expect(poolBalance(w.db, 'protection')).toBe(toMicro(620));

      w.exchange.hideHistory = false;
      await sender.resolveOpen();
      expect(onlySend(w).status).toBe('confirmed');
      everyNonceAcceptedAtMostOnce(w);
      expectConserved(w);
    });

    it('timeout before the exchange saw it: retried with the identical payload', async () => {
      const r = pendingRescue(w, HOLDER, 60);
      w.signer.faults.push('lost-before');
      const res = await w.jobs.sender.send({ kind: 'rescue', refId: r, destination: HOLDER, amountMicro: toMicro(60) });
      expect(res.status).toBe('unknown');
      expect(onlySend(w).status).toBe('unknown');
      expect(w.db.get<RescueRow>('SELECT * FROM rescues WHERE id = ?', r)?.status).toBe('pending');

      await w.jobs.sender.resolveOpen();
      expect(onlySend(w).status).toBe('confirmed');
      expect(w.signer.requests).toHaveLength(2);
      expect(w.signer.requests[1]).toEqual(w.signer.requests[0]);
      expect(w.db.all('SELECT * FROM sends')).toHaveLength(1);
      everyNonceAcceptedAtMostOnce(w);
      expectConserved(w);
    });

    it('timeout after the exchange applied it: confirmed from the ledger, never paid twice', async () => {
      for (const fault of ['lost-after', 'throw-after'] as const) {
        const world = makeWorld();
        addHolder(world, HOLDER, 25_000_000);
        await fund(world, 1000);
        const r = pendingRescue(world, HOLDER, 60);
        world.signer.faults.push(fault);
        const res = await world.jobs.sender.send({ kind: 'rescue', refId: r, destination: HOLDER, amountMicro: toMicro(60) });
        expect(res.status).toBe('unknown');

        await world.jobs.sender.resolveOpen();
        expect(onlySend(world).status).toBe('confirmed');
        expect(cashMicro(world, HOLDER)).toBe(toMicro(60));
        expect(world.exchange.sendAttempts.filter((a) => a.accepted)).toHaveLength(1);
        everyNonceAcceptedAtMostOnce(world);
        expectConserved(world);
      }
    });

    it('a thrown error before delivery is treated as unknown, not as a refusal', async () => {
      const r = pendingRescue(w, HOLDER, 60);
      w.signer.faults.push('throw-before');
      const res = await w.jobs.sender.send({ kind: 'rescue', refId: r, destination: HOLDER, amountMicro: toMicro(60) });
      expect(res.status).toBe('unknown');
      expect(poolBalance(w.db, 'protection')).toBe(toMicro(640));
      await w.jobs.sender.resolveOpen();
      expect(onlySend(w).status).toBe('confirmed');
      everyNonceAcceptedAtMostOnce(w);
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
      };
      expect(before.queue).toMatchObject({ paid: toMicro(40), status: 'open' });

      const id = onlySend(w).id;
      expect(w.jobs.sender.finalize(id, 'confirmed')).toBe(false);
      expect(w.jobs.sender.finalize(id, 'rejected', { error: 'late nonsense' })).toBe(false);
      // The treasury then sees the same transfer in the payout ledger: it only learns the hash.
      await w.jobs.treasury.runOnce();
      await w.jobs.sender.resolveOpen();

      expect(w.db.all('SELECT * FROM bucket_ledger')).toEqual(before.ledger);
      expect(w.db.all('SELECT * FROM events')).toEqual(before.events);
      expect(w.db.get<QueueRow>('SELECT * FROM refund_queue WHERE id = ?', q)).toEqual(before.queue);
      expect(sendRow(w, id).status).toBe('confirmed');
      expect(sendRow(w, id).hl_hash).toMatch(/^0x/);
      expectConserved(w);
    });

    it('a definite rejection credits the pool back', async () => {
      const r = pendingRescue(w, HOLDER, 75);
      w.signer.faults.push('reject');
      const res = await w.jobs.sender.send({ kind: 'rescue', refId: r, destination: HOLDER, amountMicro: toMicro(75) });
      expect(res.status).toBe('rejected');

      const s = onlySend(w);
      expect(s.status).toBe('rejected');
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
      expect(w.exchange.sendAttempts).toHaveLength(0);
      expect(cashMicro(w, HOLDER)).toBe(0);
      expectConserved(w);

      // The wallet is free for a new transfer, which gets a new nonce.
      const again = pendingRescue(w, HOLDER, 75);
      w.clock.advance(1);
      expect((await w.jobs.sender.send({ kind: 'rescue', refId: again, destination: HOLDER, amountMicro: toMicro(75) })).status).toBe('confirmed');
      const nonces = w.db.all<SendRow>('SELECT * FROM sends ORDER BY id').map((x) => x.nonce);
      expect(new Set(nonces).size).toBe(2);
      everyNonceAcceptedAtMostOnce(w);
      expectConserved(w);
    });

    it('a refusal on a retry is only believed once the ledger has been searched', async () => {
      // The first attempt landed but its answer was lost, and the ledger is lagging.
      const r = pendingRescue(w, HOLDER, 60);
      w.exchange.hideHistory = true;
      w.signer.faults.push('lost-after', 'reject');
      expect((await w.jobs.sender.send({ kind: 'rescue', refId: r, destination: HOLDER, amountMicro: toMicro(60) })).status).toBe('unknown');
      w.exchange.failNext('ledgerUpdates', new Error('503'));
      await w.jobs.sender.resolveOpen();
      // The exchange said no, but we could not rule out that the money already moved.
      expect(onlySend(w).status).toBe('unknown');
      expect(poolBalance(w.db, 'protection')).toBe(toMicro(640));

      w.exchange.hideHistory = false;
      await w.jobs.sender.resolveOpen();
      expect(onlySend(w).status).toBe('confirmed');
      everyNonceAcceptedAtMostOnce(w);
      expectConserved(w);
    });

    it('a refusal on a retry is believed when the ledger shows nothing left the wallet', async () => {
      const r = pendingRescue(w, HOLDER, 60);
      w.signer.faults.push('lost-before', 'reject');
      expect((await w.jobs.sender.send({ kind: 'rescue', refId: r, destination: HOLDER, amountMicro: toMicro(60) })).status).toBe('unknown');
      await w.jobs.sender.resolveOpen();
      expect(onlySend(w).status).toBe('rejected');
      expect(poolBalance(w.db, 'protection')).toBe(toMicro(700));
      expect(w.exchange.sendAttempts).toHaveLength(0);
      expectConserved(w);
    });

    it('many sends through random faults: every nonce accepted at most once and the books balance', async () => {
      const faults = ['lost-before', 'lost-after', 'reject', 'throw-before', 'throw-after', undefined] as const;
      let seed = 7;
      const next = (): number => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
      for (let i = 0; i < 40; i++) {
        const dest = i % 2 === 0 ? HOLDER : OTHER;
        const fault = faults[Math.floor(next() * faults.length)];
        if (fault) w.signer.faults.push(fault);
        w.exchange.hideHistory = next() < 0.3;
        const amount = toMicro(1 + Math.floor(next() * 5));
        const q = queueEntry(w, dest, 5);
        await w.jobs.sender.send({ kind: 'refund', refId: q, destination: dest, amountMicro: amount });
        w.clock.advance(1_000);
        await w.jobs.sender.resolveOpen();
        w.exchange.hideHistory = false;
        await w.jobs.sender.resolveOpen();
        w.clock.advance(1_000);
      }
      expect(w.db.all(`SELECT * FROM sends WHERE status IN ('intent', 'submitted', 'unknown')`)).toHaveLength(0);
      everyNonceAcceptedAtMostOnce(w);
      expectConserved(w);

      // Every confirmed send landed exactly once and every rejected one never did.
      const accepted = new Set(w.exchange.sendAttempts.filter((a) => a.accepted).map((a) => a.nonce));
      for (const s of w.db.all<SendRow>('SELECT * FROM sends')) {
        expect(accepted.has(s.nonce), `send ${s.id} ${s.status}`).toBe(s.status === 'confirmed');
      }
      const out = w.db.get<{ s: number }>("SELECT COALESCE(SUM(amount), 0) AS s FROM sends WHERE status = 'confirmed'")?.s ?? 0;
      expect(cashMicro(w, HOLDER) + cashMicro(w, OTHER)).toBe(out);
      expect(poolsTotal(w.db)).toBe(toMicro(1000) - out);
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

      world.clock.advance(25 * 60 * MINUTE);
      expect(world.jobs.sender.limitsRemainingMicro(OTHER)).toBe(toMicro(100));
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
      expect(w.signer.requests).toHaveLength(0);
    });

    it('re-reads the token balance on chain right before sending', async () => {
      // The index still says gold, but the tokens have just left.
      w.chain.setBalance(HOLDER, 0n);
      expect(await tryRescue(w, 20)).toMatchObject({ status: 'refused', code: 'NOT_HOLDER' });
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
      w.signer.faults.push('reject');
      expect((await w.jobs.sender.send({ kind: 'refund', refId: q, destination: HOLDER, amountMicro: toMicro(60) })).status).toBe('rejected');
      expect((await w.jobs.sender.send({ kind: 'refund', refId: q, destination: HOLDER, amountMicro: toMicro(60) })).status).toBe('confirmed');
      expect(await w.jobs.sender.send({ kind: 'refund', refId: q, destination: HOLDER, amountMicro: toMicro(1) })).toMatchObject({ status: 'refused', code: 'DAILY_CAP' });
      // Tomorrow there is a new allowance, measured on what is left.
      w.clock.advance(24 * 60 * MINUTE);
      expect((await tryRescue(w, 112)).status).toBe('confirmed');
      expectConserved(w);
    });

    it('refuses when the local clock is far from the exchange clock', async () => {
      w.exchange.setSkew(31_000);
      expect(await tryRescue(w, 20)).toMatchObject({ status: 'refused', code: 'STALE_DATA' });
      w.exchange.setSkew(-2_000);
      expect((await tryRescue(w, 20)).status).toBe('confirmed');
    });

    it('refuses a decision whose data has gone stale by the time it would be sent', async () => {
      const r = pendingRescue(w, HOLDER, 20);
      const res = await w.jobs.sender.send({ kind: 'rescue', refId: r, destination: HOLDER, amountMicro: toMicro(20), deadline: w.clock.now() - 1 });
      expect(res).toMatchObject({ status: 'refused', code: 'STALE_DATA' });
    });

    it('allows one transfer in flight per destination, and pauses if one stays unresolved', async () => {
      w.exchange.hideHistory = true;
      w.signer.faults.push('lost-after');
      expect((await tryRescue(w, 30)).status).toBe('unknown');
      expect(await tryRescue(w, 30)).toMatchObject({ status: 'refused', code: 'BUSY' });
      // Another wallet is not held up.
      expect((await tryRescue(w, 30, OTHER)).status).toBe('confirmed');

      // The database itself refuses a second open send to the same wallet.
      expect(() =>
        w.db.run(
          "INSERT INTO sends (kind, ref_id, destination, amount, nonce, status, ts_created) VALUES ('rescue', 1, ?, 1, 1, 'intent', 1)",
          HOLDER,
        ),
      ).toThrow(/UNIQUE/);

      w.clock.advance(11 * MINUTE);
      await w.jobs.sender.resolveOpen();
      expect(isPaused(w.db)).toBe(true);
      expect(w.db.kvGet('pause_reason')).toMatch(/unresolved/);
      expect(w.db.all("SELECT * FROM events WHERE type = 'pause'")).toHaveLength(1);
      expect(await tryRescue(w, 30, OTHER)).toMatchObject({ status: 'refused', code: 'PAUSED' });

      // Once the ledger shows the transfer, it is confirmed and the pause lifts on its own.
      w.exchange.hideHistory = false;
      await w.jobs.sender.resolveOpen();
      await w.jobs.sender.resolveOpen();
      expect(isPaused(w.db)).toBe(false);
      expect(w.db.all("SELECT * FROM events WHERE type = 'resume'")).toHaveLength(1);
      everyNonceAcceptedAtMostOnce(w);
      expectConserved(w);
    });

    it('the owner can settle a transfer the keeper could not', async () => {
      w.exchange.hideHistory = true;
      w.signer.faults.push('lost-before');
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
