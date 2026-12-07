import { DEFAULT_CONFIG, crossSnapshot, needsRescue, toMicro, type CrossSnapshot, type ProtectionConfig, type TierDef } from '@app/shared';
import bs58 from 'bs58';
import { joinFakes } from '../src/adapters/fake/bridge';
import { FakeClock } from '../src/adapters/fake/clock';
import { FakeHolders } from '../src/adapters/fake/holders';
import { FakeSettlement } from '../src/adapters/fake/settlement';
import { FakeSigner } from '../src/adapters/fake/signer';
import { FakeTokenFeed } from '../src/adapters/fake/tokenfeed';
import { FAKE_MARKETS, FakeVenue, type FakeVenuePosition } from '../src/adapters/fake/venue';
import { testConfig, type KeeperConfig, type SignerLimits } from '../src/config';
import type { Ctx } from '../src/core/context';
import { KV } from '../src/core/coverage';
import { Markets } from '../src/core/markets';
import { MarksFeed } from '../src/core/marks';
import { openDb, poolsTotal, type Store } from '../src/db';
import type { Failpoints } from '../src/jobs/sender';
import { Sender } from '../src/jobs/sender';
import { silentLogger } from '../src/log';
import type { Signer } from '../src/ports';
import type { ReadOutcome, ScanOutcome } from '../src/jobs/monitor';
import { buildJobs, type KeeperJobs } from '../src/runtime';
import { MINUTE } from '../src/util';

export const T0 = 1_800_000_000_000;
/** The test token's decimals. Deliberately not 18: nothing may assume how many a token has. */
export const DECIMALS = 6;
export const ONE = 10n ** BigInt(DECIMALS);
export const SUPPLY = 1_000_000_000n * ONE;
/** With this price a Bronze bag (0.05% of supply) is worth $5,000, Silver (0.25%) $25,000, Gold (2%) $200,000. */
export const PRICE = 0.01;

/**
 * A made-up Solana address for a number: 32 bytes ending in the number, in
 * base58. The same number always gives the same address, in mixed case, as
 * real ones are. Nobody holds a key for any of them.
 */
export const addr = (n: number): string => {
  const bytes = new Uint8Array(32).fill(0xa5);
  new DataView(bytes.buffer).setUint32(28, n >>> 0);
  return bs58.encode(bytes);
};
/** An address in the 0x form of another kind of chain: what must be refused wherever a Solana address is expected. */
export const evmAddr = (n: number): string => `0x${n.toString(16).padStart(40, '0')}`;
export const PAYOUT = addr(0xaa);
/** SOL the test payout wallet holds for fees, in lamports: far more than any test spends. */
export const FEE_LAMPORTS = 10_000_000_000n;
export const tokens = (n: number): bigint => BigInt(n) * ONE;

/** `SOL` is `PERP_SOL_USDC`: the venue's name for a coin's market. A full name is returned as it is. */
export const symbolOf = (coin: string): string => (coin.startsWith('PERP_') ? coin : `PERP_${coin}_USDC`);
/** Mark prices every test world starts with. */
export const MARKS: Record<string, number> = { PERP_BTC_USDC: 60_000, PERP_ETH_USDC: 2_000, PERP_SOL_USDC: 100, PERP_HYPE_USDC: 50 };
const NO_CROSS: CrossSnapshot = { accountValue: 0, maintenanceMargin: 0, initialMargin: 0, notional: 0 };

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
  triggerBufferPct: 1.2,
  triggerRatio: 0.9,
  targetBufferPct: 3,
  targetRatio: 0.6,
  minRestoredBufferPct: 2.4,
  minTopUpUsd: 5,
  // The majors. HYPE is on the fake venue too and is the market the pool does not cover.
  coveredCoins: ['BTC', 'ETH', 'SOL'],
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
  /** The fake Solana: the payout wallet's USDC and SOL, and every transaction's fate. */
  settlement: FakeSettlement;
  /** The fake Orderly. Every wallet that is asked about has an account here unless a test turns `autoOpen` off. */
  venue: FakeVenue;
  holders: FakeHolders;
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
  /** Leave the holder source out, as when no token is configured. */
  noChain?: boolean;
  signer?: (settlement: FakeSettlement) => Signer;
  /** The fake signer's own limits, when a test wants them to differ from the ones the sender applies. */
  signerLimits?: SignerLimits;
  dbPath?: string;
}

