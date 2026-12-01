import { DryRunSigner } from './adapters/dryrun-signer';
import { FakeChain } from './adapters/fake/chain';
import { FakeExchange } from './adapters/fake/exchange';
import { FakeSigner } from './adapters/fake/signer';
import { FakeTokenFeed } from './adapters/fake/tokenfeed';
import { ElysiumChain } from './adapters/live/elysium';
import { HyperliquidExchange } from './adapters/live/hyperliquid';
import { MontraFeed } from './adapters/live/montra';
import { LiveSigner } from './adapters/live/signer';
import type { KeeperConfig } from './config';
import { buildCollector, type Collector } from './collector';
import { killFileCheck, type Ctx } from './core/context';
import { MidsFeed } from './core/mids';
import { clearPaused, openDb, pauseInfo } from './db';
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
import { createLogger, type Logger } from './log';
import { systemClock, type Chain, type Exchange, type Signer, type TokenFeed } from './ports';
import { HOUR, MINUTE, errMsg } from './util';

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

interface Adapters {
  exchange: Exchange;
  chain: Chain | null;
  tokenFeed: TokenFeed | null;
  signer: Signer;
  demo: DemoFakes | null;
}

/**
 * Chooses adapters by mode. This is the only place a signer that can move
 * money is constructed, and only in live mode.
 */
