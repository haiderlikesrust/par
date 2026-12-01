import { FakeClock } from '../src/adapters/fake/clock';
import { Collector, type CollectorDeps } from '../src/collector/collector';
import {
  RelayRefusal,
  WouldRevert,
  type CollectorSettings,
  type EvmWallet,
  type FeeSource,
  type Hex,
  type PayoutLedger,
  type PoolFacts,
  type PreparedTx,
  type Relay,
  type RelayQuote,
  type RelayState,
  type TxLog,
  type TxReceipt,
  type TxRequest,
} from '../src/collector/types';
import { openDb, type Store } from '../src/db';
import { silentLogger } from '../src/log';
import { addr } from './helpers';

/**
 * A pretend Elysium, Relay and payout wallet, joined up the way the real
 * ones are: a claim pays the dev wallet, a deposit to Relay's router leaves
 * it, and Relay then pays USDC into the payout wallet's ledger. No key is
 * involved anywhere.
 */

export const DEV = addr(0xde5);
export const PAYOUT = addr(0xaa);
export const HOOK = addr(0x400c);
export const ROUTER = addr(0x7e1a);

export const HYPE = 10n ** 18n;
/** What every pretend transaction costs in gas. */
export const GAS = 2n * 10n ** 14n;
/** The fee cap per unit of gas the pretend chain quotes: 1 gwei. */
export const FEE_PER_GAS = 10n ** 9n;
/** HYPE's price on the pretend Hyperliquid. */
export const PX = 50;
/** What the pretend Relay keeps of a transfer. */
export const RELAY_FEE = 0.002;

type Effect = (req: TxRequest) => { ok: boolean; logs: TxLog[] };

export class FakeWallet implements EvmWallet {
  balance: bigint;
  nonce = 0;
  /** Set to make the next broadcasts fail without the transaction being lost. */
  dropBroadcasts = 0;
  /** Set to make `prepare` fail as a node that is down would. */
  simulationError: string | null = null;
  /** Set to make `prepare` find that the transaction would revert. */
  wouldRevert: string | null = null;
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

  async maxFeePerGasWei(): Promise<bigint> {
    return FEE_PER_GAS;
  }

