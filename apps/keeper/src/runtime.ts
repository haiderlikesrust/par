import { DryRunSigner } from './adapters/dryrun-signer';
import { joinFakes } from './adapters/fake/bridge';
import { FakeHolders } from './adapters/fake/holders';
import { FakeSettlement } from './adapters/fake/settlement';
import { FakeSigner } from './adapters/fake/signer';
import { FakeTokenFeed } from './adapters/fake/tokenfeed';
import { FakeVenue } from './adapters/fake/venue';
import { SolanaHolders } from './adapters/live/holders';
import { JupiterApi } from './adapters/live/jupiter-api';
import { BrokerUnknownError, OrderlyVenue } from './adapters/live/orderly';
import { PaymentBuilder } from './adapters/live/payments';
import { SolanaSettlement, WrongClusterError } from './adapters/live/settlement';
import { LiveSigner } from './adapters/live/signer';
import type { RpcFetch } from './adapters/live/solana';
import { LiveTokenFeed } from './adapters/live/tokenfeed';
import type { FetchLike } from './adapters/live/transport';
import type { KeeperConfig } from './config';
import { buildCollector, buildFeeSource, type Collector } from './collector';
import { CURVE_NOT_FOUND, CurveFees } from './collector/live/curve';
import { sol } from './collector/amounts';
import { killFileCheck, type Ctx } from './core/context';
import { Markets } from './core/markets';
import { MarksFeed } from './core/marks';
import { clearPaused, openDb, pauseInfo, rescueHold } from './db';
import { DemoTicker } from './demo/ticker';
import { hydrateDemo, seedDemo, type DemoFakes } from './demo/world';
import { Housekeeping, LeaseError } from './jobs/housekeeping';
import { Indexer } from './jobs/indexer';
import { LiquidationDetector } from './jobs/liquidations';
import { Monitor } from './jobs/monitor';
import { RefundPayer } from './jobs/refunds';
import { RescueEngine } from './jobs/rescue';
import { Sender } from './jobs/sender';
import { Treasury } from './jobs/treasury';
import { CoinWatcher } from './coin';
import { LAUNCH_KV, LaunchWatcher, type LaunchRecord } from './launch';
import { createLogger, type Logger } from './log';
import { systemClock, type HolderSource, type Settlement, type Signer, type TokenFeed, type Venue } from './ports';
import { HOUR, MINUTE, SYSTEM_PROGRAM, errMsg, sleep } from './util';

export interface KeeperJobs {
  sender: Sender;
  treasury: Treasury;
  indexer: Indexer;
  rescue: RescueEngine;
  liquidations: LiquidationDetector;
  monitor: Monitor;
  refunds: RefundPayer;
  housekeeping: Housekeeping;
}

export interface KeeperHandle {
  ctx: Ctx;
  jobs: KeeperJobs;
  /** Null when the fee collector is switched off. */
  collector: Collector | null;
  /** Resolves when the keeper has stopped on its own (lost its lease). */
  stopped: Promise<void>;
  /**
   * Resolves when a launch sent from the launch page has been proven and
   * saved. This keeper goes on as it was, with no token: whoever started it
   * stops it and starts another with the token filled in.
   */
  launched: Promise<LaunchRecord>;
  stop(): Promise<void>;
}

/** Builds every job on a context. Tests use this with fakes; the runtime uses it with real adapters. */
export function buildJobs(ctx: Ctx): KeeperJobs {
  const sender = new Sender(ctx);
  const treasury = new Treasury(ctx, sender);
  const rescue = new RescueEngine(ctx, sender, treasury);
  const liquidations = new LiquidationDetector(ctx);
  const monitor = new Monitor(ctx, rescue, liquidations);
  const refunds = new RefundPayer(ctx, sender, treasury);
  return { sender, treasury, indexer: new Indexer(ctx), rescue, liquidations, monitor, refunds, housekeeping: new Housekeeping(ctx) };
}

