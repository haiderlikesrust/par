import { FakeClock } from '../src/adapters/fake/clock';
import { Collector, type CollectorDeps } from '../src/collector/collector';
import type {
  Bridge,
  CollectorSettings,
  Core,
  CoreFill,
  CoreResult,
  EvmWallet,
  FeeSource,
  Hex,
  HypeMarket,
  PoolFacts,
  PreparedTx,
  SellOrder,
  TxLog,
  TxReceipt,
  TxRequest,
  Withdrawal,
} from '../src/collector/types';
import { openDb, type Store } from '../src/db';
import { silentLogger } from '../src/log';
import { addr } from './helpers';

/**
 * A pretend Elysium, HyperEVM and Hyperliquid, joined up the way the real
 * ones are: a claim pays the wallet, a withdrawal leaves one chain and can be
 * released on the other, HYPE sent to the system address shows up as a spot
 * balance, and a sell turns it into USDC. No key is involved anywhere.
 */

export const DEV = addr(0xde5);
export const PAYOUT = addr(0xaa);
export const HOOK = addr(0x400c);
export const ARBSYS = addr(0x64);
export const OUTBOX = addr(0x0b0c);
export const TO_CORE = addr(0x2222);

export const HYPE = 10n ** 18n;
/** What every pretend transaction costs in gas, and the ceiling quoted for it. */
export const GAS = 2n * 10n ** 14n;
export const GAS_CEILING = 5n * 10n ** 14n;
export const MARKET: HypeMarket = { coin: '@107', assetId: 10_107, szDecimals: 2, weiDecimals: 8 };
export const FEE_RATE = 0.0004;

type Effect = (req: TxRequest) => { ok: boolean; logs: TxLog[] };

export class FakeWallet implements EvmWallet {
  balance: bigint;
  nonce = 0;
  /** Set to make the next broadcasts fail without the transaction being lost. */
  dropBroadcasts = 0;
  /** Set to make `prepare` throw, as a reverting simulation would. */
  simulationError: string | null = null;
  /** False holds transactions in the mempool until `mineAll` is called. */
  autoMine = true;
  readonly prepared: (PreparedTx & { req: TxRequest })[] = [];
  readonly broadcasts: Hex[] = [];
  readonly mined: (PreparedTx & { req: TxRequest; ok: boolean })[] = [];
  private readonly receipts = new Map<string, TxReceipt>();
  private readonly pool = new Map<string, PreparedTx & { req: TxRequest }>();
  private readonly effect: Effect;
  private counter = 0;

  constructor(balance: bigint, effect: Effect) {
    this.balance = balance;
    this.effect = effect;
  }

  async balanceWei(): Promise<bigint> {
    return this.balance;
  }

  async nextNonce(): Promise<number> {
    return this.nonce;
  }

  async maxCostWei(): Promise<bigint> {
    return GAS_CEILING;
  }

  async prepare(req: TxRequest): Promise<PreparedTx> {
    if (this.simulationError) throw new Error(this.simulationError);
    const n = ++this.counter;
    const tx = { raw: `0xraw${n.toString(16)}` as Hex, hash: `0xhash${n.toString(16).padStart(4, '0')}` as Hex, nonce: this.nonce, req };
    this.prepared.push(tx);
    return { raw: tx.raw, hash: tx.hash, nonce: tx.nonce };
  }

  async broadcast(raw: Hex): Promise<void> {
    this.broadcasts.push(raw);
    if (this.dropBroadcasts > 0) {
      this.dropBroadcasts--;
      throw new Error('connection reset');
    }
    const tx = this.prepared.find((p) => p.raw === raw);
    if (!tx) throw new Error('unknown transaction');
    if (this.receipts.has(tx.hash)) throw new Error('already known');
    this.pool.set(tx.hash, tx);
    if (this.autoMine) this.mineAll();
  }

