import type { Store } from '../db';
import type { Logger } from '../log';
import type { Clock } from '../ports';
import { HOUR, MINUTE, errMsg, norm } from '../util';
import { CollectorStore, REVERTED_NOTE, type BatchRow, type TransferRow, type TxRow } from './store';
import {
  RelayRefusal,
  WouldRevert,
  type CollectorSettings,
  type EvmWallet,
  type FeeSource,
  type Hex,
  type PayoutLedger,
  type PoolFacts,
  type Relay,
  type RelayQuote,
  type TxReceipt,
  type TxRequest,
} from './types';

/** A transaction not yet in a block is sent again, unchanged, this often. */
const REBROADCAST_MS = 3 * MINUTE;
/** After this long without landing it is signed afresh, with current fees. */
const RESIGN_MS = 20 * MINUTE;
/** A nonce that moved on without our receipt showing: how long the receipt is given to appear. */
const NONCE_GRACE_MS = 10 * MINUTE;
/** A quote not signed within this long is dropped and asked for again: its price is no longer current. */
const QUOTE_MAX_AGE_MS = 90_000;
/** Relay fills in seconds. A deposit it has not picked up after this long needs a person. */
const RELAY_PICKUP_MS = 30 * MINUTE;
/** How long the payout wallet's ledger is given to show a transfer Relay reports as delivered. */
const LEDGER_SHOW_MS = 30 * MINUTE;
/** Gas set aside for one transfer, out of the batch itself. Relay's deposit runs a swap, so it is not small. */
export const RELAY_GAS_RESERVE = 900_000n;
/** What is left of a batch under this is not worth a transfer: Relay would refund it for its own fees. */
export const MIN_TRANSFER_USD = 5;
/** Transfers of one batch that reverted on chain before it is set aside for a person. */
const MAX_REVERTS = 3;
const PREFLIGHT_EVERY_MS = 10 * MINUTE;
/** After Relay would not take a transfer, how long before it is asked again. Each ask makes an order on its side. */
const PROBE_AGAIN_MS = 5 * MINUTE;
const REPORT_EVERY_MS = HOUR;
const WARN_EVERY_MS = 10 * MINUTE;

/** Something a retry will not fix. The batch is set aside until a person clears it. */
class Stuck extends Error {}

/**
 * What an RPC said when it would not take a transaction: the first line of
 * the error, and the node's own words where the client library keeps them on
 * a "Details:" line of their own. Without those a rate limit and a refusal
 * read the same.
 */
function rpcAnswer(e: unknown): string {
  const lines = errMsg(e)
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  const head = lines[0] ?? '';
  const details = lines.find((l, i) => i > 0 && /^details:/i.test(l));
  return (details ? `${head} ${details}` : head).slice(0, 300);
}

export interface CollectorDeps {
  db: Store;
  clock: Clock;
  log: Logger;
  isKilled(): boolean;
  settings: CollectorSettings;
  /** False in a rehearsal: everything is read and reported, nothing is signed. */
  live: boolean;
  /** The dev wallet, sending through the RPC that carries Montra's own transactions (the claim). */
  elysium: EvmWallet;
  /** The same wallet, sending through an RPC that carries any Elysium transaction (the deposit to Relay). */
  relayWallet: EvmWallet;
  fees: FeeSource;
  relay: Relay;
  payout: PayoutLedger;
  /** HYPE's price on Hyperliquid, or null while it is not known. What Relay offers is held against it. */
  referencePx(): number | null;
  poolFacts(): PoolFacts | null;
}

type TxOutcome = { state: 'wait' } | { state: 'mined'; receipt: TxReceipt } | { state: 'reverted'; receipt: TxReceipt };

/** What asking Relay about the first transfer of some fees came to. `reason` is why not, or null when it would go. */
interface FirstTransfer {
  /** The HYPE that transfer would carry. Null when no price was known to size it by, so Relay was not asked. */
  amount: bigint | null;
  offer: RelayQuote | null;
  reason: string | null;
  /** Figures behind the reason, for the log. */
  fields: Record<string, unknown>;
}

/** Wei to HYPE as a number, exact to 8 decimals. */
export const hype = (wei: bigint): number => Number(wei / 10n ** 10n) / 1e8;

/** Dollars of HYPE as wei, at a price. */
export const usdToWei = (usd: number, px: number): bigint => BigInt(Math.floor((usd / px) * 1e8)) * 10n ** 10n;

/**
 * The slippage Relay is told to allow, in basis points: half of what the
 * collector itself allows, so that Relay's own fee and its tolerance together
 * still fit under the collector's limit.
 */