/** The real adapters of dry-run and live mode, as themselves: the start asks them things the ports do not carry. */
interface LiveAdapters {
  venue: OrderlyVenue;
  settlement: SolanaSettlement;
  holders: SolanaHolders | null;
  /** Live mode only: the dry-run signer builds nothing. */
  builder: PaymentBuilder | null;
  /** The one gate to Jupiter: the token feed and the fee collector's swapper share its rate limit. */
  jupiter: JupiterApi;
}

interface Adapters {
  venue: Venue;
  settlement: Settlement;
  holders: HolderSource | null;
  tokenFeed: TokenFeed | null;
  signer: Signer;
  demo: DemoFakes | null;
  live: LiveAdapters | null;
}

/**
 * What the real adapters talk through. The runtime uses the network; a test
 * hands in transports that answer by themselves, so starting a keeper in a
 * test never reaches anything.
 */
export interface KeeperDeps {
  /** For Orderly's REST API and its chain's RPC, and for Jupiter's and Meteora's public APIs. */
  fetch?: FetchLike;
  /** For the Solana RPCs. */
  rpcFetch?: RpcFetch;
  wsImpl?: typeof WebSocket;
  /** The wait between two tries of a first read. */
  firstReadRetryMs?: number;
}

/** The keeper could not get an answer it must have before it starts. The message is the whole story. */
export class StartError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StartError';
  }
}

/**
 * Chooses adapters by mode. This is the only place a signer that can move
 * money is constructed, and only in live mode. Nothing here reaches the
 * network: the adapters are only put together.
 */
function buildAdapters(cfg: KeeperConfig, log: Logger, env: NodeJS.ProcessEnv, deps: KeeperDeps): Adapters {
  if (cfg.mode === 'demo') {
    const tokenFeed = new FakeTokenFeed();
    // The demo database outlives this process, so signatures made up in this run must not repeat an earlier run's.
    const salt = Date.now().toString(36);
    const settlement = new FakeSettlement(systemClock, { salt });
    const venue = new FakeVenue(systemClock, cfg.brokerId);
    const holders = new FakeHolders(systemClock);
    const signer = new FakeSigner(settlement, cfg.payoutAddress ?? SYSTEM_PROGRAM, {
      limits: cfg.limits,
      clock: systemClock,
      accountIdOf: (owner) => venue.accountId(owner),
      salt,
    });
    joinFakes({ settlement, venue });
    return { venue, settlement, holders, tokenFeed, signer, demo: { tokenFeed, signer, settlement, venue, holders }, live: null };
  }

  // Dry-run and live read the same real world: Orderly, and Solana through two RPCs. They differ in the signer alone.
  const venue = new OrderlyVenue({
    network: cfg.network,
    brokerId: cfg.brokerId,
    clock: systemClock,
    log: log.child('venue'),
    ...(cfg.orderlyChainRpc ? { chainRpcUrl: cfg.orderlyChainRpc } : {}),
    ...(deps.fetch ? { fetch: deps.fetch } : {}),
    ...(deps.wsImpl ? { wsImpl: deps.wsImpl } : {}),
  });
  const settlement = new SolanaSettlement({
    network: cfg.network,
    brokerId: cfg.brokerId,
    rpcUrl: cfg.solanaRpcUrl,
    secondRpcUrl: cfg.solanaRpcUrl2,
    log: log.child('chain'),
    ...(deps.rpcFetch ? { fetch: deps.rpcFetch } : {}),
  });
  let builder: PaymentBuilder | null = null;
  let signer: Signer;
  try {
    // If the key is missing or wrong, the start ends here.
    signer =
      cfg.mode === 'live'
        ? LiveSigner.fromEnv(cfg, log.child('signer'), env, {
            accountIdOf: (owner) => venue.accountId(owner),
            builder: (key) => {
              builder = new PaymentBuilder({
                network: cfg.network,
                brokerId: cfg.brokerId,
                conn: settlement.connection(),
                payer: key.publicKey,
                sign: key.sign,
                feeReserveLamports: BigInt(Math.round(cfg.feeReserveSol * 1e9)),
                priorityFeeCap: cfg.priorityFeeCap,
                clock: systemClock,
                log: log.child('builder'),
              });
              return builder.build;
            },
          })
        : new DryRunSigner(log.child('signer'), cfg.payoutAddress);
  } catch (e) {
    venue.close();
    throw e;
  }
  const holders = cfg.tokenAddress
    ? new SolanaHolders({ mint: cfg.tokenAddress, rpcUrl: cfg.solanaRpcUrl, clock: systemClock, log: log.child('holders'), ...(deps.rpcFetch ? { fetch: deps.rpcFetch } : {}) })
    : null;
  // Jupiter's key only raises a rate limit. It is still taken out of the environment here and handed to the one object that sends it.
  const jupiterKey = (env['JUPITER_API_KEY'] ?? '').trim();
  delete env['JUPITER_API_KEY'];
  const jupiter = new JupiterApi({ apiKey: jupiterKey || null, clock: systemClock, log: log.child('jupiter'), ...(deps.fetch ? { fetch: deps.fetch } : {}) });
  const tokenFeed = cfg.tokenAddress
    ? new LiveTokenFeed({ mint: cfg.tokenAddress, pool: cfg.poolAddress, jupiter, clock: systemClock, log: log.child('token'), ...(deps.fetch ? { fetch: deps.fetch } : {}) })
    : null;
  return { venue, settlement, holders, tokenFeed, signer, demo: null, live: { venue, settlement, holders, builder, jupiter } };
}