export function makeWorld(opts: WorldOptions = {}): World {
  const clock = new FakeClock(T0);
  const tokenFeed = new FakeTokenFeed();
  const rules: ProtectionConfig = { ...RULES, ...opts.rules };
  const cfg = testConfig({ payoutAddress: PAYOUT, rules, ...opts.cfg });
  const db = openDb(opts.dbPath ?? ':memory:', cfg.mode);
  const settlement = new FakeSettlement(clock);
  const venue = new FakeVenue(clock);
  const holders = new FakeHolders(clock, DECIMALS);
  let killed = false;
  const fakeSigner = new FakeSigner(settlement, PAYOUT, {
    limits: opts.signerLimits ?? cfg.limits,
    isKilled: () => killed,
    clock,
    accountIdOf: (owner) => venue.accountId(owner),
  });
  const signer = opts.signer ? opts.signer(settlement) : fakeSigner;
  joinFakes({ settlement, venue });
  // Any wallet that is asked about has an (empty) account, so a test only opens the ones it cares about.
  venue.autoOpen = true;
  settlement.setFeeBalance(PAYOUT, FEE_LAMPORTS);
  // The markets and their margin rules are known from the start, as after the keeper's first read of them.
  const markets = new Markets(venue, clock, silentLogger);
  markets.prime(FAKE_MARKETS);
  const marks = new MarksFeed(venue, clock, silentLogger);
  marks.start(false);
  const ctx: Ctx = {
    mode: cfg.mode,
    cfg,
    rules,
    db,
    clock,
    log: silentLogger,
    venue,
    settlement,
    holders: opts.noChain ? null : holders,
    tokenFeed,
    signer,
    markets,
    marks,
    isKilled: () => killed,
  };
  db.kvSet(KV.supply, SUPPLY.toString());
  db.kvSet(KV.decimals, DECIMALS);
  db.kvSet(KV.avgPrice, PRICE);
  venue.setMarks(MARKS, false);
  const jobs = buildJobs(ctx);
  return {
    clock,
    settlement,
    venue,
    holders,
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

let slotCounter = 1_000;

/** Gives a wallet a bag, bought `heldMs` ago, in the index and at the fake holder source. */
export function addHolder(w: World, address: string, wholeTokens: number, heldMs = 30 * 86_400_000): void {
  setBalance(w, address, wholeTokens, w.clock.now() - heldMs);
}

/** Writes a balance checkpoint at `ts` and makes it the wallet's current balance. */
export function setBalance(w: World, address: string, wholeTokens: number, ts = w.clock.now()): void {
  const slot = ++slotCounter;
  const balance = tokens(wholeTokens);
  w.db.run('INSERT INTO balance_checkpoints (address, slot, ts, balance) VALUES (?, ?, ?, ?)', address, slot, ts, balance.toString());
  if (balance === 0n) w.db.run('DELETE FROM holders WHERE address = ?', address);
  else w.db.run('INSERT OR REPLACE INTO holders (address, balance, updated_slot) VALUES (?, ?, ?)', address, balance.toString(), slot);
  w.holders.set(address, balance);
}

/** USDC lands in the payout wallet and the treasury books it. */
export async function fund(w: World, usd: number): Promise<void> {
  w.settlement.credit(PAYOUT, toMicro(usd));
  await w.jobs.treasury.runOnce();
}

/** A cross position as a test writes it. `symbol` may be a coin: `SOL` is `PERP_SOL_USDC`. */
export const cross = (symbol: string, qty: number, entryPx: number, leverage = 20): FakeVenuePosition => ({
  symbol: symbolOf(symbol),
  qty,
  entryPx,
  leverage,
  margin: 'cross',
});

/** Gives a wallet an account at the fake venue (or replaces what it holds): USDC collateral and positions. */
export function openAccount(w: World, address: string, balance: number, positions: FakeVenuePosition[] = []): void {
  w.venue.open(address, { balance, positions });
}

/** The cross account of a fake wallet right now, as the four numbers decisions are made on. */
export function crossOf(w: World, address: string): CrossSnapshot {
  let unrealised = 0;
  const open = w.venue.positionsOfOwner(address).map((p) => {
    const markPx = w.venue.mark(p.symbol) || p.entryPx;
    if ((p.margin ?? 'cross') === 'cross') unrealised += p.qty * (markPx - p.entryPx);
    return { symbol: p.symbol, qty: p.qty, markPx, entryPx: p.entryPx, leverage: p.leverage ?? 10, margin: p.margin ?? ('cross' as const) };
  });
  const s = crossSnapshot(w.venue.balanceMicro(address) / 1e6 + unrealised, open, w.ctx.markets.specOf);
  if (!s) throw new Error('a position is in a market the fake venue has no rules for');
  return s;
}

/**
 * Walks a market's mark price down until the wallet's long reaches the rescue
 * trigger (and stops well short of liquidation). Returns the price.
 */
export function dropToTrigger(w: World, address: string, symbol = 'SOL', step = 0.05): number {
  const market = symbolOf(symbol);
  let px = w.venue.mark(market);
  for (let i = 0; i < 10_000; i++) {
    const s = crossOf(w, address);
    if (needsRescue(s, w.ctx.rules)) {
      if (s.accountValue <= s.maintenanceMargin) throw new Error('walked past liquidation');
      return px;
    }
    px = Math.round((px - step) * 1e6) / 1e6;
    w.venue.setMarks({ [market]: px }, false);
  }
  throw new Error('never reached the trigger');
}

/** Sets mark prices on the fake venue and publishes them, as its stream would. Coins or market names. */
export function setMarks(w: World, marks: Record<string, number>): void {
  w.venue.setMarks(Object.fromEntries(Object.entries(marks).map(([k, v]) => [symbolOf(k), v])));
}

/** What one look at a wallet gave: the scan of the terminal, then the read of its account. */
export interface Poll extends ReadOutcome {
  scan: ScanOutcome;
  /** The account's cross figures on that read. */
  cross: CrossSnapshot;
  /** True when the scan saw one of the wallet's positions smaller, or gone. */
  shrunk: boolean;
}

/**
 * Looks at a wallet the way the keeper does, all in one go: fresh marks, a
 * fresh reading of the payout wallet, a scan of every position on the
 * terminal, then a read of this one account, which is what a rescue is decided on.
 */
export async function poll(w: World, address: string): Promise<Poll> {
  w.venue.publishMarks();
  await w.jobs.treasury.runOnce();
  const scan = await w.jobs.monitor.scan();
  const read = await w.jobs.monitor.readAccount(address);
  return { ...read, scan, cross: read.snapshot.cross ?? NO_CROSS, shrunk: scan.shrunk.includes(address) };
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

/** Micro-USDC in a wallet on the fake chain: the payout wallet's money, or a refund that reached its holder. */
export const walletMicro = (w: World, address: string): number => w.settlement.balanceOf(address);

/** Micro-USDC in a wallet's account at the fake venue: where a rescue ends up. */
export const venueMicro = (w: World, address: string): number => w.venue.balanceMicro(address);

/** With nothing in flight, the pools must equal the payout wallet to the micro. */
export function expectConserved(w: World): void {
  const pools = poolsTotal(w.db);
  const wallet = walletMicro(w, PAYOUT);
  if (pools !== wallet) throw new Error(`pools ${pools} != payout wallet ${wallet}`);
}

/** Lets fire-and-forget promises settle. */
export const flush = async (): Promise<void> => {
  // Nothing in the fakes waits on a timer or on I/O, so a few turns of the
  // event loop drain every pending promise chain.
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
};

/**
 * Runs the keeper's loops on the fake clock the way `runtime.ts` starts them:
 * the monitor's heartbeat (four times a second there), the liquidation timer
 * and the venue's prices every second, the look for landed transfers every
 * five seconds, the payout wallet every twenty, the wallet sync every minute.
 * Each is due by the time since the world began, so two runs in a row keep
 * the same beat. `each` is called at the end of every step.
 */
export async function runKeeper(w: World, ms: number, stepMs = 250, each?: () => void): Promise<void> {
  const end = w.clock.now() + ms;
  while (w.clock.now() < end) {
    w.clock.advance(stepMs);
    const since = w.clock.now() - T0;
    if (since % 1_000 === 0) {
      w.venue.publishMarks();
      await w.jobs.liquidations.run();
    }
    if (since % 5_000 === 0) await w.jobs.sender.resolveOpen();
    if (since % 20_000 === 0) await w.jobs.treasury.runOnce();
    if (since % MINUTE === 0) w.jobs.monitor.syncWallets();
    w.jobs.monitor.tick();
    await flush();
    each?.();
  }
}
