import type { Store } from '../db';
import type { Logger } from '../log';
import type { Clock, Settlement, SignedTx, TxOutcome } from '../ports';
import { HOUR, MINUTE, errMsg } from '../util';
import { exchangeSlippageBps, floorMicro, sol, usdToLamports } from './amounts';
import { CollectorStore, FAILED_NOTE, swapStep, type BatchRow, type SwapRow, type TxRow } from './store';
import {
  ClaimRefusal,
  ForwardRefusal,
  SwapRefusal,
  type CollectorSettings,
  type CollectorWallet,
  type FeeSource,
  type Forwarder,
  type SwapOffer,
  type SwapQuote,
  type Swapper,
  type UnsignedTx,
} from './types';

/** A transaction the chain has not finalized is sent again, unchanged, this often. */
const REBROADCAST_MS = 20_000;
/** What is left of a batch under this is not worth a swap: it stays in the collector wallet as SOL. */
export const MIN_SWAP_USD = 1;
/** Swaps of one batch that failed on chain before it is set aside for a person. */
const MAX_FAILED_SWAPS = 3;
const PREFLIGHT_EVERY_MS = 10 * MINUTE;
/** After the exchange would not give an order worth signing, how long before it is asked again. */
const PROBE_AGAIN_MS = 5 * MINUTE;
const REPORT_EVERY_MS = HOUR;
const WARN_EVERY_MS = 10 * MINUTE;

/** Something a retry will not fix. The batch is set aside until a person clears it. */
class Stuck extends Error {}

export interface CollectorDeps {
  db: Store;
  clock: Clock;
  log: Logger;
  isKilled(): boolean;
  settings: CollectorSettings;
  /** False in a rehearsal: everything is read, asked for, checked and reported, and nothing is signed. */
  live: boolean;
  wallet: CollectorWallet;
  fees: FeeSource;
  swapper: Swapper;
  /** Needed only with a swapper that delivers to the collector wallet. */
  forwarder: Forwarder | null;
  /** Sending and following a transaction is the settlement layer's, the same one the payout wallet's payments use. */
  settlement: Pick<Settlement, 'broadcast' | 'outcome'>;
  /** SOL's price at the venue, or null while it is not known or not fresh. What the exchange offers is held against it. */
  solPrice(): number | null;
}

/** What following a step's transaction came to. */
type StepOutcome = { state: 'wait' } | { state: 'landed'; row: TxRow } | { state: 'failed'; row: TxRow } | { state: 'none' };

/** What asking the exchange about the first swap of some fees came to. `reason` is why not, or null when it would go. */
interface FirstSwap {
  /** The SOL that swap would carry. Null when no price was known to size it by, so the exchange was not asked. */
  lamports: bigint | null;
  offer: SwapQuote | null;
  reason: string | null;
}