type Stop = () => void;

/** Runs `fn` every `ms`, never overlapping itself, never letting an error escape. */
function every(log: Logger, name: string, ms: number, fn: () => Promise<unknown> | unknown, quiet = false): Stop {
  let running = false;
  let lastError = '';
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    Promise.resolve()
      .then(fn)
      .then(() => {
        lastError = '';
      })
      .catch((e: unknown) => {
        const msg = errMsg(e);
        // The same failure every few seconds is logged once, not forever.
        if (!quiet || msg !== lastError) log.warn(`${name} failed`, { error: msg });
        lastError = msg;
      })
      .finally(() => {
        running = false;
      });
  }, ms);
  return () => clearInterval(timer);
}

async function step(log: Logger, name: string, fn: () => Promise<unknown> | unknown): Promise<void> {
  try {
    await fn();
  } catch (e) {
    log.warn(`boot: ${name} failed, will retry in the background`, { error: errMsg(e) });
  }
}

/**
 * One question to the venue and one to the chain, before any job runs.
 *
 * Outside the demo these must be answered, or the keeper does not start: a
 * wrong URL, a broker id the venue does not know, an RPC of the wrong
 * cluster or a mint that is not a token would otherwise leave a keeper that
 * looks as if it were running and watches nobody. An answer that says the
 * settings are wrong stops the start at once. A question that got no answer
 * is asked three times, because a restart must not fail on one lost request.
 *
 * In the demo the adapters are in-memory and a failure is only ever a test
 * making one: it is logged and the jobs retry.
 */
