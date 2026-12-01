import { DemoTicker } from '../src/demo/ticker';
import { hydrateDemo, seedDemo, type DemoFakes } from '../src/demo/world';
import type { WalletRow } from '../src/db';
import { prng } from '../src/util';
import { makeWorld, type World, type WorldOptions } from './helpers';

export interface DemoWorld extends World {
  fakes: DemoFakes;
  ticker: DemoTicker;
}

/**
 * The demo world on a fake clock: seeded, hydrated, wallets synced and
 * polled once, exactly as the keeper leaves it a few seconds after boot.
 */
export async function makeDemoWorld(opts: WorldOptions = {}): Promise<DemoWorld> {
  const w = makeWorld(opts);
  const fakes: DemoFakes = { exchange: w.exchange, chain: w.chain, tokenFeed: w.tokenFeed, signer: w.signer };
  seedDemo(w.ctx);
  hydrateDemo(w.ctx, fakes);
  await w.jobs.treasury.runOnce();
  w.jobs.monitor.syncWallets();
  await pollAll(w);
  w.jobs.monitor.syncWallets();
  const ticker = new DemoTicker(w.ctx, fakes, { monitor: w.jobs.monitor, treasury: w.jobs.treasury, refunds: w.jobs.refunds }, prng(42));
  return { ...w, fakes, ticker };
}

/** Polls every watched wallet once. */
export async function pollAll(w: World): Promise<void> {
  w.exchange.publishMids();
  for (const row of w.db.all<WalletRow>("SELECT * FROM wallets WHERE class != 'C0' ORDER BY address")) {
    await w.jobs.monitor.pollWallet(row.address);
  }
}
