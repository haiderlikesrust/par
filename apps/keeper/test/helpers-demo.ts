import { DemoTicker } from '../src/demo/ticker';
import { hydrateDemo, seedDemo, type DemoFakes } from '../src/demo/world';
import { prng } from '../src/util';
import { makeWorld, type World, type WorldOptions } from './helpers';

export interface DemoWorld extends World {
  fakes: DemoFakes;
  ticker: DemoTicker;
}

/**
 * The demo world on a fake clock: seeded, hydrated, wallets synced, every
 * open position scanned and every covered account read once, as the keeper
 * leaves it about a minute after it starts.
 */
export async function makeDemoWorld(opts: WorldOptions = {}): Promise<DemoWorld> {
  const w = makeWorld(opts);
  // As in the running demo: only the traders the world was seeded with have an account at the venue.
  w.venue.autoOpen = false;
  const fakes: DemoFakes = { tokenFeed: w.tokenFeed, signer: w.signer, settlement: w.settlement, venue: w.venue, holders: w.holders };
  seedDemo(w.ctx);
  hydrateDemo(w.ctx, fakes);
  await w.jobs.treasury.runOnce();
  w.jobs.monitor.syncWallets();
  await pollAll(w);
  w.jobs.monitor.syncWallets();
  const ticker = new DemoTicker(
    w.ctx,
    fakes,
    { monitor: w.jobs.monitor, treasury: w.jobs.treasury, refunds: w.jobs.refunds, housekeeping: w.jobs.housekeeping },
    prng(42),
  );
  return { ...w, fakes, ticker };
}

/** One scan of every position on the terminal, then one read of every account cover applies to. */
export async function pollAll(w: World): Promise<void> {
  w.venue.publishMarks();
  await w.jobs.monitor.scan();
  for (const row of w.db.all<{ address: string }>('SELECT address FROM wallets WHERE watched = 1 ORDER BY address')) {
    await w.jobs.monitor.readAccount(row.address);
  }
}