  mineAll(): void {
    for (const tx of [...this.pool.values()].sort((a, b) => a.nonce - b.nonce)) {
      this.pool.delete(tx.hash);
      // A nonce is used once: a second transaction at it is simply never mined.
      if (tx.nonce !== this.nonce) continue;
      this.nonce++;
      this.balance -= GAS;
      const out = this.effect(tx.req);
      this.receipts.set(tx.hash, { ok: out.ok, gasCostWei: GAS, logs: out.logs });
      this.mined.push({ ...tx, ok: out.ok });
    }
  }

  async receipt(hash: Hex): Promise<TxReceipt | null> {
    return this.receipts.get(hash) ?? null;
  }
}

/** How a pretend exchange action behaves. `lost` applies it and then loses the answer. */
export type Behaviour = 'ok' | 'lost' | 'timeout' | 'refuse';

export class FakeCore implements Core {
  mode = 'standard';
  book_: { bid: number; ask: number } | null = { bid: 50, ask: 50.05 };
  ref: number | null = 50;
  hypeBal: number;
  usdcBal: number;
  perpBal: number;
  sellBehaviour: Behaviour = 'ok';
  perpBehaviour: Behaviour = 'ok';
  sendBehaviour: Behaviour = 'ok';
  /** Ledger entries are hidden while this is set, as a lagging indexer would. */
  ledgerLag = false;
  readonly orders: SellOrder[] = [];
  readonly fills_: CoreFill[] = [];
  readonly perpMoves: number[] = [];
  readonly sends: { destination: string; micro: number }[] = [];
  readonly signed: string[] = [];
  private readonly usedNonces = new Set<number>();
  private readonly clock: FakeClock;

  constructor(clock: FakeClock, own: { hype: number; usdc: number; perp: number }) {
    this.clock = clock;
    this.hypeBal = own.hype;
    this.usdcBal = own.usdc;
    this.perpBal = own.perp;
  }

  async accountMode(): Promise<string> {
    return this.mode;
  }
  async market(): Promise<HypeMarket> {
    return MARKET;
  }
  async book(): Promise<{ bid: number; ask: number } | null> {
    return this.book_;
  }
  async referencePx(): Promise<number | null> {
    return this.ref;
  }
  async spotHype(): Promise<number> {
    return this.hypeBal;
  }
  async spotUsdc(): Promise<number> {
    return this.usdcBal;
  }
  async perpWithdrawable(): Promise<number> {
    return this.perpBal;
  }
  async fills(sinceMs: number): Promise<CoreFill[]> {
    return this.fills_.filter((f) => f.time >= sinceMs);
  }
  async hasToPerp(micro: number): Promise<boolean> {
    return !this.ledgerLag && this.perpMoves.includes(micro);
  }
  async hasSend(destination: string, micro: number): Promise<boolean> {
    return !this.ledgerLag && this.sends.some((s) => s.destination === destination && s.micro === micro);
  }

  /** The exchange takes a nonce once; a repeat is refused and changes nothing. */
  private run(kind: string, nonce: number, behaviour: Behaviour, apply: () => string | null): CoreResult {
    this.signed.push(kind);
    if (behaviour === 'timeout') return { ok: false, error: 'timeout', definite: false };
    if (behaviour === 'refuse') return { ok: false, error: `${kind} refused by the exchange`, definite: true };
    if (this.usedNonces.has(nonce)) return { ok: false, error: 'nonce already used', definite: true };
    this.usedNonces.add(nonce);
    const refusal = apply();
    if (refusal) return { ok: false, error: refusal, definite: true };
    return behaviour === 'lost' ? { ok: false, error: 'timeout', definite: false } : { ok: true };
  }

