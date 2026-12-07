import { tierThreshold } from '@app/shared';
import { beforeEach, describe, expect, it } from 'vitest';
import { FakeHolders } from '../src/adapters/fake/holders';
import { KV, getDecimals, getSupply, loadCheckpoints, walletCoverage } from '../src/core/coverage';
import { isPaused, pauseInfo, type CheckpointRow, type HolderRow } from '../src/db';
import { INDEXER_KV, Indexer, type IndexerResult } from '../src/jobs/indexer';
import type { HolderSource } from '../src/ports';
import { DAY, HOUR, INCINERATOR, MINUTE } from '../src/util';
import { CAPPED_RULES, PRICE, T0, addr, makeWorld, tokens, type World, type WorldOptions } from './helpers';

const POOL = addr(0x7001);
const A = addr(0x7002);
const B = addr(0x7003);
const C = addr(0x7004);
/** A person's wallet the owner has excluded by configuration (the team's, say). */
const TEAM = addr(0x7005);

const world = (opts: WorldOptions = {}): World => makeWorld({ ...opts, cfg: { excludeAddresses: [TEAM], ...opts.cfg } });

describe('holder index', () => {
  let w: World;
  let scans: IndexerResult[];
  const holder = (address: string, of: World = w): HolderRow | undefined => of.db.get<HolderRow>('SELECT * FROM holders WHERE address = ?', address);
  const checkpoints = (address: string, of: World = w): CheckpointRow[] =>
    of.db.all<CheckpointRow>('SELECT * FROM balance_checkpoints WHERE address = ? ORDER BY slot', address);
  const snapshot = (of: World = w) => ({
    holders: of.db.all('SELECT * FROM holders ORDER BY address'),
    checkpoints: of.db.all('SELECT * FROM balance_checkpoints ORDER BY address, slot'),
    slot: of.db.kvNum(INDEXER_KV.slot),
  });
  const scan = async (of: World = w): Promise<IndexerResult> => {
    const res = await of.jobs.indexer.runOnce();
    if (!res) throw new Error('no holder source');
    return res;
  };

  // One billion tokens: 999.4M in the pool, 600k (Bronze is 500k) bought by A.
  const t1 = T0 - 10 * DAY;
  const t2 = t1 + HOUR;
  const t3 = t1 + 2 * HOUR;
  /** Three scans, each after something changed. Leaves the clock at T0. */
  async function story(of: World): Promise<IndexerResult[]> {
    const out: IndexerResult[] = [];
    of.clock.set(t1);
    of.holders.set(POOL, tokens(999_400_000), { programOwned: true });
    of.holders.set(A, tokens(600_000));
    out.push(await scan(of));
    of.clock.set(t2);
    of.holders.transfer(A, B, tokens(200_000)); // A dips to 400k: below Bronze
    out.push(await scan(of));
    of.clock.set(t3);
    of.holders.transfer(B, A, tokens(200_000)); // and back to 600k
    out.push(await scan(of));
    of.clock.set(T0);
    return out;
  }

  beforeEach(async () => {
    w = world();
    scans = await story(w);
  });

  it('writes one checkpoint for every balance that changed, stamped with the slot and time of the scan', async () => {
    expect(scans).toMatchObject([
      { applied: true, changed: 1, holders: 1, supplyOk: true },
      { applied: true, changed: 2, holders: 2, supplyOk: true },
      { applied: true, changed: 2, holders: 1, supplyOk: true },
    ]);
    const [s1, s2, s3] = scans.map((s) => s.slot);
    expect(s1).toBeLessThan(s2 ?? 0);
    expect(s2).toBeLessThan(s3 ?? 0);
    expect(checkpoints(A).map((c) => [c.slot, c.ts, c.balance])).toEqual([
      [s1, t1, tokens(600_000).toString()],
      [s2, t2, tokens(400_000).toString()],
      [s3, t3, tokens(600_000).toString()],
    ]);
    expect(checkpoints(B).map((c) => [c.slot, c.ts, c.balance])).toEqual([
      [s2, t2, tokens(200_000).toString()],
      [s3, t3, '0'],
    ]);
    expect(holder(A)).toMatchObject({ balance: tokens(600_000).toString(), updated_slot: s3 });
    expect(holder(B)).toBeUndefined(); // an empty wallet is not a holder
    // The pool's tokens belong to a program: no checkpoint, no holder row.
    expect(checkpoints(POOL)).toHaveLength(0);
    expect(holder(POOL)).toBeUndefined();
    expect(w.db.kvNum(INDEXER_KV.slot)).toBe(s3);
    expect(w.db.kvNum(INDEXER_KV.time)).toBe(t3);
  });

  it('a scan older than the index is ignored: the history never runs backwards', async () => {
    const before = snapshot();
    // A node that lags behind answers, from before A bought back.
    w.holders.transfer(A, B, tokens(200_000));
    w.holders.slot = (scans[1]?.slot ?? 0) - 1;
    w.clock.advance(MINUTE);
    const stale = await scan();
    expect(stale).toMatchObject({ slot: scans[1]?.slot, applied: false, changed: 0, holders: 1, supplyOk: null });
    expect(snapshot()).toEqual(before);
    expect(walletCoverage({ db: w.db, cfg: w.cfg }, A, w.clock.now()).coverage.heldSince).toBe(t3);

    // A node that is up to date is believed again.
    w.holders.slot = (scans[2]?.slot ?? 0) + 10;
    expect(await scan()).toMatchObject({ applied: true, changed: 2, holders: 2, supplyOk: true });
    expect(holder(A)?.balance).toBe(tokens(400_000).toString());
  });

  it('a dip below the tier resets the holding clock', async () => {
    const supply = getSupply(w.db);
    expect(supply).toBe(tokens(1_000_000_000));
    const bronze = w.ctx.rules.tiers[0];
    if (!bronze || supply === null) throw new Error('setup');
    expect(tierThreshold(bronze, supply)).toBe(tokens(500_000));

    const cov = walletCoverage({ db: w.db, cfg: w.cfg }, A, w.clock.now());
    expect(cov.coverage.tier?.id).toBe('bronze');
    // Held since the buy-back, not since the first purchase.
    expect(cov.coverage.heldSince).toBe(t3);
    // While it was below the threshold it had no tier at all.
    expect(walletCoverage({ db: w.db, cfg: w.cfg }, A, t2 + 60_000).coverage).toMatchObject({ tier: null, reason: 'NOT_HOLDER' });
    expect(walletCoverage({ db: w.db, cfg: w.cfg }, A, t1 + 60_000).coverage).toMatchObject({ heldSince: t1 });
    expect(loadCheckpoints(w.db, A, t2).map((c) => c.balance)).toEqual([tokens(600_000), tokens(400_000)]);
  });

  it('with a hold time and a ramp configured, both run from the reset clock', async () => {
    const rules = { ...CAPPED_RULES, minHoldHours: 24, rampDays: 7 };
    const h = world({ rules });
    await story(h);
    const at = (ts: number) => walletCoverage({ db: h.db, cfg: h.cfg }, A, ts).coverage;

    // Two hours after buying back: still inside the hold, which ends 24h after the reset.
    expect(at(t3 + 2 * HOUR)).toMatchObject({ tier: null, reason: 'HOLD_TOO_SHORT', startsAt: t3 + 24 * HOUR });
    expect(at(t3 + 2 * HOUR).balanceTier?.id).toBe('bronze');
    // 25 hours in: covered, with 25/168 of the $100 budget.
    const early = at(t3 + 25 * HOUR);
    expect(early.tier?.id).toBe('bronze');
    expect(early.ramp).toBeCloseTo(25 / 168, 9);
    expect(early.budgetUsd).toBeCloseTo((100 * 25) / 168, 6);
    expect(at(t3 + 8 * DAY).budgetUsd).toBe(100);
    // 25 hours after the first purchase the hold would be over, had the dip not reset the clock.
    expect(at(t1 + 25 * HOUR).reason).toBe('HOLD_TOO_SHORT');
  });

  it('a holder is held from the scan that first saw them, never from earlier', async () => {
    // C bought right after a scan. The next scan is fifty minutes later: the index cannot know
    // when in between the tokens arrived, and does not guess in the holder's favour.
    const fresh = world();
    fresh.clock.set(t1);
    fresh.holders.set(POOL, tokens(1_000_000_000), { programOwned: true });
    await scan(fresh);
    fresh.holders.transfer(POOL, C, tokens(600_000));
    fresh.clock.set(t1 + 50 * MINUTE);
    const seen = await scan(fresh);
    const env = { db: fresh.db, cfg: fresh.cfg };
    expect(checkpoints(C, fresh).map((c) => [c.slot, c.ts, c.balance])).toEqual([[seen.slot, t1 + 50 * MINUTE, tokens(600_000).toString()]]);
    expect(walletCoverage(env, C, T0).coverage).toMatchObject({ heldSince: t1 + 50 * MINUTE });
    expect(walletCoverage(env, C, T0).coverage.tier?.id).toBe('bronze');
    expect(walletCoverage(env, C, t1 + 49 * MINUTE).coverage).toMatchObject({ tier: null, reason: 'NOT_HOLDER' });

    // The same holds for the very first scan: everybody in it is held from that scan.
    expect(walletCoverage({ db: w.db, cfg: w.cfg }, A, t1 + 1).coverage.heldSince).toBe(t1);
    // And many transfers between two scans are one change: only where the balance ended up is written.
    for (let i = 0; i < 40; i++) fresh.holders.transfer(C, B, tokens(1_000));
    fresh.clock.advance(MINUTE);
    expect(await scan(fresh)).toMatchObject({ changed: 2, holders: 2 });
    expect(checkpoints(B, fresh)).toHaveLength(1);
    expect(holder(B, fresh)?.balance).toBe(tokens(40_000).toString());
    expect(holder(C, fresh)?.balance).toBe(tokens(560_000).toString());
  });

  it('writes nothing for a scan that changed nothing, and carries on from the database after a restart', async () => {
    const before = snapshot();
    w.clock.advance(MINUTE);
    const again = await scan();
    expect(again).toMatchObject({ applied: true, changed: 0, holders: 1, supplyOk: true });
    expect(snapshot()).toEqual({ ...before, slot: again.slot });

    // A restart: a new indexer compares the next scan with what the database holds.
    w.clock.advance(HOUR);
    w.holders.transfer(A, B, tokens(50_000));
    const res = await new Indexer(w.ctx).runOnce();
    expect(res).toMatchObject({ applied: true, changed: 2, holders: 2, supplyOk: true });
    expect(holder(A)?.balance).toBe(tokens(550_000).toString());
    expect(holder(B)?.balance).toBe(tokens(50_000).toString());
    const after = snapshot();
    expect(after.checkpoints).toHaveLength(before.checkpoints.length + 2);

    // The same scan read again, over a holder list that lost its last update: the same rows are rewritten.
    w.db.run('UPDATE holders SET balance = ? WHERE address = ?', tokens(600_000).toString(), A);
    w.db.run('DELETE FROM holders WHERE address = ?', B);
    w.holders.slot = (res?.slot ?? 0) - 1;
    const replay = await new Indexer(w.ctx).runOnce();
    expect(replay).toMatchObject({ slot: res?.slot, applied: true, changed: 2 });
    expect(snapshot()).toEqual(after);
  });

  it('a scan that fails changes nothing, and the next one carries on', async () => {
    const before = snapshot();
    w.holders.transfer(A, B, tokens(100_000));
    w.clock.advance(MINUTE);

    // The token accounts cannot be read.
    w.holders.failNext('scan', new Error('429 too many requests'));
    await expect(w.jobs.indexer.runOnce()).rejects.toThrow('429');
    expect(snapshot()).toEqual(before);
    // The accounts were read and the supply cannot be: without that check not a row is believed.
    w.holders.failNext('supply', new Error('503'));
    await expect(w.jobs.indexer.runOnce()).rejects.toThrow('503');
    expect(snapshot()).toEqual(before);
    expect(isPaused(w.db)).toBe(false);

    expect(await scan()).toMatchObject({ applied: true, changed: 2, supplyOk: true });
    expect(holder(A)?.balance).toBe(tokens(500_000).toString());
    expect(holder(B)?.balance).toBe(tokens(100_000).toString());
  });

  it('a holder that turns out to be a program, or that the owner excludes, is dropped from the index', async () => {
    // B's "wallet" is a vault: its tokens are nobody's.
    w.holders.transfer(A, B, tokens(50_000));
    w.holders.setProgramOwned(B);
    // The team's wallet and the incinerator hold tokens too, and are people's accounts as far as the chain says.
    w.holders.transfer(POOL, TEAM, tokens(5_000_000));
    w.holders.transfer(POOL, INCINERATOR, tokens(1_000_000));
    w.clock.advance(MINUTE);
    const res = await scan();
    expect(res).toMatchObject({ applied: true, holders: 1, supplyOk: true });
    for (const nobody of [B, TEAM, INCINERATOR, POOL]) {
      expect(holder(nobody), nobody).toBeUndefined();
      expect(walletCoverage({ db: w.db, cfg: w.cfg }, nobody, w.clock.now()), nobody).toMatchObject({ excluded: true, coverage: { tier: null } });
    }
    expect(checkpoints(TEAM)).toHaveLength(0);
    expect(checkpoints(INCINERATOR)).toHaveLength(0);
    expect(w.db.kvJson<string[]>(KV.excludePrograms)).toEqual([B, POOL].sort());

    // A wallet that was a holder and is then found to be a program stops being one, at that scan.
    w.holders.setProgramOwned(A);
    w.clock.advance(MINUTE);
    const gone = await scan();
    expect(gone).toMatchObject({ holders: 0, changed: 1 });
    expect(holder(A)).toBeUndefined();
    expect(checkpoints(A).at(-1)).toMatchObject({ slot: gone.slot, balance: '0' });
    expect(walletCoverage({ db: w.db, cfg: w.cfg }, A, w.clock.now()).coverage.tier).toBeNull();
  });

  it('adds up the token accounts of one owner', async () => {
    // A keeps the bag in two token accounts. The scan lists both; the holder is one.
    const fresh = world();
    fresh.holders.set(POOL, tokens(999_400_000), { programOwned: true });
    fresh.holders.set(A, tokens(600_000));
    const twoAccounts: HolderSource = {
      decimals: fresh.holders.decimals,
      scan: async () => {
        const s = await fresh.holders.scan();
        const rows = s.rows.flatMap((r) => (r.owner === A ? [{ ...r, balance: r.balance - tokens(250_000) }, { ...r, balance: tokens(250_000) }] : [r]));
        return { ...s, rows };
      },
      supply: () => fresh.holders.supply(),
      balanceOf: (owner) => fresh.holders.balanceOf(owner),
    };
    const res = await new Indexer({ ...fresh.ctx, holders: twoAccounts }).runOnce();
    expect(res).toMatchObject({ applied: true, changed: 1, holders: 1, supplyOk: true });
    expect(holder(A, fresh)?.balance).toBe(tokens(600_000).toString());
    expect(checkpoints(A, fresh)).toHaveLength(1);
    // Neither half alone would have been a Bronze bag.
    expect(walletCoverage({ db: fresh.db, cfg: fresh.cfg }, A, fresh.clock.now()).coverage.tier?.id).toBe('bronze');
  });

  it('tracks burns, and the supply the tiers are measured against falls with them', async () => {
    w.holders.burn(POOL, tokens(200_000_000));
    w.holders.transfer(A, B, tokens(200_000)); // A is back at its low point, 400k
    w.clock.advance(MINUTE);
    const res = await scan();
    expect(res.supplyOk).toBe(true);
    expect(getSupply(w.db)).toBe(tokens(800_000_000));
    // Bronze is now 400k, so A at its low point qualifies.
    const bronze = w.ctx.rules.tiers[0];
    if (!bronze) throw new Error('setup');
    expect(tierThreshold(bronze, tokens(800_000_000))).toBe(tokens(400_000));
    expect(walletCoverage({ db: w.db, cfg: w.cfg }, A, w.clock.now()).coverage.tier?.id).toBe('bronze');
  });

  it('pauses sending when the token accounts do not add up to the supply, and resumes when they do', async () => {
    expect(isPaused(w.db)).toBe(false);
    const before = snapshot();

    // The mint says one token more than the accounts add up to.
    w.holders.supplyDrift = tokens(1);
    w.holders.transfer(A, B, tokens(1));
    w.clock.advance(MINUTE);
    const first = await scan();
    expect(first).toMatchObject({ applied: false, changed: 0, supplyOk: false });
    expect(isPaused(w.db)).toBe(false); // one failed check is not enough
    // The last supply that did add up is kept, and so is the last list of holders.
    expect(getSupply(w.db)).toBe(tokens(1_000_000_000));
    expect(snapshot()).toEqual(before);

    const second = await scan();
    expect(second.supplyOk).toBe(false);
    expect(pauseInfo(w.db)).toMatchObject({ paused: true, source: 'indexer-supply' });
    expect(pauseInfo(w.db).reason).toMatch(/add up to 1000000000000000 but the mint's supply is 1000000001000000/);
    expect(w.db.all("SELECT * FROM events WHERE type = 'pause'")).toHaveLength(1);

    w.holders.supplyDrift = 0n;
    expect(await scan()).toMatchObject({ applied: true, changed: 2, supplyOk: true });
    expect(isPaused(w.db)).toBe(false);
    expect(w.db.all("SELECT * FROM events WHERE type = 'resume'")).toHaveLength(1);
    expect(holder(B)?.balance).toBe(tokens(1).toString());
  });

  it("a scan that was cut short is never applied: nobody's holding clock moves, and nothing is invented", async () => {
    // The node hands back only part of the list. Believed, it would read as every missing holder
    // having sold everything, and each of them would start holding again from the next good scan.
    const cut = (of: World): HolderSource => ({
      decimals: of.holders.decimals,
      scan: async () => {
        const s = await of.holders.scan();
        return { ...s, rows: s.rows.filter((r) => r.owner !== A) };
      },
      supply: () => of.holders.supply(),
      balanceOf: (owner) => of.holders.balanceOf(owner),
    });
    const before = snapshot();
    const short = new Indexer({ ...w.ctx, holders: cut(w) });
    w.clock.advance(MINUTE);
    expect(await short.runOnce()).toMatchObject({ applied: false, changed: 0, holders: 1, supplyOk: false });
    expect(snapshot()).toEqual(before);
    expect(holder(A)?.balance).toBe(tokens(600_000).toString());
    expect(walletCoverage({ db: w.db, cfg: w.cfg }, A, w.clock.now()).coverage).toMatchObject({ heldSince: t3 });
    expect(await short.runOnce()).toMatchObject({ applied: false, supplyOk: false });
    expect(pauseInfo(w.db)).toMatchObject({ paused: true, source: 'indexer-supply' });
    expect(snapshot()).toEqual(before);

    // The same on a database that has never held a scan: it stays empty rather than half filled.
    const late = world();
    late.holders.set(POOL, tokens(999_400_000), { programOwned: true });
    late.holders.set(A, tokens(600_000));
    late.holders.set(B, tokens(600_000));
    const first = new Indexer({ ...late.ctx, holders: cut(late) });
    expect(await first.runOnce()).toMatchObject({ applied: false, holders: 0, supplyOk: false });
    expect(await first.runOnce()).toMatchObject({ applied: false, holders: 0, supplyOk: false });
    expect(isPaused(late.db)).toBe(true);
    expect(late.db.all('SELECT * FROM holders')).toHaveLength(0);
    expect(late.db.all('SELECT * FROM balance_checkpoints')).toHaveLength(0);
    expect(late.db.kvNum(INDEXER_KV.slot)).toBeNull();
  });

  it('does nothing without a token', async () => {
    const none = makeWorld({ noChain: true });
    expect(await none.jobs.indexer.runOnce()).toBeNull();
    expect(none.db.all('SELECT * FROM holders')).toHaveLength(0);
    expect(none.db.kvNum(INDEXER_KV.slot)).toBeNull();
  });

  it('a source that is down for a while never corrupts the index, and never stops it', async () => {
    const before = snapshot();
    for (let i = 0; i < 5; i++) {
      w.holders.failNext('scan');
      w.clock.advance(MINUTE);
      await expect(w.jobs.indexer.runOnce()).rejects.toThrow('rpc unavailable');
    }
    expect(snapshot()).toEqual(before);
    // A read that fails says nothing about the supply: it is not a strike towards a pause.
    expect(isPaused(w.db)).toBe(false);
    w.holders.transfer(A, B, tokens(1));
    w.clock.advance(HOUR);
    expect(await scan()).toMatchObject({ applied: true, changed: 2, supplyOk: true });
    expect(w.db.kvNum(INDEXER_KV.supplyCheckedAt)).toBe(w.clock.now());
  });

  it('pools, vaults and burn addresses hold tokens but are never covered or watched', async () => {
    w.holders.transfer(POOL, INCINERATOR, tokens(2_000_000));
    w.holders.transfer(POOL, TEAM, tokens(2_000_000));
    await scan();
    const pool = walletCoverage({ db: w.db, cfg: w.cfg }, POOL, w.clock.now());
    expect(pool.excluded).toBe(true);
    expect(pool.coverage.tier).toBeNull();
    // An owner the scan found to be a program (a pool's vault authority) is excluded the same way.
    const before = w.db.kvGet(KV.excludePrograms);
    w.db.kvSetJson(KV.excludePrograms, [A]);
    expect(walletCoverage({ db: w.db, cfg: w.cfg }, A, w.clock.now()).coverage.tier).toBeNull();
    if (before === null) w.db.kvDel(KV.excludePrograms);
    else w.db.kvSet(KV.excludePrograms, before);
    const stats = w.jobs.monitor.syncWallets();
    expect(stats.tierHolders).toEqual({ bronze: 1, silver: 0, gold: 0 });
    expect(w.db.all<{ address: string }>('SELECT address FROM wallets').map((r) => r.address)).toEqual([A]);
  });

  it("takes the token's decimals from the source, and values a bag with them", async () => {
    // The same story on a token with nine decimals: nothing may assume how many a token has.
    const nine = world();
    const source = new FakeHolders(nine.clock, 9);
    const whole = (n: number): bigint => BigInt(n) * 10n ** 9n;
    source.set(POOL, whole(999_400_000), { programOwned: true });
    source.set(A, whole(600_000));
    expect(getDecimals(nine.db)).toBe(6); // what the test world was seeded with
    const res = await new Indexer({ ...nine.ctx, holders: source }).runOnce();
    expect(res).toMatchObject({ applied: true, holders: 1, supplyOk: true });
    expect(getDecimals(nine.db)).toBe(9);
    expect(getSupply(nine.db)).toBe(whole(1_000_000_000));
    const cov = walletCoverage({ db: nine.db, cfg: nine.cfg }, A, nine.clock.now());
    expect(cov.coverage.tier?.id).toBe('bronze');
    // 600,000 whole tokens at the test price, however many decimals they are written with.
    expect(cov.bagUsd).toBeCloseTo(600_000 * PRICE, 9);
    expect(walletCoverage({ db: w.db, cfg: w.cfg }, A, w.clock.now()).bagUsd).toBeCloseTo(600_000 * PRICE, 9);
  });
});