  async prepare(req: TxRequest): Promise<PreparedTx> {
    if (this.simulationError) throw new Error(this.simulationError);
    if (this.wouldRevert) throw new WouldRevert(this.wouldRevert);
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

/** The payout wallet's ledger: only what is written here has "arrived". */
export class FakePayout implements PayoutLedger {
  readonly arrivals: { hash: string; micro: number; time: number }[] = [];
  down = false;

  async inbound(sinceMs: number): Promise<{ hash: string; micro: number; time: number }[]> {
    if (this.down) throw new Error('hyperliquid is not answering');
    return this.arrivals.filter((a) => a.time >= sinceMs);
  }

  total(): number {
    return this.arrivals.reduce((s, a) => s + a.micro, 0);
  }
}

/** What the pretend Relay does once a deposit for one of its orders is in a block. */
export type Outcome = 'deliver' | 'refund' | 'fail' | 'ignore';

interface Order {
  requestId: Hex;
  amountWei: bigint;
  data: Hex;
  expectedMicro: number;
  minimumMicro: number;
  state: RelayState;
}

export class FakeRelay implements Relay {
  /** Share of the HYPE's worth Relay keeps. */
  fee = RELAY_FEE;
  /** Set to make a quote an answer the collector must refuse. */
  refuse: string | null = null;
  /** Set to make every call fail as an unreachable API would. */
  down = false;
  /** What happens to the next funded orders, in turn; then `deliver`. */
  next: Outcome[] = [];
  /** How much of what was expected is really delivered. */
  deliverShare = 1;
  /** When true the status names a transfer the ledger shows under another name. */
  misnameHash = false;
  /** When true the status says delivered before the ledger shows anything; `settleLate` then writes it. */
  ledgerLag = false;
  readonly orders: Order[] = [];
  /** Orders asked for only to see whether Relay would take a transfer. Never funded. */
  readonly probes: { amountWei: bigint; slippageBps: number }[] = [];
  /** Orders asked for in order to fund them. */
  readonly quotes: { amountWei: bigint; slippageBps: number }[] = [];
  readonly statusCalls: string[] = [];
  private readonly late: (() => void)[] = [];
  private readonly payout: FakePayout;
  private readonly now: () => number;

  constructor(payout: FakePayout, now: () => number) {
    this.payout = payout;
    this.now = now;
  }

  private worthMicro(amountWei: bigint): number {
    return Math.floor((Number(amountWei / 10n ** 10n) / 1e8) * PX * (1 - this.fee) * 1e6);
  }

  /** An order asked for to see whether Relay would take a transfer. It is answered like any other and never kept. */
  async probe(amountWei: bigint, slippageBps: number): Promise<RelayQuote> {
    if (this.down) throw new Error('Relay could not be reached');
    if (this.refuse) throw new RelayRefusal(this.refuse);
    this.probes.push({ amountWei, slippageBps });
    const n = this.probes.length;
    const expectedMicro = this.worthMicro(amountWei);
    return {
      requestId: `0x${'9'.repeat(8)}${n.toString(16).padStart(56, '0')}` as Hex,
      tx: { to: ROUTER, data: `0x0bad${n.toString(16).padStart(8, '0')}` as Hex, valueWei: amountWei },
      expectedMicro,
      minimumMicro: Math.floor(expectedMicro * (1 - slippageBps / 10_000)),
    };
  }

  async quote(amountWei: bigint, slippageBps: number): Promise<RelayQuote> {
    if (this.down) throw new Error('Relay could not be reached');
    if (this.refuse) throw new RelayRefusal(this.refuse);
    this.quotes.push({ amountWei, slippageBps });
    const n = this.orders.length + 1;
    const requestId = `0x${n.toString(16).padStart(64, '0')}` as Hex;
    const expectedMicro = this.worthMicro(amountWei);
    const minimumMicro = Math.floor(expectedMicro * (1 - slippageBps / 10_000));
    const data = `0xfeed${n.toString(16).padStart(8, '0')}` as Hex;
    this.orders.push({ requestId, amountWei, data, expectedMicro, minimumMicro, state: { state: 'waiting' } });
    return { requestId, tx: { to: ROUTER, data, valueWei: amountWei }, expectedMicro, minimumMicro };
  }

  async status(requestId: string): Promise<RelayState> {
    if (this.down) throw new Error('Relay could not be reached');
    this.statusCalls.push(requestId);
    return this.orders.find((o) => o.requestId === requestId)?.state ?? { state: 'waiting' };
  }

  /** Called by the pretend chain when a deposit to the router lands. */
  onDeposit(req: TxRequest): void {
    const order = this.orders.find((o) => o.data === req.data);
    if (!order) return;
    const outcome = this.next.shift() ?? 'deliver';
    if (outcome === 'ignore') return;
    if (outcome === 'refund') {
      order.state = { state: 'refunded', reason: 'the fill failed' };
      return;
    }
    if (outcome === 'fail') {
      order.state = { state: 'failed', reason: 'the refund address is blocked' };
      return;
    }
    const n = this.orders.indexOf(order) + 1;
    const hash = `0xf111${n.toString(16).padStart(60, '0')}`;
    const micro = Math.floor(order.expectedMicro * this.deliverShare);
    const write = (): void => {
      this.payout.arrivals.push({ hash, micro, time: this.now() });
    };
    order.state = { state: 'delivered', hashes: [this.misnameHash ? `0xother${n}` : hash] };
    if (this.ledgerLag) this.late.push(write);
    else write();
  }

  /** The ledger catches up with what Relay already reported. */
  settleLate(): void {
    for (const write of this.late.splice(0)) write();
  }
}

export interface Chains {
  db: Store;
  clock: FakeClock;
  wallet: FakeWallet;
  relay: FakeRelay;
  payout: FakePayout;
  fees: FeeSource & { claimable: bigint; trouble: string | null; claimReverts: boolean };
  /** What the dev wallet held before anything was collected. */
  own: bigint;
  facts: PoolFacts | null;
  killed: boolean;
  px: number | null;
  /** Deposits to the router that revert on chain, counted down. */
  depositReverts: number;
}

export function makeChains(opts: { own?: bigint; claimable?: bigint } = {}): Chains {
  const clock = new FakeClock(1_800_000_000_000);
  const db = openDb(':memory:', 'live');
  const own = opts.own ?? HYPE / 10n;
  const payout = new FakePayout();
  const relay = new FakeRelay(payout, () => clock.now());

  const c: Chains = {
    db,
    clock,
    payout,
    relay,
    own,
    facts: { recipient: DEV, quoteNative: true },
    killed: false,
    px: PX,
    depositReverts: 0,
    wallet: undefined as unknown as FakeWallet,
    fees: undefined as unknown as Chains['fees'],
  };

  const claimLog = (amount: bigint): TxLog => ({ address: HOOK, topics: ['0xc1a1ed'], data: `0x${amount.toString(16)}` as Hex });
  c.wallet = new FakeWallet(own, (req) => {
    if (req.to === HOOK) {
      if (c.fees.claimReverts) return { ok: false, logs: [] };
      const paid = c.fees.claimable;
      c.fees.claimable = 0n;
      c.wallet.balance += paid;
      return { ok: true, logs: [claimLog(paid)] };
    }
    if (req.to === ROUTER) {
      if (c.depositReverts > 0) {
        c.depositReverts--;
        return { ok: false, logs: [] };
      }
      c.wallet.balance -= req.valueWei;
      c.relay.onDeposit(req);
      return { ok: true, logs: [] };
    }
    return { ok: false, logs: [] };
  });

  c.fees = {
    claimable: opts.claimable ?? 10n * HYPE,
    trouble: null,
    claimReverts: false,
    problem: async () => c.fees.trouble,
    claimableWei: async () => c.fees.claimable,
    claimRequest: () => ({ to: HOOK, data: '0xc1a1' as Hex, valueWei: 0n }),
    claimedWei: (receipt: TxReceipt) => {
      const log = receipt.logs.find((l) => l.address === HOOK);
      return log ? BigInt(log.data) : null;
    },
  };
  return c;
}

export const SETTINGS: CollectorSettings = {
  devAddress: DEV,
  payoutAddress: PAYOUT,
  minClaimWei: HYPE,
  everyMs: 5 * 60_000,
  maxSlippagePct: 1,
  maxOrderUsd: 2000,
};

export function makeCollector(c: Chains, over: Partial<Omit<CollectorDeps, 'settings'>> & { settings?: Partial<CollectorSettings> } = {}): Collector {
  const { settings, ...rest } = over;
  return new Collector({
    db: c.db,
    clock: c.clock,
    log: silentLogger,
    isKilled: () => c.killed,
    live: true,
    elysium: c.wallet,
    relayWallet: c.wallet,
    fees: c.fees,
    relay: c.relay,
    payout: c.payout,
    referencePx: () => c.px,
    poolFacts: () => c.facts,
    ...rest,
    settings: { ...SETTINGS, ...settings },
  });
}

export const TICK_MS = 30_000;

/** Runs the collector the way the keeper does, a pass every 30 seconds, until nothing is in flight. */
export async function runToEnd(c: Chains, collector: Collector, maxTicks = 60): Promise<number> {
  for (let i = 1; i <= maxTicks; i++) {
    await collector.tick();
    if (i > 1 && collector.batches('active').length === 0) return i;
    c.clock.advance(TICK_MS);
  }
  return maxTicks;
}

export interface BatchView {
  id: number;
  status: string;
  stage: string;
  error: string | null;
  claimed_wei: string | null;
  usdc_micro: number | null;
}

export const batchOf = (c: Chains, id = 1): BatchView | undefined => c.db.get<BatchView>('SELECT * FROM fee_batches WHERE id = ?', id);

export interface TransferView {
  seq: number;
  status: string;
  amount_wei: string;
  out_micro: number;
  note: string | null;
  request_id: string;
}

export const transfersOf = (c: Chains, id = 1): TransferView[] =>
  c.db.all<TransferView>('SELECT seq, status, amount_wei, out_micro, note, request_id FROM fee_transfers WHERE batch_id = ? ORDER BY seq', id);