/**
 * Walks each batch of fees from the pool to the payout wallet, one step at a
 * time: claim, swap, and (only with a swapper that does not deliver there
 * itself) forward. Every step first re-reads what really happened, and only
 * then acts, so stopping and starting at any point repeats nothing.
 *
 * Exactly once, the Solana way. A transaction is named by its signature and
 * can land only until its last valid block height. The signed bytes are put
 * on file BEFORE they are sent, and from then on the settlement layer's
 * answer about that signature is followed: `landed` decides the step,
 * `pending` means wait and send the same bytes again, and only `expired`
 * (it can never land) allows another transaction for the same step. A second
 * one is never signed while an earlier one could still land.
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
    if (deps.swapper.deliversTo === 'collector' && !deps.forwarder) throw new Error('a swapper that delivers to the collector wallet needs a forwarder');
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

  swaps(batchId: number): SwapRow[] {
    return this.store.swaps(batchId);
  }

  /**
   * Puts a batch a person has looked at back to work. A claim or a forward
   * that failed is made again, and swaps that failed are no longer counted
   * against it.
   */
  retry(batchId: number): boolean {
    return this.store.retry(batchId, this.d.clock.now());
  }

  /**
   * Ends a batch a person has looked at and decided will go no further, so the
   * next one can start. What it had not finished is left where it is.
   */
  close(batchId: number): boolean {
    // What reached the payout wallet: the swaps' own deliveries, unless they deliver to the collector wallet.
    const delivered = this.d.swapper.deliversTo === 'payout' ? this.filledMicro(batchId) : 0;
    return this.store.close(batchId, this.d.clock.now(), delivered);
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
      // The kill file stops everything: nothing is signed, and nothing already signed is sent again.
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
    let reason: string | null = null;
    if (settings.collectorAddress === settings.payoutAddress) {
      reason = 'the collector wallet and the payout wallet are the same address';
    } else {
      try {
        reason = (await this.d.fees.problem()) ?? (await this.d.swapper.problem());
        if (reason === null) {
          const have = await this.d.wallet.solLamports();
          if (have < settings.reserveLamports) {
            reason = `the collector wallet holds ${sol(have)} SOL, less than the ${sol(settings.reserveLamports)} it keeps for fees: send it SOL`;
          }
        }
      } catch (e) {
        reason = `the pool or the wallets could not be checked: ${errMsg(e).slice(0, 160)}`;
      }
    }
    if (reason !== this.blocked) {
      if (reason) log.warn('collector: no new collection will start', { reason });
      else log.info('collector ready', { collector: settings.collectorAddress, payout: settings.payoutAddress });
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
    const claimable = await read(() => this.d.fees.claimableLamports());
    const px = this.d.solPrice();
    const have = await read(() => this.d.wallet.solLamports());
    const enough = claimable !== null && claimable >= settings.minClaimLamports;
    // The same question a live run asks before it claims, answered the same way, with nothing funded.
    const look = claimable !== null && claimable > 0n ? await this.firstSwap(claimable) : null;
    const offer = look?.offer ?? null;
    const first = look?.lamports ?? null;
    const worth = claimable !== null && px ? sol(claimable) * px : null;
    const firstWorth = first !== null && px ? sol(first) * px : null;
    // The claim itself, built and simulated, when nothing stands in its way.
    let claim = 'not tried';
    if (this.blocked === null && claimable !== null && claimable > 0n) {
      try {
        await this.d.fees.buildClaim();
        claim = 'simulates clean';
      } catch (e) {
        claim = `would not be signed: ${errMsg(e).slice(0, 200)}`;
      }
    }
    const stop = this.blocked ?? look?.reason ?? null;
    log.info('collector rehearsal: nothing is signed or sent', {
      feesWaitingSol: claimable === null ? 'unreadable' : sol(claimable),
      worthUsd: worth === null ? 'unknown' : Number(worth.toFixed(2)),
      firstSwapSol: first === null ? 'unknown' : sol(first),
      swapWouldDeliverUsd: offer ? Number((offer.simulatedMicro / 1e6).toFixed(2)) : 'no order',
      swapCostPct: offer && firstWorth ? Number(((1 - offer.simulatedMicro / 1e6 / firstWorth) * 100).toFixed(3)) : 'unknown',
      route: offer?.route ?? 'none',
      minimumSol: sol(settings.minClaimLamports),
      claim,
      wouldClaimNow: enough && stop === null,
      blockedBy: stop ?? 'nothing',
      collectorWalletSol: have === null ? 'unreadable' : sol(have),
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
    // One batch at a time: each is sized by what its own claim paid, and two could not tell their SOL apart.
    if (this.store.withStatus('active').length > 0) return;
    const now = clock.now();
    const last = this.store.last();
    if (last && now - last.ts_created < settings.everyMs) return;
    const claimable = await this.d.fees.claimableLamports();
    if (claimable < settings.minClaimLamports) {
      // Nothing is waiting, so nothing is being held back.
      this.holding = null;
      return;
    }
    if (!(await this.wayOn(claimable, now))) return;
    const id = this.store.create(now);
    log.info('collection started', { batch: id, feesWaitingSol: sol(claimable) });
  }

  /**
   * Would the exchange take the first swap of these fees right now, with an
   * order that passes every check? Asks, and changes nothing.
   *
   * It is asked for the order the first swap will ask for a minute later (the
   * same pair, the same route limits, the same destination), sized down to
   * the SOL the wallet holds before the claim, and the answer is held to the
   * same checks. So it fails for the reasons the swap itself would.
   */
  private async firstSwap(claimable: bigint): Promise<FirstSwap> {
    const { settings } = this.d;
    const px = this.d.solPrice();
    const cap = px === null ? null : usdToLamports(settings.maxOrderUsd, px);
    if (px === null || cap === null) return { lamports: null, offer: null, reason: "SOL's price at the venue is not known right now" };
    let lamports = claimable < cap ? claimable : cap;
    try {
      // What a swap may cost on top of its SOL is the batch's to pay, so the first swap is that much smaller than the claim.
      const overhead = await this.d.swapper.overheadLamports();
      if (claimable - overhead < lamports) lamports = claimable - overhead;
      const least = usdToLamports(MIN_SWAP_USD, px) ?? 0n;
      if (lamports < least) return { lamports: null, offer: null, reason: 'the fees waiting are worth less than a swap is worth making: they stay in the pool until there are more' };
      // Nothing has been claimed yet, so the order is tried with no more SOL than the wallet holds today.
      // It is simulated and thrown away: the real first swap is asked for afresh, at its real size.
      const have = await this.d.wallet.solLamports();
      if (have - overhead < lamports) lamports = have - overhead;
      if (lamports < least) return { lamports: null, offer: null, reason: `the collector wallet holds too little SOL (${sol(have)}) to try a swap with: send it SOL` };
      const offer = await this.d.swapper.probe(lamports, { slippageBps: exchangeSlippageBps(settings.maxSlippagePct), solPrice: px });
      return { lamports, offer, reason: null };
    } catch (e) {
      const why = errMsg(e).slice(0, 240);
      return { lamports, offer: null, reason: e instanceof SwapRefusal ? `the exchange's order is not one the collector signs: ${why}` : `the exchange could not be asked: ${why}` };
    }
  }

  /**
   * Before fees are claimed: is there a way on for them? Until there is, they
   * stay in the pool, which is a safer place to wait than a hot wallet.
   */
  private async wayOn(claimable: bigint, now: number): Promise<boolean> {
    // After a no, the exchange is asked again only after a pause.
    if (now - this.lastRefusedProbe < PROBE_AGAIN_MS) return false;
    const { reason, offer, lamports } = await this.firstSwap(claimable);
    // Only an answer from the exchange, or the lack of one, starts the pause. A missing price costs nothing to look at again.
    const asked = lamports !== null;
    if (asked) this.lastRefusedProbe = reason === null ? Number.NEGATIVE_INFINITY : now;
    if (reason !== null && reason !== this.holding) {
      this.d.log.warn('collector: fees are waiting and are being left in the pool', { reason, feesWaitingSol: sol(claimable) });
    }
    this.holding = reason;
    return reason === null && offer !== null;
  }

  private async advance(batch: BatchRow): Promise<void> {
    try {
      switch (batch.stage) {
        case 'claim':
          return await this.claim(batch);
        case 'swap':
          return await this.swapStage(batch);
        case 'forward':
          return await this.forward(batch);
        case 'done':
          return;
      }
    } catch (e) {
      if (e instanceof Stuck) {
        this.store.stick(batch.id, this.d.clock.now(), `${batch.stage}: ${e.message}`);
        this.d.log.error('collection set aside: it needs a person to look', { batch: batch.id, stage: batch.stage, reason: e.message });
        return;
      }
      // Anything else (a node that is down, a rate limit, an answer nobody signs) is tried again on the next pass.
      this.warn(`${batch.id}:${batch.stage}`, 'collection step will be retried', {
        batch: batch.id,
        stage: batch.stage,
        error: (errMsg(e).split('\n')[0] ?? '').slice(0, 240),
      });
    }
  }

  /**
   * Where a step's transaction stands. Reads every transaction ever signed
   * for the step: one that is finalized decides it, one that could still land
   * is waited for (and sent again on a clock), and only when every one of them
   * has expired is the answer `none`: a new transaction may be made.
   */
  private async follow(batch: BatchRow, step: string): Promise<StepOutcome> {
    const now = this.d.clock.now();
    const rows = this.store.txs(batch.id, step);

    // One that already reached a block decides the step, however often this is asked.
    const settled = rows.find((r) => r.status === 'landed' || r.status === 'failed');
    if (settled) return { state: settled.status === 'landed' ? 'landed' : 'failed', row: settled };

    let waiting = false;
    for (const row of rows) {
      if (row.status === 'expired') continue;
      const out: TxOutcome = await this.d.settlement.outcome({ sig: row.sig, lastValidHeight: row.last_valid_height });
      if (out.state === 'landed') {
        this.store.markTx(row.id, now, out.ok ? 'landed' : 'failed');
        this.d.log.info('collector transaction finalized', { batch: batch.id, step, sig: row.sig, ok: out.ok });
        const fresh = this.store.tx(row.id) ?? row;
        return { state: out.ok ? 'landed' : 'failed', row: fresh };
      }
      if (out.state === 'expired') {
        this.store.markTx(row.id, now, 'expired');
        this.d.log.warn('collector transaction expired without landing: it never will', { batch: batch.id, step, sig: row.sig });
        continue;
      }
      // Still possible. The same bytes go out again: never sent yet, or not seen for a while.
      waiting = true;
      if (row.status === 'signed' || now - (row.ts_broadcast ?? 0) >= REBROADCAST_MS) await this.broadcast(row, batch.id, step);
    }
    return waiting ? { state: 'wait' } : { state: 'none' };
  }

  /** Signs, files, and only then sends. */
  private async signAndSend(batch: BatchRow, step: string, unsigned: UnsignedTx, file: (tx: SignedTx, now: number) => number): Promise<void> {
    const signed = await this.d.wallet.sign(unsigned);
    const now = this.d.clock.now();
    const id = file(signed, now);
    const row = this.store.tx(id);
    if (row) await this.broadcast(row, batch.id, step);
  }

  private async broadcast(row: TxRow, batchId: number, step: string): Promise<void> {
    try {
      await this.d.settlement.broadcast(row.raw);
    } catch (e) {
      // The transaction is on file and not marked as sent: the next pass offers the same bytes again.
      this.warn(`${batchId}:${step}:broadcast`, 'the RPCs did not take a collector transaction; it will be sent again', {
        batch: batchId,
        step,
        answer: (errMsg(e).split('\n')[0] ?? '').slice(0, 240),
      });
      return;
    }
    this.store.markBroadcast(row.id, this.d.clock.now());
    this.d.log.info('collector transaction sent', { batch: batchId, step, sig: row.sig, lastValidHeight: row.last_valid_height });
  }

  /* --------------------------------- stages ------------------------------- */

  private async claim(b: BatchRow): Promise<void> {
    const out = await this.follow(b, 'claim');
    if (out.state === 'wait') return;
    if (out.state === 'none') {
      let unsigned: UnsignedTx;
      try {
        unsigned = await this.d.fees.buildClaim();
      } catch (e) {
        if (!(e instanceof ClaimRefusal)) throw e;
        this.warn(`${b.id}:claim:refused`, 'collector is waiting: the claim was built and not signed', { batch: b.id, reason: e.message.slice(0, 240) });
        return;
      }
      await this.signAndSend(b, 'claim', unsigned, (tx, now) => this.store.addTx(b.id, 'claim', tx, now));
      return;
    }
    // Finalized. What it paid is read from the transaction itself.
    const result = await this.d.fees.claimed(out.row.sig);
    if (!result) return;
    const now = this.d.clock.now();
    this.store.markTx(out.row.id, now, out.row.status, result.feeLamports);
    if (out.state === 'failed' || !result.ok) throw new Stuck('the claim transaction failed on chain');
    if (result.lamports <= 0n) {
      this.store.finish(b.id, now, 'empty', { claimed_lamports: '0' });
      this.d.log.info('the claim paid nothing: someone else had taken the fees', { batch: b.id });
      return;
    }
    this.store.setStage(b.id, now, 'swap', { claimed_lamports: result.lamports.toString() });
    this.d.log.info('fees claimed', { batch: b.id, sol: sol(result.lamports), sig: out.row.sig });
  }

  private filledMicro(batchId: number): number {
    return this.store
      .swaps(batchId)
      .filter((s) => s.status === 'filled')
      .reduce((sum, s) => sum + s.out_micro, 0);
  }

  /**
   * Swaps what the claim paid, one capped swap at a time, until less than a
   * swap's worth is left.
   */
  private async swapStage(b: BatchRow): Promise<void> {
    const { settings, clock, log } = this.d;
    const swaps = this.store.swaps(b.id);

    const open = swaps.find((s) => s.status === 'open');
    if (open) {
      await this.settleSwap(b, open);
      return;
    }

    const now = clock.now();
    const px = this.d.solPrice();
    // No price, no swap: without it nothing an exchange offers can be judged.
    if (px === null) {
      this.warn(`${b.id}:price`, "collector is waiting: SOL's price at the venue is not known right now", { batch: b.id });
      return;
    }
    const least = usdToLamports(MIN_SWAP_USD, px);
    const cap = usdToLamports(settings.maxOrderUsd, px);
    if (least === null || cap === null) return;

    // What the claim paid, less everything this batch has spent: its fees, and the SOL its swaps carried.
    // The wallet's own SOL is left as it was.
    const left = BigInt(b.claimed_lamports ?? '0') - this.store.spent(b.id);
    const overhead = await this.d.swapper.overheadLamports();
    const have = await this.d.wallet.solLamports();
    // Never the reserve, whatever the books say the batch has left.
    const free = have - settings.reserveLamports - overhead;
    let amount = left - overhead;
    if (cap < amount) amount = cap;
    if (free < amount) amount = free;

    if (left - overhead < least) {
      const delivered = this.filledMicro(b.id);
      if (this.d.swapper.deliversTo === 'collector' && delivered > 0) {
        this.store.setStage(b.id, now, 'forward');
        return;
      }
      this.store.finish(b.id, now, 'done', { usdc_micro: delivered });
      if (delivered > 0) log.info('collection complete: USDC is in the payout wallet', { batch: b.id, usdc: delivered / 1e6, payout: settings.payoutAddress });
      else log.warn('collection finished with nothing swapped: the claim was too small to be worth a swap', { batch: b.id, sol: sol(BigInt(b.claimed_lamports ?? '0')) });
      return;
    }
    if (amount < least) {
      // The batch has SOL to swap and the wallet does not: something else spent it. A person must look.
      throw new Stuck(`the collector wallet holds ${sol(have)} SOL, which is not enough to swap what this batch has left without touching its reserve`);
    }

    // Swaps that failed on chain one after another, back from the newest. One that expired unsent says nothing
    // either way; one that delivered ends the run.
    let failed = 0;
    for (let i = swaps.length - 1; i >= 0; i--) {
      const s = swaps[i];
      if (!s || s.status === 'filled') break;
      if (s.status === 'void' && (s.note ?? '').startsWith(FAILED_NOTE)) failed++;
    }
    if (failed >= MAX_FAILED_SWAPS) throw new Stuck(`${failed} swaps in a row failed on chain`);

    let offer: SwapOffer;
    try {
      offer = await this.d.swapper.quote(amount, { slippageBps: exchangeSlippageBps(settings.maxSlippagePct), solPrice: px });
    } catch (e) {
      if (!(e instanceof SwapRefusal)) throw e;
      this.warn(`${b.id}:refused`, 'collector is waiting: the exchange did not give an order it will sign', { batch: b.id, reason: e.message.slice(0, 240) });
      return;
    }
    // Held against the venue's price once more, here, whatever the swapper checked.
    const floor = floorMicro(amount, px, settings.maxSlippagePct);
    if (floor === null || offer.lamports !== amount || offer.minimumMicro < floor || offer.simulatedMicro < floor) {
      this.warn(`${b.id}:thin`, 'collector is waiting: the exchange offers too little for the SOL', {
        batch: b.id,
        sol: sol(amount),
        venuePx: px,
        offeredUsd: offer.minimumMicro / 1e6,
        needUsd: floor === null ? 'unknown' : floor / 1e6,
        allowedPct: settings.maxSlippagePct,
      });
      return;
    }

    const seq = (swaps.at(-1)?.seq ?? 0) + 1;
    // Signed, then filed together with its swap in one write, then sent.
    await this.signAndSend(b, swapStep(seq), offer, (tx, at) => this.store.addSwap(b.id, seq, offer, tx, at).txId);
    log.info('swap signed', { batch: b.id, n: seq, sol: sol(amount), expectUsd: offer.expectedMicro / 1e6, atLeastUsd: floor / 1e6, route: offer.route });
  }

  /** Follows a swap's transaction to its end and records what it really did. */
  private async settleSwap(b: BatchRow, s: SwapRow): Promise<void> {
    const { clock, log, settings } = this.d;
    const out = await this.follow(b, swapStep(s.seq));
    if (out.state === 'wait') return;
    if (out.state === 'none') {
      // Its order expired without ever landing: nothing happened. A fresh order follows.
      this.store.voidSwap(s.id, clock.now(), 'expired before it landed: the SOL is still in the collector wallet');
      return;
    }
    const result = await this.d.swapper.delivered(out.row.sig);
    if (!result) return;
    const now = clock.now();
    this.store.markTx(out.row.id, now, out.row.status, result.spentLamports);
    if (out.state === 'failed' || !result.ok) {
      this.store.voidSwap(s.id, now, `${FAILED_NOTE}: the SOL is still in the collector wallet`);
      log.warn('a swap failed on chain; a new order will be asked for', { batch: b.id, n: s.seq, sig: out.row.sig });
      return;
    }
    this.store.fillSwap(s.id, now, result.micro);
    if (result.micro < s.floor_micro) {
      log.warn('a swap delivered less than its floor', { batch: b.id, n: s.seq, usdc: result.micro / 1e6, floorUsd: s.floor_micro / 1e6 });
    }
    log.info(this.d.swapper.deliversTo === 'payout' ? 'USDC arrived in the payout wallet' : 'SOL swapped for USDC', {
      batch: b.id,
      n: s.seq,
      usdc: result.micro / 1e6,
      sol: s.lamports ? sol(BigInt(s.lamports)) : 0,
      ...(this.d.swapper.deliversTo === 'payout' ? { payout: settings.payoutAddress } : {}),
      sig: out.row.sig,
    });
  }

  /** Sends the batch's USDC from the collector wallet on to the payout wallet, in one exact transfer. */
  private async forward(b: BatchRow): Promise<void> {
    const { clock, log, settings } = this.d;
    const forwarder = this.d.forwarder;
    if (!forwarder) throw new Stuck('there is nothing to forward the USDC with');
    const amount = this.filledMicro(b.id);
    if (amount <= 0) {
      this.store.finish(b.id, clock.now(), 'done', { usdc_micro: 0 });
      return;
    }
    const out = await this.follow(b, 'forward');
    if (out.state === 'wait') return;
    if (out.state === 'none') {
      let unsigned: UnsignedTx;
      try {
        unsigned = await forwarder.build(amount);
      } catch (e) {
        if (!(e instanceof ForwardRefusal)) throw e;
        this.warn(`${b.id}:forward:refused`, 'collector is waiting: the transfer to the payout wallet was built and not signed', { batch: b.id, reason: e.message.slice(0, 240) });
        return;
      }
      await this.signAndSend(b, 'forward', unsigned, (tx, now) => this.store.addTx(b.id, 'forward', tx, now));
      return;
    }
    const result = await forwarder.arrived(out.row.sig);
    if (!result) return;
    const now = clock.now();
    this.store.markTx(out.row.id, now, out.row.status, result.feeLamports);
    if (out.state === 'failed' || !result.ok) throw new Stuck('the transfer to the payout wallet failed on chain: the USDC is still in the collector wallet');
    this.store.finish(b.id, now, 'done', { usdc_micro: result.micro });
    log.info('collection complete: USDC is in the payout wallet', { batch: b.id, usdc: result.micro / 1e6, payout: settings.payoutAddress, sig: out.row.sig });
  }
}
