import { DEFAULT_CONFIG, needsRescue, toMicro, type CrossSnapshot, type ProtectionConfig, type TierDef } from '@parry/shared';
import { FakeChain } from '../src/adapters/fake/chain';
import { FakeClock } from '../src/adapters/fake/clock';
import { FakeExchange, type FakePosition } from '../src/adapters/fake/exchange';
import { FakeSigner } from '../src/adapters/fake/signer';
import { FakeTokenFeed } from '../src/adapters/fake/tokenfeed';
import { testConfig, type KeeperConfig } from '../src/config';
import type { Ctx } from '../src/core/context';
import { KV } from '../src/core/coverage';
import { MidsFeed } from '../src/core/mids';
import { openDb, poolsTotal, type Store } from '../src/db';
import type { Failpoints } from '../src/jobs/sender';
import { Sender } from '../src/jobs/sender';
import { silentLogger } from '../src/log';
import type { Signer } from '../src/ports';
import { buildJobs, type KeeperJobs } from '../src/runtime';

export const T0 = 1_800_000_000_000;
export const ONE = 10n ** 18n;
export const SUPPLY = 1_000_000_000n * ONE;
/** With this price a Bronze bag (0.05% of supply) is worth $5,000, Silver (0.25%) $25,000, Gold (2%) $200,000. */
export const PRICE = 0.01;
export const PAYOUT = '0x00000000000000000000000000000000000000aa';

export const addr = (n: number): string => `0x${n.toString(16).padStart(40, '0')}`;
export const tokens = (n: number): bigint => BigInt(n) * ONE;

const pinTiers = (rescues: (number | null)[], capsUsd: number[]): TierDef[] =>
  DEFAULT_CONFIG.tiers.map((t, i) => ({
    ...t,
    minSupplyPct: [0.05, 0.25, 2][i] ?? t.minSupplyPct,
    rescuesPerPosition: rescues[i] ?? null,
    weeklyCapUsd: capsUsd[i] ?? 0,
  }));

/**
 * The rules every test runs under unless it says otherwise. They are pinned
 * here, field by field, so that tuning the shipped defaults never changes
 * what a test means. Expected amounts are always computed from these with
 * the shared functions, never written out as constants.
 */
export const RULES: ProtectionConfig = {
  ...DEFAULT_CONFIG,
  tiers: pinTiers([2, 5, null], [0, 0, 0]),
  bagValueCapPct: 0,
  minHoldHours: 0,
  rampDays: 0,
  budgetWindowDays: 7,
  triggerBufferPct: 0.6,
  triggerRatio: 0.9,
  targetBufferPct: 3,
  targetRatio: 0.6,
  minTopUpUsd: 5,
  coveredCoins: ['BTC', 'ETH', 'SOL', 'HYPE', 'XRP', 'BNB', 'DOGE', 'SUI', 'AVAX', 'LINK'],
  minCoveredNotionalShare: 0.8,
  seasoningPolls: 2,
  seasoningMinutes: 5,
  outflowLookbackHours: 24,
  postRescueWatchHours: 72,
  suspensionDays: 30,
  protectionShare: 0.7,
  dailyPoolSpendCapPct: 20,
  maxRescuePoolPct: 5,
  minRescueSharePct: 50,
  minRefundPaymentUsd: 1,
  pausedExpiryDays: 30,
  refundIsolated: true,
};

/** Rules with the hold time and ramp switched on, for tests that are about them. */
export const HOLD_RULES: ProtectionConfig = { ...RULES, minHoldHours: 24, rampDays: 7 };

/**
 * Rules with dollar budgets and no rescue count, for tests that are about
 * budgets: $100 / $600 / $6,000 a week, and never more than 3% of the bag.
 * The "at least half the job" check is off here so a rescue trimmed by a
 * budget can be followed to the cent; that check has tests of its own.
 */
export const CAPPED_RULES: ProtectionConfig = {
  ...RULES,
  minRescueSharePct: 0,
  bagValueCapPct: 3,
  tiers: pinTiers([null, null, null], [100, 600, 6000]),
};

export interface World {
  clock: FakeClock;
  exchange: FakeExchange;
  chain: FakeChain;
  tokenFeed: FakeTokenFeed;
  signer: FakeSigner;
  cfg: KeeperConfig;
  db: Store;
  ctx: Ctx;
  jobs: KeeperJobs;
  /** Creates or removes the "kill file". */
  kill(on: boolean): void;
  /** A fresh sender on the same database, as after a restart. */
  restartSender(failpoints?: Failpoints): Sender;
}

export interface WorldOptions {
  rules?: Partial<ProtectionConfig>;
  cfg?: Partial<KeeperConfig>;
  /** Leave the chain port out, as when no token is configured. */
  noChain?: boolean;
  signer?: (exchange: FakeExchange) => Signer;
  dbPath?: string;
}