async function firstReads(ctx: Ctx, live: LiveAdapters | null, retryMs: number): Promise<void> {
  const { cfg, log } = ctx;
  const payout = cfg.payoutAddress ?? SYSTEM_PROGRAM;
  if (!live) {
    await step(log, 'market rules', () => ctx.markets.load());
    await step(log, 'the payout wallet', () => ctx.settlement.feeBalance(payout));
    return;
  }
  const must = async (what: string, hint: string, ask: () => Promise<unknown>): Promise<void> => {
    for (let attempt = 1; ; attempt++) {
      try {
        await ask();
        return;
      } catch (e) {
        // The venue or the chain answered, and the answer was that our settings are wrong.
        if (e instanceof BrokerUnknownError || e instanceof WrongClusterError) throw new StartError(e.message);
        if (attempt >= 3) throw new StartError(`${what} could not be read, so the keeper does not start: ${errMsg(e)}. ${hint}`);
        log.warn(`boot: ${what} could not be read, trying again`, { attempt, error: errMsg(e) });
        await sleep(retryMs);
      }
    }
  };
  // The margin rules of every market, and with them whether the venue knows our broker id: nothing can be sized without them.
  await must('Orderly', 'Check NETWORK and that this machine can reach Orderly.', () => ctx.markets.load());
  await must('the Solana RPC', 'Check SOLANA_RPC_URL.', async () => {
    await live.settlement.checkCluster();
    await ctx.settlement.feeBalance(payout);
  });
  const holders = live.holders;
  if (holders) await must('the token mint', 'Check TOKEN_ADDRESS and SOLANA_RPC_URL.', () => holders.ready());
  // The accounts a rescue names are read ahead of the first rescue. If they cannot be, rescues are
  // refused one by one with the reason, and refunds are not held up by it.
  const builder = live.builder;
  if (builder) {
    try {
      await builder.warm();
      // The payout wallet's USDC account must be the one the venue's vault takes deposits from.
      log.info('payment builder ready', { payoutUsdcAccount: live.settlement.usdcAccountOf(payout).toBase58() });
    } catch (e) {
      log.error('the accounts a rescue needs could not be read: rescues will be refused until they can', { error: errMsg(e) });
    }
  }
}

/**
 * Starts the keeper: takes the lease, settles anything left over from the
 * last run, then starts the loops. Boot order matters and is deliberate:
 * open sends, then the payout ledger, then the holder index, then wallets and
 * a first scan of the venue's positions, then the liquidation sweep.
 */
/**
 * `env` is where the keys are read from. Whoever reads a key removes it from
 * `env`, so a caller that may have to try again (a keeper waiting for another
 * to hand over the database) passes a fresh copy each time.
 */