export const relaySlippageBps = (maxSlippagePct: number): number => Math.max(10, Math.round(maxSlippagePct * 50));

/** The least USDC, in micro, a transfer of `amountWei` may deliver at `px` under the collector's limit. */
export const floorMicro = (amountWei: bigint, px: number, maxSlippagePct: number): number =>
  Math.floor(hype(amountWei) * px * (1 - maxSlippagePct / 100) * 1e6);

/**
 * Walks each batch of fees from the pool to the payout wallet, one step at a
 * time. Every step first re-reads what really happened (a receipt, Relay's
 * status, the payout wallet's ledger) and only then acts, so stopping and
 * starting at any point repeats nothing.
 */
export class Collector {
  private readonly d: CollectorDeps;
  private readonly store: CollectorStore;
  private blocked: string | null = 'not checked yet';
  /** Why fees that are ready to claim are being left in the pool for now, or null. */
  private holding: string | null = null;
  private lastPreflight = Number.NEGATIVE_INFINITY;
  private lastRefusedProbe = Number.NEGATIVE_INFINITY;
  private lastReport = Number.NEGATIVE_INFINITY;
  private readonly lastWarn = new Map<string, number>();
  private running = false;

  constructor(deps: CollectorDeps) {
    this.d = deps;
    this.store = new CollectorStore(deps.db);
  }

  /** Why no new batch is being started, or null when all is well. */
  blockedReason(): string | null {
    return this.blocked ?? this.holding;
  }

  batches(status: 'active' | 'stuck' | 'done' | 'empty'): BatchRow[] {
    return this.store.withStatus(status);
  }

  transfers(batchId: number): TransferRow[] {
    return this.store.transfers(batchId);
  }

  /**
   * Puts a batch a person has looked at back to work. A claim that reverted is
   * made again, and deposits that reverted are no longer counted against it.
   */
  retry(batchId: number): boolean {
    return this.store.retry(batchId, this.d.clock.now());
  }

