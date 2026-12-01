import { MIN_ORDER_NOTIONAL_USD, plain } from '@parry/shared';
import type { Store } from '../db';
import type { Logger } from '../log';
import type { Clock } from '../ports';
import { HOUR, MINUTE, errMsg, norm } from '../util';
import { CollectorStore, type BatchRow, type OrderRow, type TxRow } from './store';
import type {
  Bridge,
  CollectorSettings,
  Core,
  CoreResult,
  EvmChain,
  EvmWallet,
  FeeSource,
  Hex,
  HypeMarket,
  PoolFacts,
  TxReceipt,
  TxRequest,
  Withdrawal,
} from './types';

/** Montra's RPC treats a withdrawal under 0.001 HYPE as low-value traffic. */
export const MIN_WITHDRAW_WEI = 10n ** 15n;
/** A withdrawal waits about a day for the rollup; looking earlier only spends requests. */
const BRIDGE_FIRST_CHECK_MS = 20 * HOUR;
const BRIDGE_RECHECK_MS = 30 * MINUTE;
/** A transaction not yet in a block is sent again, unchanged, this often. */
const REBROADCAST_MS = 3 * MINUTE;
/** After this long without landing it is signed afresh, with current fees. */
const RESIGN_MS = 20 * MINUTE;
/** A nonce that moved on without our receipt showing: how long the receipt is given to appear. */
const NONCE_GRACE_MS = 10 * MINUTE;
/** Hyperliquid credits a transfer from HyperEVM a moment after its block. */
const CORE_CREDIT_WAIT_MS = 20_000;
const CORE_CREDIT_GIVE_UP_MS = 30 * MINUTE;
/** An immediate-or-cancel order with no fill showing after this long did not fill. */
const ORDER_SETTLE_MS = 60_000;
const PREFLIGHT_EVERY_MS = 10 * MINUTE;
const REPORT_EVERY_MS = HOUR;
const WARN_EVERY_MS = 10 * MINUTE;
/** Definite refusals from Hyperliquid before a batch is set aside for a person to look at. */
const MAX_REFUSALS = 3;
const CENT_MICRO = 10_000;

/** Something a retry will not fix. The batch is set aside until a person clears it. */
class Stuck extends Error {}

export interface CollectorDeps {
  db: Store;
  clock: Clock;
  log: Logger;
  isKilled(): boolean;
  settings: CollectorSettings;
  /** False in a rehearsal: everything is read and reported, nothing is signed. */
  live: boolean;
  elysium: EvmWallet;
  hyperevm: EvmWallet;
  fees: FeeSource;
  bridge: Bridge;
  core: Core;
  poolFacts(): PoolFacts | null;
}

type TxOutcome = { state: 'wait' } | { state: 'mined'; receipt: TxReceipt } | { state: 'reverted'; receipt: TxReceipt };

/** Wei to HYPE as a number, exact to 8 decimals. */
export const hype = (wei: bigint): number => Number(wei / 10n ** 10n) / 1e8;

const floorTo = (n: number, decimals: number): number => {
  const f = 10 ** decimals;
  return Math.floor(n * f + 1e-9) / f;
};

/**
 * A sell's limit price under Hyperliquid's spot rules: five significant
 * figures and at most `8 - szDecimals` decimals. Rounded UP, so rounding can
 * only make the order stricter than the slippage cap, never looser.
 */
export function sellLimit(px: number, szDecimals: number): string {
  if (!(px > 0)) throw new Error(`price must be positive: ${px}`);
  const maxDecimals = Math.max(0, 8 - szDecimals);
  // Digits before the point; zero or less for a price under 1, which then keeps more decimals.
  const intDigits = Math.floor(Math.log10(px)) + 1;
  const decimals = Math.max(0, Math.min(maxDecimals, 5 - intDigits));
  const f = 10 ** decimals;
  return plain(Math.ceil(px * f - 1e-9) / f, decimals);
}

/** A 16-byte order id that says which batch and which order of it this is. */
export const cloidFor = (batchId: number, seq: number): Hex =>
  `0xc011ec70${batchId.toString(16).padStart(12, '0')}${seq.toString(16).padStart(12, '0')}`;