function buildAdapters(cfg: KeeperConfig, log: Logger, env: NodeJS.ProcessEnv): Adapters {
  if (cfg.mode === 'demo') {
    const exchange = new FakeExchange(systemClock);
    const chain = new FakeChain(systemClock);
    const tokenFeed = new FakeTokenFeed();
    const signer = new FakeSigner(exchange, cfg.payoutAddress ?? '0x0000000000000000000000000000000000000000');
    return { exchange, chain, tokenFeed, signer, demo: { exchange, chain, tokenFeed, signer } };
  }

  // The signer first: if the key is missing or wrong, nothing else is built.
  const signer: Signer =
    cfg.mode === 'live' ? LiveSigner.fromEnv(cfg, log.child('signer'), env) : new DryRunSigner(log.child('signer'), cfg.payoutAddress);
  const exchange = new HyperliquidExchange({ apiUrl: cfg.hlApiUrl, wsUrl: cfg.hlWsUrl, clock: systemClock, log: log.child('hl') });
  const chain = cfg.tokenAddress
    ? new ElysiumChain({ rpcUrl: cfg.elysiumRpc, token: cfg.tokenAddress, hook: cfg.hookAddress, poolId: cfg.poolId, log: log.child('elysium') })
    : null;
  const tokenFeed = cfg.tokenAddress ? new MontraFeed({ baseUrl: cfg.montraApi, token: cfg.tokenAddress }) : null;
  return { exchange, chain, tokenFeed, signer, demo: null };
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
 * Starts the keeper: takes the lease, settles anything left over from the
 * last run, then starts the loops. Boot order matters and is deliberate:
 * open sends, then the payout ledger, then the holder index, then wallets,
 * then the liquidation sweep.
 */
/**
 * `env` is where the keys are read from. Whoever reads a key removes it from
 * `env`, so a caller that may have to try again (a keeper waiting for another
 * to hand over the database) passes a fresh copy each time.
 */
export async function startKeeper(cfg: KeeperConfig, logger?: Logger, env: NodeJS.ProcessEnv = process.env): Promise<KeeperHandle> {
  const log = logger ?? createLogger(cfg.logLevel, 'keeper');
  const db = openDb(cfg.dbPath, cfg.mode);
  let adapters: Adapters;
  try {
    adapters = buildAdapters(cfg, log, env);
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
    exchange: adapters.exchange,
    chain: adapters.chain,
    tokenFeed: adapters.tokenFeed,
    signer: adapters.signer,
    mids: new MidsFeed(adapters.exchange, systemClock, log.child('mids')),
    isKilled: killFileCheck(cfg.killFile),
  };
  const jobs = buildJobs(ctx);
  // The database first. A keeper that cannot have it yet is a standby: it must
  // reach nothing outside (the collector asks Relay a question as it is built).
  try {
    jobs.housekeeping.acquireLease();
  } catch (e) {
    ctx.exchange.close();
    db.close();
    throw e;
  }
  // Like the signer: if the dev wallet's key is missing or wrong, nothing is started.
  let collector: Collector | null;
  try {
    collector = buildCollector(ctx, env);
  } catch (e) {
    jobs.housekeeping.releaseLease();
    ctx.exchange.close();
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
    ctx.mids.stop();
    ctx.exchange.close();
    jobs.housekeeping.releaseLease();
    db.close();
    log.info('keeper stopped');
    resolveStopped();
  };

  log.info('keeper starting', {
    mode: cfg.mode,
    network: cfg.network,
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
      next: 'set TOKEN_ADDRESS in the keeper and the API when the token is live, then redeploy both',
    });
    if (cfg.collector.enabled) log.info('fee collector waiting: it starts once TOKEN_ADDRESS is set');
  }
  if (collector) {
    log.info('fee collector on', {
      mode: cfg.mode === 'live' ? 'LIVE: claims the fees and sends them through Relay to the payout wallet' : 'rehearsal: reads and reports, signs nothing',
      dev: cfg.collector.devAddress,
      everyMinutes: cfg.collector.everyMinutes,
      minClaimHype: cfg.collector.minClaimHype,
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
  if (pause.paused) log.warn('keeper is PAUSED: nothing will be sent', { reason: pause.reason, hint: 'start once with KEEPER_RESUME=1 to clear' });

  ctx.mids.start();
  if (adapters.demo) {
    seedDemo(ctx);
    hydrateDemo(ctx, adapters.demo);
  }
  // Seed mids over REST so the first estimates do not wait on the stream.
  await step(log, 'mids', async () => {
    if (!adapters.demo && Object.keys(ctx.mids.get()).length === 0) await ctx.mids.fallbackTick();
  });

  // A first catch-up of the holder index can take minutes. The lease is kept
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
  await step(log, 'replay payout ledger', () => jobs.treasury.runOnce());
  await step(log, 'token snapshot', () => snapshotToken(ctx, jobs));
  await step(log, 'holder index', async () => {
    const r = await jobs.indexer.runOnce();
    if (r) log.info('holder index caught up', { block: r.cursor, logs: r.logs, supplyOk: r.supplyOk });
  });
  await step(log, 'wallet sync', () => {
    const stats = jobs.monitor.syncWallets();
    jobs.monitor.repollAll();
    log.info('watching wallets', { ...jobs.monitor.classCounts(), covered: stats.holdersCovered });
  });
  void step(log, 'liquidation sweep', async () => {
    const n = await jobs.liquidations.sweep();
    if (n > 0) log.info('liquidation sweep found new episodes', { n });
  });

  /* ---- loops ---- */
  const demo = cfg.mode === 'demo';
  stops.push(
    every(log, 'monitor', 250, () => jobs.monitor.tick()),
    every(log, 'resolve sends', 5_000, () => jobs.sender.resolveOpen(), true),
    every(log, 'treasury', demo ? 5_000 : 20_000, () => jobs.treasury.runOnce(), true),
    every(log, 'indexer', 10_000, () => jobs.indexer.runOnce(), true),
    every(log, 'wallet sync', MINUTE, () => jobs.monitor.syncWallets()),
    every(log, 'refunds', 30_000, () => jobs.refunds.runOnce(), true),
    every(log, 'post-rescue watch', 5 * MINUTE, () => jobs.rescue.postRescueWatch(), true),
    every(log, 'liquidation sweep', 6 * HOUR, () => jobs.liquidations.sweep(), true),
    every(log, 'token snapshot', demo ? MINUTE : 5 * MINUTE, () => snapshotToken(ctx, jobs), true),
    ...(collector ? [every(log, 'collector', 30_000, () => collector.tick(), true)] : []),
    every(log, 'status', MINUTE, () => {
      const p = pauseInfo(db);
      log.info('status', {
        ...jobs.monitor.classCounts(),
        weightPerMin: ctx.exchange.weightPerMin(),
        midsStale: ctx.mids.isStale(),
        // The stream alone: quiet while prices still arrive over REST means Hyperliquid is pushing them slowly.
        streamQuiet: ctx.mids.streamQuiet(),
        paused: p.paused,
      });
    }),
  );

  if (adapters.demo) {
    ticker = new DemoTicker(ctx, adapters.demo, { monitor: jobs.monitor, treasury: jobs.treasury, refunds: jobs.refunds });
    ticker.start();
  }
  jobs.housekeeping.heartbeat();
  log.info('keeper running');
  return { ctx, jobs, collector, stopped, stop };
}

/** Token card, averaged price and unclaimed fees. The card also tells the chain adapter which pool to read fees for. */
async function snapshotToken(ctx: Ctx, jobs: KeeperJobs): Promise<void> {
  const chain = ctx.chain;
  await jobs.housekeeping.snapshotToken((card) => {
    if (chain instanceof ElysiumChain) chain.setPool(card.hook, card.poolId);
  });
}