  async sell(order: SellOrder): Promise<CoreResult> {
    this.orders.push(order);
    return this.run('order', order.nonce, this.sellBehaviour, () => {
      const sz = Number(order.sz);
      const bid = this.book_?.bid ?? 0;
      if (bid < Number(order.limitPx)) return 'order 0: Order could not immediately match against any resting orders';
      if (sz > this.hypeBal + 1e-9) return 'order 0: Insufficient spot balance';
      const fee = sz * bid * FEE_RATE;
      this.hypeBal -= sz;
      this.usdcBal += sz * bid - fee;
      this.fills_.push({ cloid: order.cloid, sz, px: bid, feeUsdc: fee, time: this.clock.now() });
      return null;
    });
  }

  async toPerp(micro: number, nonce: number): Promise<CoreResult> {
    return this.run('usdClassTransfer', nonce, this.perpBehaviour, () => {
      if (micro / 1e6 > this.usdcBal + 1e-9) return 'Insufficient balance';
      this.usdcBal -= micro / 1e6;
      this.perpBal += micro / 1e6;
      this.perpMoves.push(micro);
      return null;
    });
  }

  async sendUsd(destination: string, micro: number, nonce: number): Promise<CoreResult> {
    return this.run('usdSend', nonce, this.sendBehaviour, () => {
      if (micro / 1e6 > this.perpBal + 1e-9) return 'Insufficient balance';
      this.perpBal -= micro / 1e6;
      this.sends.push({ destination, micro });
      return null;
    });
  }
}

export interface Chains {
  clock: FakeClock;
  db: Store;
  elysium: FakeWallet;
  hyperevm: FakeWallet;
  core: FakeCore;
  /** What the pool would pay if claimed now. */
  claimable: bigint;
  /** Whether a confirmed checkpoint covers the withdrawals made so far. */
  confirmed: boolean;
  spent: Set<string>;
  facts: PoolFacts | null;
  killed: boolean;
  /** What the fee source says is wrong with the pool, if anything. */
  feeProblem: string | null;
  bridgeCalls: number;
  fees: FeeSource;
  bridge: Bridge;
  settings: CollectorSettings;
  /** The wallet's own money before anything was collected. */
  own: { elysium: bigint; hyperevm: bigint; hype: number; usdc: number; perp: number };
}

const word = (n: bigint): Hex => `0x${n.toString(16).padStart(64, '0')}`;