/**
 * Walks each batch of fees from the pool to the payout wallet, one step at a
 * time. Every step first re-reads what really happened (a receipt, a fill, a
 * ledger entry) and only then acts, so stopping and starting at any point
 * repeats nothing.
 */
export class Collector {
  private readonly d: CollectorDeps;
  private readonly store: CollectorStore;
  private blocked: string | null = 'not checked yet';
  private lastPreflight = Number.NEGATIVE_INFINITY;
  private lastReport = Number.NEGATIVE_INFINITY;
  private readonly lastBridgeCheck = new Map<number, number>();
  private readonly lastWarn = new Map<string, number>();
  private readonly refusals = new Map<string, number>();
  private running = false;

  constructor(deps: CollectorDeps) {
    this.d = deps;
    this.store = new CollectorStore(deps.db);
  }

  /** Why no new batch is being started, or null when all is well. */
  blockedReason(): string | null {
    return this.blocked;
  }

  batches(status: 'active' | 'stuck' | 'done' | 'empty'): BatchRow[] {
    return this.store.withStatus(status);
  }

  /** Puts a batch a person has looked at back to work. */
  retry(batchId: number): boolean {
    return this.store.unstick(batchId, this.d.clock.now());
  }

  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const now = this.d.clock.now();
      await this.preflight(now);
      if (!this.d.live) {
        await this.rehearse(now);
        return;
      }
      if (this.d.isKilled()) return;
      for (const batch of this.store.withStatus('active')) await this.advance(batch);
      await this.maybeStart();
      this.report(now);
    } finally {
      this.running = false;
    }
  }

  /* -------------------------------- checks -------------------------------- */

  private async preflight(now: number): Promise<void> {
    if (now - this.lastPreflight < PREFLIGHT_EVERY_MS) return;
    this.lastPreflight = now;
    const { settings, log } = this.d;
    const facts = this.d.poolFacts();
    let reason: string | null = null;
    if (norm(settings.devAddress) === norm(settings.payoutAddress)) {
      reason = 'the dev wallet and the payout wallet are the same address';
    } else if (!facts) {
      reason = 'the token has not been read from Montra yet';
    } else if (!facts.recipient) {
      reason = 'the pool recipient is not known yet';
    } else if (norm(facts.recipient) !== norm(settings.devAddress)) {
      reason = `the pool pays ${facts.recipient}, not the dev wallet`;
    } else if (facts.quoteNative !== true) {
      reason = facts.quoteNative === false ? 'the pool is not paired with HYPE' : 'what the pool is paired with is not known yet';
    } else {
      try {
        const mode = await this.d.core.accountMode();
        if (mode !== 'standard') {
          reason = `the dev wallet's Hyperliquid account is in ${mode} mode; it must be a plain standard account`;
        }
      } catch (e) {
        reason = `the dev wallet's Hyperliquid account could not be read: ${errMsg(e).slice(0, 120)}`;
      }
      if (reason === null) {
        try {
          reason = await this.d.fees.problem();
        } catch (e) {
          reason = `the pool could not be checked: ${errMsg(e).slice(0, 120)}`;
        }
      }
    }
    if (reason !== this.blocked) {
      if (reason) log.warn('collector: no new collection will start', { reason });
      else log.info('collector ready', { dev: settings.devAddress, payout: settings.payoutAddress });
    }
    this.blocked = reason;
  }

  /** In a rehearsal: say what would be done, and what would stop it, and touch nothing. */
  private async rehearse(now: number): Promise<void> {
    if (now - this.lastReport < REPORT_EVERY_MS) return;
    this.lastReport = now;
    const { settings, log } = this.d;
    const read = async <T>(fn: () => Promise<T>): Promise<T | null> => {
      try {
        return await fn();
      } catch {
        return null;
      }
    };
    const claimable = await read(() => this.d.fees.claimableWei());
    const px = await read(() => this.d.core.referencePx());
    const elysiumGas = await read(() => this.d.elysium.balanceWei());
    const hyperevmGas = await read(() => this.d.hyperevm.balanceWei());
    const enough = claimable !== null && claimable >= settings.minClaimWei;
    log.info('collector rehearsal: nothing is signed or sent', {
      claimableHype: claimable === null ? 'unreadable' : hype(claimable),
      worthUsd: claimable !== null && px ? Number((hype(claimable) * px).toFixed(2)) : 'unknown',
      minimumHype: hype(settings.minClaimWei),
      wouldClaimNow: enough && this.blocked === null,
      blockedBy: this.blocked ?? 'nothing',
      elysiumHypeForGas: elysiumGas === null ? 'unreadable' : hype(elysiumGas),
      hyperevmHypeForGas: hyperevmGas === null ? 'unreadable' : hype(hyperevmGas),
    });
  }

  private report(now: number): void {
    if (now - this.lastReport < REPORT_EVERY_MS) return;
    this.lastReport = now;
    const active = this.store.withStatus('active');
    const stuck = this.store.withStatus('stuck');
    if (active.length === 0 && stuck.length === 0) return;
    this.d.log.info('collector status', {
      inFlight: active.map((b) => `#${b.id}:${b.stage}`).join(' ') || 'none',
      stuck: stuck.map((b) => `#${b.id}:${b.stage}`).join(' ') || 'none',
    });
  }

  private warn(key: string, msg: string, fields: Record<string, unknown>): void {
    const now = this.d.clock.now();
    if (now - (this.lastWarn.get(key) ?? Number.NEGATIVE_INFINITY) < WARN_EVERY_MS) return;
    this.lastWarn.set(key, now);
    this.d.log.warn(msg, fields);
  }

  /* -------------------------------- driving ------------------------------- */

  private async maybeStart(): Promise<void> {
    const { settings, log, clock } = this.d;
    if (this.blocked) return;
    // A batch a person has not yet looked at stops new ones: problems should not pile up.
    if (this.store.withStatus('stuck').length > 0) return;
    // Elysium takes one transaction at a time from an account.
    if (this.store.withStatus('active').some((b) => b.stage === 'claim' || b.stage === 'withdraw')) return;
    const now = clock.now();
    const last = this.store.last();
    if (last && now - last.ts_created < settings.everyMs) return;
    const claimable = await this.d.fees.claimableWei();
    if (claimable === null || claimable < settings.minClaimWei) return;
    const id = this.store.create(now);
    log.info('collection started', { batch: id, claimableHype: hype(claimable) });
  }

  private async advance(batch: BatchRow): Promise<void> {
    try {
      switch (batch.stage) {
        case 'claim':
          return await this.claim(batch);
        case 'withdraw':
          return await this.withdraw(batch);
        case 'bridge':
          return await this.bridge(batch);
        case 'release':
          return await this.release(batch);
        case 'to_core':
          return await this.toCore(batch);
        case 'sell':
          return await this.sell(batch);
        case 'to_perp':
          return await this.toPerp(batch);
        case 'send':
          return await this.send(batch);
        case 'done':
          return;
      }
    } catch (e) {
      if (e instanceof Stuck) {
        this.store.stick(batch.id, this.d.clock.now(), `${batch.stage}: ${e.message}`);
        this.d.log.error('collection set aside: it needs a person to look', { batch: batch.id, stage: batch.stage, reason: e.message });
        return;
      }
      // Anything else (a node that is down, a rate limit) is tried again on the next pass.
      this.warn(`${batch.id}:${batch.stage}`, 'collection step will be retried', {
        batch: batch.id,
        stage: batch.stage,
        error: (errMsg(e).split('\n')[0] ?? '').slice(0, 240),
      });
    }
  }

  /**
   * Gets one transaction into a block exactly once. The signed bytes are
   * stored before they are sent, so after a crash the same transaction is
   * found again by its hash instead of a second one being made.
   */
  private async runTx(batch: BatchRow, step: string, chain: EvmChain, build: () => Promise<TxRequest>): Promise<TxOutcome> {
    const wallet = chain === 'elysium' ? this.d.elysium : this.d.hyperevm;
    const now = this.d.clock.now();
    const rows = this.store.txs(batch.id, step);

    // Any transaction ever signed for this step may be the one that landed.
    for (const row of [...rows].reverse()) {
      if (row.status === 'mined' || row.status === 'reverted') continue;
      const receipt = await wallet.receipt(row.hash as Hex);
      if (receipt) {
        this.store.markTx(row.id, now, receipt.ok ? 'mined' : 'reverted', receipt.gasCostWei);
        this.d.log.info('collector transaction mined', { batch: batch.id, step, chain, hash: row.hash, ok: receipt.ok });
        return { state: receipt.ok ? 'mined' : 'reverted', receipt };
      }
    }

    const open = rows.filter((r): r is TxRow => r.status === 'signed' || r.status === 'sent').at(-1);
    if (open) {
      const next = await wallet.nextNonce();
      if (next > open.nonce) {
        // The nonce has been used. If the receipt does not show soon, it was used by something else.
        if (now - open.ts_updated >= NONCE_GRACE_MS) this.store.markTx(open.id, now, 'dropped');
        return { state: 'wait' };
      }
      if (now - open.ts_created >= RESIGN_MS) {
        // Never landed, perhaps because fees moved past its cap. A fresh one takes the same nonce.
        this.store.markTx(open.id, now, 'dropped');
        return { state: 'wait' };
      }
      if (open.status === 'signed' || now - (open.ts_broadcast ?? 0) >= REBROADCAST_MS) await this.broadcast(wallet, open, batch.id, step);
      return { state: 'wait' };
    }

    const prepared = await wallet.prepare(await build());
    const id = this.store.addTx(batch.id, step, chain, prepared, now);
    const row = this.store.txs(batch.id, step).find((r) => r.id === id);
    if (row) await this.broadcast(wallet, row, batch.id, step);
    return { state: 'wait' };
  }

  private async broadcast(wallet: EvmWallet, row: TxRow, batchId: number, step: string): Promise<void> {
    try {
      await wallet.broadcast(row.raw as Hex);
      this.d.log.info('collector transaction sent', { batch: batchId, step, chain: row.chain, hash: row.hash, nonce: row.nonce });
    } catch (e) {
      // "Already known" is the usual answer to a repeat. The receipt, not this, decides what happened.
      this.d.log.debug('collector broadcast answer', { batch: batchId, step, error: (errMsg(e).split('\n')[0] ?? '').slice(0, 200) });
    }
    this.store.markBroadcast(row.id, this.d.clock.now());
  }

  /* --------------------------------- stages ------------------------------- */

  private async claim(b: BatchRow): Promise<void> {
    const out = await this.runTx(b, 'claim', 'elysium', async () => this.d.fees.claimRequest());
    if (out.state === 'wait') return;
    if (out.state === 'reverted') throw new Stuck('the claim transaction reverted');
    const claimed = this.d.fees.claimedWei(out.receipt);
    if (claimed === null) throw new Stuck('the claim was mined but its event was not found');
    const now = this.d.clock.now();
    if (claimed === 0n) {
      this.store.finish(b.id, now, 'empty', { claimed_wei: '0' });
      return;
    }
    this.store.setStage(b.id, now, 'withdraw', { claimed_wei: claimed.toString() });
    this.d.log.info('fees claimed', { batch: b.id, hype: hype(claimed) });
  }

  private async withdraw(b: BatchRow): Promise<void> {
    const { fees, elysium, settings } = this.d;
    let value = b.withdraw_wei ? BigInt(b.withdraw_wei) : null;
    if (value === null) {
      // What the claim paid, less the gas the claim cost and the most the withdrawal can cost.
      // The wallet's own HYPE is left as it was.
      const claimed = BigInt(b.claimed_wei ?? '0');
      const cost = await elysium.maxCostWei(fees.withdrawRequest(MIN_WITHDRAW_WEI));
      value = claimed - this.store.gasSpent(b.id, 'elysium') - cost;
      if (value < MIN_WITHDRAW_WEI) throw new Stuck(`the claim of ${hype(claimed)} HYPE does not cover gas and the bridge minimum`);
      this.store.patch(b.id, this.d.clock.now(), { withdraw_wei: value.toString() });
    }
    const amount = value;
    const out = await this.runTx(b, 'withdraw', 'elysium', async () => fees.withdrawRequest(amount));
    if (out.state === 'wait') return;
    if (out.state === 'reverted') throw new Stuck('the withdrawal transaction reverted');
    const w = fees.withdrawalIn(out.receipt);
    if (!w) throw new Stuck('the withdrawal was mined but its event was not found');
    if (norm(w.destination) !== norm(settings.devAddress) || BigInt(w.valueWei) !== amount || w.data !== '0x') {
      throw new Stuck('the withdrawal on chain is not the one that was signed');
    }
    this.store.setStage(b.id, this.d.clock.now(), 'bridge', { withdrawal: JSON.stringify(w) });
    this.d.log.info('withdrawal started: about a day to clear', { batch: b.id, hype: hype(amount), position: w.position });
  }

  private withdrawalOf(b: BatchRow): Withdrawal {
    if (!b.withdrawal) throw new Stuck('the withdrawal record is missing');
    return JSON.parse(b.withdrawal) as Withdrawal;
  }

  private async bridge(b: BatchRow): Promise<void> {
    const now = this.d.clock.now();
    if (now - b.ts_stage < BRIDGE_FIRST_CHECK_MS) return;
    if (now - (this.lastBridgeCheck.get(b.id) ?? Number.NEGATIVE_INFINITY) < BRIDGE_RECHECK_MS) return;
    this.lastBridgeCheck.set(b.id, now);
    const w = this.withdrawalOf(b);
    // Anyone may send the claim, and it pays only the destination.
    if (await this.d.bridge.isSpent(w.position)) {
      this.store.setStage(b.id, now, 'to_core');
      return;
    }
    if ((await this.d.bridge.releaseRequest(w)) === null) return;
    this.store.setStage(b.id, now, 'release');
    this.d.log.info('withdrawal cleared the rollup', { batch: b.id, position: w.position });
  }

  private async release(b: BatchRow): Promise<void> {
    const { bridge } = this.d;
    const w = this.withdrawalOf(b);
    const inFlight = this.store.txs(b.id, 'release').some((r) => r.status === 'signed' || r.status === 'sent');
    if (!inFlight && (await bridge.isSpent(w.position))) {
      this.store.setStage(b.id, this.d.clock.now(), 'to_core');
      return;
    }
    const out = await this.runTx(b, 'release', 'hyperevm', async () => {
      const req = await bridge.releaseRequest(w);
      if (!req) throw new Error('no confirmed checkpoint covers the withdrawal right now');
      return req;
    });
    if (out.state === 'wait') return;
    // Losing a race to someone else's claim reverts ours, and the HYPE still arrived.
    if (out.state === 'reverted' && !(await bridge.isSpent(w.position))) throw new Stuck('the claim on the outbox reverted');
    this.store.setStage(b.id, this.d.clock.now(), 'to_core');
    this.d.log.info('HYPE released on HyperEVM', { batch: b.id, hype: hype(BigInt(w.valueWei)) });
  }

  private async toCore(b: BatchRow): Promise<void> {
    const { bridge, hyperevm, core } = this.d;
    let value = b.core_wei ? BigInt(b.core_wei) : null;
    if (value === null) {
      const market = await core.market();
      // Hyperliquid keeps fewer decimals than the EVM, and burns what is finer.
      const unit = 10n ** BigInt(18 - market.weiDecimals);
      const arrived = BigInt(this.withdrawalOf(b).valueWei);
      const cost = await hyperevm.maxCostWei(bridge.toCoreRequest(unit));
      value = ((arrived - this.store.gasSpent(b.id, 'hyperevm') - cost) / unit) * unit;
      if (value <= 0n) throw new Stuck('nothing is left of the batch after gas on HyperEVM');
      if ((await hyperevm.balanceWei()) < value + cost) throw new Error('the bridged HYPE is not in the wallet on HyperEVM yet');
      this.store.patch(b.id, this.d.clock.now(), { core_wei: value.toString() });
    }
    const amount = value;
    const out = await this.runTx(b, 'to_core', 'hyperevm', async () => bridge.toCoreRequest(amount));
    if (out.state === 'wait') return;
    if (out.state === 'reverted') throw new Stuck('the transfer to Hyperliquid reverted');
    const now = this.d.clock.now();
    this.store.setStage(b.id, now, 'sell', { ts_core: now });
    this.d.log.info('HYPE moved to Hyperliquid', { batch: b.id, hype: hype(amount) });
  }

  /** Brings an order still marked as being placed to its real outcome. Returns true once it is settled. */
  private async settleOrder(b: BatchRow, order: OrderRow, market: HypeMarket, retry: boolean): Promise<boolean> {
    const { core, clock, log } = this.d;
    const now = clock.now();
    const fills = (await core.fills((b.ts_core ?? b.ts_stage) - MINUTE)).filter((f) => f.cloid !== null && f.cloid.toLowerCase() === order.cloid);
    if (fills.length > 0) {
      const sz = fills.reduce((s, f) => s + f.sz, 0);
      const net = fills.reduce((s, f) => s + f.sz * f.px - f.feeUsdc, 0);
      const micro = Math.max(0, Math.floor(net * 1e6));
      this.store.settleOrder(order.id, now, 'filled', plain(sz, market.szDecimals), micro, null);
      log.info('HYPE sold', { batch: b.id, hype: sz, usdc: micro / 1e6, avgPx: Number((net / sz).toFixed(4)) });
      return true;
    }
    if (now - order.ts_created >= ORDER_SETTLE_MS) {
      this.store.settleOrder(order.id, now, 'empty', '0', 0, order.note ?? 'no fill');
      return true;
    }
    if (retry) {
      // The same order under the same nonce: the exchange takes a nonce once, so this cannot sell twice.
      const res = await core.sell({ cloid: order.cloid as Hex, sz: order.sz, limitPx: order.limit_px, nonce: order.nonce });
      if (!res.ok && res.definite) this.store.settleOrder(order.id, now, 'placing', '0', 0, res.error);
    }
    return false;
  }

  private async sell(b: BatchRow): Promise<void> {
    const { core, settings, clock, log } = this.d;
    const now = clock.now();
    const since = b.ts_core ?? b.ts_stage;
    if (now - since < CORE_CREDIT_WAIT_MS) return;

    const market = await core.market();
    const target = floorTo(hype(BigInt(b.core_wei ?? '0')), market.szDecimals);

    const placing = this.store.orders(b.id).find((o) => o.status === 'placing');
    if (placing && !(await this.settleOrder(b, placing, market, true))) return;

    const orders = this.store.orders(b.id);
    const sold = orders.reduce((s, o) => s + Number(o.filled_sz), 0);
    const proceeds = orders.reduce((s, o) => s + o.usdc_micro, 0);
    const remaining = floorTo(target - sold, market.szDecimals);

    const book = await core.book();
    if (!book || !(book.bid > 0)) return;

    if (remaining * book.bid < MIN_ORDER_NOTIONAL_USD) {
      // What is left is under the exchange's smallest order: the sale is over.
      const forward = Math.floor(proceeds / CENT_MICRO) * CENT_MICRO;
      if (forward <= 0) {
        this.store.finish(b.id, now, 'done', { usdc_micro: 0, sent_micro: 0 });
        log.warn('collection finished with nothing to forward: the batch was under the smallest order', { batch: b.id, hype: target });
        return;
      }
      this.store.setStage(b.id, now, 'to_perp', { usdc_micro: forward });
      log.info('sale complete', { batch: b.id, hypeSold: sold, usdc: forward / 1e6 });
      return;
    }

    // Two guards on price: the spot book against the deeper perp market, and the order against the book.
    const slip = settings.maxSlippagePct / 100;
    const ref = await core.referencePx();
    if (ref === null || !(ref > 0)) return;
    if (book.bid < ref * (1 - slip)) {
      this.warn(`${b.id}:thin`, 'collector is waiting: the spot bid is too far under the perp price', {
        batch: b.id,
        bid: book.bid,
        perp: ref,
        allowedPct: settings.maxSlippagePct,
      });
      return;
    }

    let chunk = floorTo(Math.min(remaining, settings.maxOrderUsd / book.bid), market.szDecimals);
    if (chunk * book.bid < MIN_ORDER_NOTIONAL_USD) chunk = remaining;

    if ((await core.spotHype()) + 1e-9 < chunk) {
      if (now - since > CORE_CREDIT_GIVE_UP_MS) throw new Stuck('the wallet holds less HYPE on Hyperliquid than this batch moved there');
      return;
    }

    const failed = orders.filter((o) => o.status === 'empty' && o.note && o.note !== 'no fill').length;
    if (failed >= MAX_REFUSALS && sold === 0) {
      throw new Stuck(`Hyperliquid refused the sell order ${failed} times: ${orders.at(-1)?.note ?? ''}`);
    }

    const order = {
      cloid: cloidFor(b.id, orders.length + 1),
      nonce: this.store.nextNonce(now),
      sz: plain(chunk, market.szDecimals),
      limitPx: sellLimit(book.bid * (1 - slip), market.szDecimals),
    };
    // Written first: if the process dies after sending, the order is found again by its id.
    const id = this.store.addOrder(b.id, order, now);
    const res = await core.sell(order);
    if (!res.ok && res.definite) {
      // "Could not match" is the market moving, not a refusal: it is simply tried again at the new price.
      const note = /could not immediately match|no resting/i.test(res.error) ? 'no fill' : res.error;
      this.store.settleOrder(id, clock.now(), 'empty', '0', 0, note);
    }
  }

  /** One signed Hyperliquid action, sent until the ledger shows it or the exchange keeps refusing it. */
  private async coreStep(b: BatchRow, key: string, seen: () => Promise<boolean>, act: () => Promise<CoreResult>): Promise<boolean> {
    if (await seen()) {
      this.refusals.delete(key);
      return true;
    }
    const res = await act();
    if (res.ok) {
      this.refusals.delete(key);
      return true;
    }
    if (!res.definite) return false;
    const n = (this.refusals.get(key) ?? 0) + 1;
    this.refusals.set(key, n);
    if (n >= MAX_REFUSALS) throw new Stuck(`Hyperliquid refused: ${res.error.slice(0, 200)}`);
    this.warn(key, 'Hyperliquid refused a collector action; trying again', { batch: b.id, stage: b.stage, error: res.error.slice(0, 200) });
    return false;
  }

  private async toPerp(b: BatchRow): Promise<void> {
    const { core, clock, log } = this.d;
    const micro = b.usdc_micro ?? 0;
    if (micro <= 0) throw new Stuck('there are no proceeds to move');
    let nonce = b.perp_nonce;
    if (nonce === null) {
      nonce = this.store.nextNonce(clock.now());
      this.store.patch(b.id, clock.now(), { perp_nonce: nonce });
    }
    const fixed = nonce;
    const done = await this.coreStep(
      b,
      `${b.id}:to_perp`,
      () => core.hasToPerp(micro, b.ts_stage - MINUTE),
      async () => {
        if ((await core.spotUsdc()) + 1e-9 < micro / 1e6) return { ok: false, error: 'the sale proceeds are not in the spot balance yet', definite: false };
        return core.toPerp(micro, fixed);
      },
    );
    if (!done) return;
    this.store.setStage(b.id, clock.now(), 'send');
    log.info('proceeds moved to the perp balance', { batch: b.id, usdc: micro / 1e6 });
  }

  private async send(b: BatchRow): Promise<void> {
    const { core, clock, log, settings } = this.d;
    const micro = b.usdc_micro ?? 0;
    if (micro <= 0) throw new Stuck('there are no proceeds to send');
    let nonce = b.send_nonce;
    if (nonce === null) {
      nonce = this.store.nextNonce(clock.now());
      this.store.patch(b.id, clock.now(), { send_nonce: nonce });
    }
    const fixed = nonce;
    const done = await this.coreStep(
      b,
      `${b.id}:send`,
      () => core.hasSend(settings.payoutAddress, micro, b.ts_stage - MINUTE),
      async () => {
        if ((await core.perpWithdrawable()) + 1e-9 < micro / 1e6) return { ok: false, error: 'the proceeds are not in the perp balance yet', definite: false };
        return core.sendUsd(settings.payoutAddress, micro, fixed);
      },
    );
    if (!done) return;
    this.store.finish(b.id, clock.now(), 'done', { sent_micro: micro });
    log.info('collection complete: USDC sent to the payout wallet', { batch: b.id, usdc: micro / 1e6, payout: settings.payoutAddress });
  }
}
