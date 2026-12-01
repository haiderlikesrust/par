import { tierThreshold } from '@parry/shared';
import { beforeEach, describe, expect, it } from 'vitest';
import { KV, getSupply, loadCheckpoints, walletCoverage } from '../src/core/coverage';
import { isPaused, pauseInfo, type CheckpointRow, type HolderRow } from '../src/db';
import { Indexer, IndexerInconsistency } from '../src/jobs/indexer';
import { DAY, HOUR, ZERO_ADDRESS } from '../src/util';
import { CAPPED_RULES, T0, addr, makeWorld, tokens, type World, type WorldOptions } from './helpers';

const TOKEN = addr(0x7000);
const POOL = addr(0x7001);
const A = addr(0x7002);
const B = addr(0x7003);

const world = (opts: WorldOptions = {}): World =>
  makeWorld({ ...opts, cfg: { tokenAddress: TOKEN, indexFromBlock: 1, indexLagBlocks: 0, excludeAddresses: [ZERO_ADDRESS, POOL, TOKEN], ...opts.cfg } });

describe('holder indexer', () => {
  let w: World;
  const holder = (address: string): HolderRow | undefined => w.db.get<HolderRow>('SELECT * FROM holders WHERE address = ?', address);
  const checkpoints = (address: string): CheckpointRow[] =>
    w.db.all<CheckpointRow>('SELECT * FROM balance_checkpoints WHERE address = ? ORDER BY block, log_index', address);

  // One billion tokens: 999.4M in the pool, 600k (Bronze is 500k) bought by A.
  const t1 = T0 - 10 * DAY;
  const t2 = t1 + HOUR;
  const t3 = t1 + 2 * HOUR;
  function script(world: World): void {
    world.chain.mineAt(t1);
    world.chain.mint(POOL, tokens(999_400_000));
    world.chain.mint(A, tokens(600_000));
    world.chain.mineAt(t2);
    world.chain.transfer(A, B, tokens(200_000)); // A dips to 400k: below Bronze
    world.chain.mineAt(t3);
    world.chain.transfer(B, A, tokens(200_000)); // and back to 600k
  }

  beforeEach(() => {
    w = world();
    script(w);
  });

  it('writes a checkpoint for both sides of every transfer, stamped with the block time', async () => {
    const res = await w.jobs.indexer.runOnce();
    expect(res).toMatchObject({ cursor: 3, head: 3, logs: 4, supplyOk: true });
    expect(checkpoints(A).map((c) => [c.block, c.ts, c.balance])).toEqual([
      [1, t1, tokens(600_000).toString()],
      [2, t2, tokens(400_000).toString()],
      [3, t3, tokens(600_000).toString()],
    ]);
    expect(checkpoints(B).map((c) => [c.block, c.ts, c.balance])).toEqual([
      [2, t2, tokens(200_000).toString()],
      [3, t3, '0'],
    ]);
    expect(holder(A)).toMatchObject({ balance: tokens(600_000).toString(), updated_block: 3 });
    expect(holder(B)).toBeUndefined(); // an empty wallet is not a holder
    expect(holder(POOL)?.balance).toBe(tokens(999_400_000).toString());
    // The mint side is the zero address: no checkpoint, no holder row.
    expect(checkpoints(ZERO_ADDRESS)).toHaveLength(0);
    expect(w.db.kvNum('indexer_block')).toBe(3);
  });

  it('takes block times from the logs when the node supplies them, and reads blocks only when it does not', async () => {
    await w.jobs.indexer.runOnce();
    expect([...w.chain.timestampReads].sort()).toEqual([1, 2, 3]);

    const stamped = world();
    script(stamped);
    stamped.chain.logTimestamps = true;
    await stamped.jobs.indexer.runOnce();
    expect(stamped.chain.timestampReads).toEqual([]);
    expect(stamped.db.all('SELECT * FROM balance_checkpoints ORDER BY address, block, log_index')).toEqual(
      w.db.all('SELECT * FROM balance_checkpoints ORDER BY address, block, log_index'),
    );
  });

  it('a dip below the tier resets the holding clock', async () => {
    await w.jobs.indexer.runOnce();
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
    script(h);
    await h.jobs.indexer.runOnce();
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

  it('is idempotent and resumes from its cursor after a restart', async () => {
    await w.jobs.indexer.runOnce();
    const snapshot = () => ({
      holders: w.db.all('SELECT * FROM holders ORDER BY address'),
      checkpoints: w.db.all('SELECT * FROM balance_checkpoints ORDER BY address, block, log_index'),
    });
    const before = snapshot();
    expect((await w.jobs.indexer.runOnce())?.logs).toBe(0);
    expect(snapshot()).toEqual(before);

    w.chain.mine();
    w.chain.transfer(A, B, tokens(50_000));
    const fresh = new Indexer(w.ctx);
    const res = await fresh.runOnce();
    expect(res).toMatchObject({ cursor: 4, logs: 1, supplyOk: true });
    expect(holder(A)?.balance).toBe(tokens(550_000).toString());
    expect(holder(B)?.balance).toBe(tokens(50_000).toString());
    // Only the new block was asked for.
    expect(w.chain.rangeQueries.at(-1)).toEqual([4, 4]);

    // Replaying a range that was already applied rewrites the same rows.
    w.db.kvSet('indexer_block', 3);
    w.db.run('UPDATE holders SET balance = ? WHERE address = ?', tokens(600_000).toString(), A);
    w.db.run('DELETE FROM holders WHERE address = ?', B);
    await new Indexer(w.ctx).runOnce();
    expect(snapshot().checkpoints).toHaveLength(before.checkpoints.length + 2);
    expect(holder(A)?.balance).toBe(tokens(550_000).toString());
  });

  it('stays a few blocks behind the head', async () => {
    const lag = world({ cfg: { indexLagBlocks: 3 } });
    script(lag);
    expect(await lag.jobs.indexer.runOnce()).toMatchObject({ cursor: 0, head: 0, logs: 0 });
    lag.chain.mine(2);
    expect(await lag.jobs.indexer.runOnce()).toMatchObject({ cursor: 2, head: 2, logs: 3 });
    lag.chain.mine(1);
    expect(await lag.jobs.indexer.runOnce()).toMatchObject({ cursor: 3, head: 3, logs: 1, supplyOk: true });
  });

  it('halves the range when the node says the answer is too large', async () => {
    for (let i = 0; i < 40; i++) {
      w.chain.mine();
      w.chain.transfer(A, B, tokens(1_000));
    }
    w.chain.maxLogs = 6;
    const res = await w.jobs.indexer.runOnce();
    expect(res).toMatchObject({ cursor: 43, logs: 44, supplyOk: true });
    expect(holder(A)?.balance).toBe(tokens(560_000).toString());
    expect(holder(B)?.balance).toBe(tokens(40_000).toString());
    const spans = w.chain.rangeQueries.map(([from, to]) => to - from + 1);
    expect(spans[0]).toBe(43);
    expect(Math.min(...spans)).toBeLessThanOrEqual(6);
    // Every block was covered exactly once by a successful query.
    expect(checkpoints(B)).toHaveLength(42);
  });

  it('respects the block-range limit of the node', async () => {
    w.chain.mine(500);
    w.chain.maxRange = 64;
    const res = await w.jobs.indexer.runOnce();
    expect(res).toMatchObject({ cursor: 503, supplyOk: true });
    expect(w.chain.rangeQueries.filter(([from, to]) => to - from + 1 <= 64).length).toBeGreaterThan(5);
    expect(holder(A)?.balance).toBe(tokens(600_000).toString());
  });

  it('goes straight to the limit a node reports, and does not probe past it again', async () => {
    w.chain.mine(500);
    w.chain.maxRange = 64;
    w.chain.reportMaxRange = true; // "query exceeds max block range 64"
    const res = await w.jobs.indexer.runOnce();
    expect(res).toMatchObject({ cursor: 503, supplyOk: true });
    const spans = w.chain.rangeQueries.map(([from, to]) => to - from + 1);
    expect(spans[0]).toBe(503);
    expect(spans.slice(1).every((s) => s <= 64)).toBe(true);
    expect(spans.filter((s) => s > 64)).toHaveLength(1);
    // 503 blocks in spans of 64: eight queries after the one refusal.
    expect(spans).toHaveLength(9);
  });

  it('tracks burns, and the supply the tiers are measured against falls with them', async () => {
    w.chain.mine();
    w.chain.burn(POOL, tokens(200_000_000));
    const res = await w.jobs.indexer.runOnce();
    expect(res?.supplyOk).toBe(true);
    expect(getSupply(w.db)).toBe(tokens(800_000_000));
    expect(holder(POOL)?.balance).toBe(tokens(799_400_000).toString());
    // Bronze is now 400k, so even A at its low point would have qualified.
    const bronze = w.ctx.rules.tiers[0];
    if (!bronze) throw new Error('setup');
    expect(tierThreshold(bronze, tokens(800_000_000))).toBe(tokens(400_000));
  });

  it('pauses sending when balances do not add up to total supply, and resumes when they do', async () => {
    await w.jobs.indexer.runOnce();
    expect(isPaused(w.db)).toBe(false);

    w.chain.supplyOverride = tokens(1_000_000_001);
    w.chain.mine();
    w.chain.transfer(A, B, tokens(1));
    const first = await w.jobs.indexer.runOnce();
    expect(first?.supplyOk).toBe(false);
    expect(isPaused(w.db)).toBe(false); // one failed check is not enough
    // The last supply that did add up is kept.
    expect(getSupply(w.db)).toBe(tokens(1_000_000_000));

    const second = await w.jobs.indexer.runOnce();
    expect(second?.supplyOk).toBe(false);
    expect(pauseInfo(w.db)).toMatchObject({ paused: true, source: 'indexer-supply' });
    expect(pauseInfo(w.db).reason).toMatch(/totalSupply/);
    expect(w.db.all("SELECT * FROM events WHERE type = 'pause'")).toHaveLength(1);

    w.chain.supplyOverride = null;
    expect((await w.jobs.indexer.runOnce())?.supplyOk).toBe(true);
    expect(isPaused(w.db)).toBe(false);
    expect(w.db.all("SELECT * FROM events WHERE type = 'resume'")).toHaveLength(1);
  });

  it('refuses to invent balances when it was started after the first transfer', async () => {
    const late = world({ cfg: { indexFromBlock: 2 } });
    script(late);
    await expect(late.jobs.indexer.runOnce()).rejects.toBeInstanceOf(IndexerInconsistency);
    expect(isPaused(late.db)).toBe(true);
    expect(late.db.all('SELECT * FROM holders')).toHaveLength(0);
    expect(late.db.kvNum('indexer_block')).toBeNull();
  });

  it('does nothing without a token, and waits for a start block', async () => {
    const none = makeWorld();
    expect(await none.jobs.indexer.runOnce()).toBeNull();
    const noStart = world({ cfg: { indexFromBlock: null } });
    script(noStart);
    expect(await noStart.jobs.indexer.runOnce()).toBeNull();
    // The launch block from the token card will do.
    noStart.db.kvSetJson(KV.tokenCard, { launchBlock: 1 });
    expect(await noStart.jobs.indexer.runOnce()).toMatchObject({ cursor: 3, logs: 4 });
  });

  it('compares its largest holders with the launchpad list', async () => {
    w.tokenFeed.holders = [
      { address: POOL, balance: tokens(999_400_000) },
      { address: A, balance: tokens(600_000) },
      { address: B, balance: tokens(123) },
    ];
    await w.jobs.indexer.runOnce();
    expect(w.db.kvJson<{ compared: number; mismatched: number }>('holders_check')).toMatchObject({ compared: 3, mismatched: 1 });
    // A feed that is down never stops the indexer.
    w.tokenFeed.fail = true;
    w.clock.advance(HOUR);
    w.chain.mine();
    expect((await w.jobs.indexer.runOnce())?.supplyOk).toBe(true);
  });

  it('pools, hooks and burn addresses hold tokens but are never covered or watched', async () => {
    await w.jobs.indexer.runOnce();
    const pool = walletCoverage({ db: w.db, cfg: w.cfg }, POOL, w.clock.now());
    expect(pool.excluded).toBe(true);
    expect(pool.coverage.tier).toBeNull();
    // A launchpad contract learned from the token card is excluded the same way.
    w.db.kvSetJson(KV.excludeDynamic, [A]);
    expect(walletCoverage({ db: w.db, cfg: w.cfg }, A, w.clock.now()).coverage.tier).toBeNull();
    w.db.kvSetJson(KV.excludeDynamic, []);
    const stats = w.jobs.monitor.syncWallets();
    expect(stats.tierHolders).toEqual({ bronze: 1, silver: 0, gold: 0 });
    expect(w.db.all<{ address: string }>('SELECT address FROM wallets').map((r) => r.address)).toEqual([A]);
  });
});