  /**
   * Ends a batch a person has looked at and decided will go no further, so the
   * next one can start. What it had not finished is left where it is.
   */
  close(batchId: number): boolean {
    return this.store.close(batchId, this.d.clock.now());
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
        reason = await this.d.fees.problem();
      } catch (e) {
        reason = `the pool could not be checked: ${errMsg(e).slice(0, 120)}`;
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
    const px = this.d.referencePx();
    const gas = await read(() => this.d.elysium.balanceWei());
    const enough = claimable !== null && claimable >= settings.minClaimWei;
    // The same question a live run asks before it claims, answered the same way, with nothing funded.
    const look = claimable !== null && claimable > 0n ? await this.firstTransfer(claimable) : null;
    const offer = look?.offer ?? null;
    const first = look?.amount ?? null;
    const worth = claimable !== null && px ? hype(claimable) * px : null;
    const firstWorth = first !== null && px ? hype(first) * px : null;
    const stop = this.blocked ?? look?.reason ?? null;
    log.info('collector rehearsal: nothing is signed or sent', {
      claimableHype: claimable === null ? 'unreadable' : hype(claimable),
      worthUsd: worth === null ? 'unknown' : Number(worth.toFixed(2)),
      firstTransferHype: first === null ? 'unknown' : hype(first),
      relayWouldDeliverUsd: offer ? Number((offer.expectedMicro / 1e6).toFixed(2)) : 'no quote',
      relayCostPct: offer && firstWorth ? Number(((1 - offer.expectedMicro / 1e6 / firstWorth) * 100).toFixed(2)) : 'unknown',
      minimumHype: hype(settings.minClaimWei),
      wouldClaimNow: enough && stop === null,
      blockedBy: stop ?? 'nothing',
      elysiumHypeForGas: gas === null ? 'unreadable' : hype(gas),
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
    // Elysium takes one transaction at a time from an account, so one batch at a time.
    if (this.store.withStatus('active').length > 0) return;
    const now = clock.now();
    const last = this.store.last();
    if (last && now - last.ts_created < settings.everyMs) return;
    const claimable = await this.d.fees.claimableWei();
    if (claimable === null || claimable < settings.minClaimWei) {
      // Nothing is waiting, so nothing is being held back.
      if (claimable !== null) this.holding = null;
      return;
    }
    if (!(await this.wayOn(claimable, now))) return;
    const id = this.store.create(now);
    log.info('collection started', { batch: id, claimableHype: hype(claimable) });
  }

  /**
   * Would Relay take the first transfer of these fees right now, at a fair
   * price? Asks, and changes nothing.
   *
   * Relay is asked for the very order the first transfer will ask for a minute
   * later, and the answer is held to the same checks, so this cannot pass or
   * fail for a reason the transfer itself would not.
   */
  private async firstTransfer(claimable: bigint): Promise<FirstTransfer> {
    const { settings } = this.d;
    const px = this.d.referencePx();
    if (px === null || !(px > 0)) return { amount: null, offer: null, reason: "HYPE's price on Hyperliquid is not known right now", fields: {} };
    const cap = usdToWei(settings.maxOrderUsd, px);
    const amount = claimable < cap ? claimable : cap;
    let offer: RelayQuote;
    try {
      offer = await this.d.relay.probe(amount, relaySlippageBps(settings.maxSlippagePct));
    } catch (e) {
      return { amount, offer: null, reason: `Relay will not quote the route to the payout wallet: ${errMsg(e).slice(0, 160)}`, fields: {} };
    }
    const floor = floorMicro(amount, px, settings.maxSlippagePct);
    if (offer.minimumMicro >= floor) return { amount, offer, reason: null, fields: {} };
    return {
      amount,
      offer,
      reason: 'Relay offers too little for the HYPE',
      fields: { hype: hype(amount), hyperliquidPx: px, relayMinimumUsd: offer.minimumMicro / 1e6, needUsd: floor / 1e6, allowedPct: settings.maxSlippagePct },
    };
  }

  /**
   * Before fees are claimed: is there a way on for them? Until there is, they
   * stay in the pool on Elysium, which is a safer place to wait than a hot wallet.
   */
  private async wayOn(claimable: bigint, now: number): Promise<boolean> {
    // After a no, Relay is asked again only after a pause: every ask leaves an unfunded order with it.
    if (now - this.lastRefusedProbe < PROBE_AGAIN_MS) return false;
    const { reason, offer, amount, fields } = await this.firstTransfer(claimable);
    // Only an answer from Relay, or the lack of one, starts the pause. A missing price costs nothing to look at again.
    const asked = amount !== null;
    if (asked) this.lastRefusedProbe = reason === null ? Number.NEGATIVE_INFINITY : now;
    if (reason !== null && reason !== this.holding) {
      this.d.log.warn('collector: fees are waiting and are being left in the pool', { reason, claimableHype: hype(claimable), ...fields });
    }
    this.holding = reason;
    return reason === null && offer !== null;
  }

  private async advance(batch: BatchRow): Promise<void> {
    try {
      switch (batch.stage) {
        case 'claim':
          return await this.claim(batch);
        case 'relay':
          return await this.relayStage(batch);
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
  private async runTx(batch: BatchRow, step: string, wallet: EvmWallet, build: () => Promise<TxRequest>): Promise<TxOutcome> {
    const now = this.d.clock.now();
    const rows = this.store.txs(batch.id, step);

    // A transaction of this step that already reached a block decides the
    // step. It is read again, never repeated: if the process stopped between
    // recording the receipt and acting on it, this is where it picks up.
    const settled = rows.find((r) => r.status === 'mined' || r.status === 'reverted');
    if (settled) {
      const receipt = await wallet.receipt(settled.hash as Hex);
      if (!receipt) return { state: 'wait' };
      return { state: receipt.ok ? 'mined' : 'reverted', receipt };
    }

    // Any transaction ever signed for this step may be the one that landed.
    for (const row of [...rows].reverse()) {
      const receipt = await wallet.receipt(row.hash as Hex);
      if (receipt) {
        this.store.markTx(row.id, now, receipt.ok ? 'mined' : 'reverted', receipt.gasCostWei);
        this.d.log.info('collector transaction mined', { batch: batch.id, step, hash: row.hash, ok: receipt.ok });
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
    const id = this.store.addTx(batch.id, step, prepared, now);
    const row = this.store.txs(batch.id, step).find((r) => r.id === id);
    if (row) await this.broadcast(wallet, row, batch.id, step);
    return { state: 'wait' };
  }

  private async broadcast(wallet: EvmWallet, row: TxRow, batchId: number, step: string): Promise<void> {
    try {
      await wallet.broadcast(row.raw as Hex);
      this.d.log.info('collector transaction sent', { batch: batchId, step, hash: row.hash, nonce: row.nonce });
    } catch (e) {
      const answer = rpcAnswer(e);
      // "Already known" is the usual answer to a repeat: the chain has it, so it counts as sent.
      if (/already known|known transaction|nonce too low/i.test(answer)) {
        this.d.log.debug('collector broadcast answer', { batch: batchId, step, answer });
      } else {
        // Anything else is worth seeing, since an RPC that will not carry the transaction looks
        // exactly like one that is slow. The transaction never reached the chain, so it is not
        // marked as sent: the next pass offers the same bytes again, not one three minutes on.
        this.warn(`${batchId}:${step}:broadcast`, 'the RPC did not take a collector transaction; it will be sent again', { batch: batchId, step, answer });
        return;
      }
    }
    this.store.markBroadcast(row.id, this.d.clock.now());
  }

  /* --------------------------------- stages ------------------------------- */

  private async claim(b: BatchRow): Promise<void> {
    const out = await this.runTx(b, 'claim', this.d.elysium, async () => this.d.fees.claimRequest());
    if (out.state === 'wait') return;
    if (out.state === 'reverted') throw new Stuck('the claim transaction reverted');
    const claimed = this.d.fees.claimedWei(out.receipt);
    if (claimed === null) throw new Stuck('the claim was mined but its event was not found');
    const now = this.d.clock.now();
    if (claimed === 0n) {
      this.store.finish(b.id, now, 'empty', { claimed_wei: '0' });
      return;
    }
    this.store.setStage(b.id, now, 'relay', { claimed_wei: claimed.toString() });
    this.d.log.info('fees claimed', { batch: b.id, hype: hype(claimed) });
  }

  /**
   * Sends what the claim paid through Relay, one capped transfer at a time,
   * until less than a transfer's worth is left.
   */
  private async relayStage(b: BatchRow): Promise<void> {
    const { settings, clock, log } = this.d;
    const transfers = this.store.transfers(b.id);

    const open = transfers.find((t) => t.status === 'quoted' || t.status === 'sent');
    if (open) {
      if (open.status === 'quoted') await this.fund(b, open);
      else await this.follow(b, open);
      return;
    }

    const now = clock.now();
    const px = this.d.referencePx();
    if (px === null || !(px > 0)) return;

    // What the claim paid, less the gas this batch has used and what it has already
    // sent. The wallet's own HYPE is left as it was.
    const gone = transfers.filter((t) => t.status === 'filled' || t.status === 'refunded').reduce((s, t) => s + BigInt(t.amount_wei), 0n);
    const reserve = RELAY_GAS_RESERVE * (await this.d.relayWallet.maxFeePerGasWei());
    const left = BigInt(b.claimed_wei ?? '0') - this.store.gasSpent(b.id) - gone - reserve;

    if (left < usdToWei(MIN_TRANSFER_USD, px)) {
      const delivered = transfers.reduce((s, t) => s + t.out_micro, 0);
      this.store.finish(b.id, now, 'done', { usdc_micro: delivered });
      if (delivered > 0) log.info('collection complete: USDC is in the payout wallet', { batch: b.id, usdc: delivered / 1e6, payout: settings.payoutAddress });
      else log.warn('collection finished with nothing sent: the claim was too small to be worth a transfer', { batch: b.id, hype: hype(BigInt(b.claimed_wei ?? '0')) });
      return;
    }

    const reverted = transfers.filter((t) => t.status === 'void' && (t.note ?? '').startsWith(REVERTED_NOTE)).length;
    if (reverted >= MAX_REVERTS) throw new Stuck(`the deposit to Relay reverted ${reverted} times`);

    const cap = usdToWei(settings.maxOrderUsd, px);
    const amount = left < cap ? left : cap;

    let quote: RelayQuote;
    try {
      quote = await this.d.relay.quote(amount, relaySlippageBps(settings.maxSlippagePct));
    } catch (e) {
      if (!(e instanceof RelayRefusal)) throw e;
      this.warn(`${b.id}:refused`, 'collector is waiting: Relay did not give an order it will sign', { batch: b.id, reason: e.message.slice(0, 240) });
      return;
    }

    // The order must promise at least Hyperliquid's own price for the HYPE, less the allowed slippage.
    const floor = floorMicro(amount, px, settings.maxSlippagePct);
    if (quote.minimumMicro < floor) {
      this.warn(`${b.id}:thin`, 'collector is waiting: Relay offers too little for the HYPE', {
        batch: b.id,
        hype: hype(amount),
        hyperliquidPx: px,
        relayMinimumUsd: quote.minimumMicro / 1e6,
        needUsd: floor / 1e6,
        allowedPct: settings.maxSlippagePct,
      });
      return;
    }

    // Written first: if the process dies after signing, the order is found again here.
    const seq = (transfers.at(-1)?.seq ?? 0) + 1;
    this.store.addTransfer(b.id, seq, amount, quote, now);
    log.info('transfer through Relay quoted', { batch: b.id, n: seq, hype: hype(amount), expectUsd: quote.expectedMicro / 1e6, atLeastUsd: quote.minimumMicro / 1e6 });
    const row = this.store.transfers(b.id).find((t) => t.seq === seq);
    if (row) await this.fund(b, row);
  }

  /** Signs and sends the deposit Relay asked for, exactly as it was quoted and checked. */
  private async fund(b: BatchRow, t: TransferRow): Promise<void> {
    const { clock, log } = this.d;
    const now = clock.now();
    const step = `relay:${t.seq}`;
    const signedBefore = this.store.txs(b.id, step).length > 0;
    if (!signedBefore && now - t.ts_created > QUOTE_MAX_AGE_MS) {
      // Never signed, and its price is old: nothing happened. A fresh quote follows.
      this.store.closeTransfer(t.id, now, 'void', 'the quote was not signed in time');
      return;
    }

    let out: TxOutcome;
    try {
      out = await this.runTx(b, step, this.d.relayWallet, async () => ({ to: t.tx_to, data: t.tx_data as Hex, valueWei: BigInt(t.amount_wei) }));
    } catch (e) {
      if (!(e instanceof WouldRevert)) throw e;
      // The wallet runs a transaction before it signs it. It would have reverted, usually
      // because the price moved past the order's own limit.
      if (signedBefore) throw new Stuck(`an earlier deposit for this transfer was signed and never landed, and it can no longer be re-made: ${e.message.slice(0, 160)}`);
      this.store.closeTransfer(t.id, now, 'void', `not signed: it would have reverted (${e.message.slice(0, 160)})`);
      return;
    }
    if (out.state === 'wait') return;
    if (out.state === 'reverted') {
      this.store.closeTransfer(t.id, clock.now(), 'void', `${REVERTED_NOTE}: the HYPE is still in the dev wallet`);
      log.warn('the deposit to Relay reverted; a new quote will be asked for', { batch: b.id, n: t.seq });
      return;
    }
    this.store.markSent(t.id, clock.now());
    log.info('HYPE handed to Relay', { batch: b.id, n: t.seq, hype: hype(BigInt(t.amount_wei)), request: t.request_id });
  }

  /** Follows a funded order until the payout wallet's own ledger shows the USDC. */
  private async follow(b: BatchRow, t: TransferRow): Promise<void> {
    const { clock, log, relay, payout, settings } = this.d;
    const now = clock.now();
    const sentAt = t.ts_sent ?? t.ts_created;
    const st = await relay.status(t.request_id);

    if (st.state === 'delivered') {
      // Relay's word is not enough: the money counts once the payout wallet's ledger shows it.
      // Looked for from when the order was made: an arrival cannot be older than its own quote,
      // and the deposit may have landed well before this pass first saw its receipt.
      const arrivals = await payout.inbound(t.ts_created - MINUTE);
      const taken = this.store.outHashes();
      const named = new Set(st.hashes.map((h) => h.toLowerCase()));
      // The arrival Relay names. Failing that (the two may not name a transfer the same way),
      // the one arrival of the right size that no other transfer has been matched to.
      const hit =
        arrivals.find((a) => named.has(a.hash) && !taken.has(a.hash)) ??
        arrivals.find((a) => !taken.has(a.hash) && a.micro >= t.minimum_micro && a.micro <= Math.ceil(t.expected_micro * 1.05));
      if (!hit) {
        if (now - sentAt > LEDGER_SHOW_MS) throw new Stuck(`Relay reports ${t.request_id} delivered, but the payout wallet's ledger does not show it`);
        return;
      }
      this.store.markFilled(t.id, now, hit.micro, hit.hash);
      if (hit.micro < t.minimum_micro) {
        log.warn('Relay delivered less than its order promised', { batch: b.id, n: t.seq, usdc: hit.micro / 1e6, promisedUsd: t.minimum_micro / 1e6 });
      }
      log.info('USDC arrived in the payout wallet', {
        batch: b.id,
        n: t.seq,
        usdc: hit.micro / 1e6,
        payout: settings.payoutAddress,
        matchedBy: named.has(hit.hash) ? 'hash' : 'amount',
      });
      return;
    }
    if (st.state === 'refunded') {
      this.store.closeTransfer(t.id, now, 'refunded', st.reason ?? 'Relay refunded the deposit');
      throw new Stuck(`Relay could not deliver ${t.request_id} and sent the deposit back to the dev wallet on Elysium. It may have come back as USDC, not HYPE, and needs moving by hand`);
    }
    if (st.state === 'failed') throw new Stuck(`Relay failed ${t.request_id} and will not refund it by itself: ${st.reason.slice(0, 200)}`);
    if (st.state === 'waiting' && now - sentAt > RELAY_PICKUP_MS) {
      throw new Stuck(`the deposit for ${t.request_id} is in a block but Relay has not picked it up`);
    }
  }
}