export function makeChains(over: Partial<CollectorSettings> = {}): Chains {
  const clock = new FakeClock();
  const own = { elysium: 5n * HYPE, hyperevm: 2n * HYPE, hype: 3, usdc: 100, perp: 50 };
  const core = new FakeCore(clock, own);
  let position = 8000n;
  const withdrawals = new Map<string, bigint>();

  const c: Chains = {
    clock,
    db: openDb(':memory:', 'live'),
    core,
    claimable: 0n,
    confirmed: false,
    spent: new Set(),
    facts: { recipient: DEV, quoteNative: true },
    killed: false,
    feeProblem: null,
    bridgeCalls: 0,
    own,
    settings: { devAddress: DEV, payoutAddress: PAYOUT, minClaimWei: HYPE, everyMs: 24 * 3_600_000, maxSlippagePct: 1, maxOrderUsd: 2_000, ...over },
  } as Chains;

  c.elysium = new FakeWallet(own.elysium, (req) => {
    if (req.to === HOOK) {
      const paid = c.claimable;
      c.claimable = 0n;
      c.elysium.balance += paid;
      return { ok: true, logs: [{ address: HOOK, topics: ['0xc1a1'], data: word(paid) }] };
    }
    if (req.to === ARBSYS) {
      if (req.valueWei > c.elysium.balance) return { ok: false, logs: [] };
      c.elysium.balance -= req.valueWei;
      const p = position++;
      withdrawals.set(p.toString(), req.valueWei);
      return { ok: true, logs: [{ address: ARBSYS, topics: ['0x1211', word(p)], data: word(req.valueWei) }] };
    }
    return { ok: false, logs: [] };
  });

  c.hyperevm = new FakeWallet(own.hyperevm, (req) => {
    if (req.to === OUTBOX) {
      const p = BigInt(req.data).toString();
      if (c.spent.has(p)) return { ok: false, logs: [] };
      c.spent.add(p);
      c.hyperevm.balance += withdrawals.get(p) ?? 0n;
      return { ok: true, logs: [] };
    }
    if (req.to === TO_CORE) {
      if (req.valueWei > c.hyperevm.balance) return { ok: false, logs: [] };
      c.hyperevm.balance -= req.valueWei;
      // Hyperliquid keeps 8 decimals; anything finer would be burned.
      core.hypeBal += Number(req.valueWei / 10n ** 10n) / 1e8;
      return { ok: true, logs: [] };
    }
    return { ok: false, logs: [] };
  });

  c.fees = {
    problem: async () => c.feeProblem,
    claimableWei: async () => c.claimable,
    claimRequest: () => ({ to: HOOK, data: '0xc1a1', valueWei: 0n }),
    claimedWei: (r) => {
      const log = r.logs.find((l) => l.address === HOOK);
      return log ? BigInt(log.data) : null;
    },
    withdrawRequest: (valueWei) => ({ to: ARBSYS, data: '0x1211', valueWei }),
    withdrawalIn: (r): Withdrawal | null => {
      const log = r.logs.find((l) => l.address === ARBSYS);
      if (!log) return null;
      return {
        position: BigInt(log.topics[1] ?? '0x0').toString(),
        caller: DEV,
        destination: DEV,
        l2Block: '1',
        l1Block: '1',
        timestamp: '1',
        valueWei: BigInt(log.data).toString(),
        data: '0x',
      };
    },
  };

  c.bridge = {
    isSpent: async (p) => {
      c.bridgeCalls++;
      return c.spent.has(p);
    },
    releaseRequest: async (w) => {
      c.bridgeCalls++;
      return c.confirmed ? { to: OUTBOX, data: word(BigInt(w.position)), valueWei: 0n } : null;
    },
    toCoreRequest: (valueWei) => ({ to: TO_CORE, data: '0x', valueWei }),
  };

  return c;
}

export function makeCollector(c: Chains, over: Partial<CollectorDeps> = {}): Collector {
  return new Collector({
    db: c.db,
    clock: c.clock,
    log: silentLogger,
    isKilled: () => c.killed,
    settings: c.settings,
    live: true,
    elysium: c.elysium,
    hyperevm: c.hyperevm,
    fees: c.fees,
    bridge: c.bridge,
    core: c.core,
    poolFacts: () => c.facts,
    ...over,
  });
}

export const stageOf = (c: Chains, id = 1): string =>
  c.db.get<{ stage: string; status: string }>('SELECT stage, status FROM collections WHERE id = ?', id)?.stage ?? 'none';

export const statusOf = (c: Chains, id = 1): string =>
  c.db.get<{ status: string }>('SELECT status FROM collections WHERE id = ?', id)?.status ?? 'none';

/**
 * Runs the collector until the batch is finished or `limit` passes are used,
 * moving the clock on between passes. `restart` builds a fresh collector on
 * the same database before every pass, as a crash and restart would.
 */
export async function runToEnd(c: Chains, opts: { restart?: boolean; limit?: number; stepMs?: number } = {}): Promise<number> {
  let collector = makeCollector(c);
  const limit = opts.limit ?? 400;
  for (let pass = 1; pass <= limit; pass++) {
    if (opts.restart) collector = makeCollector(c);
    await collector.tick();
    const status = statusOf(c);
    if (status === 'done' || status === 'empty' || status === 'stuck') return pass;
    // The bridge takes about a day: jump most of it once, then move in small steps.
    const stage = stageOf(c);
    c.clock.advance(stage === 'bridge' && !c.confirmed ? 21 * 3_600_000 : (opts.stepMs ?? 31_000));
    if (stage === 'bridge') c.confirmed = true;
  }
  return limit;
}