export function makeWorld(opts: WorldOptions = {}): World {
  const clock = new FakeClock(T0);
  const exchange = new FakeExchange(clock);
  const chain = new FakeChain(clock);
  const tokenFeed = new FakeTokenFeed();
  const rules: ProtectionConfig = { ...RULES, ...opts.rules };
  const cfg = testConfig({ payoutAddress: PAYOUT, rules, ...opts.cfg });
  const db = openDb(opts.dbPath ?? ':memory:', cfg.mode);
  const fakeSigner = new FakeSigner(exchange, PAYOUT);
  const signer = opts.signer ? opts.signer(exchange) : fakeSigner;
  const mids = new MidsFeed(exchange, clock, silentLogger);
  mids.start(false);
  let killed = false;
  const ctx: Ctx = {
    mode: cfg.mode,
    cfg,
    rules,
    db,
    clock,
    log: silentLogger,
    exchange,
    chain: opts.noChain ? null : chain,
    tokenFeed,
    signer,
    mids,
    isKilled: () => killed,
  };
  db.kvSet(KV.supply, SUPPLY.toString());
  db.kvSet(KV.avgPrice, PRICE);
  exchange.setMids({ BTC: 60_000, ETH: 2_000, SOL: 100, HYPE: 50, FARTCOIN: 1 });
  exchange.setAccount(PAYOUT, { mode: 'default', cash: 0, positions: [] });
  const jobs = buildJobs(ctx);
  return {
    clock,
    exchange,
    chain,
    tokenFeed,
    signer: fakeSigner,
    cfg,
    db,
    ctx,
    jobs,
    kill: (on) => {
      killed = on;
    },
    restartSender: (failpoints) => new Sender(ctx, failpoints),
  };
}

let blockCounter = 1_000;

/** Gives a wallet a bag, bought `heldMs` ago, in the index and on the fake chain. */
export function addHolder(w: World, address: string, wholeTokens: number, heldMs = 30 * 86_400_000): void {
  setBalance(w, address, wholeTokens, w.clock.now() - heldMs);
}

/** Writes a balance checkpoint at `ts` and makes it the wallet's current balance. */
export function setBalance(w: World, address: string, wholeTokens: number, ts = w.clock.now()): void {
  const block = ++blockCounter;
  const balance = tokens(wholeTokens);
  w.db.run(
    'INSERT INTO balance_checkpoints (address, block, log_index, ts, balance) VALUES (?, ?, 0, ?, ?)',
    address,
    block,
    ts,
    balance.toString(),
  );
  if (balance === 0n) w.db.run('DELETE FROM holders WHERE address = ?', address);
  else w.db.run('INSERT OR REPLACE INTO holders (address, balance, updated_block) VALUES (?, ?, ?)', address, balance.toString(), block);
  w.chain.setBalance(address, balance);
}

/** A deposit lands in the payout wallet and the treasury books it. */
export async function fund(w: World, usd: number): Promise<void> {
  w.exchange.deposit(PAYOUT, usd);
  await w.jobs.treasury.runOnce();
}

export const cross = (coin: string, szi: number, entryPx: number, maxLeverage = 20, leverage = 10): FakePosition => ({
  coin,
  szi,
  entryPx,
  type: 'cross',
  leverage,
  maxLeverage,
});

/** The cross account of a fake wallet right now, as the three numbers decisions are made on. */
export function crossOf(w: World, address: string): CrossSnapshot {
  let notional = 0;
  let maintenanceMargin = 0;
  for (const p of w.exchange.account(address).positions) {
    if (p.type !== 'cross') continue;
    const n = Math.abs(p.szi) * w.exchange.mid(p.coin);
    notional += n;
    maintenanceMargin += n / (2 * p.maxLeverage);
  }
  return { accountValue: w.exchange.crossEquity(address), maintenanceMargin, notional };
}

/**
 * Walks a coin's price down until the wallet's long reaches the rescue
 * trigger (and stops well short of liquidation). Returns the price.
 */
export function dropToTrigger(w: World, address: string, coin = 'SOL', step = 0.05): number {
  let px = w.exchange.mid(coin);
  for (let i = 0; i < 10_000; i++) {
    const s = crossOf(w, address);
    if (needsRescue(s, w.ctx.rules)) {
      if (s.accountValue <= s.maintenanceMargin) throw new Error('walked past liquidation');
      return px;
    }
    px = Math.round((px - step) * 1e6) / 1e6;
    w.exchange.setMids({ [coin]: px }, false);
  }
  throw new Error('never reached the trigger');
}

/** A pending rescue row, as the rescue engine writes just before it asks the sender to pay. */
export function pendingRescue(w: World, address: string, usd: number): number {
  return w.db.run(
    `INSERT INTO rescues (address, ts, tier, coin, av, mm, ntl, ratio, buffer, wanted, granted, cap_reason, status)
     VALUES (?, ?, 'gold', 'BTC', 0, 0, 0, 0.95, 0.004, ?, ?, 'none', 'pending')`,
    address,
    w.clock.now(),
    toMicro(usd),
    toMicro(usd),
  ).lastId;
}

export function queueEntry(w: World, address: string, owedUsd: number, ts = w.clock.now()): number {
  const seq = (w.db.get<{ s: number }>('SELECT COALESCE(MAX(seq), 0) + 1 AS s FROM refund_queue')?.s ?? 1);
  return w.db.run(
    `INSERT INTO refund_queue (seq, address, tier, coin, loss, owed, paid, status, ts)
     VALUES (?, ?, 'bronze', 'BTC', ?, ?, 0, 'open', ?)`,
    seq,
    address,
    toMicro(owedUsd),
    toMicro(owedUsd),
    ts,
  ).lastId;
}

/** Micro-USDC the fake exchange holds for an address. */
export const cashMicro = (w: World, address: string): number => toMicro(w.exchange.account(address).cash);

/** With nothing in flight, the pools must equal the payout wallet to the micro. */
export function expectConserved(w: World): void {
  const pools = poolsTotal(w.db);
  const wallet = cashMicro(w, PAYOUT);
  if (pools !== wallet) throw new Error(`pools ${pools} != payout wallet ${wallet}`);
}

/** Lets fire-and-forget promises settle. */
export const flush = async (): Promise<void> => {
  // Nothing in the fakes waits on a timer or on I/O, so a few turns of the
  // event loop drain every pending promise chain.
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
};