export async function startKeeper(cfg: KeeperConfig, logger?: Logger, env: NodeJS.ProcessEnv = process.env, deps: KeeperDeps = {}): Promise<KeeperHandle> {
  const log = logger ?? createLogger(cfg.logLevel, 'keeper');
  const db = openDb(cfg.dbPath, cfg.mode);
  let adapters: Adapters;
  try {
    adapters = buildAdapters(cfg, log, env, deps);
  } catch (e) {
    db.close();
    throw e;
  }

  const ctx: Ctx = {
    mode: cfg.mode,
    cfg,
    rules: cfg.rules,
    db,
    clock: systemClock,
    log,
    venue: adapters.venue,
    settlement: adapters.settlement,
    holders: adapters.holders,
    tokenFeed: adapters.tokenFeed,
    signer: adapters.signer,
    markets: new Markets(adapters.venue, systemClock, log.child('markets')),
    marks: new MarksFeed(adapters.venue, systemClock, log.child('marks')),
    isKilled: killFileCheck(cfg.killFile),
  };
  const jobs = buildJobs(ctx);
  // The database first. A keeper that cannot have it yet is a standby: it must
  // reach nothing outside.
  try {
    jobs.housekeeping.acquireLease();
  } catch (e) {
    ctx.venue.close();
    db.close();
    throw e;
  }
  // Then the outside world, and only then the collector: with the venue or the chain unread nothing is started at all.
  let collector: Collector | null = null;
  // The reader of the fees waiting in the pool. The site shows them whether or not the collector is on.
  let poolFees: ReturnType<typeof buildFeeSource> = null;
  try {
    await firstReads(ctx, adapters.live, deps.firstReadRetryMs ?? 2_000);
    if (adapters.live) {
      const conn = adapters.live.settlement.connection();
      poolFees = buildFeeSource(ctx, conn);
      // Like the signer: if the collector wallet's key is missing or wrong, nothing is started.
      collector = buildCollector(ctx, env, { conn, jupiter: adapters.live.jupiter, fees: poolFees, settlement: ctx.settlement });
    } else {
      // The demo collects nothing, and no key stays where something started later could see it.
      delete env['COLLECTOR_PRIVATE_KEY'];
    }
  } catch (e) {
    jobs.housekeeping.releaseLease();
    ctx.venue.close();
    db.close();
    throw e;
  }
  const stops: Stop[] = [];
  let ticker: DemoTicker | null = null;
  let stopping = false;
  let resolveStopped: () => void = () => undefined;
  const stopped = new Promise<void>((r) => {
    resolveStopped = r;
  });

  const stop = async (): Promise<void> => {
    if (stopping) return;
    stopping = true;
    for (const s of stops.splice(0)) s();
    ticker?.stop();
    ctx.marks.stop();
    ctx.venue.close();
    jobs.housekeeping.releaseLease();
    db.close();
    log.info('keeper stopped');
    resolveStopped();
  };

  log.info('keeper starting', {
    mode: cfg.mode,
    network: cfg.network,
    broker: cfg.brokerId,
    db: cfg.dbPath,
    token: cfg.tokenAddress ?? 'none',
    payout: cfg.payoutAddress ?? 'none',
    watchlist: cfg.watchlist.length,
    signer: ctx.signer.dryRun ? 'dry-run (never signs)' : cfg.mode === 'live' ? 'LIVE' : 'fake',
  });
  if (ctx.isKilled()) log.warn('kill file present: nothing will be sent', { file: cfg.killFile });
  const prelaunch = cfg.mode !== 'demo' && !cfg.tokenAddress;
  if (prelaunch) {
    log.warn('token not launched yet: no TOKEN_ADDRESS, so there are no holders to watch and nothing will be sent', {
      next: 'launch it from the launch page and press "Save to the keeper" there, or set TOKEN_ADDRESS and CURVE_ADDRESS in the keeper and the API and redeploy both',
    });
    if (cfg.collector.enabled) log.info('fee collector waiting: it starts once the token and its curve are known');
  }
  // The launch page can hand the token over. Whether this keeper would take it is said in the database, for the API to pass on.
  let resolveLaunched: (r: LaunchRecord) => void = () => undefined;
  const launched = new Promise<LaunchRecord>((r) => {
    resolveLaunched = r;
  });
  const liveConn = adapters.live?.settlement.connection() ?? null;
  const collectorWallet = cfg.collector.collectorAddress;
  const watcher = new LaunchWatcher({
    cfg,
    db,
    clock: systemClock,
    log: log.child('launch'),
    check: async (token, curve) => {
      if (!liveConn || !collectorWallet) throw new Error('no chain to ask');
      const reader = new CurveFees({ conn: liveConn, mint: token, curve, collector: collectorWallet, priorityFeeCap: cfg.priorityFeeCap, reserveLamports: 0n, clock: systemClock, log: log.child('launch') });
      // Finalized: a launch is taken once and for good, so it is not taken from a block that may still be dropped.
      const r = await reader.read('finalized');
      if ('problem' in r) {
        if (r.problem === CURVE_NOT_FOUND) throw new Error('the curve is not on the chain yet');
        // The reader's sentences are written for the log, after a colon. Here one stands alone on the page.
        return `${r.problem.charAt(0).toUpperCase()}${r.problem.slice(1)}.`;
      }
      return r.mayNot ? `This curve pays its fees to another wallet (${r.claimer}), not to the collector wallet.` : null;
    },
  });
  watcher.announce();
  // The coin's description and links are kept the same way, before the launch and after it.
  const coinWatcher = new CoinWatcher({ cfg, db, clock: systemClock, log: log.child('coin') });
  coinWatcher.announce();
  const listening = db.kvGet(LAUNCH_KV.listening) === 'yes' && liveConn !== null;
  if (prelaunch) log.info(listening ? 'waiting for the launch: the launch page can hand the token over' : 'the launch page cannot hand the token over to this keeper', { why: LaunchWatcher.notListening(cfg) ?? 'ready' });
  if (collector) {
    log.info('fee collector on', {
      mode:
        cfg.mode === 'live'
          ? "LIVE: claims the pool's fees, swaps the SOL for USDC through Jupiter, and the USDC lands in the payout wallet"
          : 'rehearsal: reads, asks for a swap, checks it and reports; signs nothing',
      collector: cfg.collector.collectorAddress,
      payout: cfg.payoutAddress,
      everyMinutes: cfg.collector.everyMinutes,
      minClaimSol: cfg.collector.minClaimSol,
      jupiterKey: adapters.live?.jupiter.hasKey ? 'set' : 'none (half a request a second)',
    });
    if (cfg.collector.retryBatch !== null) {
      log.warn('COLLECTOR_RETRY applied', { batch: cfg.collector.retryBatch, changed: collector.retry(cfg.collector.retryBatch) });
    }
    if (cfg.collector.closeBatch !== null) {
      log.warn('COLLECTOR_CLOSE applied', {
        batch: cfg.collector.closeBatch,
        changed: collector.close(cfg.collector.closeBatch),
        note: 'what the batch had not finished is left where it is',
      });
    }
  }

  if (cfg.resolveSend) {
    const changed = jobs.sender.resolveManually(cfg.resolveSend.id, cfg.resolveSend.outcome);
    log.warn('KEEPER_RESOLVE_SEND applied', { ...cfg.resolveSend, changed });
  }
  if (cfg.resumeOnStart && clearPaused(db, systemClock.now(), 'resumed by owner')) log.warn('pause cleared by KEEPER_RESUME');
  const pause = pauseInfo(db);
  if (pause.paused) {
    // A pause for want of SOL lifts by itself once the wallet is topped up. Any other is the owner's to lift.
    const hint = pause.source === 'fee-reserve' ? 'send SOL to the payout wallet: this pause lifts by itself within a minute of it arriving' : 'start once with KEEPER_RESUME=1 to clear';
    log.warn('keeper is PAUSED: nothing will be sent', { reason: pause.reason, hint });
  }

  // The stream of mark prices. While none arrive, from the stream or over REST, nothing is sent.
  ctx.marks.start();
  if (adapters.demo) {
    seedDemo(ctx);
    hydrateDemo(ctx, adapters.demo);
  }
  // Ask for the marks once over REST so the first estimates do not wait on the stream.
  await step(log, 'marks', async () => {
    if (!adapters.demo && Object.keys(ctx.marks.get()).length === 0) await ctx.marks.fallbackTick();
  });

  // A first read of the holder index can take minutes. The lease is kept
  // fresh throughout, or a second keeper could take it for abandoned.
  stops.push(
    every(log, 'heartbeat', 5_000, () => {
      try {
        jobs.housekeeping.heartbeat();
      } catch (e) {
        if (e instanceof LeaseError) {
          log.error('lease lost; stopping', { error: e.message });
          void stop();
          return;
        }
        throw e;
      }
    }),
  );

  /* ---- boot sequence ---- */
  await step(log, 'resolve open sends', () => jobs.sender.resolveOpen());
  // Said after the credits were looked for again, so an owner's verdict given at this start has already counted.
  const hold = rescueHold(db);
  if (hold.held) {
    log.warn('rescues are ON HOLD: no rescue will be sent, refunds go on', {
      reason: hold.reason,
      // KEEPER_RESUME does not end it: while the rescue is still missing at the venue the hold comes straight back.
      hint: "it ends by itself when the venue shows the money. To end it by hand, look at the holder's account at the venue, then start once with KEEPER_RESOLVE_SEND=<id>:confirmed",
    });
  }
  await step(log, 'replay payout ledger', () => jobs.treasury.runOnce());
  // The fees waiting in the pool, for the site. A read that fails leaves the last figure and its time as they are.
  const fees = poolFees;
  const readPoolFees = fees ? async (): Promise<void> => jobs.housekeeping.recordUnclaimedFees(sol(await fees.claimableLamports())) : null;
  if (readPoolFees) await step(log, 'fees waiting in the pool', readPoolFees);
  await step(log, 'token snapshot', () => jobs.housekeeping.snapshotToken());
  await step(log, 'holder index', async () => {
    const r = await jobs.indexer.runOnce();
    if (r) log.info('holder index read', { slot: r.slot, holders: r.holders, applied: r.applied, supplyOk: r.supplyOk });
  });
  await step(log, 'wallet sync', () => {
    const stats = jobs.monitor.syncWallets();
    log.info('watching wallets', { tierHolders: stats.tierHolders, covered: stats.holdersCovered, watched: stats.holdersWatched });
  });
  // The first scan: every open position on the terminal, and with it how soon each covered account is read.
  await step(log, 'scan of positions', async () => {
    const scan = await jobs.monitor.scan();
    log.info('positions scanned', { positions: scan.positions, wallets: scan.owners, ...jobs.monitor.bandCounts() });
  });
  void step(log, 'liquidation sweep', async () => {
    const n = await jobs.liquidations.sweep();
    if (n > 0) log.info('liquidation sweep found liquidations that had been missed', { n });
  });

  /* ---- loops ---- */
  const demo = cfg.mode === 'demo';
  stops.push(
    // The monitor's own clock decides what is due: the scan every five seconds, and the reads of single accounts.
    every(log, 'monitor', 250, () => jobs.monitor.tick()),
    // Liquidations of the markets our wallets are in, every ten seconds, and at once for one the scan asked about.
    every(log, 'liquidations', 1_000, () => jobs.liquidations.run(), true),
    every(log, 'resolve sends', 5_000, () => jobs.sender.resolveOpen(), true),
    every(log, 'treasury', demo ? 5_000 : 20_000, () => jobs.treasury.runOnce(), true),
    // A scan reads every token account of the mint, so it runs once a minute, not every few seconds.
    every(log, 'indexer', demo ? 10_000 : MINUTE, () => jobs.indexer.runOnce(), true),
    every(log, 'wallet sync', MINUTE, () => jobs.monitor.syncWallets()),
    every(log, 'refunds', 30_000, () => jobs.refunds.runOnce(), true),
    // Withdrawals after a rescue. A leverage setting raised after one is caught by the scan itself.
    every(log, 'post-rescue watch', 5 * MINUTE, () => jobs.rescue.postRescueWatch(), true),
    every(log, 'liquidation sweep', HOUR, () => jobs.liquidations.sweep(), true),
    every(log, 'token snapshot', demo ? MINUTE : 5 * MINUTE, () => jobs.housekeeping.snapshotToken(), true),
    ...(readPoolFees ? [every(log, 'fees waiting in the pool', 2 * MINUTE, readPoolFees, true)] : []),
    ...(collector ? [every(log, 'collector', 30_000, () => collector.tick(), true)] : []),
    ...(CoinWatcher.notListening(cfg) === null ? [every(log, 'coin description', 2_000, () => coinWatcher.tick())] : []),
    ...(listening
      ? [
          every(log, 'launch', 5_000, async () => {
            const taken = await watcher.tick();
            if (taken) resolveLaunched(taken);
          }),
        ]
      : []),
    every(log, 'status', MINUTE, () => {
      const p = pauseInfo(db);
      log.info('status', {
        ...jobs.monitor.bandCounts(),
        lastScanAgoMs: systemClock.now() - jobs.monitor.lastScan(),
        weightPerMin: ctx.venue.weightPerMin(),
        marksStale: ctx.marks.isStale(),
        // The stream alone: quiet while prices still arrive over REST means the venue is pushing them slowly.
        streamQuiet: ctx.marks.streamQuiet(),
        paused: p.paused,
        rescuesOnHold: rescueHold(db).held,
      });
    }),
  );

  if (adapters.demo) {
    ticker = new DemoTicker(ctx, adapters.demo, { monitor: jobs.monitor, treasury: jobs.treasury, refunds: jobs.refunds, housekeeping: jobs.housekeeping });
    ticker.start();
  }
  jobs.housekeeping.heartbeat();
  log.info('keeper running');
  return { ctx, jobs, collector, stopped, launched, stop };
}
